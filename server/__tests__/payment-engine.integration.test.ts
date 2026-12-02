import assert from 'node:assert/strict';
import { before, after, test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { createHash, createHmac } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { getTableConfig } from 'drizzle-orm/pg-core';
import express from 'express';
import request from 'supertest';
import * as tables from '../../shared/schema';
import { pool } from '../db';
import { storage } from '../storage';
import { PaymentError, moneyMinor, addBillingMonths, e2payVcode, e2paySkey, validateE2payCallback, verifyPaidIdentity } from '../payments/protocol';
import { paymentConfig } from '../payments/config';
import { quoteProduct, type ProductSnapshot } from '../payments/quote';
import { createIntent, bindOrder, getIntent, fulfilPayment, type PaymentIntent } from '../payments/store';
import { validatePayPalOrder, validatePayPalCapture, captureOrRecoverPayPal, verifyPayPalWebhook } from '../payments/paypal';
import { registerPaymentRoutes } from '../payments/routes';
import { ownedSubscription } from '../payments/subscriptions';
import { verifyLegacySignature, applyLegacyCoinTransition, reconcileLegacyNotification, pollLegacyCoinOrder, pollLegacyMerchantPayment, expireLegacyMerchantPayment, clearClosedLegacyPendingPayment } from '../payments/legacy';
import { createQRISPayment } from '../twelvePayClient';
import { PaymentWebhookHandler, type PaymentWebhookPayload } from '../twelvePayWebhook';
import { deliverPaymentReceipt } from '../payments/receipts';

const databaseUrl=process.env.PAYMENTS_TEST_DATABASE_URL;
assert.ok(databaseUrl && databaseUrl===process.env.DATABASE_URL,'Use an explicit dedicated PAYMENTS_TEST_DATABASE_URL matching DATABASE_URL');
const database=new URL(databaseUrl);
assert.ok(['127.0.0.1','localhost','[::1]'].includes(database.hostname) && database.pathname.endsWith('_test'),'Only a local disposable *_test database is permitted');
const run=promisify(execFile);
const originalFetch=globalThis.fetch, originalEnv={...process.env};
const forbidFetch:typeof fetch=async()=>{throw new Error('Unexpected external request in payment integration test');};
const app=express();app.use(express.json());app.use(express.urlencoded({extended:false}));
const auth:express.RequestHandler=(req,res,next)=>{const merchantId=req.get('x-test-merchant');if(!merchantId)return void res.status(401).json({error:'Authentication required'});req.session={merchantId} as any;next();};
registerPaymentRoutes(app,{requireMerchant:auth,requireAdmin:auth});
let sequence=0;
const uid=(prefix='test')=>prefix+'_'+(++sequence);
const snapshot=(type:ProductSnapshot['type']='booster'):ProductSnapshot=>({type,productId:type==='subscription'?'starter':type==='addon'?'appointment_scheduling':'conversations_2k',name:'Test product',months:type==='booster'?0:1,usdMinor:1900,amountIdr:304000,exchangeRate:16000,...(type==='booster'?{quotaField:'extraConversationsBalance',quotaAmount:2000}:{})});
async function merchant(plan='free') {
  const id=uid('m_test');
  await pool.query("INSERT INTO merchants(id,email,company_name,subscription_plan_id,subscription_status,billing_interval,extra_conversations_balance,extra_agent_slots) VALUES($1,$2,'Test merchant',$3,'active','monthly',0,0)",[id,id+'@example.test',plan]);return id;
}
async function intentFor(merchantId:string,snap=snapshot(),mode:'live'|'sandbox'='live',provider:'paypal'|'e2pay'='paypal') {
  const intent=await createIntent(pool,{merchantId,provider,mode,credentialVersion:'v1',providerMerchantId:provider==='e2pay'?'merchant1':undefined,requestKey:uid('test_checkout'),snapshot:snap});
  await bindOrder(pool,intent.id,provider==='e2pay'?intent.id:'ORDER_'+intent.id);
  return getIntent(pool,provider,mode,provider==='e2pay'?intent.id:'ORDER_'+intent.id,merchantId);
}
const paid=(intent:PaymentIntent,captureId='CAP_'+intent.id)=>({provider:intent.provider,mode:intent.mode,captureId,eventId:'EVT_'+captureId,amountMinor:intent.amount_minor,currency:intent.currency});
const remoteOrder=(intent:PaymentIntent,status='COMPLETED')=>({id:intent.provider_order_id,intent:'CAPTURE',status,purchase_units:[{reference_id:intent.id,custom_id:intent.id,invoice_id:intent.id,amount:{currency_code:'USD',value:(intent.amount_minor/100).toFixed(2)},payments:{captures:[{id:'CAP_'+intent.id,status:'COMPLETED',amount:{currency_code:'USD',value:(intent.amount_minor/100).toFixed(2)},create_time:'2026-12-01T12:00:00Z'}]}}]});
const json=(value:unknown,status=200)=>new Response(JSON.stringify(value),{status,headers:{'Content-Type':'application/json'}});
const expectCode=(code:string)=>(error:any)=>error instanceof PaymentError && error.code===code;
const e2Config=()=>Object.assign(process.env,{E2PAY_ENABLED:'true',E2PAY_MODE:'live',E2PAY_API_FAMILY:'fiuu-id-hosted',E2PAY_CONTRACT_VERIFIED:'true',E2PAY_CALLBACK_REGISTERED:'true',E2PAY_MERCHANT_ID:'merchant1',E2PAY_VERIFY_KEY:'verify-test',E2PAY_SECRET_KEY:'secret-test'});
const webhookHeaders={'paypal-auth-algo':'SHA256withRSA','paypal-cert-url':'https://api.paypal.com/test-cert','paypal-transmission-id':'test-transmission','paypal-transmission-sig':'synthetic-signature','paypal-transmission-time':'2026-12-01T12:00:00Z'};
const cliEnv=()=>({...process.env,PAYMENT_DATABASE_NAME:decodeURIComponent(database.pathname.slice(1)),PAYMENT_SCHEMA_APPLY:'20261201_payment_engine'});
async function migration(check=false) {return run(process.execPath,['script/payment-engine-migrate.mjs',...(check?['--check']:[])],{env:cliEnv()});}
async function count(table:string,where:string,values:unknown[]=[]) {return (await pool.query(`SELECT COUNT(*)::int AS n FROM ${table} WHERE ${where}`,values)).rows[0].n;}
before(async()=>{
  Object.assign(process.env,{APP_URL:'https://chatvice.test',PAYPAL_ENABLED:'true',PAYPAL_MODE:'live',PAYPAL_CLIENT_ID:'synthetic-client',PAYPAL_CLIENT_SECRET:'synthetic-secret',PAYPAL_WEBHOOK_ID:'synthetic-webhook',PAYPAL_CREDENTIAL_VERSION:'v1',E2PAY_ENABLED:'false',PAYMENT_RECEIPTS_ENABLED:'false'});
  delete process.env.PAYPAL_MERCHANT_ID;delete process.env.PAYMENT_ANNUAL_PRICE_MODE;delete process.env.LEGACY_TWELVEPAY_GATEWAY_ID;
  globalThis.fetch=forbidFetch;
  // Fixture legacy tables use real Drizzle column types; only this disposable
  // database omits unrelated legacy constraints. The new production migration
  // is executed and validated verbatim by its actual release runner below.
  for (const table of [tables.merchants,tables.paymentGateways,tables.paymentTransactions,tables.merchantAddons,tables.customPlanInvoices,tables.promotions,tables.promotionUsage,tables.coinOrders,tables.platformSettings,tables.addonConfigs,tables.boosterConfigs,tables.sessions,tables.merchantNotifications]) {
    const config=getTableConfig(table);
    await pool.query(`CREATE TABLE "${config.name}" (${config.columns.map(column=>`"${column.name}" ${column.getSQLType()}${column.primary?' PRIMARY KEY':''}`).join(',')})`);
  }
  assert.match((await migration()).stdout,/PAYMENT_SCHEMA_READY/);
  assert.match((await migration()).stdout,/PAYMENT_SCHEMA_READY/);
  assert.match((await migration(true)).stdout,/PAYMENT_SCHEMA_CHECK_OK/);
  await pool.query("INSERT INTO platform_settings(id,key,value) VALUES('rate','exchange_rate','16000'),('plans','subscription_plans_custom',$1)",[JSON.stringify({starter:{monthlyPrice:29,annualPrice:20,conversationsLimit:-1}})]);
});
after(async()=>{globalThis.fetch=originalFetch;for(const key of Object.keys(process.env))if(!(key in originalEnv))delete process.env[key];Object.assign(process.env,originalEnv);await pool.end();});

test('money, calendar and explicit environment configuration reject ambiguous inputs',()=>{
  assert.equal(moneyMinor('19.99','USD'),1999);assert.equal(moneyMinor('100000.00','IDR'),100000);
  for(const value of ['0','-1','1e3','01','1.234','Infinity',' 1','2147483648'])assert.throws(()=>moneyMinor(value,'IDR'));
  assert.throws(()=>moneyMinor('1.01','IDR'));assert.throws(()=>moneyMinor('10','EUR'));
  assert.equal(addBillingMonths(new Date('2027-01-31T05:00:00Z'),1).toISOString(),'2027-02-28T05:00:00.000Z');
  assert.equal(addBillingMonths(new Date('2024-02-29T05:00:00Z'),12).toISOString(),'2025-02-28T05:00:00.000Z');
  assert.equal(paymentConfig('paypal',{...process.env,PAYPAL_MODE:undefined,NODE_ENV:'production'}).ready,false);
  assert.equal(paymentConfig('paypal').ready,true);assert.equal(paymentConfig('e2pay').ready,false);
});
test('E2Pay golden signatures and stored payment identity reject tampering',()=>{
  assert.equal(e2payVcode('100000','merchant1','pi123','verify-test'),'97de0e7bccc332109ba6b1130fb5e60b');
  const fields={tranID:'TX123',orderid:'pi123',status:'00',domain:'merchant1',amount:'100000',currency:'IDR',appcode:'AP1',paydate:'2026-12-01 14:00:00',skey:'8546c7a945eeb38aaf7c07d773633a3a'};
  assert.equal(e2paySkey(fields,'secret-test'),fields.skey);validateE2payCallback(fields,'secret-test');
  for(const key of ['amount','currency','orderid','domain','status','skey'])assert.throws(()=>validateE2payCallback({...fields,[key]:'tampered'},'secret-test'));
  const expected={orderId:'pi123',merchantId:'merchant1',currency:'IDR',amountMinor:100000};
  const actual={orderId:'pi123',merchantId:'merchant1',currency:'IDR',amount:'100000'};
  verifyPaidIdentity(expected,actual);for(const key of ['orderId','merchantId','currency','amount'])assert.throws(()=>verifyPaidIdentity(expected,{...actual,[key]:'wrong'}));
});
test('server quotes use current catalog and preserve configured products, never browser amounts',async()=>{
  const id=await merchant();const input={productType:'subscription',productId:'starter',amount:'0.01',quotaAmount:999999};
  assert.equal((await quoteProduct(id,input)).usdMinor,2900);
  await assert.rejects(quoteProduct(id,{...input,billingInterval:'annual'}),expectCode('ANNUAL_PRICING_UNCONFIRMED'));
  process.env.PAYMENT_ANNUAL_PRICE_MODE='monthly_equivalent';assert.equal((await quoteProduct(id,{...input,billingInterval:'annual'})).usdMinor,24000);
  await pool.query("UPDATE platform_settings SET value=$1 WHERE key='subscription_plans_custom'",[JSON.stringify({starter:{monthlyPrice:35,annualPrice:20,conversationsLimit:-1}})]);
  assert.equal((await quoteProduct(id,input)).usdMinor,3500);await assert.rejects(quoteProduct(id,{...input,productId:'invented'}));
  await pool.query("INSERT INTO booster_configs(booster_type,name,price_usd,quota_field,quota_amount,is_enabled) VALUES('conversations_2k','Conversations',7,'extraConversationsBalance',2000,true)");
  const booster=await quoteProduct(id,{productType:'booster',productId:'conversations_2k',quotaAmount:999999,amount:1});assert.equal(booster.usdMinor,700);assert.equal(booster.quotaAmount,2000);
  await pool.query("INSERT INTO addon_configs(addon_type,name,monthly_price_usd,is_enabled) VALUES('appointment_scheduling','Appointments',12,true)");
  assert.equal((await quoteProduct(id,{productType:'addon',productId:'appointment_scheduling'})).usdMinor,1200);
});
test('PayPal validates order and completed capture identity before any capture request',async()=>{
  const intent=await intentFor(await merchant());const order=remoteOrder(intent);validatePayPalOrder(intent,order);assert.equal(validatePayPalCapture(intent,order).amountMinor,1900);
  const changes=[(o:any)=>o.id='wrong',(o:any)=>o.purchase_units[0].custom_id='wrong',(o:any)=>o.purchase_units[0].reference_id='wrong',(o:any)=>o.purchase_units[0].invoice_id='wrong',(o:any)=>o.purchase_units[0].amount.value='1.00',(o:any)=>o.purchase_units[0].amount.currency_code='IDR',(o:any)=>o.purchase_units[0].payments.captures[0].amount.value='1.00',(o:any)=>o.purchase_units[0].payments.captures[0].status='PENDING'];
  for(const change of changes){const copy=structuredClone(order);change(copy);assert.throws(()=>validatePayPalCapture(intent,copy));}
  let captures=0;globalThis.fetch=async(input)=>{const url=String(input);if(url.endsWith('/token'))return json({access_token:'token'});if(url.endsWith('/capture'))captures++;const bad=remoteOrder(intent,'APPROVED');bad.purchase_units[0].amount.value='1.00';return json(bad);};
  await assert.rejects(captureOrRecoverPayPal(intent,true),expectCode('PAYMENT_MISMATCH'));assert.equal(captures,0);
  assert.equal(await verifyPayPalWebhook({}, {id:'test'},'live'),false);
  process.env.PAYPAL_MODE='sandbox';await assert.rejects(captureOrRecoverPayPal(intent,true),expectCode('CONFIGURATION_CHANGED'));process.env.PAYPAL_MODE='live';globalThis.fetch=forbidFetch;
});
test('concurrent replay produces one entitlement, capture, journal and receipt; cross-order reuse fails',async()=>{
  const id=await merchant(),intent=await intentFor(id);
  await Promise.all(Array.from({length:16},()=>fulfilPayment(pool,intent.id,paid(intent))));
  assert.equal((await pool.query('SELECT extra_conversations_balance FROM merchants WHERE id=$1',[id])).rows[0].extra_conversations_balance,2000);
  assert.equal(await count('payment_captures_v2','intent_id=$1',[intent.id]),1);assert.equal(await count('payment_transactions','merchant_id=$1',[id]),1);
  assert.equal(await count('payment_receipt_outbox_v2',"payload->>'to'=$1",[id+'@example.test']),1);
  await assert.rejects(fulfilPayment(pool,intent.id,paid(intent,'DIFFERENT_CAPTURE')));await assert.rejects(getIntent(pool,'paypal','live',intent.provider_order_id!,'another-owner'));
  const another=await intentFor(id);await assert.rejects(fulfilPayment(pool,another.id,{...paid(another),captureId:'CAP_'+intent.id}));
  assert.equal((await pool.query('SELECT extra_conversations_balance FROM merchants WHERE id=$1',[id])).rows[0].extra_conversations_balance,2000);
});
test('outbox failure rolls back paid claim and entitlement, allowing safe retry',async()=>{
  const id=await merchant(),intent=await intentFor(id);
  await pool.query("CREATE FUNCTION fail_receipt_insert() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic outbox failure'; END $$; CREATE TRIGGER fail_receipt BEFORE INSERT ON payment_receipt_outbox_v2 FOR EACH ROW EXECUTE FUNCTION fail_receipt_insert()");
  await assert.rejects(fulfilPayment(pool,intent.id,paid(intent)));
  assert.equal(await count('payment_captures_v2','intent_id=$1',[intent.id]),0);assert.equal((await pool.query('SELECT extra_conversations_balance FROM merchants WHERE id=$1',[id])).rows[0].extra_conversations_balance,0);
  await pool.query('DROP TRIGGER fail_receipt ON payment_receipt_outbox_v2; DROP FUNCTION fail_receipt_insert()');
  assert.equal((await fulfilPayment(pool,intent.id,paid(intent))).activated,true);
});
test('sandbox completion is recorded without live entitlements, revenue or mail',async()=>{
  const id=await merchant(),intent=await intentFor(id,snapshot(),'sandbox');const result=await fulfilPayment(pool,intent.id,paid(intent));
  assert.equal(result.sandbox,true);assert.equal(result.activated,false);assert.equal(await count('payment_captures_v2','intent_id=$1',[intent.id]),1);
  assert.equal(await count('payment_transactions','merchant_id=$1',[id]),0);assert.equal(await count('payment_receipt_outbox_v2',"payload->>'to'=$1",[id+'@example.test']),0);
  assert.equal((await pool.query('SELECT extra_conversations_balance FROM merchants WHERE id=$1',[id])).rows[0].extra_conversations_balance,0);
});
test('calendar subscription extension preserves extras; replay cannot duplicate or shorten add-ons',async()=>{
  const id=await merchant('starter');await pool.query("UPDATE merchants SET current_period_end='2030-01-31 05:00:00',extra_agent_slots=3 WHERE id=$1",[id]);
  const intent=await intentFor(id,snapshot('subscription'));await fulfilPayment(pool,intent.id,paid(intent));
  const row=(await pool.query("SELECT current_period_end AT TIME ZONE 'UTC' AS period,extra_agent_slots FROM merchants WHERE id=$1",[id])).rows[0];assert.equal(row.period.toISOString(),'2030-02-28T05:00:00.000Z');assert.equal(row.extra_agent_slots,3);
  const addon=await intentFor(id,snapshot('addon'));await Promise.all(Array.from({length:8},()=>fulfilPayment(pool,addon.id,paid(addon))));
  const first=(await pool.query("SELECT expires_at AT TIME ZONE 'UTC' AS expiry FROM merchant_addons WHERE merchant_id=$1",[id])).rows;assert.equal(first.length,1);
  const second=await intentFor(id,snapshot('addon'));await fulfilPayment(pool,second.id,paid(second));const after=(await pool.query("SELECT expires_at AT TIME ZONE 'UTC' AS expiry FROM merchant_addons WHERE merchant_id=$1",[id])).rows;assert.equal(after.length,1);assert.ok(after[0].expiry>first[0].expiry);
});
test('receipt outbox retries with a stable key and one leased worker',async()=>{
  await pool.query('DELETE FROM payment_receipt_outbox_v2');const intent=await intentFor(await merchant());await fulfilPayment(pool,intent.id,paid(intent));
  const seen:string[]=[];await deliverPaymentReceipt(pool,async(_payload,id)=>{seen.push(id);throw new Error('synthetic timeout');});
  await pool.query('UPDATE payment_receipt_outbox_v2 SET next_attempt_at=now()');
  await Promise.all(Array.from({length:12},()=>deliverPaymentReceipt(pool,async(_payload,id)=>{seen.push(id);})));assert.equal(seen.length,2);assert.equal(seen[0],seen[1]);
  const row=(await pool.query('SELECT attempts,sent_at FROM payment_receipt_outbox_v2')).rows[0];assert.equal(row.attempts,2);assert.ok(row.sent_at);
});

test('historical 12Pay signatures stay pinned after gateway default changes; paid coin state is truthful and monotonic',async()=>{
  const id=await merchant();
  await pool.query("INSERT INTO payment_gateways(id,name,is_default,environment,config) VALUES('legacy12','12Pay',false,'production',$1),('new-e2','E2Pay',true,'production',$2)",[JSON.stringify({clientKey:'legacy-key',clientSecret:'legacy-secret',apiBaseUrl:'https://api.12pay.id'}),JSON.stringify({clientKey:'new-key',clientSecret:'new-secret',apiBaseUrl:'https://pg.e2pay.co.id'})]);
  await pool.query("INSERT INTO payment_transactions(id,merchant_id,gateway_id,gateway_name,external_id,amount,status) VALUES('legacy-order-tx',$1,'legacy12','12Pay','legacy-order',100000,'pending')",[id]);
  const raw=Buffer.from('{ "order_id": "legacy-order", "status": "PAID" }'),timestamp='2026-12-01T12:00:00Z',path='/webhook/twelvepay';
  const digest=createHash('sha256').update(raw).digest('base64');
  const sign=(secret:string)=>createHmac('sha256',secret).update(`Client-Key:legacy-key\nRequest-Timestamp:${timestamp}\nRequest-Target:${path}\nDigest:${digest}`).digest('hex');
  assert.equal(await verifyLegacySignature(raw,timestamp,sign('legacy-secret'),path,'legacy-order'),true);
  assert.equal(await verifyLegacySignature(raw,timestamp,sign('new-secret'),path,'legacy-order'),false);
  await assert.rejects(verifyLegacySignature(raw,timestamp,sign('legacy-secret'),path,'unknown-order'));
  assert.equal((await createQRISPayment({merchantId:id,orderId:'new-order',amount:100000})).success,false);
  await pool.query("INSERT INTO coin_orders(id,order_id,merchant_id,status) VALUES('coin-test','legacy-order',$1,'PENDING')",[id]);
  await Promise.all(Array.from({length:12},(_,n)=>applyLegacyCoinTransition('coin-test',n%3===0?'PAID':n%3===1?'FAILED':'EXPIRED','paid-reference','QRIS')));
  const row=(await pool.query("SELECT status,paid_at,credited_at FROM coin_orders WHERE id='coin-test'")).rows[0];assert.equal(row.status,'PAID_BUT_NOT_CREDITED');assert.ok(row.paid_at);assert.equal(row.credited_at,null);
});

async function legacyPollFixture(withMerchantTransaction=true) {
  const merchantId=await merchant(),gatewayId=uid('legacy_gateway'),reference=uid('provider_ref'),orderId=uid('merchant_order'),coinId=uid('coin_poll'),transactionId=uid('legacy_tx');
  await pool.query("INSERT INTO payment_gateways(id,name,is_default,environment,config) VALUES($1,'Historical 12Pay',false,'production',$2)",[gatewayId,JSON.stringify({clientKey:'synthetic-pinned-key',clientSecret:'synthetic-pinned-secret',apiBaseUrl:'https://api.12pay.id'})]);
  await pool.query("INSERT INTO payment_legacy_gateway_bindings(external_order_id,gateway_id) VALUES($1,$2)",[orderId,gatewayId]);
  await pool.query("INSERT INTO coin_orders(id,order_id,merchant_id,gateway_ref,amount,status) VALUES($1,$2,$3,$4,100000,'PENDING')",[coinId,orderId,merchantId,reference]);
  if (withMerchantTransaction) await pool.query("INSERT INTO payment_transactions(id,merchant_id,gateway_id,external_id,amount,currency,status,plan_id,gateway_response) VALUES($1,$2,$3,$4,100000,'IDR','pending','starter',$5)",[transactionId,merchantId,gatewayId,reference,JSON.stringify({type:'subscription',planId:'starter'})]);
  await pool.query('UPDATE merchants SET pending_transaction_id=$2 WHERE id=$1',[merchantId,reference]);
  return {merchantId,gatewayId,reference,orderId,coinId,transactionId,coin:(await storage.getCoinOrderByOrderId(orderId))!};
}

test('legacy coin polling binds historical credentials and rejects mismatched references and amounts before recording payment',async()=>{
  const fixture=await legacyPollFixture(false);
  const replies=[
    {identifier_id:'another-reference',amount:'100000',status:'PAID'},
    {amount:'100000',status:'PAID'},
    {identifier_id:fixture.reference,amount:'1',status:'PAID'},
    {identifier_id:fixture.reference,amount:'100000tail',status:'PAID'},
    {identifier_id:fixture.reference,amount:'100000.01',status:'PAID'},
  ];
  let calls=0;
  try {
    for (const reply of replies) {
      globalThis.fetch=async(input,init)=>{
        calls++;
        assert.equal(String(input),`https://api.12pay.id/transaction/check-status?identifier_id=${fixture.reference}`);
        assert.equal(new Headers(init?.headers).get('Client-key'),'synthetic-pinned-key');
        assert.equal(init?.redirect,'error');
        return json({status:200,data:reply});
      };
      const order=await pollLegacyCoinOrder(fixture.coin);
      assert.equal(order.status,'PENDING');assert.equal(order.paidAt,null);assert.equal(order.creditedAt,null);
    }
    assert.equal(calls,replies.length);
    globalThis.fetch=async()=>json({data:{identifier_id:fixture.reference,amount:'100000.00',status:'SETTLED',payment_code:'QRIS'}});
    const paidOrder=await pollLegacyCoinOrder(fixture.coin);
    assert.equal(paidOrder.status,'PAID_BUT_NOT_CREDITED');assert.ok(paidOrder.paidAt);assert.equal(paidOrder.creditedAt,null);
    assert.equal(paidOrder.gatewayRef,fixture.reference);assert.equal(paidOrder.paymentType,'QRIS');
    // A stale poll that started before the payment cannot demote the paid row.
    globalThis.fetch=async()=>json({data:{identifier_id:fixture.reference,amount:'100000',status:'EXPIRED'}});
    assert.equal((await pollLegacyCoinOrder(fixture.coin)).status,'PAID_BUT_NOT_CREDITED');
    globalThis.fetch=forbidFetch;
    assert.equal((await pollLegacyCoinOrder(paidOrder)).status,'PAID_BUT_NOT_CREDITED');
  } finally { globalThis.fetch=forbidFetch; }
});

test('legacy coin polling returns a concurrent webhook result and never falls back to the current default gateway',async()=>{
  const fixture=await legacyPollFixture(false);
  try {
    globalThis.fetch=async()=>{
      await applyLegacyCoinTransition(fixture.coinId,'PAID',fixture.reference,'QRIS');
      return json({data:{identifier_id:fixture.reference,amount:'100000',status:'FAILED'}});
    };
    const result=await pollLegacyCoinOrder(fixture.coin);
    assert.equal(result.status,'PAID_BUT_NOT_CREDITED');assert.equal(result.creditedAt,null);
    const unbound=uid('unbound_coin');
    await pool.query("INSERT INTO coin_orders(id,order_id,merchant_id,gateway_ref,amount,status) VALUES($1,$1,$2,'different-provider-reference',100000,'PENDING')",[unbound,fixture.merchantId]);
    let requests=0;globalThis.fetch=async()=>{requests++;throw new Error('Unbound order must not reach a provider');};
    assert.equal((await pollLegacyCoinOrder((await storage.getCoinOrderByOrderId(unbound))!)).status,'PENDING');
    assert.equal(requests,0);
  } finally { globalThis.fetch=forbidFetch; }
});

test('merchant legacy polling verifies ownership, amount and reference and records review without activating subscriptions or add-ons',async()=>{
  const fixture=await legacyPollFixture(),other=await merchant();
  try {
    let requests=0;
    globalThis.fetch=async()=>{requests++;return json({data:{identifier_id:'wrong-reference',amount:'100000',status:'PAID'}});};
    await assert.rejects(pollLegacyMerchantPayment(fixture.reference,other),expectCode('PAYMENT_NOT_FOUND'));assert.equal(requests,0);
    let result=await pollLegacyMerchantPayment(fixture.reference,fixture.merchantId);
    assert.equal(result.verified,false);assert.equal(result.transaction.status,'pending');
    globalThis.fetch=async()=>json({data:{identifier_id:fixture.reference,amount:'1',status:'PAID'}});
    result=await pollLegacyMerchantPayment(fixture.reference,fixture.merchantId);
    assert.equal(result.verified,false);assert.equal(result.transaction.status,'pending');
    globalThis.fetch=async(input,init)=>{
      assert.equal(new Headers(init?.headers).get('Client-key'),'synthetic-pinned-key');
      assert.equal(new URL(String(input)).searchParams.get('identifier_id'),fixture.reference);
      return json({data:{identifier_id:fixture.reference,amount:'100000',status:'SETTLED'}});
    };
    result=await pollLegacyMerchantPayment(fixture.reference,fixture.merchantId);
    assert.equal(result.verified,true);assert.equal(result.transaction.status,'paid_review');assert.ok(result.transaction.paidAt);
    const saved=await storage.getMerchant(fixture.merchantId);
    assert.equal(saved!.subscriptionPlanId,'free');assert.equal(saved!.currentPeriodEnd,null);assert.equal(saved!.extraConversationsBalance,0);
    assert.equal(await count('merchant_addons','merchant_id=$1',[fixture.merchantId]),0);
    const addon=await legacyPollFixture();
    await pool.query('UPDATE payment_transactions SET gateway_response=$2 WHERE id=$1',[addon.transactionId,JSON.stringify({type:'addon',addonType:'appointment_scheduling'})]);
    globalThis.fetch=async()=>json({data:{identifier_id:addon.reference,amount:'100000',status:'PAID'}});
    assert.equal((await pollLegacyMerchantPayment(addon.reference,addon.merchantId)).transaction.status,'paid_review');
    assert.equal(await count('merchant_addons','merchant_id=$1',[addon.merchantId]),0);
    globalThis.fetch=forbidFetch;
    assert.equal((await pollLegacyMerchantPayment(fixture.reference,fixture.merchantId)).transaction.status,'paid_review');
    const usd=await legacyPollFixture();
    await pool.query("UPDATE payment_transactions SET currency='USD' WHERE id=$1",[usd.transactionId]);
    assert.equal((await pollLegacyMerchantPayment(usd.reference,usd.merchantId)).transaction.status,'pending');
  } finally { globalThis.fetch=forbidFetch; }
});

test('legacy stale failures, local expiry and pending-pointer cleanup cannot erase a concurrent verified payment or a newer checkout',async()=>{
  const fixture=await legacyPollFixture();
  try {
    globalThis.fetch=async()=>{
      await reconcileLegacyNotification(fixture.transactionId,'PAID',100000,fixture.reference);
      return json({data:{identifier_id:fixture.reference,amount:'100000',status:'EXPIRED'}});
    };
    assert.equal((await pollLegacyMerchantPayment(fixture.reference,fixture.merchantId)).transaction.status,'paid_review');
    assert.equal((await expireLegacyMerchantPayment(fixture.reference,fixture.merchantId)).status,'paid_review');
    await clearClosedLegacyPendingPayment(fixture.merchantId,fixture.reference);
    assert.equal((await storage.getMerchant(fixture.merchantId))!.pendingTransactionId,fixture.reference);
    const newer=uid('newer_checkout');
    await pool.query('UPDATE merchants SET pending_transaction_id=$2 WHERE id=$1',[fixture.merchantId,newer]);
    await clearClosedLegacyPendingPayment(fixture.merchantId,fixture.reference);
    assert.equal((await storage.getMerchant(fixture.merchantId))!.pendingTransactionId,newer);

    const cancelled=await legacyPollFixture();
    await pool.query("UPDATE payment_transactions SET status='cancelled' WHERE id=$1",[cancelled.transactionId]);
    globalThis.fetch=async()=>json({data:{identifier_id:cancelled.reference,amount:'100000',status:'PAID'}});
    assert.equal((await pollLegacyMerchantPayment(cancelled.reference,cancelled.merchantId)).transaction.status,'paid_review');
    const expired=await legacyPollFixture();
    assert.equal((await expireLegacyMerchantPayment(expired.reference,expired.merchantId)).status,'expired');
    await clearClosedLegacyPendingPayment(expired.merchantId,expired.reference);
    assert.equal((await storage.getMerchant(expired.merchantId))!.pendingTransactionId,null);
  } finally { globalThis.fetch=forbidFetch; }
});

test('legacy booster polling shares the atomic quota claim with callbacks and rejects malformed quota snapshots',async()=>{
  const fixture=await legacyPollFixture();
  const entitlement={boosterType:'conversations_2k',name:'Legacy quota',quotaField:'extraConversationsBalance',quotaAmount:2000,priceUsd:1} as tables.BoosterEntitlementSnapshot;
  await pool.query('UPDATE payment_transactions SET gateway_response=$2 WHERE id=$1',[fixture.transactionId,JSON.stringify({type:'booster',snapshot:entitlement})]);
  try {
    globalThis.fetch=async()=>json({data:{identifier_id:fixture.reference,amount:'100000',status:'PAID'}});
    await Promise.all([
      ...Array.from({length:8},()=>pollLegacyMerchantPayment(fixture.reference,fixture.merchantId)),
      storage.fulfillBoosterPaymentAtomic({paymentTransactionId:fixture.transactionId,merchantId:fixture.merchantId,entitlement,paidAt:new Date()}),
    ]);
    assert.equal((await storage.getMerchant(fixture.merchantId))!.extraConversationsBalance,2000);
    assert.equal((await storage.getPaymentTransactionByExternalId(fixture.reference))!.status,'paid');
    // Exercise a poll winning the claim, then a callback replay, independently
    // of which writer happened to win the concurrent race above.
    const polled=await legacyPollFixture();
    await pool.query('UPDATE payment_transactions SET gateway_response=$2 WHERE id=$1',[polled.transactionId,JSON.stringify({type:'booster',snapshot:entitlement})]);
    globalThis.fetch=async()=>json({data:{identifier_id:polled.reference,amount:'100000',status:'PAID'}});
    assert.equal((await pollLegacyMerchantPayment(polled.reference,polled.merchantId)).transaction.status,'paid');
    assert.equal(await storage.fulfillBoosterPaymentAtomic({paymentTransactionId:polled.transactionId,merchantId:polled.merchantId,entitlement,paidAt:new Date()}),'already_processed');
    assert.equal((await storage.getMerchant(polled.merchantId))!.extraConversationsBalance,2000);
    const raced=await legacyPollFixture();
    await pool.query('UPDATE payment_transactions SET gateway_response=$2 WHERE id=$1',[raced.transactionId,JSON.stringify({type:'booster',snapshot:entitlement})]);
    globalThis.fetch=async()=>{
      await expireLegacyMerchantPayment(raced.reference,raced.merchantId);
      return json({data:{identifier_id:raced.reference,amount:'100000',status:'PAID'}});
    };
    assert.equal((await pollLegacyMerchantPayment(raced.reference,raced.merchantId)).transaction.status,'paid_review');
    assert.equal((await storage.getMerchant(raced.merchantId))!.extraConversationsBalance,0);
    const invalid=await legacyPollFixture();
    await pool.query('UPDATE payment_transactions SET gateway_response=$2 WHERE id=$1',[invalid.transactionId,JSON.stringify({type:'booster',snapshot:{...entitlement,quotaField:'__proto__'}})]);
    globalThis.fetch=async()=>json({data:{identifier_id:invalid.reference,amount:'100000',status:'PAID'}});
    assert.equal((await pollLegacyMerchantPayment(invalid.reference,invalid.merchantId)).transaction.status,'paid_review');
    assert.equal((await storage.getMerchant(invalid.merchantId))!.extraConversationsBalance,0);
  } finally { globalThis.fetch=forbidFetch; }
});

test('verified legacy booster callbacks retain paid funds when expiry wins the atomic claim and preserve completed replays',async()=>{
  const fixture=await legacyPollFixture();
  const entitlement={boosterType:'conversations_2k',name:'Legacy quota',quotaField:'extraConversationsBalance',quotaAmount:2000,priceUsd:1} as tables.BoosterEntitlementSnapshot;
  const saved={type:'booster',boosterType:'conversations_2k',snapshot:entitlement};
  await pool.query('UPDATE payment_transactions SET gateway_response=$2 WHERE id=$1',[fixture.transactionId,JSON.stringify(saved)]);
  const callback=async(reference:string,merchantId:string)=>{
    const payload={transaction_id:reference,external_id:reference,status:'PAID' as const,amount:100000,metadata:{type:'booster',boosterType:'conversations_2k',merchantId}};
    const raw=Buffer.from(JSON.stringify(payload)),timestamp='2026-12-01T12:00:00Z',path='/api/payment/webhook';
    const digest=createHash('sha256').update(raw).digest('base64');
    const signature=createHmac('sha256','synthetic-pinned-secret').update(`Client-Key:synthetic-pinned-key\nRequest-Timestamp:${timestamp}\nRequest-Target:${path}\nDigest:${digest}`).digest('hex');
    return PaymentWebhookHandler.processWebhook(payload,signature,timestamp,raw,path);
  };
  const originalFulfil=storage.fulfillBoosterPaymentAtomic;
  let claims=0;
  try {
    storage.fulfillBoosterPaymentAtomic=async(params)=>{
      claims++;
      // Deterministic interleaving: the verified callback has read pending,
      // but another request expires the row before its quota transaction.
      if (params.paymentTransactionId===fixture.transactionId) await expireLegacyMerchantPayment(fixture.reference,fixture.merchantId);
      return originalFulfil.call(storage,params);
    };
    const result=await callback(fixture.reference,fixture.merchantId);
    assert.equal(result.success,true);assert.match(result.message,/confirmation pending/);
    assert.equal((await storage.getPaymentTransactionByExternalId(fixture.reference))!.status,'paid_review');
    assert.equal((await storage.getMerchant(fixture.merchantId))!.extraConversationsBalance,0);
    assert.equal((await callback(fixture.reference,fixture.merchantId)).success,true);assert.equal(claims,1);

    const credited=await legacyPollFixture();
    await pool.query('UPDATE payment_transactions SET gateway_response=$2 WHERE id=$1',[credited.transactionId,JSON.stringify(saved)]);
    await originalFulfil.call(storage,{paymentTransactionId:credited.transactionId,merchantId:credited.merchantId,entitlement,paidAt:new Date()});
    const replay=await callback(credited.reference,credited.merchantId);
    assert.equal(replay.success,true);assert.equal(replay.message,'Already processed');
    assert.equal((await storage.getPaymentTransactionByExternalId(credited.reference))!.status,'paid');
    assert.equal((await storage.getMerchant(credited.merchantId))!.extraConversationsBalance,2000);
  } finally { storage.fulfillBoosterPaymentAtomic=originalFulfil; }
});

async function signedLegacyCallback(fixture: Awaited<ReturnType<typeof legacyPollFixture>>, metadata: NonNullable<PaymentWebhookPayload['metadata']>) {
  const payload={transaction_id:fixture.reference,external_id:fixture.reference,status:'PAID' as const,amount:100000,metadata:{merchantId:fixture.merchantId,...metadata}};
  const raw=Buffer.from(JSON.stringify(payload)),timestamp='2026-12-01T12:00:00Z',path='/api/payment/webhook';
  const digest=createHash('sha256').update(raw).digest('base64');
  const signature=createHmac('sha256','synthetic-pinned-secret').update(`Client-Key:synthetic-pinned-key\nRequest-Timestamp:${timestamp}\nRequest-Target:${path}\nDigest:${digest}`).digest('hex');
  return PaymentWebhookHandler.processWebhook(payload,signature,timestamp,raw,path);
}

test('legacy booster callbacks use only the stored snapshot when the type label is missing and callback metadata names other products',async()=>{
  for (const metadata of [
    {type:'addon',addonType:'appointment_scheduling'},
    {type:'custom_subscription',planId:'custom',customConversationsLimit:'999999'},
    {type:'subscription',planId:'enterprise',billingInterval:'annual'},
  ]) {
    const fixture=await legacyPollFixture();
    const entitlement={name:'Stored legacy quota',quotaField:'extraConversationsBalance',quotaAmount:2000} as tables.BoosterEntitlementSnapshot;
    // This historical shape has enough immutable data to credit the quota but
    // intentionally has no top-level boosterType label or callback metadata.
    await pool.query('UPDATE payment_transactions SET gateway_response=$2 WHERE id=$1',[fixture.transactionId,JSON.stringify({type:'booster',snapshot:entitlement})]);
    const result=await signedLegacyCallback(fixture,metadata);
    assert.equal(result.success,true);assert.equal(result.message,'Booster applied');
    const saved=(await storage.getMerchant(fixture.merchantId))!;
    assert.equal(saved.extraConversationsBalance,2000);assert.equal(saved.subscriptionPlanId,'free');assert.equal(saved.currentPeriodEnd,null);
    assert.equal(await count('merchant_addons','merchant_id=$1',[fixture.merchantId]),0);
    assert.equal((await storage.getPaymentTransactionByExternalId(fixture.reference))!.status,'paid');
    assert.equal(await count('merchant_notifications','merchant_id=$1',[fixture.merchantId]),1);
    const replay=await signedLegacyCallback(fixture,metadata);
    assert.equal(replay.message,'Already processed');
    assert.equal((await storage.getMerchant(fixture.merchantId))!.extraConversationsBalance,2000);
    assert.equal(await count('merchant_notifications','merchant_id=$1',[fixture.merchantId]),1);
  }
});

test('legacy booster callbacks reject non-IDR rows and preserve malformed snapshot payments for review',async()=>{
  for (const invalid of ['currency','quotaField']) {
    const fixture=await legacyPollFixture();
    const entitlement={name:'Stored legacy quota',quotaField:invalid==='quotaField'?'__proto__':'extraConversationsBalance',quotaAmount:2000};
    await pool.query('UPDATE payment_transactions SET currency=$2,gateway_response=$3 WHERE id=$1',[fixture.transactionId,invalid==='currency'?'USD':'IDR',JSON.stringify({type:'booster',snapshot:entitlement})]);
    const result=await signedLegacyCallback(fixture,{type:'addon',addonType:'appointment_scheduling'});
    assert.equal(result.success,invalid!=='currency');
    assert.equal((await storage.getPaymentTransactionByExternalId(fixture.reference))!.status,invalid==='currency'?'pending':'paid_review');
    assert.equal((await storage.getMerchant(fixture.merchantId))!.extraConversationsBalance,0);
    assert.equal(await count('merchant_addons','merchant_id=$1',[fixture.merchantId]),0);
  }
});

test('HTTP payment boundaries enforce authentication, same origin and ownership while exposing safe readiness',async()=>{
  assert.equal((await request(app).post('/api/paypal/order').send({})).status,401);
  const id=await merchant(),intent=await intentFor(id),other=await merchant();
  assert.equal((await request(app).post('/api/paypal/order').set('x-test-merchant',id).send({})).status,403);
  assert.equal((await request(app).post('/api/paypal/order/'+intent.provider_order_id+'/capture').set('x-test-merchant',other).set('origin','https://chatvice.test').send({})).status,404);
  const availability=await request(app).get('/api/payments/availability');assert.equal(availability.status,200);assert.equal(availability.body.schemaReady,true);assert.equal(availability.body.paypal.ready,true);assert.equal(availability.body.e2pay.ready,false);assert.equal('missing' in availability.body.paypal,false);
});
test('legacy PayPal owner can inspect and cancel renewal without a v2 subscription row',async()=>{
  const id=await merchant(),other=await merchant();await pool.query("UPDATE merchants SET paypal_subscription_id='I-LEGACY' WHERE id=$1",[id]);
  assert.equal((await ownedSubscription(id,'live')).legacy,true);await assert.rejects(ownedSubscription(other,'live'));await assert.rejects(ownedSubscription(id,'sandbox'));
  let cancellations=0;globalThis.fetch=async(input,init)=>{const url=String(input);if(url.endsWith('/token'))return json({access_token:'token'});if(url.endsWith('/cancel')){cancellations++;assert.equal(init?.method,'POST');return new Response(null,{status:204});}assert.ok(url.endsWith('/I-LEGACY'));return json({id:'I-LEGACY',status:'ACTIVE',billing_info:{next_billing_time:'2030-01-01T00:00:00Z',last_payment:{amount:{currency_code:'USD',value:'19.00'}}}});};
  const status=await request(app).get('/api/paypal/subscription/status').set('x-test-merchant',id);assert.equal(status.status,200);assert.equal(status.body.legacy,true);assert.equal(status.body.lastPaymentAmount,'19.00');assert.equal(status.body.subscriptionId,'I-LEGACY');
  const cancel=await request(app).post('/api/paypal/subscription/cancel').set('x-test-merchant',id).set('origin','https://chatvice.test').send({});assert.equal(cancel.status,200);assert.equal(cancellations,1);assert.equal((await pool.query('SELECT paypal_subscription_id FROM merchants WHERE id=$1',[id])).rows[0].paypal_subscription_id,null);globalThis.fetch=forbidFetch;
});
test('renewal setup resumes its reservation after failure or reload, isolates sandbox, and cancellation preserves paid time',async()=>{
  process.env.PAYPAL_SUBSCRIPTIONS_ENABLED='true';
  for (const mode of ['live','sandbox'] as const) {
    process.env.PAYPAL_MODE=mode;
    const id=await merchant('starter'),subId='I-SETUP-'+mode;
    await pool.query("UPDATE merchants SET current_period_end='2030-01-31 05:00:00',payment_provider='qris' WHERE id=$1",[id]);
    let failProduct=true,created=0,cancelled=0,remoteStatus='APPROVAL_PENDING';
    const subscriptionKeys=new Set<string>();let setupBody:any;
    const approveUrl=`https://www.${mode==='sandbox'?'sandbox.':''}paypal.com/webapps/billing/subscriptions?ba_token=TEST`;
    globalThis.fetch=async(input,init)=>{
      const url=String(input);
      assert.ok(url.startsWith(mode==='sandbox'?'https://api-m.sandbox.paypal.com/':'https://api-m.paypal.com/'));
      if(url.endsWith('/token'))return json({access_token:'token'});
      if(url.endsWith('/v1/catalogs/products')) {if(failProduct){failProduct=false;return json({error:'Temporary provider failure'},503);}return json({id:'PROD-SETUP'});}
      if(url.endsWith('/v1/billing/plans')) {const plan=JSON.parse(String(init?.body));assert.equal(plan.billing_cycles[0].frequency.interval_unit,'MONTH');assert.equal(plan.billing_cycles[0].pricing_scheme.fixed_price.currency_code,'USD');return json({id:'P-SETUP'});}
      if(url.endsWith('/v1/billing/subscriptions')) {created++;setupBody=JSON.parse(String(init?.body));subscriptionKeys.add(new Headers(init?.headers).get('PayPal-Request-Id')!);return json({id:subId});}
      if(url.endsWith('/cancel')) {cancelled++;remoteStatus='CANCELLED';return new Response(null,{status:204});}
      assert.ok(url.endsWith('/'+subId));return json({id:subId,plan_id:'P-SETUP',status:remoteStatus,links:[{rel:'approve',href:approveUrl}]});
    };
    const setup=(key:string)=>request(app).post('/api/paypal/subscription').set('x-test-merchant',id).set('origin','https://chatvice.test').set('Idempotency-Key',key).send({});
    const failure=await setup('setup-failed-'+mode);assert.equal(failure.status,502);
    const resumed=await setup('setup-reloaded-'+mode);assert.equal(resumed.status,200,JSON.stringify(resumed.body));assert.equal(resumed.body.subscriptionId,subId);assert.equal(resumed.body.approveUrl,approveUrl);
    const repeated=await setup('setup-another-tab-'+mode);assert.equal(repeated.status,200);assert.equal(created,1);assert.equal(subscriptionKeys.size,1);
    assert.equal(setupBody.start_time,'2030-01-31T05:00:00.000Z');assert.equal(setupBody.plan_id,'P-SETUP');
    const reservation=(await pool.query('SELECT intent_id FROM payment_subscription_reservations_v2 WHERE merchant_id=$1 AND mode=$2',[id,mode])).rows[0];assert.equal(setupBody.custom_id,reservation.intent_id);
    const pending=await request(app).get('/api/paypal/subscription/status').set('x-test-merchant',id);assert.equal(pending.body.status,'APPROVAL_PENDING');assert.equal(pending.body.approveUrl,approveUrl);
    assert.equal((await storage.getMerchant(id))!.paypalSubscriptionId,null,'Creating a setup must not mark renewal active');
    const pendingCancel=await request(app).post('/api/paypal/subscription/cancel').set('x-test-merchant',id).set('origin','https://chatvice.test').send({});
    assert.equal(pendingCancel.status,409);assert.equal(pendingCancel.body.code,'SUBSCRIPTION_APPROVAL_PENDING');assert.equal(cancelled,0,'Unapproved agreements must not call the unsupported PayPal cancel operation');
    assert.equal(await count('payment_subscription_reservations_v2','merchant_id=$1 AND mode=$2',[id,mode]),1,'An existing approval link must retain its reservation');
    remoteStatus='ACTIVE';const active=await request(app).get('/api/paypal/subscription/status').set('x-test-merchant',id);assert.equal(active.body.status,'ACTIVE');assert.equal(active.body.approveUrl,null);
    const cancel=await request(app).post('/api/paypal/subscription/cancel').set('x-test-merchant',id).set('origin','https://chatvice.test').send({});assert.equal(cancel.status,200,JSON.stringify(cancel.body));assert.equal(cancelled,1);
    assert.equal(await count('payment_subscription_reservations_v2','merchant_id=$1 AND mode=$2',[id,mode]),0);
    assert.equal((await storage.getMerchant(id))!.currentPeriodEnd!.toISOString(),'2030-01-31T05:00:00.000Z');assert.equal(await count('payment_transactions','merchant_id=$1',[id]),0);
    globalThis.fetch=forbidFetch;
  }
  process.env.PAYPAL_MODE='live';delete process.env.PAYPAL_SUBSCRIPTIONS_ENABLED;
});

test('E2Pay callback authenticates every payment identity and concurrent retries fulfil exactly once',async()=>{
  e2Config();const id=await merchant(),intent=await intentFor(id,snapshot(),'live','e2pay');
  const fields:Record<string,string>={tranID:'E2TRAN_'+sequence,orderid:intent.id,status:'00',domain:'merchant1',amount:String(intent.amount_minor),currency:'IDR',appcode:'AP1',paydate:'2026-12-01 14:00:00',nbcb:'1'};
  const signed=(changes:Record<string,string>={})=>{const result={...fields,...changes};return {...result,skey:e2paySkey(result,'secret-test')};};
  assert.equal((await request(app).post('/api/e2pay/return').type('form').send(signed())).status,303);assert.equal(await count('payment_captures_v2','intent_id=$1',[intent.id]),0);
  assert.equal((await request(app).post('/api/e2pay/webhook').type('form').send({...signed(),skey:'0'.repeat(32)})).status,401);
  for(const mismatch of [{amount:'1'},{currency:'USD'},{domain:'wrong-merchant'}])assert.equal((await request(app).post('/api/e2pay/webhook').type('form').send(signed(mismatch))).status,409);
  assert.equal((await request(app).post('/api/e2pay/webhook').type('form').send(signed({nbcb:'0'}))).status,400);
  const results=await Promise.all(Array.from({length:8},()=>request(app).post('/api/e2pay/webhook').type('form').send(signed())));for(const result of results){assert.equal(result.status,200);assert.equal(result.text,'CBTOKEN:MPSTATOK');}
  assert.equal((await pool.query('SELECT extra_conversations_balance FROM merchants WHERE id=$1',[id])).rows[0].extra_conversations_balance,2000);
  assert.equal((await request(app).post('/api/e2pay/webhook').type('form').send(signed({status:'11'}))).status,200);assert.equal((await getIntent(pool,'e2pay','live',intent.id)).status,'fulfilled');process.env.E2PAY_ENABLED='false';
});
test('verified recurring sale IDs independently extend calendar periods; activation and invalid signatures grant nothing',async()=>{
  const id=await merchant('starter');await pool.query("UPDATE merchants SET current_period_end='2030-01-31 05:00:00' WHERE id=$1",[id]);
  await pool.query("INSERT INTO payment_subscriptions_v2(provider,mode,provider_subscription_id,merchant_id,provider_plan_id,currency,amount_minor,snapshot,status) VALUES('paypal','live','I-TEST',$1,'P-TEST','USD',1900,$2,'pending')",[id,JSON.stringify({...snapshot('subscription'),credentialVersion:'v1',billingAnchorDay:31})]);
  let signatureValid=true,saleCurrency='USD',remoteStatus='ACTIVE';globalThis.fetch=async(input)=>{const url=String(input);if(url.endsWith('/token'))return json({access_token:'token'});if(url.endsWith('/verify-webhook-signature'))return json({verification_status:signatureValid?'SUCCESS':'FAILURE'});if(url.includes('/v1/payments/sale/'))return json({id:url.split('/').at(-1),state:'completed',billing_agreement_id:'I-TEST',amount:{currency:saleCurrency,total:'19.00'},create_time:'2030-01-31T05:00:00Z'});return json({id:'I-TEST',plan_id:'P-TEST',status:remoteStatus});};
  const event=(saleId:string)=>({id:'EVENT_'+saleId,event_type:'PAYMENT.SALE.COMPLETED',resource:{id:saleId,billing_agreement_id:'I-TEST',amount:{currency:saleCurrency,total:'19.00'}}});
  assert.equal((await request(app).post('/api/paypal/webhook').send(event('SALE1'))).status,401);
  signatureValid=false;assert.equal((await request(app).post('/api/paypal/webhook').set(webhookHeaders).send(event('SALE1'))).status,401);signatureValid=true;
  assert.equal((await request(app).post('/api/paypal/webhook').set(webhookHeaders).send({id:'ACTIVATED',event_type:'BILLING.SUBSCRIPTION.ACTIVATED',resource:{id:'I-TEST'}})).status,200);assert.equal(await count('payment_transactions','merchant_id=$1',[id]),0);
  const results=await Promise.all(Array.from({length:12},()=>request(app).post('/api/paypal/webhook').set(webhookHeaders).send(event('SALE1'))));for(const result of results)assert.equal(result.status,200,JSON.stringify(result.body));
  assert.equal((await request(app).post('/api/paypal/webhook').set(webhookHeaders).send(event('SALE2'))).status,200);
  assert.equal(await count('payment_transactions','merchant_id=$1',[id]),2);assert.equal((await pool.query("SELECT current_period_end AT TIME ZONE 'UTC' AS period FROM merchants WHERE id=$1",[id])).rows[0].period.toISOString(),'2030-03-31T05:00:00.000Z');
  saleCurrency='IDR';assert.equal((await request(app).post('/api/paypal/webhook').set(webhookHeaders).send(event('SALE3'))).status,409);assert.equal(await count('payment_transactions','merchant_id=$1',[id]),2);
  for (const status of ['SUSPENDED','CANCELLED']) {
    remoteStatus=status;
    // A delayed activation event must use the current provider state, not reactivate an ended renewal.
    assert.equal((await request(app).post('/api/paypal/webhook').set(webhookHeaders).send({id:'LIFECYCLE_'+status,event_type:'BILLING.SUBSCRIPTION.ACTIVATED',resource:{id:'I-TEST'}})).status,200);
    assert.equal((await pool.query("SELECT status FROM payment_subscriptions_v2 WHERE provider_subscription_id='I-TEST'")).rows[0].status,status.toLowerCase());
    assert.equal((await storage.getMerchant(id))!.currentPeriodEnd!.toISOString(),'2030-03-31T05:00:00.000Z');
    assert.equal(await count('payment_transactions','merchant_id=$1',[id]),2);
  }
  assert.equal((await storage.getMerchant(id))!.paypalSubscriptionId,null);globalThis.fetch=forbidFetch;
});
test('release migration rejects untracked tables, checksum changes and unique-constraint drift',async()=>{
  await pool.query('ALTER TABLE payment_engine_migrations RENAME TO payment_engine_migrations_saved');
  await assert.rejects(migration(true),(error:any)=>error.stderr.includes('UNTRACKED_TABLES'));
  await pool.query('ALTER TABLE payment_engine_migrations_saved RENAME TO payment_engine_migrations');
  await pool.query("UPDATE payment_engine_migrations SET checksum='tampered'");await assert.rejects(migration(true),(error:any)=>error.stderr.includes('CHECKSUM_MISMATCH'));
  const checksum=createHash('sha256').update(await readFile('migrations/20261201_payment_engine.sql')).digest('hex');await pool.query('UPDATE payment_engine_migrations SET checksum=$1',[checksum]);
  await pool.query('ALTER TABLE payment_captures_v2 DROP CONSTRAINT payment_captures_v2_intent_id_key');await assert.rejects(migration(true),(error:any)=>error.stderr.includes('UNIQUENESS_DRIFT'));
  await pool.query('ALTER TABLE payment_captures_v2 ADD CONSTRAINT payment_captures_v2_intent_id_key UNIQUE(intent_id)');assert.match((await migration(true)).stdout,/PAYMENT_SCHEMA_CHECK_OK/);
});
test('unsafe renewal interval changes and future downgrades stop before charge; legacy funds remain reviewable',async()=>{
  const id=await merchant('starter');await pool.query("UPDATE merchants SET paypal_subscription_id='I-OLD',current_period_end='2030-01-31' WHERE id=$1",[id]);
  await assert.rejects(quoteProduct(id,{productType:'subscription',productId:'starter',billingInterval:'annual'}),expectCode('CANCEL_RENEWAL_FIRST'));
  const intent=await intentFor(id,{...snapshot('subscription'),months:12});await assert.rejects(fulfilPayment(pool,intent.id,paid(intent)),expectCode('CANCEL_RENEWAL_FIRST'));
  let externalCalls=0;globalThis.fetch=async()=>{externalCalls++;throw new Error('No provider request should occur');};
  assert.equal((await request(app).post('/api/paypal/order/'+intent.provider_order_id+'/capture').set('x-test-merchant',id).set('origin','https://chatvice.test').send({})).status,409);assert.equal(externalCalls,0);globalThis.fetch=forbidFetch;
  await pool.query("UPDATE merchants SET paypal_subscription_id=NULL,subscription_plan_id='pro' WHERE id=$1",[id]);await assert.rejects(quoteProduct(id,{productId:'starter'}),expectCode('DOWNGRADE_NOT_READY'));
  await pool.query("UPDATE merchants SET scheduled_plan_transaction_id='previous-paid' WHERE id=$1",[id]);await assert.rejects(quoteProduct(id,{productId:'pro'}),expectCode('SCHEDULED_PLAN_REVIEW_REQUIRED'));
  await pool.query("INSERT INTO payment_transactions(id,merchant_id,external_id,amount,status) VALUES('legacy-reconcile',$1,'legacy-sub',100000,'pending')",[id]);
  await Promise.all(Array.from({length:8},()=>reconcileLegacyNotification('legacy-reconcile','PAID',100000,'legacy-sub')));await reconcileLegacyNotification('legacy-reconcile','EXPIRED',100000,'legacy-sub');
  assert.equal((await pool.query("SELECT status FROM payment_transactions WHERE id='legacy-reconcile'")).rows[0].status,'paid_review');assert.equal((await pool.query('SELECT subscription_plan_id FROM merchants WHERE id=$1',[id])).rows[0].subscription_plan_id,'pro');
});
test('distinct historical booster orders serialize the merchant quota increment',async()=>{
  const id=await merchant(),ids=Array.from({length:8},()=>uid('old_booster'));
  for(const tx of ids)await pool.query("INSERT INTO payment_transactions(id,merchant_id,amount,status) VALUES($1,$2,1,'pending')",[tx,id]);
  const entitlement={boosterType:'conversations_2k',name:'Test booster',quotaField:'extraConversationsBalance',quotaAmount:100,priceUsd:1} as tables.BoosterEntitlementSnapshot;
  await Promise.all(ids.map(paymentTransactionId=>storage.fulfillBoosterPaymentAtomic({paymentTransactionId,merchantId:id,entitlement,paidAt:new Date()})));
  assert.equal((await pool.query('SELECT extra_conversations_balance FROM merchants WHERE id=$1',[id])).rows[0].extra_conversations_balance,800);
});
test('provider pricing follows canonical IDR and USD catalogs, preserves published Enterprise and requires bespoke invoice terms',async()=>{
  const id=await merchant();process.env.PAYMENT_ANNUAL_PRICE_MODE='monthly_equivalent';
  assert.equal((await quoteProduct(id,{productId:'starter',provider:'e2pay'})).amountIdr,299000);
  assert.equal((await quoteProduct(id,{productId:'starter',provider:'e2pay',billingInterval:'annual'})).amountIdr,224250*12);
  const usd=await quoteProduct(id,{productId:'starter',provider:'paypal'});assert.equal(usd.usdMinor,3500);assert.equal(usd.amountIdr,560000);
  assert.equal((await quoteProduct(id,{productId:'custom',provider:'paypal',billingInterval:'annual'})).usdMinor,356*12*100);
  await pool.query("UPDATE platform_settings SET value=$1 WHERE key='subscription_plans_custom'",[JSON.stringify({starter:{monthlyPrice:35,annualPrice:20,monthlyPriceIdr:333000,annualPriceIdr:249750,conversationsLimit:-1}})]);
  assert.equal((await quoteProduct(id,{productId:'starter',provider:'e2pay'})).amountIdr,333000);
  await pool.query("INSERT INTO promotions(id,code,name,discount_percent,target_plans,billing_cycle,max_uses,used_count,start_date,end_date,is_active) VALUES('promo-idr','IDR20','20 percent',20,ARRAY['starter'],'both',10,0,now()-interval '1 day',now()+interval '1 day',true)");
  const promo=await quoteProduct(id,{productId:'starter',provider:'e2pay',promoCode:'IDR20'});assert.equal(promo.amountIdr,266400);
  const intent=await intentFor(id,promo,'live','e2pay');await fulfilPayment(pool,intent.id,paid(intent));
  const usage=(await pool.query("SELECT original_price,discounted_price FROM promotion_usage WHERE promotion_id='promo-idr'")).rows[0];assert.equal(usage.original_price,333000);assert.equal(usage.discounted_price,266400);
  const bespoke=await merchant();await pool.query('UPDATE merchants SET custom_conversations_limit=-1 WHERE id=$1',[bespoke]);await assert.rejects(quoteProduct(bespoke,{productId:'custom'}),expectCode('INVOICE_REQUIRED'));
  await pool.query("INSERT INTO custom_plan_invoices(id,merchant_id,invoice_number,amount,currency,billing_interval,status,conversations_limit,agents_limit,supervisors_limit,sources_limit,suggested_questions_limit) VALUES('custom-idr',$1,'CUSTOM-IDR',320000,'IDR','monthly','pending',-1,5,5,20,10)",[bespoke]);
  process.env.PAYMENT_CUSTOM_INVOICE_AMOUNT_UNIT='major';assert.equal((await quoteProduct(bespoke,{productId:'custom',provider:'e2pay',invoiceId:'custom-idr'})).amountIdr,320000);
  await assert.rejects(quoteProduct(id,{productId:'custom',invoiceId:'custom-idr'}),expectCode('INVALID_INVOICE'));
  const endpointMerchant=await merchant();let created:any;
  globalThis.fetch=async(input,init)=>{if(String(input).endsWith('/token'))return json({access_token:'token'});created=JSON.parse(String(init?.body));return json({id:'PROVIDER_BOUNDARY_ORDER'});};
  const paypal=await request(app).post('/api/paypal/order').set('x-test-merchant',endpointMerchant).set('origin','https://chatvice.test').set('Idempotency-Key','provider_boundary_paypal').send({productId:'starter',provider:'e2pay',amount:'0.01'});assert.equal(paypal.status,200);assert.deepEqual(created.purchase_units[0].amount,{currency_code:'USD',value:'35.00'});
  globalThis.fetch=forbidFetch;e2Config();const e2=await request(app).post('/api/e2pay/order').set('x-test-merchant',endpointMerchant).set('origin','https://chatvice.test').set('Idempotency-Key','provider_boundary_e2pay').send({productId:'starter',provider:'paypal',amount:'0.01'});assert.equal(e2.status,200);assert.equal(e2.body.fields.amount,'333000');assert.equal(e2.body.fields.cur,'IDR');process.env.E2PAY_ENABLED='false';
});
