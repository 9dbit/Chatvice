import test from "node:test";
import assert from "node:assert/strict";
import {createHash,createHmac,randomUUID} from "node:crypto";
import {spawnSync} from "node:child_process";
import pg from "pg";
import express from "express";

if(process.env.CHATVICE_MAIL_INTEGRATION_DB!=="isolated-ci" || !process.env.DATABASE_URL ||
  !["127.0.0.1","localhost"].includes(new URL(process.env.DATABASE_URL).hostname))
  throw Error("Disposable local Mail authentication delivery database required");
const base=new URL(process.env.DATABASE_URL),name="mail_customer_auth_"+randomUUID().replace(/-/g,"");
const admin=new pg.Pool({connectionString:base.href,max:1});
await admin.query('CREATE DATABASE "'+name+'"');
const dbUrl=new URL(base.href);dbUrl.pathname="/"+name;
const secret="a7".repeat(32),tenant="customer_auth_ci";
Object.assign(process.env,{
  DATABASE_URL:dbUrl.href,CHATVICE_MAIL_APP_ROLE:"isolated-mail",CHATVICE_MAIL_ENABLED:"true",
  CHATVICE_MAIL_CUSTOMER_AUTH_ENABLED:"true",CHATVICE_MAIL_SERVICE_SECRET:secret,
  CHATVICE_MAIL_CUSTOMER_AUTH_FROM:"hello@chatvice.app",CHATVICE_MAIL_INITIAL_TENANT:tenant,
  CHATVICE_MAIL_ENCRYPTION_KEY:"b9".repeat(32),CHATVICE_MAIL_OUTBOUND_ENABLED:"true",
  CHATVICE_MAIL_PROVIDER:"resend",RESEND_API_KEY:"re_synthetic_customer_auth_not_live",
});
const installed=spawnSync("node",["scripts/mail-app-schema.mjs"],{encoding:"utf8",env:{...process.env,
  CHATVICE_MAIL_SCHEMA_INSTALL:"reviewed-isolated-only",CHATVICE_MAIL_SCHEMA_EXPECTED_HOST:base.hostname,
  CHATVICE_MAIL_QA_BOOTSTRAP:"false"}});
assert.equal(installed.status,0,installed.stderr);
const {pool}=await import("../db");
const {registerCustomerAuthDelivery,processCustomerAuthOutboxOnce,CUSTOMER_AUTH_SEND_PATH}=await import("./customer-auth");
const domain=randomUUID();
await pool.query(`INSERT INTO mail_domains(id,tenant_id,domain,status,verification_token)
  VALUES($1,$2,'chatvice.app','verified','fixture')`,[domain,tenant]);
const app=express();registerCustomerAuthDelivery(app);app.use(express.json());
app.use((_error:unknown,_req:express.Request,res:express.Response,_next:express.NextFunction)=>
  res.status(400).json({error:"Request could not be processed"}));
const server=app.listen(0,"127.0.0.1");await new Promise<void>(resolve=>server.once("listening",resolve));
const host="http://127.0.0.1:"+(server.address() as any).port;
const originalFetch=globalThis.fetch;
type Recorded={body:string;key:string};
const outbound:Recorded[]=[],dedup=new Map<string,string>();
let providerMode:"ok"|"retry"|"terminal"|"network"|"gate"|"malformed"="ok";
let providerEntered:()=>void=()=>{},releaseProvider:()=>void=()=>{};
let logicalDeliveries=0;
globalThis.fetch=(async(url:any,options:any={})=>{
  assert.equal(String(url),"https://api.resend.com/emails","no unmocked external request is permitted");
  const key=options.headers["Idempotency-Key"] as string;
  outbound.push({body:options.body,key});
  if(providerMode==="gate"){
    providerEntered();await new Promise<void>(resolve=>{releaseProvider=resolve;});
  }
  if(providerMode==="network")throw new Error("synthetic provider failure must never expose recipient@example.invalid or 654321");
  if(providerMode==="retry" || providerMode==="terminal")return new Response(JSON.stringify({
    error:"private provider body recipient@example.invalid 654321"}),{status:providerMode==="retry"?429:400});
  if(providerMode==="malformed")return new Response("not-json-provider-body",{status:200});
  if(!dedup.has(key)){dedup.set(key,"synthetic-provider-"+(++logicalDeliveries));}
  return new Response(JSON.stringify({id:dedup.get(key)}),{status:200,headers:{"Content-Type":"application/json"}});
}) as typeof fetch;
const payload=(overrides:Record<string,unknown>={})=>({version:1,idempotencyKey:randomUUID(),purpose:"login",
  to:"recipient@example.invalid",code:"654321",expiresAt:new Date(Date.now()+5*60000).toISOString(),...overrides});
function signed(raw:string,nonce=randomUUID(),timestamp=String(Math.floor(Date.now()/1000))){
  const canonical=["POST",CUSTOMER_AUTH_SEND_PATH,timestamp,nonce,createHash("sha256").update(raw).digest("hex")].join("\n");
  return {"Content-Type":"application/json","X-Chatvice-Timestamp":timestamp,"X-Chatvice-Nonce":nonce,
    "X-Chatvice-Signature":createHmac("sha256",secret).update(canonical).digest("hex")};
}
const request=(input:unknown,headers:Record<string,string>={},suffix="")=>{
  const raw=typeof input==="string"?input:JSON.stringify(input);
  return originalFetch(host+CUSTOMER_AUTH_SEND_PATH+suffix,{method:"POST",body:raw,headers:{...signed(raw),...headers}});
};
const rows=()=>pool.query("SELECT * FROM mail_customer_auth_deliveries ORDER BY created_at,id");
test.beforeEach(async()=>{
  await pool.query("TRUNCATE mail_customer_auth_deliveries,mail_customer_auth_nonces");
  await pool.query("UPDATE mail_domains SET status='verified' WHERE id=$1",[domain]);
  outbound.length=0;dedup.clear();logicalDeliveries=0;providerMode="ok";
});

test("rejects unauthenticated/browser/tampered/unbounded requests and fails closed without configuration",async()=>{
  for(const [setting,value] of [["CHATVICE_MAIL_CUSTOMER_AUTH_ENABLED","false"],["CHATVICE_MAIL_SERVICE_SECRET",""],
    ["CHATVICE_MAIL_CUSTOMER_AUTH_FROM","attacker@outside.example"],["CHATVICE_MAIL_OUTBOUND_ENABLED","false"]]){
    const before=process.env[setting];process.env[setting]=value;
    try{assert.equal((await request(payload())).status,503);}finally{process.env[setting]=before;}
  }
  assert.equal((await request(payload(),{"X-Chatvice-Signature":"0".repeat(64),Cookie:"admin=synthetic"})).status,401);
  assert.equal((await request(payload(),{Origin:"https://chatvice.app"})).status,400);
  assert.equal((await request(payload(),{},"?ignored=1")).status,400);
  assert.equal((await request(payload(),{"Content-Type":"text/plain"})).status,400);
  const raw=JSON.stringify(payload());
  assert.equal((await request(raw+" ",signed(raw))).status,401,"raw bytes must match the signed body");
  for(const change of [{purpose:"newsletter"},{code:"1234567"},{code:654321},{to:"Recipient@example.invalid"},
    {to:"a@example.invalid\r\nBcc: attacker@example.invalid"},{from:"hello@chatvice.app"},{html:"arbitrary"},
    {subject:"arbitrary"},{expiresAt:new Date(Date.now()-1000).toISOString()},
    {expiresAt:new Date(Date.now()+11*60000).toISOString()}]){
    const response=await request(payload(change));assert.equal(response.status,400,JSON.stringify(change));
    assert.ok(!(await response.text()).includes("654321"));
  }
  assert.equal((await request("x".repeat(2049))).status,400);
  await pool.query("UPDATE mail_domains SET status='pending' WHERE id=$1",[domain]);
  assert.equal((await request(payload())).status,503);
  assert.equal((await rows()).rowCount,0);assert.equal(outbound.length,0);
});

test("queues encrypted fixed-purpose mail once and preserves idempotency after delivery",async()=>{
  const data=payload({purpose:"pin_reset"}),raw=JSON.stringify(data),headers=signed(raw);
  const first=await request(raw,headers);assert.equal(first.status,202);
  const accepted=await first.json();assert.equal(accepted.accepted,true);
  assert.match(accepted.deliveryId,/^[0-9a-f-]{36}$/);
  const stored=(await rows()).rows[0];
  assert.ok(stored.encrypted_payload.startsWith("cvenc1."));
  assert.ok(!JSON.stringify(stored).includes("recipient@example.invalid"));
  assert.ok(!JSON.stringify(stored).includes('"code":"654321"'));
  assert.equal((await request(raw,headers)).status,409,"nonce replay is rejected atomically");
  const duplicate=await request(raw);assert.equal(duplicate.status,202);
  assert.deepEqual(await duplicate.json(),accepted);
  assert.equal((await request({...data,code:"123456"})).status,409);
  assert.equal((await rows()).rowCount,1);
  assert.deepEqual(await processCustomerAuthOutboxOnce(),{sent:1,failed:0,expired:0});
  assert.equal(outbound.length,1);
  const mail=JSON.parse(outbound[0].body);
  assert.equal(mail.from,"hello@chatvice.app");assert.deepEqual(mail.to,["recipient@example.invalid"]);
  assert.deepEqual(mail.cc,[]);assert.deepEqual(mail.bcc,[]);assert.equal(mail.html,undefined);
  assert.equal(mail.subject,"Kode verifikasi Chatvice");assert.ok(mail.text.includes("654321"));
  assert.ok(mail.text.includes("mengatur ulang PIN"));
  const delivered=(await rows()).rows[0];
  assert.equal(delivered.status,"sent");assert.equal(delivered.encrypted_payload,null);
  const after=await request(raw);assert.equal(after.status,202);assert.deepEqual(await after.json(),accepted);
  await processCustomerAuthOutboxOnce();assert.equal(outbound.length,1);
});

test("concurrent requests and workers cannot duplicate a challenge delivery",async()=>{
  const data=payload();
  const responses=await Promise.all(Array.from({length:8},()=>request(data)));
  assert.deepEqual(responses.map(r=>r.status),Array(8).fill(202));
  const ids=await Promise.all(responses.map(async r=>(await r.json()).deliveryId));
  assert.equal(new Set(ids).size,1);assert.equal((await rows()).rowCount,1);
  providerMode="gate";
  const started=new Promise<void>(resolve=>{providerEntered=resolve;});
  const first=processCustomerAuthOutboxOnce();await started;
  assert.deepEqual(await processCustomerAuthOutboxOnce(),{sent:0,failed:0,expired:0});
  releaseProvider();assert.deepEqual(await first,{sent:1,failed:0,expired:0});
  assert.equal(outbound.length,1);assert.equal(logicalDeliveries,1);
});

test("nonce and recipient limits are atomic under concurrent instances",async()=>{
  const data=payload(),raw=JSON.stringify(data),headers=signed(raw);
  const repeated=await Promise.all([request(raw,headers),request(raw,headers)]);
  assert.deepEqual(repeated.map(r=>r.status).sort(),[202,409]);
  const burst=await Promise.all(Array.from({length:5},()=>request(payload())));
  assert.equal(burst.filter(r=>r.status===202).length,4);
  assert.equal(burst.filter(r=>r.status===429).length,1);
  assert.equal((await rows()).rowCount,5);
});

test("transient provider errors retry identical payload/key; terminal errors remove secrets",async()=>{
  const data=payload();assert.equal((await request(data)).status,202);
  providerMode="retry";
  assert.deepEqual(await processCustomerAuthOutboxOnce(),{sent:0,failed:0,expired:0});
  assert.equal((await rows()).rows[0].status,"queued");
  await pool.query("UPDATE mail_customer_auth_deliveries SET next_attempt_at=now()");
  providerMode="network";await processCustomerAuthOutboxOnce();
  assert.equal((await rows()).rows[0].status,"queued");
  await pool.query("UPDATE mail_customer_auth_deliveries SET next_attempt_at=now()");
  providerMode="malformed";await processCustomerAuthOutboxOnce();
  assert.equal((await rows()).rows[0].status,"queued","an ambiguous provider success remains retryable");
  await pool.query("UPDATE mail_customer_auth_deliveries SET next_attempt_at=now()");
  providerMode="ok";assert.equal((await processCustomerAuthOutboxOnce()).sent,1);
  assert.equal(new Set(outbound.map(r=>r.key)).size,1);assert.equal(new Set(outbound.map(r=>r.body)).size,1);
  const failing=payload({to:"second@example.invalid"});assert.equal((await request(failing)).status,202);
  providerMode="terminal";assert.equal((await processCustomerAuthOutboxOnce()).failed,1);
  const failed=(await rows()).rows.find(r=>r.idempotency_key===failing.idempotencyKey);
  assert.equal(failed.encrypted_payload,null);assert.equal(failed.status,"failed");
  const retry=await request(failing);assert.equal(retry.status,503);
  assert.deepEqual(await retry.json(),{error:"Authentication delivery unavailable"});
});

test("stale sending leases recover with the original provider idempotency key",async()=>{
  const data=payload();await request(data);
  const id=(await rows()).rows[0].id,key="chatvice-mail/"+id;
  dedup.set(key,"synthetic-provider-already-accepted");logicalDeliveries=1;
  await pool.query(`UPDATE mail_customer_auth_deliveries SET status='sending',claim_token=$1,
    lock_acquired_at=now()-interval '61 seconds',attempt_count=1`,[randomUUID()]);
  assert.equal((await processCustomerAuthOutboxOnce()).sent,1);
  assert.equal(outbound[0].key,key);assert.equal(logicalDeliveries,1);
  assert.equal((await rows()).rows[0].provider_message_id,"synthetic-provider-already-accepted");
});

test("expired codes and revoked senders never reach the provider",async()=>{
  await request(payload());
  await pool.query(`UPDATE mail_customer_auth_deliveries SET created_at=now()-interval '20 minutes',expires_at=now()-interval '1 second'`);
  assert.equal((await processCustomerAuthOutboxOnce()).expired,1);
  assert.equal((await rows()).rows[0].encrypted_payload,null);assert.equal(outbound.length,0);
  await request(payload());
  await pool.query("UPDATE mail_domains SET status='pending' WHERE id=$1",[domain]);
  assert.equal((await processCustomerAuthOutboxOnce()).failed,1);assert.equal(outbound.length,0);
});

test("tampered ciphertext and exhausted retries fail without leaking or retaining code material",async()=>{
  await request(payload());
  await pool.query("UPDATE mail_customer_auth_deliveries SET encrypted_payload='untrusted-plaintext-code-654321'");
  assert.equal((await processCustomerAuthOutboxOnce()).failed,1);assert.equal(outbound.length,0);
  assert.equal((await rows()).rows[0].encrypted_payload,null);
  await request(payload({to:"another@example.invalid"}));
  await pool.query("UPDATE mail_customer_auth_deliveries SET attempt_count=7 WHERE status='queued'");
  providerMode="retry";assert.equal((await processCustomerAuthOutboxOnce()).failed,1);
  assert.ok((await rows()).rows.every(row=>row.encrypted_payload===null));
});

test.after(async()=>{
  globalThis.fetch=originalFetch;
  await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
  await pool.end();
  await admin.query('DROP DATABASE "'+name+'"');await admin.end();
});
