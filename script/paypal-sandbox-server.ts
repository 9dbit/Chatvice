// Isolated real-provider acceptance host. Never imported by the production server.
import { timingSafeEqual, createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';
import express from 'express';
import pg from 'pg';

import {sandboxAcceptanceConfig} from './paypal-sandbox-guard';
const {databaseName,accessToken,base,database}=sandboxAcceptanceConfig(process.env);
const merchantId='qa_paypal_20261203';
// Only create a new named database; never migrate or change the source database.
const admin=new pg.Client({connectionString:database.toString()});await admin.connect();
try {
  if (!(await admin.query('SELECT 1 FROM pg_database WHERE datname=$1',[databaseName])).rowCount) await admin.query(`CREATE DATABASE "${databaseName}"`);
} finally {await admin.end();}
database.pathname='/'+databaseName;
process.env.DATABASE_URL=database.toString();process.env.PAYMENT_DATABASE_NAME=databaseName;
process.env.PAYPAL_SUBSCRIPTIONS_ENABLED='true';
process.env.ENABLE_BACKGROUND_JOBS='false';
const {pool}=await import('../server/db');
const tables=await import('../shared/schema');
const {getTableConfig}=await import('drizzle-orm/pg-core');
const found=(await pool.query("SELECT table_name FROM information_schema.tables WHERE table_schema='public'")).rows;
if (found.length && !found.some(row=>row.table_name==='qa_paypal_acceptance_meta')) throw Error('SANDBOX_DATABASE_NOT_OWNED');
await pool.query('CREATE TABLE IF NOT EXISTS qa_paypal_acceptance_meta(version text PRIMARY KEY)');
await pool.query("INSERT INTO qa_paypal_acceptance_meta VALUES('20261203') ON CONFLICT DO NOTHING");
for (const table of [tables.merchants,tables.paymentGateways,tables.paymentTransactions,tables.merchantAddons,tables.customPlanInvoices,tables.promotions,tables.promotionUsage,tables.coinOrders,tables.platformSettings,tables.addonConfigs,tables.boosterConfigs,tables.sessions,tables.merchantNotifications]) {
  const config=getTableConfig(table);
  await pool.query(`CREATE TABLE IF NOT EXISTS "${config.name}" (${config.columns.map(column=>`"${column.name}" ${column.getSQLType()}${column.primary?' PRIMARY KEY':''}`).join(',')})`);
}
await promisify(execFile)(process.execPath,['script/payment-engine-migrate.mjs'],{env:{...process.env,PAYMENT_SCHEMA_APPLY:'20261201_payment_engine'}});
await pool.query("INSERT INTO merchants(id,email,company_name,subscription_plan_id,subscription_status,billing_interval,current_period_end,extra_conversations_balance,extra_agent_slots) VALUES($1,$2,'Chatvice PayPal Sandbox QA','starter','active','monthly',now()-interval '1 minute',0,0) ON CONFLICT(id) DO NOTHING",[merchantId,process.env.QA_BUYER_EMAIL || 'sandbox-qa@example.test']);
await pool.query("INSERT INTO platform_settings(id,key,value) VALUES('qa_rate','exchange_rate','16000'),('qa_plans','subscription_plans_custom',$1) ON CONFLICT DO NOTHING",[JSON.stringify({starter:{monthlyPrice:19,annualPrice:14}})]);
await pool.query('CREATE TABLE IF NOT EXISTS qa_paypal_webhooks(event_id text PRIMARY KEY,event_type text,response_code integer,attempts integer NOT NULL DEFAULT 1,received_at timestamptz NOT NULL DEFAULT now())');

const app=express();app.disable('x-powered-by');app.set('trust proxy',1);
app.use(express.json({limit:'128kb'}));app.use(express.urlencoded({extended:false,limit:'16kb'}));
app.use((_req,res,next)=>{res.set('Cache-Control','no-store');res.set('X-Robots-Tag','noindex, nofollow');next();});
const validToken=(value:string)=>timingSafeEqual(createHash('sha256').update(value).digest(),createHash('sha256').update(accessToken).digest());
const authorized=(req:express.Request)=>{
  const cookie=req.headers.cookie?.split(';').map(x=>x.trim()).find(x=>x.startsWith('__Host-chatvice-qa='))?.split('=').slice(1).join('=');
  const bearer=req.get('authorization')?.replace(/^Bearer /,'');return validToken(cookie || bearer || '');
};
const requireQa:express.RequestHandler=(req,res,next)=>{if(!authorized(req))return void res.status(401).json({error:'QA access required'});req.session={merchantId} as any;next();};
// This single-replica acceptance host has a global, bounded login budget.
let loginWindow=Date.now(),loginAttempts=0;
app.post('/qa/login', (req,res)=>{
  if(Date.now()-loginWindow>=15*60*1000){loginWindow=Date.now();loginAttempts=0;}
  if(++loginAttempts>20)return void res.status(429).json({error:'QA login rate limit reached'});
  if(req.get('origin')!==base.origin || !validToken(String(req.body?.token || '')))return void res.status(401).json({error:'QA access denied'});
  res.cookie('__Host-chatvice-qa',accessToken,{httpOnly:true,secure:true,sameSite:'lax',path:'/',maxAge:4*3600000});res.json({ok:true});
});
app.get('/api/health',async(_req,res)=>{await pool.query('SELECT 1');res.json({status:'ok',mode:'sandbox',fixture:'20261203'});});
app.get('/qa/status',requireQa,async(_req,res)=>{
  const [intents,captures,subscriptions,webhooks,merchant,journal,receipts]=await Promise.all([
    pool.query('SELECT id,mode,provider_order_id,amount_minor,currency,status,result,created_at FROM payment_intents_v2 WHERE merchant_id=$1 ORDER BY created_at DESC LIMIT 20',[merchantId]),
    pool.query('SELECT mode,capture_id,intent_id,transaction_id,amount_minor,currency FROM payment_captures_v2 WHERE intent_id IN (SELECT id FROM payment_intents_v2 WHERE merchant_id=$1)',[merchantId]),
    pool.query('SELECT mode,provider_subscription_id,status,amount_minor,currency FROM payment_subscriptions_v2 WHERE merchant_id=$1 ORDER BY created_at DESC',[merchantId]),
    pool.query('SELECT * FROM qa_paypal_webhooks ORDER BY received_at DESC LIMIT 30'),
    pool.query('SELECT subscription_plan_id,current_period_end,paypal_subscription_id,extra_conversations_balance FROM merchants WHERE id=$1',[merchantId]),
    pool.query('SELECT COUNT(*)::int AS count FROM payment_transactions WHERE merchant_id=$1',[merchantId]),
    pool.query('SELECT COUNT(*)::int AS count FROM payment_receipt_outbox_v2')]);
  res.json({mode:'sandbox',intents:intents.rows,captures:captures.rows,subscriptions:subscriptions.rows,webhooks:webhooks.rows,merchant:merchant.rows[0],liveJournalCount:journal.rows[0].count,receiptCount:receipts.rows[0].count});
});
app.use('/api/paypal/webhook',(req,res,next)=>{
  const id=req.body?.id,type=req.body?.event_type;
  res.on('finish',()=>{if(typeof id==='string'&&id.length<=128&&typeof type==='string'&&type.length<=128)pool.query('INSERT INTO qa_paypal_webhooks(event_id,event_type,response_code) VALUES($1,$2,$3) ON CONFLICT(event_id) DO UPDATE SET response_code=$3,attempts=qa_paypal_webhooks.attempts+1,received_at=now()',[id,type,res.statusCode]).catch(()=>console.error('QA_WEBHOOK_AUDIT_FAILED'));});next();
});
const {registerPaymentRoutes}=await import('../server/payments/routes');
registerPaymentRoutes(app,{requireMerchant:requireQa,requireAdmin:requireQa});
app.use('/qa-assets',express.static('dist/paypal-sandbox'));
const html=await readFile('dist/paypal-sandbox/index.html','utf8');
app.get(['/', '/dashboard/billing'],(_req,res)=>res.type('html').send(html));
app.listen(Number(process.env.PORT || 8080),'0.0.0.0',()=>console.log('PAYPAL_SANDBOX_ACCEPTANCE_READY'));
