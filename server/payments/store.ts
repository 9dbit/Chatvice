import { randomBytes, createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { addBillingMonths, PaymentError, quotaColumns, type Mode, type Provider } from "./protocol";
import type { ProductSnapshot } from "./quote";

export const paymentId = () => "pi" + randomBytes(15).toString("hex");
export type PaymentIntent = { id: string; merchant_id: string; provider: Provider; mode: Mode; credential_version: string; provider_order_id: string | null; provider_merchant_id: string | null; currency: string; amount_minor: number; amount_idr: number; snapshot: ProductSnapshot; status: string; expires_at: Date; result: Record<string, unknown> | null };
export function validateMerchantPaymentTerms(merchant:Record<string,any>,snapshot:ProductSnapshot) {
  if (snapshot.type==='subscription' && (merchant.scheduled_plan_transaction_id || snapshot.startsAt)) throw new PaymentError(409,'SCHEDULED_PLAN_REVIEW_REQUIRED','The paid plan change needs review before another payment can be applied');
  if (snapshot.type==='subscription' && merchant.paypal_subscription_id && !snapshot.recurringSubscriptionId && (merchant.subscription_plan_id!==snapshot.productId || merchant.billing_interval!==(snapshot.months===12?'annual':'monthly'))) throw new PaymentError(409,'CANCEL_RENEWAL_FIRST','Cancel your PayPal automatic renewal before changing your plan or billing interval');
}
export async function schemaReady(pool: Pool): Promise<boolean> {
  try { return (await pool.query("SELECT 1 FROM payment_engine_migrations WHERE version='20261201_payment_engine'")).rowCount === 1; } catch { return false; }
}
export async function createIntent(pool: Pool, input: { merchantId: string; provider: Provider; mode: Mode; credentialVersion: string; providerMerchantId?: string; requestKey: string; snapshot: ProductSnapshot }): Promise<PaymentIntent> {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", ["payment-request:" + input.merchantId + input.provider + input.requestKey]);
    const existing = await c.query<PaymentIntent>("SELECT * FROM payment_intents_v2 WHERE merchant_id=$1 AND provider=$2 AND mode=$3 AND request_key=$4", [input.merchantId,input.provider,input.mode,input.requestKey]);
    if (existing.rows[0]) {
      const old=existing.rows[0].snapshot, next=input.snapshot;
      if (old.type!==next.type || old.productId!==next.productId || old.months!==next.months || old.invoiceId!==next.invoiceId || old.promoId!==next.promoId) throw new PaymentError(409,'IDEMPOTENCY_CONFLICT','Start a new checkout after changing products');
      await c.query("COMMIT"); return existing.rows[0];
    }
    if (input.snapshot.promoId) {
      const promo = (await c.query("SELECT max_uses,used_count,is_active,end_date FROM promotions WHERE id=$1 FOR UPDATE", [input.snapshot.promoId])).rows[0];
      const reserved = await c.query("SELECT COUNT(*)::int AS n FROM payment_intents_v2 WHERE snapshot->>'promoId'=$1 AND status <> 'fulfilled' AND expires_at>now()", [input.snapshot.promoId]);
      if (!promo?.is_active || new Date(promo.end_date) < new Date() || (promo.max_uses && (promo.used_count || 0) + reserved.rows[0].n >= promo.max_uses)) throw new PaymentError(409,"PROMOTION_UNAVAILABLE","Promotion unavailable");
    }
    const currency = input.provider === 'paypal' ? 'USD' : 'IDR';
    const row = await c.query<PaymentIntent>(`INSERT INTO payment_intents_v2(id,merchant_id,provider,mode,credential_version,provider_merchant_id,request_key,currency,amount_minor,amount_idr,snapshot,expires_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,now()+interval '30 minutes') RETURNING *`,[paymentId(),input.merchantId,input.provider,input.mode,input.credentialVersion,input.providerMerchantId || null,input.requestKey,currency,currency==='USD'?input.snapshot.usdMinor:input.snapshot.amountIdr,input.snapshot.amountIdr,JSON.stringify(input.snapshot)]);
    await c.query("COMMIT"); return row.rows[0];
  } catch(error) { await c.query("ROLLBACK"); throw error; } finally { c.release(); }
}
export async function bindOrder(pool: Pool, intentId: string, orderId: string) {
  const result = await pool.query("UPDATE payment_intents_v2 SET provider_order_id=$2,status=CASE WHEN status='created' THEN 'awaiting_payment' ELSE status END,updated_at=now() WHERE id=$1 AND (provider_order_id IS NULL OR provider_order_id=$2) RETURNING id",[intentId,orderId]);
  if (result.rowCount !== 1) throw new PaymentError(409,"ORDER_CONFLICT","Checkout already bound to another order");
}
export async function getIntent(pool: Pool, provider: Provider, mode: Mode, orderId: string, merchantId?: string) {
  const row = await pool.query<PaymentIntent>("SELECT * FROM payment_intents_v2 WHERE provider=$1 AND mode=$2 AND provider_order_id=$3" + (merchantId ? " AND merchant_id=$4" : ""),merchantId?[provider,mode,orderId,merchantId]:[provider,mode,orderId]);
  if (!row.rows[0]) throw new PaymentError(404,"ORDER_NOT_FOUND","Checkout not found");
  return row.rows[0];
}
export async function recordEvent(c: PoolClient, provider: string, mode: string, eventId: string, intentId: string, payload: unknown) {
  if (!eventId || eventId.length > 255) throw new PaymentError(400,"INVALID_EVENT","Invalid payment event");
  const digest=createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  const written=await c.query("INSERT INTO payment_provider_events_v2(provider,mode,event_id,intent_id,payload_hash) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING event_id",[provider,mode,eventId,intentId,digest]);
  if (!written.rowCount) {
    const previous=(await c.query("SELECT intent_id FROM payment_provider_events_v2 WHERE provider=$1 AND mode=$2 AND event_id=$3",[provider,mode,eventId])).rows[0];
    if (previous.intent_id!==intentId) throw new PaymentError(409,'EVENT_CONFLICT','Payment event belongs to another checkout');
  }
}
export async function fulfilPayment(pool: Pool, intentId: string, paid: { captureId: string; eventId: string; amountMinor: number; currency: string; provider: Provider; mode: Mode; payload?: unknown; paidAt?: Date }) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const intent = (await c.query<PaymentIntent>("SELECT * FROM payment_intents_v2 WHERE id=$1 FOR UPDATE",[intentId])).rows[0];
    if (!intent || intent.provider!==paid.provider || intent.mode!==paid.mode || intent.amount_minor!==paid.amountMinor || intent.currency!==paid.currency || !paid.captureId) throw new PaymentError(409,'PAYMENT_MISMATCH','Payment does not match checkout');
    await recordEvent(c,paid.provider,paid.mode,paid.eventId,intentId,paid.payload || {captureId:paid.captureId});
    if (intent.status==='fulfilled') {
      const prior=(await c.query('SELECT capture_id FROM payment_captures_v2 WHERE intent_id=$1',[intentId])).rows[0];
      if (prior?.capture_id!==paid.captureId) throw new PaymentError(409,'CAPTURE_CONFLICT','Checkout has another payment');
      await c.query('COMMIT'); return intent.result!;
    }
    const merchant = (await c.query("SELECT *, current_period_end AT TIME ZONE 'UTC' AS current_period_end FROM merchants WHERE id=$1 FOR UPDATE",[intent.merchant_id])).rows[0];
    if (!merchant) throw new PaymentError(409,'MERCHANT_NOT_FOUND','Account unavailable');
    const snap = intent.snapshot;
    validateMerchantPaymentTerms(merchant,snap);
    if (snap.recurringSubscriptionId && (merchant.subscription_plan_id!==snap.productId || merchant.billing_interval!=='monthly')) throw new PaymentError(409,'RECONCILIATION_REQUIRED','Renewal payment needs reconciliation after the plan changed');
    if (snap.creditedFrom && (merchant.subscription_plan_id!==snap.creditedFrom.planId || new Date(merchant.current_period_end).toISOString()!==snap.creditedFrom.periodEnd)) throw new PaymentError(409,'RECONCILIATION_REQUIRED','Payment received; the changed plan needs reconciliation');
    const transactionId = 'ptx_' + randomBytes(12).toString('hex');
    await c.query("INSERT INTO payment_captures_v2(provider,mode,capture_id,intent_id,transaction_id,amount_minor,currency) VALUES($1,$2,$3,$4,$5,$6,$7)",[paid.provider,paid.mode,paid.captureId,intentId,transactionId,paid.amountMinor,paid.currency]);
    // Sandbox captures are isolated even when an operator points a sandbox configuration
    // at the production database: no live entitlement, journal revenue or email.
    if (paid.mode==='sandbox') {
      const result={status:'COMPLETED',sandbox:true,activated:false,subscriptionActivated:false,transactionId,productType:snap.type,productId:snap.productId};
      await c.query("UPDATE payment_intents_v2 SET status='fulfilled',result=$2,updated_at=now() WHERE id=$1",[intentId,JSON.stringify(result)]);
      await c.query('COMMIT'); return result;
    }
    const now = new Date();
    let expiresAt: Date | null = null;
    if (snap.type === 'subscription') {
      if (snap.invoiceId) {
        const invoice = await c.query("SELECT status,merchant_id FROM custom_plan_invoices WHERE id=$1 FOR UPDATE",[snap.invoiceId]);
        if (invoice.rows[0]?.status!=='pending' || invoice.rows[0].merchant_id!==intent.merchant_id) throw new PaymentError(409,'INVOICE_CONFLICT','Invoice needs reconciliation');
      }
      const samePlan = merchant.subscription_plan_id===snap.productId;
      const start = snap.startsAt && new Date(snap.startsAt)>now ? new Date(snap.startsAt) : samePlan && merchant.current_period_end && new Date(merchant.current_period_end)>now ? new Date(merchant.current_period_end) : now;
      expiresAt = addBillingMonths(start,snap.months,snap.billingAnchorDay);
      if (snap.startsAt && new Date(snap.startsAt)>now) {
        await c.query("UPDATE merchants SET scheduled_plan_id=$2,scheduled_billing_interval=$3,scheduled_plan_activates_at=$4,scheduled_plan_transaction_id=$5 WHERE id=$1",[intent.merchant_id,snap.productId,snap.months===12?'annual':'monthly',start.toISOString(),transactionId]);
      } else {
        await c.query(`UPDATE merchants SET subscription_plan_id=$2,subscription_status='active',billing_interval=$3,current_period_end=$4,payment_provider=$5,pending_transaction_id=NULL,scheduled_plan_id=NULL,scheduled_billing_interval=NULL,scheduled_plan_activates_at=NULL,scheduled_plan_transaction_id=NULL,expiry_reminder_7d_sent_at=NULL,expiry_reminder_3d_sent_at=NULL,first_subscribed_at=COALESCE(first_subscribed_at,timezone('UTC',now())) WHERE id=$1`,[intent.merchant_id,snap.productId,snap.months===12?'annual':'monthly',expiresAt.toISOString(),paid.provider]);
      }
      if (snap.invoiceId && snap.invoice) {
        await c.query("UPDATE merchants SET custom_conversations_limit=$2,custom_agents_limit=$3,custom_supervisors_limit=$4,custom_sources_limit=$5,custom_suggested_questions_limit=$6 WHERE id=$1",[intent.merchant_id,snap.invoice.conversationsLimit,snap.invoice.agentsLimit,snap.invoice.supervisorsLimit,snap.invoice.sourcesLimit,snap.invoice.suggestedQuestionsLimit]);
        await c.query("UPDATE custom_plan_invoices SET status='paid',payment_method=$2,transaction_id=$3,paid_at=now(),updated_at=now() WHERE id=$1",[snap.invoiceId,paid.provider,transactionId]);
      }
    } else if (snap.type === 'booster') {
      const column = quotaColumns[snap.quotaField || ''];
      if (!column || !Number.isSafeInteger(snap.quotaAmount) || snap.quotaAmount!<=0) throw new PaymentError(409,'INVALID_ENTITLEMENT','Booster needs reconciliation');
      await c.query(`UPDATE merchants SET ${column}=COALESCE(${column},0)+$2 WHERE id=$1`,[intent.merchant_id,snap.quotaAmount]);
    } else {
      const existing = await c.query("SELECT id,expires_at AT TIME ZONE 'UTC' AS expires_at FROM merchant_addons WHERE merchant_id=$1 AND addon_type=$2 FOR UPDATE",[intent.merchant_id,snap.productId]);
      if (existing.rows.length>1) throw new PaymentError(409,'ADDON_CONFLICT','Add-on needs reconciliation');
      expiresAt=addBillingMonths(existing.rows[0]?.expires_at && new Date(existing.rows[0].expires_at)>now?new Date(existing.rows[0].expires_at):now,1);
      if (existing.rows[0]) await c.query("UPDATE merchant_addons SET is_active=true,trial_ends_at=NULL,expires_at=$2,payment_reference=$3 WHERE id=$1",[existing.rows[0].id,expiresAt.toISOString(),transactionId]);
      else await c.query("INSERT INTO merchant_addons(id,merchant_id,addon_type,is_active,calendar_token,expires_at,payment_reference) VALUES($1,$2,$3,true,$4,$5,$6)",['ma_'+randomBytes(12).toString('hex'),intent.merchant_id,snap.productId,snap.productId==='appointment_scheduling'?randomBytes(16).toString('hex'):null,expiresAt.toISOString(),transactionId]);
    }
    const invoiceNumber='CV-'+transactionId.slice(4).toUpperCase();
    await c.query(`INSERT INTO payment_transactions(id,merchant_id,gateway_name,external_id,amount,currency,status,payment_method,plan_id,plan_name,subscription_months,merchant_email,merchant_company_name,gateway_response,paid_at,expires_at,invoice_number)
      VALUES($1,$2,$3,$4,$5,'IDR','completed',$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,[transactionId,intent.merchant_id,paid.provider==='paypal'?'PayPal':'E2Pay',paid.captureId,intent.amount_idr,paid.provider,snap.type==='subscription'?snap.productId:null,snap.name,snap.months,merchant.email,merchant.company_name,JSON.stringify({intentId,providerOrderId:intent.provider_order_id,captureId:paid.captureId,originalCurrency:intent.currency,originalAmountMinor:intent.amount_minor,type:snap.type,productId:snap.productId}),(paid.paidAt || now).toISOString(),expiresAt?.toISOString() || null,invoiceNumber]);
    const receipt={to:merchant.email,name:merchant.company_name || 'Customer',invoiceNumber,product:snap.name,amountIdr:intent.amount_idr,originalCurrency:intent.currency,originalAmountMinor:intent.amount_minor,provider:paid.provider,paidAt:(paid.paidAt || now).toISOString()};
    await c.query("INSERT INTO payment_receipt_outbox_v2(id,transaction_id,payload) VALUES($1,$2,$3)",['pr_'+randomBytes(12).toString('hex'),transactionId,JSON.stringify(receipt)]);
    if (snap.promoId) {
      await c.query("UPDATE promotions SET used_count=COALESCE(used_count,0)+1 WHERE id=$1",[snap.promoId]);
      const original=snap.pricingCurrency==='IDR' && snap.originalIdr ? snap.originalIdr : Math.round((snap.originalMinor || snap.usdMinor)*snap.exchangeRate/100);
      await c.query('INSERT INTO promotion_usage(id,promotion_id,merchant_id,plan_id,original_price,discounted_price,discount_amount,billing_cycle) VALUES($1,$2,$3,$4,$5,$6,$7,$8)', ['pu_'+randomBytes(12).toString('hex'),snap.promoId,intent.merchant_id,snap.productId,original,intent.amount_idr,Math.max(0,original-intent.amount_idr),snap.months===12?'annual':'monthly']);
    }
    const scheduled=!!snap.startsAt && new Date(snap.startsAt)>now;
    const result={status:'COMPLETED',activated:!scheduled,subscriptionActivated:snap.type==='subscription'&&!scheduled,scheduled,planName:snap.name,planId:snap.productId,productType:snap.type,productId:snap.productId,transactionId,periodEnd:expiresAt?.toISOString()};
    await c.query("UPDATE payment_intents_v2 SET status='fulfilled',result=$2,updated_at=now() WHERE id=$1",[intentId,JSON.stringify(result)]);
    await c.query('COMMIT'); return result;
  } catch(error) { await c.query('ROLLBACK'); throw error; } finally { c.release(); }
}
