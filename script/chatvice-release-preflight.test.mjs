import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,createHmac} from 'node:crypto';
import {runReleasePreflight} from './chatvice-release-preflight.mjs';

const settings={CUSTOMER_EMAIL_AUTH_ENABLED:'true',CHATVICE_MAIL_SERVICE_URL:'https://mail.example.test',CHATVICE_MAIL_SERVICE_SECRET:'a'.repeat(64),PAYPAL_ENABLED:'true',PAYPAL_MODE:'live',PAYPAL_CLIENT_ID:'synthetic-client',PAYPAL_CLIENT_SECRET:'synthetic-secret',PAYPAL_WEBHOOK_ID:'synthetic-webhook',APP_URL:'https://app.example.test',E2PAY_ENABLED:'false'};
function fixture(overrides={}){
 const calls=[];
 const fetcher=async(url,options={})=>{
  calls.push({url,options});assert.equal(options.redirect,'error');
  if(url==='https://mail.example.test/health')return Response.json({status:'ok',service:'chatvice-mail'});
  if(url==='https://mail.example.test/api/internal/customer-auth/send'){
   assert.deepEqual(JSON.parse(options.body),{version:0});assert.equal(options.method,'POST');
   const h=options.headers,digest=createHash('sha256').update(options.body).digest('hex');
   assert.equal(h['X-Chatvice-Signature'],createHmac('sha256',settings.CHATVICE_MAIL_SERVICE_SECRET).update(`POST\n/api/internal/customer-auth/send\n${h['X-Chatvice-Timestamp']}\n${h['X-Chatvice-Nonce']}\n${digest}`).digest('hex'));
   return Response.json({error:overrides.mailError||'Invalid authentication delivery request'},{status:overrides.mailStatus||400});
  }
  if(url==='https://api-m.paypal.com/v1/oauth2/token'){
   assert.equal(options.body,'grant_type=client_credentials');
   return Response.json({access_token:'synthetic-token'},{status:overrides.tokenStatus||200});
  }
  if(url==='https://api-m.paypal.com/v1/notifications/webhooks/synthetic-webhook'){
   assert.equal(options.headers.Authorization,'Bearer synthetic-token');
   return Response.json({id:'synthetic-webhook',url:overrides.webhookUrl||'https://app.example.test/api/paypal/webhook',event_types:(overrides.events||['PAYMENT.CAPTURE.COMPLETED']).map(name=>({name}))});
  }
  throw Error('Unexpected request: '+url);
 };
 return {calls,fetcher};
}
test('preflight checks exact Mail signing and PayPal credentials/webhook without a send or charge',async()=>{
 const f=fixture(),result=await runReleasePreflight(settings,f.fetcher);
 assert.equal(f.calls.length,4);assert.equal(result.mail.noMessageEnqueued,true);assert.equal(result.paypal.noPaymentCreated,true);assert.equal(result.paypal.webhookVerified,true);
});
test('Mail authentication rejection blocks rollout',async()=>{await assert.rejects(runReleasePreflight(settings,fixture({mailStatus:401,mailError:'Unauthorized'}).fetcher),/authentication contract/);});
test('wrong PayPal credentials or callback destination block rollout',async()=>{
 await assert.rejects(runReleasePreflight(settings,fixture({tokenStatus:401}).fetcher),/credential check/);
 await assert.rejects(runReleasePreflight(settings,fixture({webhookUrl:'https://other.example.test/api/paypal/webhook'}).fetcher),/does not target/);
 await assert.rejects(runReleasePreflight(settings,fixture({webhookUrl:'https://app.example.test/api/paypal/webhook?different=true'}).fetcher),/does not target/);
});
test('missing capture/recurring events block activation of the corresponding payment flow',async()=>{
 await assert.rejects(runReleasePreflight(settings,fixture({events:['BILLING.SUBSCRIPTION.ACTIVATED']}).fetcher),/missing required/);
 await assert.rejects(runReleasePreflight({...settings,PAYPAL_SUBSCRIPTIONS_ENABLED:'true'},fixture().fetcher),/missing required/);
 await runReleasePreflight({...settings,PAYPAL_SUBSCRIPTIONS_ENABLED:'true'},fixture({events:['*']}).fetcher);
});
test('disabled providers make no requests and ambiguous modes are refused',async()=>{
 const f=fixture();await runReleasePreflight({},f.fetcher);assert.equal(f.calls.length,0);
 await assert.rejects(runReleasePreflight({...settings,CUSTOMER_EMAIL_AUTH_ENABLED:'false',PAYPAL_MODE:'production'},f.fetcher),/must be live or sandbox/);assert.equal(f.calls.length,0);
});
