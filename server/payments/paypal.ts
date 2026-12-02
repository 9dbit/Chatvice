import { createHash } from 'node:crypto';
import { paypalBase, requirePaymentConfig } from './config';
import { PaymentError, moneyMinor, moneyText, type Mode } from './protocol';
import type { PaymentIntent } from './store';

type Json = Record<string, any>;
export async function paypalAccessToken(mode: Mode): Promise<string> {
  const config=requirePaymentConfig('paypal',true);
  if (config.mode!==mode) throw new PaymentError(409,'MODE_MISMATCH','This checkout belongs to a different payment environment');
  const response=await fetch(paypalBase(mode)+'/v1/oauth2/token',{
    method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),
    headers:{Authorization:'Basic '+Buffer.from(process.env.PAYPAL_CLIENT_ID+':'+process.env.PAYPAL_CLIENT_SECRET).toString('base64'),'Content-Type':'application/x-www-form-urlencoded'},
    body:'grant_type=client_credentials',
  });
  if (!response.ok) throw new PaymentError(503,'PROVIDER_AUTH_UNAVAILABLE','PayPal credentials could not be verified');
  const body=await response.json() as Json;
  if (typeof body.access_token!=='string') throw new PaymentError(502,'PROVIDER_RESPONSE_INVALID','PayPal returned an invalid response');
  return body.access_token;
}
export async function paypalRequest(mode: Mode, path: string, method='GET', body?: unknown, requestId?: string): Promise<Json> {
  if (!/^\/v[12]\/[a-zA-Z0-9/_-]+$/.test(path)) throw new Error('Invalid PayPal API path');
  const token=await paypalAccessToken(mode);
  const response=await fetch(paypalBase(mode)+path,{
    method,redirect:'error',signal:AbortSignal.timeout(25000),
    headers:{Authorization:'Bearer '+token,'Content-Type':'application/json',Prefer:'return=representation',...(requestId?{'PayPal-Request-Id':createHash('sha256').update(requestId).digest('hex').slice(0,38)}:{})},
    ...(body===undefined?{}:{body:JSON.stringify(body)}),
  });
  if (!response.ok) throw new PaymentError(502,'PROVIDER_REQUEST_FAILED','PayPal could not complete the request. Please retry this checkout.');
  return response.status===204 ? {} : response.json() as Promise<Json>;
}
export function assertIntentConfiguration(intent: PaymentIntent) {
  const config=requirePaymentConfig('paypal',true);
  if (intent.mode!==config.mode || intent.credential_version!==config.credentialVersion) throw new PaymentError(409,'CONFIGURATION_CHANGED','This payment needs review under its original payment configuration');
  return config;
}
export async function createPayPalOrder(intent: PaymentIntent) {
  const config=assertIntentConfiguration(intent);
  return paypalRequest(intent.mode,'/v2/checkout/orders','POST',{
    intent:'CAPTURE',purchase_units:[{
      reference_id:intent.id,custom_id:intent.id,invoice_id:intent.id,
      description:intent.snapshot.name.slice(0,127),
      amount:{currency_code:'USD',value:moneyText(intent.amount_minor,'USD')},
    }],
    payment_source:{paypal:{experience_context:{brand_name:'Chatvice',shipping_preference:'NO_SHIPPING',user_action:'PAY_NOW',return_url:config.origin+'/dashboard/billing',cancel_url:config.origin+'/dashboard/billing'}}},
  },'create:'+intent.id);
}
export function validatePayPalOrder(intent: PaymentIntent, order: Json) {
  const units=order.purchase_units;
  const unit=Array.isArray(units) && units.length===1 ? units[0] : null;
  if (order.id!==intent.provider_order_id || order.intent!=='CAPTURE' || unit?.custom_id!==intent.id || unit?.reference_id!==intent.id || unit?.invoice_id!==intent.id || unit?.amount?.currency_code!=='USD' || moneyMinor(unit?.amount?.value,'USD')!==intent.amount_minor) throw new PaymentError(409,'PAYMENT_MISMATCH','PayPal order does not match this checkout');
  if (process.env.PAYPAL_MERCHANT_ID && unit?.payee?.merchant_id!==process.env.PAYPAL_MERCHANT_ID) throw new PaymentError(409,'PAYEE_MISMATCH','PayPal payment recipient does not match');
  return unit;
}
// Validate the complete authoritative order, never the browser's amount or a
// detached capture. One intent has exactly one purchase unit and capture.
export function validatePayPalCapture(intent: PaymentIntent, order: Json) {
  const unit=validatePayPalOrder(intent,order);
  const captures=unit?.payments?.captures;
  const capture=Array.isArray(captures) && captures.length===1 ? captures[0] : null;
  if (order.id!==intent.provider_order_id || order.intent!=='CAPTURE' || order.status!=='COMPLETED' || unit?.custom_id!==intent.id || unit?.reference_id!==intent.id || unit?.amount?.currency_code!=='USD' || moneyMinor(unit?.amount?.value,'USD')!==intent.amount_minor || capture?.status!=='COMPLETED' || typeof capture?.id!=='string' || !/^[A-Za-z0-9_-]{1,128}$/.test(capture.id) || capture?.amount?.currency_code!=='USD' || moneyMinor(capture?.amount?.value,'USD')!==intent.amount_minor) throw new PaymentError(409,'PAYMENT_MISMATCH','PayPal payment does not match this checkout');
  if (process.env.PAYPAL_MERCHANT_ID && unit?.payee?.merchant_id!==process.env.PAYPAL_MERCHANT_ID) throw new PaymentError(409,'PAYEE_MISMATCH','PayPal payment recipient does not match');
  return {captureId:capture.id as string,amountMinor:intent.amount_minor,currency:'USD',provider:'paypal' as const,mode:intent.mode,paidAt:capture.create_time?new Date(capture.create_time):undefined};
}
export async function captureOrRecoverPayPal(intent: PaymentIntent, captureAllowed: boolean) {
  assertIntentConfiguration(intent);
  if (!intent.provider_order_id || !/^[A-Za-z0-9_-]{1,128}$/.test(intent.provider_order_id)) throw new PaymentError(409,'ORDER_NOT_BOUND','Checkout is not ready');
  let order=await paypalRequest(intent.mode,'/v2/checkout/orders/'+intent.provider_order_id);
  validatePayPalOrder(intent,order);
  if (order.status!=='COMPLETED') {
    if (!captureAllowed) throw new PaymentError(202,'PAYMENT_PENDING','Payment is awaiting confirmation');
    if (new Date(intent.expires_at)<new Date()) throw new PaymentError(409,'CHECKOUT_EXPIRED','This checkout expired. Start a new checkout.');
    if (order.status!=='APPROVED') throw new PaymentError(409,'PAYMENT_NOT_APPROVED','Approve this order with PayPal first');
    order=await paypalRequest(intent.mode,'/v2/checkout/orders/'+intent.provider_order_id+'/capture','POST',{},'capture:'+intent.id);
  }
  return validatePayPalCapture(intent,order);
}
export async function verifyPayPalWebhook(headers: Record<string, string | string[] | undefined>, event: Json, mode: Mode): Promise<boolean> {
  const required=['paypal-auth-algo','paypal-cert-url','paypal-transmission-id','paypal-transmission-sig','paypal-transmission-time'];
  if (required.some(key=>typeof headers[key]!=='string' || !headers[key])) return false;
  // PayPal verifies certificates; never fetch a webhook-supplied URL ourselves.
  const result=await paypalRequest(mode,'/v1/notifications/verify-webhook-signature','POST',{
    auth_algo:headers['paypal-auth-algo'],cert_url:headers['paypal-cert-url'],transmission_id:headers['paypal-transmission-id'],transmission_sig:headers['paypal-transmission-sig'],transmission_time:headers['paypal-transmission-time'],webhook_id:process.env.PAYPAL_WEBHOOK_ID,webhook_event:event,
  });
  return result.verification_status==='SUCCESS';
}
