import assert from 'node:assert/strict';
import {test} from 'node:test';
import {sandboxAcceptanceConfig} from './paypal-sandbox-guard';
const valid={CHATVICE_PAYPAL_ACCEPTANCE:'true',PAYPAL_MODE:'sandbox',PAYPAL_ENABLED:'true',PAYMENT_RECEIPTS_ENABLED:'false',E2PAY_ENABLED:'false',RAILWAY_ENVIRONMENT_ID:'08a3efa0-8a70-44db-a2fb-ca46ddb84b95',QA_ACCESS_TOKEN:'synthetic-local-test-'.repeat(4),APP_URL:'https://qa-example.up.railway.app',DATABASE_URL:'postgres://qa:synthetic@postgres-c8lq.railway.internal/railway'};
test('sandbox acceptance can only use the designated staging database host',()=>{
 const c=sandboxAcceptanceConfig(valid);assert.equal(c.databaseName,'chatvice_paypal_sandbox_20261203');assert.equal(c.database.pathname,'/railway');
 for(const DATABASE_URL of ['postgres://user:pass@production.railway.internal/railway','https://postgres-c8lq.railway.internal/railway',''])assert.throws(()=>sandboxAcceptanceConfig({...valid,DATABASE_URL}));
});
test('live mode, production environment and outbound email are refused before database access',()=>{
 for(const patch of [{PAYPAL_MODE:'live'},{RAILWAY_ENVIRONMENT_ID:'f371949a-f871-4720-ab93-c0427353d747'},{PAYMENT_RECEIPTS_ENABLED:'true'},{E2PAY_ENABLED:'true'},{CHATVICE_PAYPAL_ACCEPTANCE:'false'},{PAYPAL_ENABLED:'false'},{QA_ACCESS_TOKEN:'short'}])assert.throws(()=>sandboxAcceptanceConfig({...valid,...patch}));
});
test('only clean HTTPS staging origins are accepted',()=>{
 for(const APP_URL of ['https://chatvice.app','http://qa.up.railway.app','https://qa.up.railway.app/invalid','https://name:pass@qa.up.railway.app','https://qa.up.railway.app.evil.example'])assert.throws(()=>sandboxAcceptanceConfig({...valid,APP_URL}));
});
