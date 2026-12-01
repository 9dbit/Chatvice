import type { Express, Request, Response, RequestHandler } from 'express';
import { pool } from '../db';
import { storage } from '../storage';
import { paymentConfig, requirePaymentConfig, assertSameOrigin, e2payBase } from './config';
import { PaymentError, moneyText, e2payVcode, validateE2payCallback, verifyPaidIdentity } from './protocol';
import { quoteProduct } from './quote';
import { schemaReady, createIntent, bindOrder, getIntent, fulfilPayment, validateMerchantPaymentTerms } from './store';
import { createPayPalOrder, captureOrRecoverPayPal, verifyPayPalWebhook, paypalAccessToken } from './paypal';
import { registerRecurringRoutes, handleSubscriptionEvent } from './subscriptions';
import { deliverPaymentReceipt } from './receipts';

export const paymentHandler=(handler:(req:Request,res:Response)=>Promise<unknown>):RequestHandler => async (req,res) => {
  try { await handler(req,res); }
  catch(error) {
    if (error instanceof PaymentError) return void res.status(error.status).json({error:error.message,code:error.code,...(error.status===202?{status:'PENDING'}:{})});
    console.error('[Payments] Request failed',error instanceof Error?error.name:'UnknownError');
    res.status(503).json({error:'Payment processing is temporarily unavailable. Your existing checkout can be retried.',code:'PAYMENT_PROCESSING_UNAVAILABLE'});
  }
};
export async function requirePaymentSchema() {
  if (!await schemaReady(pool)) throw new PaymentError(503,'PAYMENT_MIGRATION_REQUIRED','Payments are being prepared. Please try again later.');
}
export function paymentRequestKey(req: Request) {
  const key=req.get('Idempotency-Key');
  if (!key || !/^[A-Za-z0-9_-]{16,80}$/.test(key)) throw new PaymentError(400,'REQUEST_KEY_REQUIRED','Start a fresh checkout');
  return key;
}
export async function paymentAvailability(admin=false) {
  const schema=await schemaReady(pool);
  const publicConfig=(provider:'paypal'|'e2pay')=>{
    const c=paymentConfig(provider);
    return {provider,mode:c.mode,enabled:c.enabled,configured:c.configured,ready:c.ready&&schema,...(admin?{missing:c.missing,credentialVersion:c.credentialVersion}:{})};
  };
  const receiptsEnabled=process.env.PAYMENT_RECEIPTS_ENABLED==='true';
  const queues=admin&&schema?{pendingReceipts:(await pool.query('SELECT COUNT(*)::int AS n FROM payment_receipt_outbox_v2 WHERE sent_at IS NULL')).rows[0].n,legacyPaymentsToReview:(await pool.query("SELECT COUNT(*)::int AS n FROM payment_transactions WHERE status='paid_review'")).rows[0].n}:{};
  return {schemaReady:schema,paypal:publicConfig('paypal'),e2pay:publicConfig('e2pay'),twelvepay:{ready:false,retired:true},annualPriceMode:process.env.PAYMENT_ANNUAL_PRICE_MODE || null,subscriptionsEnabled:process.env.PAYPAL_SUBSCRIPTIONS_ENABLED==='true',invoicePricingConfirmed:['major','minor'].includes(process.env.PAYMENT_CUSTOM_INVOICE_AMOUNT_UNIT || ''),...(admin?{receiptsEnabled,...queues}:{})};
}
export async function recoverPayment(intent: Awaited<ReturnType<typeof getIntent>>, captureAllowed: boolean, eventId?: string) {
  if (intent.status==='fulfilled') return intent.result;
  try {
    if (captureAllowed) {
      const merchant=(await pool.query('SELECT subscription_plan_id,billing_interval,paypal_subscription_id,scheduled_plan_transaction_id FROM merchants WHERE id=$1',[intent.merchant_id])).rows[0];
      if (!merchant) throw new PaymentError(409,'MERCHANT_NOT_FOUND','Account unavailable');
      validateMerchantPaymentTerms(merchant,intent.snapshot);
    }
    const paid=await captureOrRecoverPayPal(intent,captureAllowed);
    const result=await fulfilPayment(pool,intent.id,{...paid,eventId:eventId || 'capture:'+paid.captureId});
    // Optional display cache cleanup is outside the entitlement transaction.
    if (intent.mode==='live' && (intent.snapshot.type==='subscription' || intent.snapshot.type==='booster')) await storage.clearSessionLimitFallback(intent.merchant_id).catch(()=>{});
    return result;
  } catch(error) {
    if (!(error instanceof PaymentError) || !['PAYMENT_PENDING','PAYMENT_NOT_APPROVED','CHECKOUT_EXPIRED','CONFIGURATION_CHANGED'].includes(error.code)) {
      await pool.query("UPDATE payment_intents_v2 SET status='reconciliation_required',updated_at=now() WHERE id=$1 AND status<>'fulfilled'",[intent.id]);
    }
    throw error;
  }
}
export function registerPaymentRoutes(app:Express, auth:{requireMerchant:RequestHandler;requireAdmin:RequestHandler}) {
  const {requireMerchant,requireAdmin}=auth;
  app.get('/api/payments/availability',paymentHandler(async (_req,res)=>res.json(await paymentAvailability())));
  app.get('/api/payments/readiness',requireMerchant,paymentHandler(async (_req,res)=>res.json(await paymentAvailability())));
  app.get('/api/admin/payment/providers',requireAdmin,paymentHandler(async (_req,res)=>res.json(await paymentAvailability(true))));
  app.get('/api/admin/payment/paypal/config',requireAdmin,paymentHandler(async (_req,res)=>{
    const info=await paymentAvailability(true);
    res.json({...info.paypal,isConfigured:info.paypal.configured,schemaReady:info.schemaReady,hasClientId:!!process.env.PAYPAL_CLIENT_ID,hasClientSecret:!!process.env.PAYPAL_CLIENT_SECRET});
  }));
  app.post('/api/admin/payment/paypal/test',requireAdmin,paymentHandler(async (req,res)=>{
    const config=requirePaymentConfig('paypal',true);assertSameOrigin(req.get('origin'),config.origin);
    await paypalAccessToken(config.mode);
    res.json({success:true,mode:config.mode,message:`PayPal ${config.mode} credentials verified. No payment was created.`});
  }));
  app.post('/api/payments/quote',requireMerchant,paymentHandler(async (req,res)=>{
    const snapshot=await quoteProduct(req.session.merchantId!,req.body);
    res.json({...snapshot,usd:moneyText(snapshot.usdMinor,'USD'),idr:moneyText(snapshot.amountIdr,'IDR')});
  }));
  app.get('/api/paypal/setup',requireMerchant,paymentHandler(async (_req,res)=>{
    const config=requirePaymentConfig('paypal'); await requirePaymentSchema();
    res.json({clientId:process.env.PAYPAL_CLIENT_ID,mode:config.mode,currency:'USD',sdkUrl:'https://www.paypal.com/sdk/js'});
  }));
  app.post('/api/paypal/order',requireMerchant,paymentHandler(async (req,res)=>{
    const config=requirePaymentConfig('paypal');assertSameOrigin(req.get('origin'),config.origin);await requirePaymentSchema();
    const snapshot=await quoteProduct(req.session.merchantId!,{...req.body,provider:'paypal'});
    const intent=await createIntent(pool,{merchantId:req.session.merchantId!,provider:'paypal',mode:config.mode,credentialVersion:config.credentialVersion,requestKey:paymentRequestKey(req),snapshot});
    if (intent.provider_order_id) return res.json({id:intent.provider_order_id,intentId:intent.id,currency:intent.currency,amount:moneyText(intent.amount_minor,intent.currency)});
    const order=await createPayPalOrder(intent);
    if (typeof order.id!=='string' || !/^[A-Za-z0-9_-]{1,128}$/.test(order.id)) throw new PaymentError(502,'PROVIDER_RESPONSE_INVALID','PayPal returned an invalid order');
    await bindOrder(pool,intent.id,order.id);
    res.json({id:order.id,intentId:intent.id,currency:intent.currency,amount:moneyText(intent.amount_minor,intent.currency)});
  }));
  app.post('/api/paypal/order/:orderID/capture',requireMerchant,paymentHandler(async (req,res)=>{
    const config=requirePaymentConfig('paypal',true);assertSameOrigin(req.get('origin'),config.origin);await requirePaymentSchema();
    const intent=await getIntent(pool,'paypal',config.mode,req.params.orderID,req.session.merchantId!);
    res.json(await recoverPayment(intent,true));
  }));
  app.post('/api/paypal/order/:orderID/recover',requireMerchant,paymentHandler(async (req,res)=>{
    const config=requirePaymentConfig('paypal',true);assertSameOrigin(req.get('origin'),config.origin);await requirePaymentSchema();
    res.json(await recoverPayment(await getIntent(pool,'paypal',config.mode,req.params.orderID,req.session.merchantId!),false));
  }));
  app.post('/api/paypal/webhook',paymentHandler(async (req,res)=>{
    const config=requirePaymentConfig('paypal',true);await requirePaymentSchema();
    if (!req.body || typeof req.body.id!=='string' || !await verifyPayPalWebhook(req.headers,req.body,config.mode)) throw new PaymentError(401,'INVALID_SIGNATURE','Invalid payment signature');
    if (req.body.event_type==='PAYMENT.CAPTURE.COMPLETED') {
      const orderId=req.body.resource?.supplementary_data?.related_ids?.order_id;
      if (typeof orderId!=='string') throw new PaymentError(400,'ORDER_REQUIRED','Payment order is missing');
      const intent=await getIntent(pool,'paypal',config.mode,orderId);
      await recoverPayment(intent,false,req.body.id);
    } else await handleSubscriptionEvent(req.body,config);
    res.json({received:true});
  }));
  app.post('/api/e2pay/order',requireMerchant,paymentHandler(async (req,res)=>{
    const config=requirePaymentConfig('e2pay');assertSameOrigin(req.get('origin'),config.origin);await requirePaymentSchema();
    const snapshot=await quoteProduct(req.session.merchantId!,{...req.body,provider:'e2pay'});
    const merchant=await storage.getMerchant(req.session.merchantId!);
    if (!merchant?.email || merchant.email.length>128) throw new PaymentError(400,'BILLING_EMAIL_REQUIRED','Update your billing email first');
    const intent=await createIntent(pool,{merchantId:merchant.id,provider:'e2pay',mode:config.mode,credentialVersion:config.credentialVersion,providerMerchantId:process.env.E2PAY_MERCHANT_ID!,requestKey:paymentRequestKey(req),snapshot});
    if (intent.status==='fulfilled' || new Date(intent.expires_at)<new Date()) throw new PaymentError(409,'CHECKOUT_EXPIRED','Start a new checkout');
    await bindOrder(pool,intent.id,intent.id);
    const amount=moneyText(intent.amount_minor,'IDR');
    const channel=process.env.E2PAY_CHANNEL || '';
    if (channel && !/^[A-Za-z0-9_-]{1,64}$/.test(channel)) throw new PaymentError(503,'CHANNEL_UNCONFIRMED','Payment channel needs configuration');
    res.json({intentId:intent.id,mode:config.mode,action:`${e2payBase(config.mode)}/RMS/pay/${process.env.E2PAY_MERCHANT_ID}/${channel}`,method:'POST',fields:{amount,orderid:intent.id,bill_name:(merchant.companyName || merchant.email.split('@')[0]).slice(0,128),bill_email:merchant.email,bill_desc:snapshot.name,country:'ID',cur:'IDR',vcode:e2payVcode(amount,process.env.E2PAY_MERCHANT_ID!,intent.id,process.env.E2PAY_VERIFY_KEY!)}});
  }));
  app.post('/api/e2pay/webhook',paymentHandler(async (req,res)=>{
    const config=requirePaymentConfig('e2pay',true);await requirePaymentSchema();
    const fields=validateE2payCallback(req.body,process.env.E2PAY_SECRET_KEY!);
    if (req.body.nbcb!=='1') throw new PaymentError(400,'CALLBACK_CHANNEL_REQUIRED','Use the registered callback notification endpoint');
    const intent=await getIntent(pool,'e2pay',config.mode,fields.orderid);
    if (intent.credential_version!==config.credentialVersion) throw new PaymentError(409,'CONFIGURATION_CHANGED','Payment configuration needs review');
    verifyPaidIdentity({orderId:intent.provider_order_id!,merchantId:intent.provider_merchant_id!,currency:'IDR',amountMinor:intent.amount_minor},{orderId:fields.orderid,merchantId:fields.domain,currency:fields.currency,amount:fields.amount});
    if (fields.status==='00') await fulfilPayment(pool,intent.id,{provider:'e2pay',mode:config.mode,captureId:fields.tranID,eventId:fields.tranID+':00',amountMinor:intent.amount_minor,currency:'IDR',payload:{tranID:fields.tranID,orderid:fields.orderid,status:fields.status}});
    else if (fields.status==='11') await pool.query("UPDATE payment_intents_v2 SET status='failed',updated_at=now() WHERE id=$1 AND status IN ('created','awaiting_payment')",[intent.id]);
    res.type('text/plain').send('CBTOKEN:MPSTATOK');
  }));
  // Browser redirects are presentation only, never proof of payment.
  app.all('/api/e2pay/return',(_req,res)=>res.redirect(303,'/dashboard/billing?payment=processing'));
  app.get('/api/payments/intents/:id',requireMerchant,paymentHandler(async (req,res)=>{
    await requirePaymentSchema();
    const row=(await pool.query('SELECT id,provider,mode,status,currency,amount_minor,result FROM payment_intents_v2 WHERE id=$1 AND merchant_id=$2',[req.params.id,req.session.merchantId!])).rows[0];
    if (!row) throw new PaymentError(404,'ORDER_NOT_FOUND','Checkout not found');
    res.json(row);
  }));
  app.get('/api/payments/pending',requireMerchant,paymentHandler(async (req,res)=>{
    await requirePaymentSchema();
    const rows=await pool.query("SELECT id,provider,mode,provider_order_id,status,currency,amount_minor,snapshot->>'name' AS product_name FROM payment_intents_v2 WHERE merchant_id=$1 AND status IN ('awaiting_payment','reconciliation_required') AND provider_order_id IS NOT NULL AND request_key NOT LIKE 'sub_%' AND created_at>now()-interval '30 days' ORDER BY created_at DESC LIMIT 10",[req.session.merchantId!]);
    res.json(rows.rows);
  }));
  registerRecurringRoutes(app,requireMerchant);
  // This dedicated opt-in is independent of the older application schedulers.
  // PostgreSQL leases make multiple enabled replicas safe.
  if (process.env.PAYMENT_RECEIPTS_ENABLED==='true') {
    let running=false;
    const timer=setInterval(async ()=>{
      if (running) return;running=true;
      try { if (await schemaReady(pool)) await deliverPaymentReceipt(pool); }
      catch { console.error('[Payments] Receipt queue temporarily unavailable'); }
      finally {running=false;}
    },30000);timer.unref();
  }
}
