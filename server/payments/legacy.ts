import crypto from 'node:crypto';
import { pool } from '../db';
import { storage } from '../storage';
import type { CoinOrder, PaymentTransaction, BoosterEntitlementSnapshot } from '@shared/schema';
import type { PaymentStatusResponse } from '../twelvePayClient';
import { PaymentError, quotaColumns } from './protocol';

export async function legacyGatewayForOrder(externalOrderId: string) {
  if (!externalOrderId || externalOrderId.length>128) throw new PaymentError(400,'INVALID_ORDER','Invalid legacy order');
  const bound=(await pool.query('SELECT gateway_id FROM payment_legacy_gateway_bindings WHERE external_order_id=$1',[externalOrderId])).rows[0];
  const historical=(await pool.query('SELECT gateway_id,gateway_name FROM payment_transactions WHERE external_id=$1 ORDER BY created_at ASC LIMIT 1',[externalOrderId])).rows[0];
  // Explicit migration mapping is necessary for older coin orders that did
  // not persist gateway IDs. Never fall back to the current default gateway.
  const gatewayId=bound?.gateway_id || historical?.gateway_id || process.env.LEGACY_TWELVEPAY_GATEWAY_ID;
  if (!gatewayId) throw new PaymentError(503,'LEGACY_GATEWAY_UNBOUND','Legacy order gateway needs reconciliation');
  const gateway=await storage.getPaymentGateway(gatewayId);
  const config=gateway?.config as Record<string,unknown> | undefined;
  const base=String(config?.apiBaseUrl || config?.baseUrl || 'https://api.12pay.id');
  const host=new URL(base).hostname;
  if (!gateway || !['api.12pay.id','sandbox.12pay.id'].includes(host) || new URL(base).protocol!=='https:') throw new PaymentError(503,'LEGACY_GATEWAY_INVALID','Legacy order gateway needs reconciliation');
  return gateway;
}
export async function verifyLegacySignature(rawPayload:string|Buffer,timestamp:string,signature:string,path:string,externalOrderId:string) {
  if (!/^[a-f0-9]{64}$/i.test(signature) || !timestamp || !Number.isFinite(Date.parse(timestamp))) return false;
  const gateway=await legacyGatewayForOrder(externalOrderId);
  const {extractCredentials}=await import('../twelvePayClient');
  const {clientKey,clientSecret}=extractCredentials(gateway);
  const digest=crypto.createHash('sha256').update(rawPayload).digest('base64');
  const expected=crypto.createHmac('sha256',clientSecret).update(`Client-Key:${clientKey}\nRequest-Timestamp:${timestamp}\nRequest-Target:${path}\nDigest:${digest}`).digest();
  if (!crypto.timingSafeEqual(expected,Buffer.from(signature,'hex'))) return false;
  await pool.query('INSERT INTO payment_legacy_gateway_bindings(external_order_id,gateway_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[externalOrderId,gateway.id]);
  return true;
}
export async function applyLegacyCoinTransition(orderId:string,incoming:string,reference?:string,paymentType?:string) {
  if (incoming==='PAID') {
    return pool.query("UPDATE coin_orders SET status='PAID_BUT_NOT_CREDITED',paid_at=COALESCE(paid_at,now()),gateway_ref=COALESCE(gateway_ref,$2),payment_type=COALESCE(payment_type,$3),error_message='Payment received; coin delivery requires confirmation',updated_at=now() WHERE id=$1 AND status IN ('PENDING','FAILED','EXPIRED','PAID') RETURNING id",[orderId,reference || null,paymentType || null]);
  }
  if (incoming==='FAILED' || incoming==='EXPIRED') return pool.query("UPDATE coin_orders SET status=$2,error_message=$3,updated_at=now() WHERE id=$1 AND status='PENDING' RETURNING id",[orderId,incoming,'Payment '+incoming.toLowerCase()]);
  return {rowCount:0,rows:[]};
}
export async function reconcileLegacyNotification(transactionId:string,status:string,amount:number,externalOrderId:string) {
  if (status==='PAID') {
    // Historical products did not persist sufficiently reliable entitlement
    // snapshots. Preserve verified funds for review; do not claim fulfilment.
    await recordLegacyPaidReview(transactionId,amount,externalOrderId,['pending','failed','expired','cancelled','paid','paid_review']);
    return;
  }
  if (['FAILED','CANCELLED','EXPIRED'].includes(status)) await pool.query("UPDATE payment_transactions SET status=$2,updated_at=timezone('UTC',now()) WHERE id=$1 AND status='pending'",[transactionId,status==='EXPIRED'?'expired':'failed']);
}

async function recordLegacyPaidReview(transactionId: string, amount: number, externalOrderId: string, fromStatuses: string[]) {
  return pool.query("UPDATE payment_transactions SET status='paid_review',paid_at=COALESCE(paid_at,timezone('UTC',now())),updated_at=timezone('UTC',now()),gateway_response=COALESCE(gateway_response,'{}'::jsonb)||$2::jsonb WHERE id=$1 AND status=ANY($3::text[])",[transactionId,JSON.stringify({legacyReconciliation:{reason:'Verified legacy payment; entitlement requires reconciliation',status:'PAID',amount,externalOrderId}}),fromStatuses]);
}

// A concurrent expiry can win before the pending-only booster claim. Preserve
// its later verified payment without relabeling a successfully credited booster.
export async function reconcileUnclaimedLegacyBooster(transactionId: string, amount: number, externalOrderId: string) {
  return recordLegacyPaidReview(transactionId,amount,externalOrderId,['failed','expired','cancelled']);
}

function matchesLegacyPayment(result: PaymentStatusResponse, reference: string, orderId: string, amount: number) {
  return result.success && result.data?.transactionId === reference && result.data.orderId === orderId && result.data.amount === amount;
}

// Polling and callbacks share the same conditional state transitions. A status
// response proves payment only after its stored reference and amount match; it
// never proves that an external coin balance has been credited.
export async function pollLegacyCoinOrder(order: CoinOrder): Promise<CoinOrder> {
  if (order.status === 'PENDING' && order.gatewayRef) {
    const { checkPaymentStatus } = await import('../twelvePayClient');
    const result = await checkPaymentStatus(order.gatewayRef, order.orderId);
    if (matchesLegacyPayment(result, order.gatewayRef, order.orderId, order.amount)) {
      const data = result.data!;
      const status = data.status === 'SETTLED' ? 'PAID' : data.status === 'CANCELLED' ? 'FAILED' : data.status;
      await applyLegacyCoinTransition(order.id, status, data.transactionId, data.paymentMethod);
    }
  }
  // A webhook may have completed while the provider request was in flight.
  return await storage.getCoinOrderByOrderId(order.orderId) || order;
}

async function ownedLegacyTransaction(externalOrderId: string, merchantId: string): Promise<PaymentTransaction> {
  const transaction = await storage.getPaymentTransactionByExternalId(externalOrderId);
  if (!transaction || transaction.merchantId !== merchantId) throw new PaymentError(404, 'PAYMENT_NOT_FOUND', 'Transaction not found');
  return transaction;
}

export async function pollLegacyMerchantPayment(externalOrderId: string, merchantId: string) {
  let transaction = await ownedLegacyTransaction(externalOrderId, merchantId);
  // Completed, refunded and review records are already authoritative locally.
  // USD and other providers must never be interpreted as a legacy IDR payment.
  if ((transaction.currency && transaction.currency !== 'IDR') || !['pending', 'failed', 'expired', 'cancelled'].includes(transaction.status || 'pending')) {
    return { transaction, verified: false };
  }
  const { checkPaymentStatus } = await import('../twelvePayClient');
  const result = await checkPaymentStatus(externalOrderId, externalOrderId);
  const verified = !!matchesLegacyPayment(result, externalOrderId, externalOrderId, transaction.amount);
  if (verified) {
    const status = result.data!.status === 'SETTLED' ? 'PAID' : result.data!.status;
    const saved = (transaction.gatewayResponse || {}) as { type?: string; snapshot?: BoosterEntitlementSnapshot };
    const snapshot = saved.snapshot;
    if (status === 'PAID' && saved.type === 'booster' && snapshot && Object.prototype.hasOwnProperty.call(quotaColumns, snapshot.quotaField) && Number.isSafeInteger(snapshot.quotaAmount) && snapshot.quotaAmount > 0 && transaction.status === 'pending') {
      // Preserve the existing callback's atomic booster claim. Marking a valid
      // booster paid_review first would prevent its later callback from claiming it.
      const outcome = await storage.fulfillBoosterPaymentAtomic({ paymentTransactionId: transaction.id, merchantId, entitlement: snapshot, paidAt: new Date() });
      if (outcome === 'already_processed') await reconcileUnclaimedLegacyBooster(transaction.id, transaction.amount, externalOrderId);
    } else {
      await reconcileLegacyNotification(transaction.id, status, transaction.amount, externalOrderId);
    }
  }
  transaction = await ownedLegacyTransaction(externalOrderId, merchantId);
  return { transaction, verified, error: verified ? undefined : result.error || 'Payment does not match the stored legacy order' };
}

export async function expireLegacyMerchantPayment(externalOrderId: string, merchantId: string) {
  const transaction = await ownedLegacyTransaction(externalOrderId, merchantId);
  await reconcileLegacyNotification(transaction.id, 'EXPIRED', transaction.amount, externalOrderId);
  return ownedLegacyTransaction(externalOrderId, merchantId);
}

// Clear only the pointer this request inspected, and only if it is still closed
// or missing. Never clear a newer checkout or a payment awaiting reconciliation.
export async function clearClosedLegacyPendingPayment(merchantId: string, externalOrderId: string) {
  await pool.query("UPDATE merchants SET pending_transaction_id=NULL WHERE id=$1 AND pending_transaction_id=$2 AND NOT EXISTS (SELECT 1 FROM payment_transactions WHERE merchant_id=$1 AND external_id=$2 AND COALESCE(status,'pending') IN ('pending','paid_review'))", [merchantId, externalOrderId]);
}
