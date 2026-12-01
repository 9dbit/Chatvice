import pg from 'pg';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

const version='20261201_payment_engine';
const check=process.argv.includes('--check');
const sql=await readFile(new URL('../migrations/20261201_payment_engine.sql',import.meta.url),'utf8');
const checksum=createHash('sha256').update(sql).digest('hex');
const columns={
  payment_intents_v2:['id','merchant_id','provider','mode','credential_version','provider_order_id','provider_merchant_id','request_key','currency','amount_minor','amount_idr','snapshot','status','result','expires_at','created_at','updated_at'],
  payment_provider_events_v2:['provider','mode','event_id','intent_id','payload_hash','created_at'],
  payment_captures_v2:['provider','mode','capture_id','intent_id','transaction_id','amount_minor','currency','created_at'],
  payment_receipt_outbox_v2:['id','transaction_id','payload','attempts','next_attempt_at','lease_until','sent_at','last_error','created_at'],
  payment_subscriptions_v2:['provider','mode','provider_subscription_id','merchant_id','provider_plan_id','currency','amount_minor','snapshot','status','created_at'],
  payment_legacy_gateway_bindings:['external_order_id','gateway_id','created_at'],
  payment_subscription_reservations_v2:['merchant_id','mode','intent_id'],
};
const uniqueKeys={
  payment_intents_v2:[['id'],['merchant_id','provider','mode','request_key'],['provider','mode','provider_order_id']],
  payment_provider_events_v2:[['provider','mode','event_id']],
  payment_captures_v2:[['provider','mode','capture_id'],['intent_id']],
  payment_receipt_outbox_v2:[['id'],['transaction_id']],
  payment_subscriptions_v2:[['provider','mode','provider_subscription_id']],
  payment_legacy_gateway_bindings:[['external_order_id']],
  payment_subscription_reservations_v2:[['merchant_id','mode']],
};
const nullable=new Set(['payment_intents_v2.provider_order_id','payment_intents_v2.provider_merchant_id','payment_intents_v2.result','payment_provider_events_v2.intent_id','payment_receipt_outbox_v2.lease_until','payment_receipt_outbox_v2.sent_at','payment_receipt_outbox_v2.last_error']);
const integerColumns=new Set(['amount_minor','amount_idr','attempts']);
const jsonColumns=new Set(['snapshot','payload','result']);
const varcharColumns=new Set(['id','merchant_id','gateway_id','intent_id','transaction_id']);
const timeColumns=new Set(['expires_at','created_at','updated_at','next_attempt_at','lease_until','sent_at']);
const typeFor=name=>integerColumns.has(name)?'integer':jsonColumns.has(name)?'jsonb':varcharColumns.has(name)?'character varying(32)':timeColumns.has(name)?'timestamp with time zone':'text';
const fail=code=>{throw Object.assign(new Error(code),{safeCode:code});};
let pool,client;
try {
  if (!process.env.DATABASE_URL || !process.env.PAYMENT_DATABASE_NAME) fail('PAYMENT_DATABASE_TARGET_REQUIRED');
  let databaseName;
  try {databaseName=decodeURIComponent(new URL(process.env.DATABASE_URL).pathname.slice(1));} catch {fail('PAYMENT_DATABASE_TARGET_INVALID');}
  if (databaseName!==process.env.PAYMENT_DATABASE_NAME) fail('PAYMENT_DATABASE_TARGET_MISMATCH');
  if (!check && process.env.PAYMENT_SCHEMA_APPLY!==version) fail('PAYMENT_SCHEMA_APPLY_REQUIRED');
  pool=new pg.Pool({connectionString:process.env.DATABASE_URL,max:1,connectionTimeoutMillis:10000});
  client=await pool.connect();
  await client.query(check?'BEGIN READ ONLY':'BEGIN');
  if (!check) await client.query("SELECT pg_advisory_xact_lock(hashtext('chatvice:payment-schema'))");
  const history=(await client.query("SELECT to_regclass('public.payment_engine_migrations') AS name")).rows[0].name;
  const present=(await client.query('SELECT table_name FROM information_schema.tables WHERE table_schema=\'public\' AND table_name=ANY($1::text[])',[Object.keys(columns)])).rows;
  if (!history && present.length) fail('UNTRACKED_TABLES');
  if (!history && check) fail('MIGRATION_REQUIRED');
  if (!history) await client.query('CREATE TABLE payment_engine_migrations(version text PRIMARY KEY,checksum text NOT NULL,applied_at timestamptz NOT NULL DEFAULT now())');
  const hasChecksum=(await client.query("SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='payment_engine_migrations' AND column_name='checksum'")).rowCount;
  if (!hasChecksum) fail('UNTRACKED_HISTORY');
  const applied=(await client.query('SELECT checksum FROM payment_engine_migrations WHERE version=$1',[version])).rows[0];
  if (applied && applied.checksum!==checksum) fail('CHECKSUM_MISMATCH');
  if (!applied && present.length) fail('UNTRACKED_TABLES');
  if (!applied) {
    if (check) fail('MIGRATION_REQUIRED');
    await client.query(sql);
    await client.query('INSERT INTO payment_engine_migrations(version,checksum) VALUES($1,$2)',[version,checksum]);
  }
  for (const [table,expected] of Object.entries(columns)) {
    const actual=(await client.query("SELECT a.attname AS name,format_type(a.atttypid,a.atttypmod) AS type,a.attnotnull AS required FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname=$1 AND a.attnum>0 AND NOT a.attisdropped ORDER BY a.attnum",[table])).rows;
    if (actual.length!==expected.length || actual.some((column,index)=>column.name!==expected[index] || column.type!==typeFor(column.name) || column.required===nullable.has(table+'.'+column.name))) fail('COLUMN_DRIFT');
    const keys=(await client.query("SELECT array_agg(a.attname::text ORDER BY a.attname) AS names FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid JOIN pg_namespace n ON n.oid=t.relnamespace CROSS JOIN LATERAL unnest(c.conkey) AS k(attnum) JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum=k.attnum WHERE n.nspname='public' AND t.relname=$1 AND c.contype IN ('p','u') GROUP BY c.oid",[table])).rows.map(row=>row.names.join(',')).sort();
    const required=uniqueKeys[table].map(key=>[...key].sort().join(',')).sort();
    if (JSON.stringify(keys)!==JSON.stringify(required)) fail('UNIQUENESS_DRIFT');
  }
  const constraints=(await client.query("SELECT t.relname AS table_name,c.contype,pg_get_constraintdef(c.oid) AS definition FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid JOIN pg_namespace n ON n.oid=t.relnamespace WHERE n.nspname='public' AND t.relname=ANY($1::text[]) AND c.contype IN ('f','c') AND c.convalidated",[Object.keys(columns)])).rows;
  const references=[['payment_intents_v2','merchant_id','merchants'],['payment_captures_v2','intent_id','payment_intents_v2'],['payment_subscriptions_v2','merchant_id','merchants'],['payment_legacy_gateway_bindings','gateway_id','payment_gateways'],['payment_subscription_reservations_v2','merchant_id','merchants'],['payment_subscription_reservations_v2','intent_id','payment_intents_v2']];
  for (const [table,column,target] of references) if (!constraints.some(item=>item.table_name===table && item.contype==='f' && item.definition===`FOREIGN KEY (${column}) REFERENCES ${target}(id)`)) fail('REFERENCE_DRIFT');
  const expectedChecks=["CHECK ((provider = ANY (ARRAY['paypal'::text, 'e2pay'::text])))","CHECK ((mode = ANY (ARRAY['sandbox'::text, 'live'::text])))","CHECK ((currency = ANY (ARRAY['USD'::text, 'IDR'::text])))",'CHECK ((amount_minor > 0))','CHECK ((amount_idr > 0))'];
  if (constraints.length!==11 || expectedChecks.some(expected=>!constraints.some(item=>item.table_name==='payment_intents_v2' && item.contype==='c' && item.definition.replace(/\s+/g,' ')===expected))) fail('CHECK_DRIFT');
  await client.query('COMMIT');
  console.log(check?'PAYMENT_SCHEMA_CHECK_OK':'PAYMENT_SCHEMA_READY');
} catch(error) {
  if (client) await client.query('ROLLBACK').catch(()=>{});
  console.error(error.safeCode || 'PAYMENT_SCHEMA_OPERATION_FAILED');
  process.exitCode=1;
} finally {if(client)client.release();if(pool)await pool.end();}
