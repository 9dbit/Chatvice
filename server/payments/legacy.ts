import crypto from 'node:crypto';
import { pool } from '../db';
import { storage } from '../storage';
import { PaymentError } from './protocol';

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
    await pool.query("UPDATE payment_transactions SET status='paid_review',paid_at=COALESCE(paid_at,timezone('UTC',now())),updated_at=timezone('UTC',now()),gateway_response=COALESCE(gateway_response,'{}'::jsonb)||$2::jsonb WHERE id=$1 AND status IN ('pending','failed','expired','paid','paid_review')",[transactionId,JSON.stringify({legacyReconciliation:{reason:'Verified legacy payment; entitlement requires reconciliation',status:'PAID',amount,externalOrderId}})]);
    return;
  }
  if (['FAILED','CANCELLED','EXPIRED'].includes(status)) await pool.query("UPDATE payment_transactions SET status=$2,updated_at=timezone('UTC',now()) WHERE id=$1 AND status='pending'",[transactionId,status==='EXPIRED'?'expired':'failed']);
}
