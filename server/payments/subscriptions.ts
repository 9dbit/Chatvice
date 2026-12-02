import type { Express, RequestHandler } from 'express';
import { pool } from '../db';
import { storage } from '../storage';
import { requirePaymentConfig, assertSameOrigin } from './config';
import { PaymentError, moneyMinor, moneyText } from './protocol';
import { quoteProduct, type ProductSnapshot } from './quote';
import { createIntent, bindOrder, fulfilPayment, type PaymentIntent } from './store';
import { paypalRequest } from './paypal';
import { paymentHandler, requirePaymentSchema, paymentRequestKey } from './routes';

function approvalUrl(remote:Record<string,any>,mode:'live'|'sandbox'):string|null {
  const href=remote.links?.find((link:any)=>link.rel==='approve')?.href;
  try { const url=new URL(href);return url.protocol==='https:' && !url.username && !url.password && !url.port && url.hostname===(mode==='live'?'www.paypal.com':'www.sandbox.paypal.com')?url.href:null; } catch { return null; }
}

export async function ownedSubscription(merchantId:string, mode:'sandbox'|'live', activeOnly=false) {
  const row=(await pool.query(`SELECT * FROM payment_subscriptions_v2 WHERE provider='paypal' AND mode=$1 AND merchant_id=$2 ${activeOnly?"AND status IN ('pending','active','suspended','approval_pending','approved')":''} ORDER BY created_at DESC LIMIT 1`,[mode,merchantId])).rows[0];
  if (row) return row;
  if (mode==='live') {
    const legacy=(await pool.query('SELECT paypal_subscription_id FROM merchants WHERE id=$1',[merchantId])).rows[0]?.paypal_subscription_id;
    if (typeof legacy==='string' && /^[A-Za-z0-9_-]{1,128}$/.test(legacy)) {
      const owners=await pool.query("SELECT id FROM merchants WHERE paypal_subscription_id=$1 UNION SELECT merchant_id AS id FROM payment_subscriptions_v2 WHERE provider='paypal' AND mode='live' AND provider_subscription_id=$1",[legacy]);
      if (owners.rows.length!==1 || owners.rows[0].id!==merchantId) throw new PaymentError(409,'SUBSCRIPTION_OWNER_AMBIGUOUS','This automatic renewal needs ownership review');
      return {provider_subscription_id:legacy,merchant_id:merchantId,legacy:true};
    }
  }
  throw new PaymentError(404,'SUBSCRIPTION_NOT_FOUND','Automatic renewal not found');
}
export function registerRecurringRoutes(app:Express,requireMerchant:RequestHandler) {
  app.post('/api/paypal/subscription',requireMerchant,paymentHandler(async(req,res)=>{
    const config=requirePaymentConfig('paypal');assertSameOrigin(req.get('origin'),config.origin);await requirePaymentSchema();
    if (process.env.PAYPAL_SUBSCRIPTIONS_ENABLED!=='true') throw new PaymentError(503,'RECURRING_NOT_READY','Automatic renewal is being prepared. You can use one-time checkout.');
    const merchant=await storage.getMerchant(req.session.merchantId!);
    if (!merchant || merchant.subscriptionStatus!=='active' || merchant.billingInterval!=='monthly' || merchant.subscriptionPlanId==='free') throw new PaymentError(409,'SUBSCRIPTION_NOT_ELIGIBLE','Automatic renewal requires an active monthly paid plan');
    if (merchant.paypalSubscriptionId) throw new PaymentError(409,'SUBSCRIPTION_EXISTS','Cancel your existing automatic renewal before creating another');
    let snapshot=await quoteProduct(merchant.id,{productType:'subscription',productId:merchant.subscriptionPlanId,billingInterval:'monthly',provider:'paypal'});
    const periodEnd=merchant.currentPeriodEnd?new Date(merchant.currentPeriodEnd):null;
    snapshot.billingAnchorDay=periodEnd && periodEnd>new Date()?periodEnd.getUTCDate():new Date().getUTCDate();
    let intent=await createIntent(pool,{merchantId:merchant.id,provider:'paypal',mode:config.mode,credentialVersion:config.credentialVersion,requestKey:'sub_'+paymentRequestKey(req),snapshot});
    await pool.query('INSERT INTO payment_subscription_reservations_v2(merchant_id,mode,intent_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',[merchant.id,config.mode,intent.id]);
    const reservation=(await pool.query('SELECT intent_id FROM payment_subscription_reservations_v2 WHERE merchant_id=$1 AND mode=$2',[merchant.id,config.mode])).rows[0];
    if (reservation?.intent_id!==intent.id) {
      const reserved=(await pool.query<PaymentIntent>("SELECT * FROM payment_intents_v2 WHERE id=$1 AND merchant_id=$2 AND provider='paypal' AND mode=$3",[reservation?.intent_id,merchant.id,config.mode])).rows[0];
      if (!reserved) throw new PaymentError(409,'SUBSCRIPTION_RECONCILIATION_REQUIRED','This renewal setup needs review');
      intent=reserved;
    }
    if (intent.credential_version!==config.credentialVersion || intent.snapshot.productId!==snapshot.productId || intent.snapshot.months!==1) throw new PaymentError(409,'SUBSCRIPTION_RECONCILIATION_REQUIRED','Review the previous renewal setup before changing its plan or configuration');
    snapshot=intent.snapshot;
    const existing=(await pool.query("SELECT provider_subscription_id FROM payment_subscriptions_v2 WHERE provider='paypal' AND mode=$1 AND merchant_id=$2 AND status IN ('pending','active','suspended') LIMIT 1",[config.mode,merchant.id])).rows[0];
    if (existing && existing.provider_subscription_id!==intent.provider_order_id) throw new PaymentError(409,'SUBSCRIPTION_EXISTS','Resume or cancel the existing automatic renewal setup first');
    if (!intent.provider_order_id) {
      if (new Date(intent.expires_at)<new Date()) throw new PaymentError(409,'SUBSCRIPTION_RECONCILIATION_REQUIRED','The previous renewal setup timed out. Contact support to verify it before trying again.');
      const product=await paypalRequest(config.mode,'/v1/catalogs/products','POST',{name:('Chatvice '+snapshot.name).slice(0,127),type:'SERVICE',category:'SOFTWARE'},`product:${config.mode}:${snapshot.productId}`);
      const plan=await paypalRequest(config.mode,'/v1/billing/plans','POST',{product_id:product.id,name:('Chatvice '+snapshot.name+' monthly').slice(0,127),status:'ACTIVE',billing_cycles:[{frequency:{interval_unit:'MONTH',interval_count:1},tenure_type:'REGULAR',sequence:1,total_cycles:0,pricing_scheme:{fixed_price:{value:moneyText(intent.amount_minor,'USD'),currency_code:'USD'}}}],payment_preferences:{auto_bill_outstanding:false,payment_failure_threshold:2}},`plan:${config.mode}:${snapshot.productId}:${intent.amount_minor}`);
      const subscription=await paypalRequest(config.mode,'/v1/billing/subscriptions','POST',{plan_id:plan.id,custom_id:intent.id,...(periodEnd && periodEnd.getTime()>Date.now()+60000?{start_time:periodEnd.toISOString()}:{}),subscriber:{email_address:merchant.email},application_context:{brand_name:'Chatvice',shipping_preference:'NO_SHIPPING',user_action:'SUBSCRIBE_NOW',return_url:config.origin+'/dashboard/billing',cancel_url:config.origin+'/dashboard/billing'}},'subscription:'+intent.id);
      if (typeof subscription.id!=='string' || !/^[A-Za-z0-9_-]{1,128}$/.test(subscription.id)) throw new PaymentError(502,'PROVIDER_RESPONSE_INVALID','PayPal returned an invalid subscription');
      await pool.query("INSERT INTO payment_subscriptions_v2(provider,mode,provider_subscription_id,merchant_id,provider_plan_id,currency,amount_minor,snapshot,status) VALUES('paypal',$1,$2,$3,$4,'USD',$5,$6,'pending') ON CONFLICT DO NOTHING",[config.mode,subscription.id,merchant.id,plan.id,intent.amount_minor,JSON.stringify({...snapshot,credentialVersion:config.credentialVersion})]);
      await bindOrder(pool,intent.id,subscription.id);intent.provider_order_id=subscription.id;
    }
    const remote=await paypalRequest(config.mode,'/v1/billing/subscriptions/'+intent.provider_order_id);
    if (remote.id!==intent.provider_order_id) throw new PaymentError(409,'SUBSCRIPTION_MISMATCH','Subscription does not match this account');
    const approveUrl=approvalUrl(remote,config.mode);
    if (!approveUrl) throw new PaymentError(409,'SUBSCRIPTION_PENDING','This renewal is already approved or needs review. Check billing before creating another.');
    res.json({approveUrl,subscriptionId:intent.provider_order_id});
  }));
  app.get('/api/paypal/subscription/status',requireMerchant,paymentHandler(async(req,res)=>{
    const config=requirePaymentConfig('paypal',true);await requirePaymentSchema();
    const subscription=await ownedSubscription(req.session.merchantId!,config.mode);
    const remote=await paypalRequest(config.mode,'/v1/billing/subscriptions/'+subscription.provider_subscription_id);
    if (remote.id!==subscription.provider_subscription_id) throw new PaymentError(409,'SUBSCRIPTION_MISMATCH','Subscription does not match this account');
    res.json({status:remote.status,id:remote.id,subscriptionId:remote.id,legacy:!!subscription.legacy,approveUrl:remote.status==='APPROVAL_PENDING'?approvalUrl(remote,config.mode):null,nextBillingTime:remote.billing_info?.next_billing_time || null,lastPaymentAmount:remote.billing_info?.last_payment?.amount?.value || null,lastPaymentStatus:remote.billing_info?.failed_payments_count?'failed':remote.billing_info?.last_payment?'succeeded':'pending'});
  }));
  app.post('/api/paypal/subscription/cancel',requireMerchant,paymentHandler(async(req,res)=>{
    const config=requirePaymentConfig('paypal',true);assertSameOrigin(req.get('origin'),config.origin);await requirePaymentSchema();
    const subscription=await ownedSubscription(req.session.merchantId!,config.mode,true);
    const remote=await paypalRequest(config.mode,'/v1/billing/subscriptions/'+subscription.provider_subscription_id);
    if (remote.id!==subscription.provider_subscription_id) throw new PaymentError(409,'SUBSCRIPTION_MISMATCH','Subscription does not match this account');
    // PayPal cannot cancel an agreement that the buyer has not approved.
    // Keep its reservation: its existing approval link may still be usable.
    if (remote.status==='APPROVAL_PENDING') throw new PaymentError(409,'SUBSCRIPTION_APPROVAL_PENDING','Automatic renewal is not active. No automatic charges can start until you approve in PayPal.');
    if (!['CANCELLED','EXPIRED'].includes(remote.status)) await paypalRequest(config.mode,'/v1/billing/subscriptions/'+subscription.provider_subscription_id+'/cancel','POST',{reason:'Merchant requested cancellation'},'cancel:'+subscription.provider_subscription_id);
    await pool.query("UPDATE payment_subscriptions_v2 SET status='cancelled' WHERE provider='paypal' AND mode=$1 AND provider_subscription_id=$2 AND merchant_id=$3",[config.mode,subscription.provider_subscription_id,req.session.merchantId!]);
    await pool.query('DELETE FROM payment_subscription_reservations_v2 WHERE merchant_id=$1 AND mode=$2',[req.session.merchantId!,config.mode]);
    if (config.mode==='live') await pool.query('UPDATE merchants SET paypal_subscription_id=NULL WHERE id=$1 AND paypal_subscription_id=$2',[req.session.merchantId!,subscription.provider_subscription_id]);
    res.json({success:true,message:'Automatic renewal cancelled. Your paid period remains available.'});
  }));
}
export async function handleSubscriptionEvent(event:Record<string,any>,config:ReturnType<typeof requirePaymentConfig>) {
  const resource=event.resource || {};
  if (event.event_type==='PAYMENT.SALE.COMPLETED') {
    if (typeof resource.id!=='string' || !/^[A-Za-z0-9_-]{1,128}$/.test(resource.id) || typeof resource.billing_agreement_id!=='string' || !/^[A-Za-z0-9_-]{1,128}$/.test(resource.billing_agreement_id)) throw new PaymentError(400,'SALE_ID_REQUIRED','Payment sale identifiers are missing');
    const subscription=(await pool.query("SELECT * FROM payment_subscriptions_v2 WHERE provider='paypal' AND mode=$1 AND provider_subscription_id=$2",[config.mode,resource.billing_agreement_id])).rows[0];
    if (!subscription || subscription.snapshot?.credentialVersion!==config.credentialVersion) throw new PaymentError(409,'SUBSCRIPTION_RECONCILIATION_REQUIRED','This renewal needs review under its original configuration');
    const sale=await paypalRequest(config.mode,'/v1/payments/sale/'+resource.id);
    if (sale.id!==resource.id || sale.state!=='completed' || sale.billing_agreement_id!==subscription.provider_subscription_id || sale.amount?.currency!==subscription.currency || moneyMinor(sale.amount?.total,subscription.currency)!==subscription.amount_minor || resource.amount?.currency!==subscription.currency || moneyMinor(resource.amount?.total,subscription.currency)!==subscription.amount_minor) throw new PaymentError(409,'PAYMENT_MISMATCH','Renewal payment does not match the subscription');
    const snapshot={...subscription.snapshot,recurringSubscriptionId:subscription.provider_subscription_id} as ProductSnapshot;
    const intent=await createIntent(pool,{merchantId:subscription.merchant_id,provider:'paypal',mode:config.mode,credentialVersion:config.credentialVersion,requestKey:'sale_'+sale.id,snapshot});
    await bindOrder(pool,intent.id,'sale_'+sale.id);
    await fulfilPayment(pool,intent.id,{provider:'paypal',mode:config.mode,captureId:sale.id,eventId:event.id,amountMinor:subscription.amount_minor,currency:subscription.currency,paidAt:sale.create_time?new Date(sale.create_time):undefined});
    return;
  }
  const tracked:Record<string,string>={'BILLING.SUBSCRIPTION.ACTIVATED':'active','BILLING.SUBSCRIPTION.CANCELLED':'cancelled','BILLING.SUBSCRIPTION.EXPIRED':'expired','BILLING.SUBSCRIPTION.SUSPENDED':'suspended'};
  if (!tracked[event.event_type]) return;
  if (typeof resource.id!=='string' || !/^[A-Za-z0-9_-]{1,128}$/.test(resource.id)) throw new PaymentError(400,'SUBSCRIPTION_ID_REQUIRED','Subscription identifier is missing');
  const subscription=(await pool.query("SELECT * FROM payment_subscriptions_v2 WHERE provider='paypal' AND mode=$1 AND provider_subscription_id=$2",[config.mode,resource.id])).rows[0];
  if (!subscription) throw new PaymentError(409,'SUBSCRIPTION_RECONCILIATION_REQUIRED','This legacy renewal needs review');
  const remote=await paypalRequest(config.mode,'/v1/billing/subscriptions/'+resource.id);
  if (remote.id!==subscription.provider_subscription_id || remote.plan_id!==subscription.provider_plan_id) throw new PaymentError(409,'SUBSCRIPTION_MISMATCH','Subscription does not match this account');
  const status=String(remote.status).toLowerCase();
  if (!['active','cancelled','expired','suspended','approval_pending','approved'].includes(status)) throw new PaymentError(409,'SUBSCRIPTION_STATUS_UNSUPPORTED','Subscription state needs review');
  await pool.query("UPDATE payment_subscriptions_v2 SET status=$3 WHERE provider='paypal' AND mode=$1 AND provider_subscription_id=$2",[config.mode,resource.id,status]);
  if (config.mode==='live' && status==='active') await pool.query('UPDATE merchants SET paypal_subscription_id=$2 WHERE id=$1 AND (paypal_subscription_id IS NULL OR paypal_subscription_id=$2)',[subscription.merchant_id,resource.id]);
  if (config.mode==='live' && ['cancelled','expired'].includes(status)) await pool.query('UPDATE merchants SET paypal_subscription_id=NULL WHERE id=$1 AND paypal_subscription_id=$2',[subscription.merchant_id,resource.id]);
  if (['cancelled','expired'].includes(status)) await pool.query('DELETE FROM payment_subscription_reservations_v2 WHERE merchant_id=$1 AND mode=$2 AND intent_id IN (SELECT id FROM payment_intents_v2 WHERE provider_order_id=$3)',[subscription.merchant_id,config.mode,resource.id]);
}
