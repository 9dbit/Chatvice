import pg from 'pg';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';

const version='customer-email-auth-20261201';
const sql=await readFile(new URL('../migrations/20261201_customer_email_auth.sql',import.meta.url),'utf8');
const checksum=createHash('sha256').update(sql).digest('hex');
const tables=['customer_email_identities','customer_auth_challenges','customer_auth_limits'];
async function verified(client){
  const columns=await client.query(`SELECT table_name,column_name,data_type,is_nullable FROM information_schema.columns
    WHERE table_schema=current_schema() AND table_name=ANY($1)`,[['customers',...tables]]);
  const has=(table,column,type,nullable)=>columns.rows.some(r=>r.table_name===table&&r.column_name===column&&r.data_type===type&&r.is_nullable===nullable);
  const checks=[has('customers','phone_number','text','YES'),has('customers','auth_version','integer','NO'),
    has('customer_email_identities','customer_id','character varying','NO'),has('customer_email_identities','email','text','NO'),
    has('customer_email_identities','verified_at','timestamp with time zone','NO'),
    has('customer_auth_challenges','id','uuid','NO'),has('customer_auth_challenges','code_hash','text','NO'),
    has('customer_auth_challenges','eligible','boolean','NO'),has('customer_auth_challenges','expires_at','timestamp with time zone','NO'),
    has('customer_auth_challenges','attempts','integer','NO'),has('customer_auth_challenges','grant_hash','text','YES'),
    has('customer_auth_limits','key_hash','text','NO'),has('customer_auth_limits','window_start','timestamp with time zone','NO')];
  if(checks.some(x=>!x))return false;
  const unique=await client.query(`SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
    WHERE conrelid='customer_email_identities'::regclass AND contype='u'`);
  return unique.rows.some(r=>r.definition==='UNIQUE (email)');
}
export async function runCustomerAuthMigration(pool,{apply=false,expectedDatabase}={}){
  if(!expectedDatabase)throw new Error('An explicit expected database name is required');
  const c=await pool.connect();let began=false;
  try{
    if((await c.query('SELECT current_database() AS name')).rows[0].name!==expectedDatabase)throw new Error('Database identity mismatch');
    if(!apply)return {ready:await verified(c),changed:false};
    await c.query('BEGIN');began=true;
    await c.query("SELECT pg_advisory_xact_lock(hashtextextended('customer-email-auth-migration',0))");
    const history=await c.query("SELECT to_regclass('customer_auth_migrations') IS NOT NULL AS present");
    if(history.rows[0].present){
      const prior=await c.query('SELECT checksum FROM customer_auth_migrations WHERE version=$1',[version]);
      if(prior.rowCount){
        if(prior.rows[0].checksum!==checksum)throw new Error('Migration checksum mismatch');
        if(!await verified(c))throw new Error('Previously installed schema drifted');
        await c.query('COMMIT');return {ready:true,changed:false};
      }
    }
    const present=await c.query('SELECT table_name FROM information_schema.tables WHERE table_schema=current_schema() AND table_name=ANY($1)',[tables]);
    if(present.rowCount)throw new Error('Refusing untracked authentication schema; review provenance first');
    const base=await c.query("SELECT column_name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='customers' AND column_name=ANY($1)",[['id','phone_number','email','pin_code']]);
    if(base.rowCount!==4)throw new Error('Unexpected customer base schema');
    // Runner owns the one transaction, including immutable migration history.
    await c.query(sql.replace(/^BEGIN;\s*$/m,'').replace(/^COMMIT;\s*$/m,''));
    if(!await verified(c))throw new Error('Authentication schema readback failed');
    await c.query('CREATE TABLE IF NOT EXISTS customer_auth_migrations(version text PRIMARY KEY,checksum text NOT NULL,applied_at timestamptz NOT NULL DEFAULT now())');
    await c.query('INSERT INTO customer_auth_migrations(version,checksum) VALUES($1,$2)',[version,checksum]);
    await c.query('COMMIT');return {ready:true,changed:true};
  }catch(e){if(began)await c.query('ROLLBACK');throw e;}finally{c.release();}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  let pool;
  try{
    const args=process.argv.slice(2);const apply=args[0]==='--apply'&&args[1]===version;
    if(!apply&&args[0]!=='--check')throw new Error('Use --check or --apply customer-email-auth-20261201');
    const offset=apply?2:1;
    if(args[offset]!=='--expect-database'||args.length!==offset+2)throw new Error('Supply --expect-database with the exact target database name');
    if(!process.env.DATABASE_URL)throw new Error('DATABASE_URL is required');
    pool=new pg.Pool({connectionString:process.env.DATABASE_URL,max:1,connectionTimeoutMillis:10000});
    const result=await runCustomerAuthMigration(pool,{apply,expectedDatabase:args[offset+1]});
    console.log(JSON.stringify({migration:version,...result}));if(!result.ready)process.exitCode=2;
  }catch(e){
    const safe=['Database identity mismatch','Migration checksum mismatch','Previously installed schema drifted','Refusing untracked authentication schema; review provenance first','Unexpected customer base schema','Authentication schema readback failed'];
    console.error(safe.includes(e.message)?e.message:'Customer authentication migration could not complete; check target, command and database access.');process.exitCode=1;
  }finally{await pool?.end();}
}
