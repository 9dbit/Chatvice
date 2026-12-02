import {before,after,beforeEach,test} from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {EventEmitter} from "node:events";
import type {WebSocket} from "ws";
import pg from "pg";
import bcrypt from "bcryptjs";
import express from "express";
import session from "express-session";
import request from "supertest";
import {CustomerAuthEngine,CustomerAuthError} from "../customerAuth";
import {registerCustomerAuthRoutes,customerSessionValid,customerChatSessionAccess,monitorCustomerSocket,allowCustomerSocketMessage,sendCustomerSocketMessage,stopCustomerSocketMonitor,customerAuthSchemaReady} from "../customerAuthRoutes";
import {customerMailConfigured,sendCustomerAuthMail,signCustomerMail,type CustomerAuthMail} from "../customerAuthMail";
import {runCustomerAuthMigration} from "../../scripts/customer-auth-schema.mjs";

const url=process.env.CUSTOMER_AUTH_TEST_DATABASE_URL;
if(!url)throw new Error("CUSTOMER_AUTH_TEST_DATABASE_URL must point to a disposable local database");
const parsed=new URL(url),database=parsed.pathname.slice(1);
if(!["localhost","127.0.0.1"].includes(parsed.hostname)||!database.endsWith("_test"))throw new Error("Refusing non-local or non-test database");
const pool=new pg.Pool({connectionString:url,max:20});
const sent:CustomerAuthMail[]=[];let failDelivery=false;
const engine=new CustomerAuthEngine(pool,async mail=>{sent.push(mail);if(failDelivery)throw new Error("synthetic failure");});
process.env.CUSTOMER_AUTH_OTP_SECRET="a".repeat(64);
process.env.CHATVICE_MAIL_SERVICE_SECRET="b".repeat(64);
process.env.CHATVICE_MAIL_SERVICE_URL="https://mail.example.test";
process.env.CUSTOMER_EMAIL_AUTH_ENABLED="true";
process.env.NODE_ENV="test";
const invalid=(error:unknown)=>error instanceof CustomerAuthError&&[400,401,403,409,429,503].includes(error.status);
const unlock=()=>pool.query("UPDATE customer_auth_challenges SET created_at=now()-interval '61 seconds'");
async function legacy(id="cust_legacy",email="historical@example.test") {
  const hash=await bcrypt.hash("123456",10);
  await pool.query("INSERT INTO customers(id,phone_number,email,pin_code,is_profile_completed) VALUES($1,$2,$3,$4,true)",[id,"+6281"+id.replace(/\D/g,"")+"123456",email,hash]);return id;
}
async function linked(id="cust_linked",email="linked@example.test") {
  await legacy(id,email);await pool.query("INSERT INTO customer_email_identities(customer_id,email) VALUES($1,$2)",[id,email]);return id;
}
function app() {
  const a=express();a.set("trust proxy",true);a.use(express.json());
  a.use(session({secret:"synthetic-test-session-secret-at-least-32",resave:false,saveUninitialized:false}));
  registerCustomerAuthRoutes(a,pool,engine);
  a.get("/api/customer/me",(req,res)=>req.session.userId?res.json({id:req.session.userId}):res.sendStatus(401));
  a.get("/api/session-media/test",(req,res)=>req.session.userId?res.sendStatus(200):res.sendStatus(401));
  a.get("/api/messages/:sessionId",(_req,res)=>res.json([]));a.post("/api/chat/ask",(_req,res)=>res.sendStatus(200));
  a.delete("/api/messages/:messageId/reactions",(_req,res)=>res.sendStatus(200));
  a.get("/uploads/:filename",(_req,res)=>res.send("synthetic attachment"));return a;
}
before(async()=>{
  await pool.query(`CREATE TABLE customers(id varchar(32) PRIMARY KEY,personal_id text UNIQUE,phone_number text UNIQUE NOT NULL,email text,
    display_name text,avatar_url text,pin_code text,is_phone_verified boolean DEFAULT false,is_profile_completed boolean DEFAULT false,
    notifications_enabled boolean DEFAULT true,created_at timestamptz DEFAULT now(),updated_at timestamptz DEFAULT now())`);
  assert.deepEqual(await runCustomerAuthMigration(pool,{expectedDatabase:database}),{ready:false,changed:false});
  assert.deepEqual(await runCustomerAuthMigration(pool,{apply:true,expectedDatabase:database}),{ready:true,changed:true});
  assert.deepEqual(await runCustomerAuthMigration(pool,{apply:true,expectedDatabase:database}),{ready:true,changed:false});
  await pool.query(`CREATE TABLE session(sid text PRIMARY KEY,sess jsonb,expire timestamptz);
    CREATE TABLE customer_store_chats(customer_id text,merchant_id text,session_id text);
    CREATE TABLE personal_chats(id text PRIMARY KEY,participant1_id text,participant2_id text);
    CREATE TABLE messages(id text PRIMARY KEY,session_id text);
    CREATE TABLE media_attachments(url text,session_id text)`);
});
beforeEach(async()=>{
  await pool.query("TRUNCATE customer_auth_challenges,customer_email_identities,customer_auth_limits,customers,session,customer_store_chats,personal_chats,messages,media_attachments CASCADE");
  sent.length=0;failDelivery=false;delete process.env.CUSTOMER_AUTH_PROXY_MODE;
});
after(async()=>{stopCustomerSocketMonitor();await pool.end();});

test("historical profile email is not promoted to recovery; legacy phone PIN remains valid",async()=>{
  await legacy();await legacy("cust_other1");await engine.request("historical@example.test","pin_reset","ip");
  assert.equal(sent.length,0);assert.equal((await engine.pinLogin("+6281123456","123456","ip")).id,"cust_legacy");
  await assert.rejects(engine.pinLogin("historical@example.test","123456","ip"),invalid);
});
test("signup normalizes email, stores only HMAC, and creates an account without fabricated phone identity",async()=>{
  const challenge=await engine.request("  New@Example.test ","signup","ip"),mail=sent[0];
  const row=(await pool.query("SELECT * FROM customer_auth_challenges WHERE id=$1",[challenge.challengeId])).rows[0];
  assert.equal(row.email,"new@example.test");assert.notEqual(row.code_hash,mail.code);assert.match(row.code_hash,/^[a-f0-9]{64}$/);
  const result=await engine.verify(challenge.challengeId,"signup",mail.code,"ip");
  assert.equal(result.customer?.email,"new@example.test");assert.equal(result.customer?.phone_number,null);
  assert.equal((await pool.query("SELECT email FROM customer_email_identities")).rows[0].email,"new@example.test");
  await assert.rejects(engine.verify(challenge.challengeId,"signup",mail.code,"ip"),invalid);
});
test("concurrent verification consumes a challenge exactly once",async()=>{
  const challenge=await engine.request("concurrent@example.test","signup","ip");
  const results=await Promise.allSettled(Array.from({length:12},()=>engine.verify(challenge.challengeId,"signup",sent[0].code,"ip")));
  assert.equal(results.filter(r=>r.status==="fulfilled").length,1);assert.equal((await pool.query("SELECT count(*)::int AS n FROM customers")).rows[0].n,1);
});
test("purpose, expiry and five committed failed guesses prevent code reuse",async()=>{
  const challenge=await engine.request("guess@example.test","signup","ip"),code=sent[0].code;
  await assert.rejects(engine.verify(challenge.challengeId,"login",code,"ip"),invalid);
  const wrong=code==="000000"?"000001":"000000";
  for(let n=0;n<5;n++)await assert.rejects(engine.verify(challenge.challengeId,"signup",wrong,"ip"),invalid);
  assert.equal((await pool.query("SELECT attempts FROM customer_auth_challenges WHERE id=$1",[challenge.challengeId])).rows[0].attempts,5);
  await assert.rejects(engine.verify(challenge.challengeId,"signup",code,"ip"),invalid);
  const expired=await engine.request("expired@example.test","signup","ip");
  await pool.query("UPDATE customer_auth_challenges SET expires_at=now()-interval '1 second' WHERE id=$1",[expired.challengeId]);
  await assert.rejects(engine.verify(expired.challengeId,"signup",sent[1].code,"ip"),invalid);
});
test("email enrollment requires the authenticated owner and revokes prior authorization",async()=>{
  const id=await legacy(),actor={id,version:0};
  const stale=await engine.request("stale@example.test","link_email","ip",actor);
  const next=await engine.request("verified@example.test","link_email","ip",actor),code=sent[1].code;
  await assert.rejects(engine.verify(next.challengeId,"link_email",code,"ip","different-customer"),invalid);
  const result=await engine.verify(next.challengeId,"link_email",code,"ip",id);
  assert.equal(result.linked,true);assert.equal(result.customer?.auth_version,1);
  assert.equal(await customerSessionValid(pool,{userId:id,userType:"customer",customerAuthVersion:0}),false);
  await assert.rejects(engine.verify(stale.challengeId,"link_email",sent[0].code,"ip",id),invalid);
});
test("a verified email cannot be linked to another account",async()=>{
  const owner=await linked(),other=await legacy("cust_other1");
  const challenge=await engine.request("linked@example.test","link_email","ip",{id:other,version:0});
  assert.equal(sent.length,0);await assert.rejects(engine.verify(challenge.challengeId,"link_email","123456","ip",other),invalid);
  assert.equal((await pool.query("SELECT customer_id FROM customer_email_identities WHERE email=$1",["linked@example.test"])).rows[0].customer_id,owner);
});
test("PIN reset uses a restricted expiring single-use proof and revokes all prior sessions",async()=>{
  const id=await linked(),challenge=await engine.request("linked@example.test","pin_reset","ip");
  const result=await engine.verify(challenge.challengeId,"pin_reset",sent[0].code,"ip");
  assert.equal(result.customer,undefined);assert.ok(result.resetProof);
  const grant=(await pool.query("SELECT grant_hash,grant_expires_at FROM customer_auth_challenges WHERE id=$1",[challenge.challengeId])).rows[0];
  assert.notEqual(grant.grant_hash,result.resetProof);assert.ok(new Date(grant.grant_expires_at).getTime()<=Date.now()+5*60_000);
  await engine.resetPin(challenge.challengeId,result.resetProof!,"654321");
  assert.equal(await customerSessionValid(pool,{userId:id,userType:"customer",customerAuthVersion:0}),false);
  await assert.rejects(engine.resetPin(challenge.challengeId,result.resetProof!,"111111"),invalid);
  await assert.rejects(engine.pinLogin("linked@example.test","123456","ip"),invalid);
  assert.equal((await engine.pinLogin("linked@example.test","654321","ip")).id,id);
});
test("resending a reset code invalidates a pending reset grant",async()=>{
  await linked();const challenge=await engine.request("linked@example.test","pin_reset","ip");
  const result=await engine.verify(challenge.challengeId,"pin_reset",sent[0].code,"ip");
  await unlock();await engine.request("linked@example.test","pin_reset","ip");
  await assert.rejects(engine.resetPin(challenge.challengeId,result.resetProof!,"654321"),invalid);
});
test("delivery failure consumes the challenge and cannot authenticate",async()=>{
  failDelivery=true;await assert.rejects(engine.request("failed@example.test","signup","ip"),invalid);
  const mail=sent[0],row=(await pool.query("SELECT consumed_at,delivered_at FROM customer_auth_challenges WHERE id=$1",[mail.idempotencyKey])).rows[0];
  assert.ok(row.consumed_at);assert.equal(row.delivered_at,null);await assert.rejects(engine.verify(mail.idempotencyKey,"signup",mail.code,"ip"),invalid);
});
test("profile writes cannot bypass verified email and recent-proof requirements",async()=>{
  const id=await legacy();await assert.rejects(engine.updateProfile(id,0,{email:"attacker@example.test"},true),invalid);
  await assert.rejects(engine.updateProfile(id,0,{pinCode:"654321"},true),invalid);
  await pool.query("INSERT INTO customer_email_identities(customer_id,email) VALUES($1,$2)",[id,"verified@example.test"]);
  await assert.rejects(engine.updateProfile(id,0,{pinCode:"654321"},false),invalid);
  await assert.rejects(engine.updateProfile(id,1,{displayName:"Changed"},true),invalid);
  assert.equal((await engine.updateProfile(id,0,{displayName:"Valid"},false)).version,0);
});
test("cooldown and address limits persist across engine instances",async()=>{
  const another=new CustomerAuthEngine(pool,async mail=>{sent.push(mail);});
  await engine.request("rate@example.test","signup","ip");
  await assert.rejects(another.request("rate@example.test","signup","another-ip"),e=>e instanceof CustomerAuthError&&e.code==="RESEND_COOLDOWN");
  for(let i=0;i<4;i++){await unlock();await another.request("rate@example.test","signup","another-ip");}
  await unlock();await assert.rejects(engine.request("rate@example.test","signup","ip"),e=>e instanceof CustomerAuthError&&e.status===429);
  assert.equal(sent.length,5);
});
test("HTTP origins, retired SMS, restricted reset and two-session revocation",async()=>{
  await linked();const application=app(),first=request.agent(application),second=request.agent(application),reset=request.agent(application);
  await request(application).post("/api/customer/email/request-otp").set("Origin","https://attacker.example").send({email:"linked@example.test",purpose:"login"}).expect(403);
  await request(application).post("/API/CUSTOMER/email/request-otp/").set("Origin","https://attacker.example").send({email:"linked@example.test",purpose:"login"}).expect(403);
  await request(application).post("/api/customer/request-otp").set("Origin","https://chatvice.app").send({phoneNumber:"+6281123456"}).expect(410);
  for(const agent of [first,second])await agent.post("/api/customer/login-pin").set("Origin","https://chatvice.app").send({identifier:"linked@example.test",pinCode:"123456"}).expect(200);
  const challenge=await reset.post("/api/customer/email/request-otp").set("Origin","https://chatvice.app").send({email:"linked@example.test",purpose:"pin_reset"}).expect(202);
  await reset.post("/api/customer/email/verify-otp").set("Origin","https://chatvice.app").send({challengeId:challenge.body.challengeId,purpose:"pin_reset",code:sent[0].code}).expect(200);
  await reset.get("/api/customer/me").expect(401);
  await reset.post("/api/customer/pin-reset/complete").set("Origin","https://chatvice.app").send({pinCode:"654321"}).expect(200);
  await first.get("/api/customer/me").expect(401);await second.get("/api/session-media/test").expect(401);
});
test("Mail caller signs exact bytes, never redirects, and retries idempotently",async()=>{
  assert.equal(customerMailConfigured(),true);assert.equal(customerMailConfigured({...process.env,CHATVICE_MAIL_SERVICE_SECRET:"b".repeat(65)}),false);
  const mail:CustomerAuthMail={version:1,idempotencyKey:randomUUID(),purpose:"login",to:"mock@example.test",code:"123456",expiresAt:new Date(Date.now()+600_000).toISOString()};
  const bodies:string[]=[];
  const fetcher:typeof fetch=async(_url,init)=>{
    assert.equal(init?.redirect,"manual");const body=String(init?.body),headers=new Headers(init?.headers);bodies.push(body);
    assert.equal(headers.get("X-Chatvice-Signature"),signCustomerMail(body,headers.get("X-Chatvice-Timestamp")!,headers.get("X-Chatvice-Nonce")!,process.env.CHATVICE_MAIL_SERVICE_SECRET!));
    return bodies.length===1?new Response("",{status:503}):Response.json({accepted:true,deliveryId:"synthetic"},{status:202});
  };
  await sendCustomerAuthMail(mail,fetcher);assert.equal(bodies.length,2);assert.equal(bodies[0],bodies[1]);
});
test("successful PIN authentication regenerates session ID",async()=>{
  await linked();const application=app(),agent=request.agent(application);
  const first=await agent.post("/api/customer/login-pin").set("Origin","https://chatvice.app").send({identifier:"linked@example.test",pinCode:"123456"}).expect(200);
  const cookie=first.headers["set-cookie"][0].split(";")[0];
  const second=await agent.post("/api/customer/login-pin").set("Origin","https://chatvice.app").send({identifier:"linked@example.test",pinCode:"123456"}).expect(200);
  assert.notEqual(cookie,second.headers["set-cookie"][0].split(";")[0]);await request(application).get("/api/customer/me").set("Cookie",cookie).expect(401);
});
test("socket message processing and outgoing sends enforce persisted revocation",async()=>{
  await linked();const sess={id:"synthetic-socket-session",userId:"cust_linked",userType:"customer",customerAuthVersion:0};
  await pool.query("INSERT INTO session(sid,sess,expire) VALUES($1,$2,now()+interval '1 hour')",[sess.id,JSON.stringify(sess)]);
  class FakeSocket extends EventEmitter {readyState=1;sent:string[]=[];close(){this.readyState=3;this.emit("close");}send(value:string){this.sent.push(value);}}
  const socket=new FakeSocket(),ws=socket as unknown as WebSocket;
  monitorCustomerSocket(pool,sess as any,ws);assert.equal(await allowCustomerSocketMessage(ws),true);
  await sendCustomerSocketMessage(ws,"before");assert.deepEqual(socket.sent,["before"]);
  await pool.query("UPDATE customers SET auth_version=auth_version+1 WHERE id='cust_linked'");
  assert.equal(await allowCustomerSocketMessage(ws),false);await sendCustomerSocketMessage(ws,"after");assert.deepEqual(socket.sent,["before"]);stopCustomerSocketMonitor();
});
test("readiness detects a missing auth schema without startup DDL",async()=>{
  assert.equal(await customerAuthSchemaReady(pool),true);await pool.query("ALTER TABLE customer_auth_limits RENAME TO customer_auth_limits_held");
  try {assert.equal(await customerAuthSchemaReady(pool),false);}finally {await pool.query("ALTER TABLE customer_auth_limits_held RENAME TO customer_auth_limits");}
});
test("private store and personal socket subscriptions require their actual owner",async()=>{
  await linked();await pool.query("INSERT INTO customer_store_chats VALUES('cust_linked','merchant_one','private_store')");
  await pool.query("INSERT INTO personal_chats VALUES('private_personal','cust_linked','cust_peer')");
  const owner={userId:"cust_linked",userType:"customer" as const,customerAuthVersion:0};
  assert.deepEqual(await customerChatSessionAccess(pool,"public_visitor",undefined),{privateSession:false,allowed:true});
  for(const id of ["private_store","private_personal"]){
    assert.equal((await customerChatSessionAccess(pool,id,undefined)).allowed,false);
    assert.equal((await customerChatSessionAccess(pool,id,{...owner,userId:"another_customer"})).allowed,false);
    assert.equal((await customerChatSessionAccess(pool,id,owner)).allowed,true);
  }
  assert.equal((await customerChatSessionAccess(pool,"private_store",{userId:"merchant",userType:"merchant",merchantId:"merchant_one"})).allowed,true);
  assert.equal((await customerChatSessionAccess(pool,"private_store",{userId:"merchant",userType:"merchant",merchantId:"merchant_two"})).allowed,false);
  await pool.query("UPDATE customers SET auth_version=1 WHERE id='cust_linked'");assert.equal((await customerChatSessionAccess(pool,"private_store",owner)).allowed,false);
});
test("removing cookies cannot bypass private messages, reactions, or upload aliases",async()=>{
  await linked();await pool.query("INSERT INTO customer_store_chats VALUES('cust_linked','merchant_one','private_store')");
  await pool.query("INSERT INTO messages VALUES('private_message','private_store'); INSERT INTO media_attachments VALUES('/uploads/private.png','private_store')");
  const application=app(),owner=request.agent(application);
  await owner.post("/api/customer/login-pin").set("Origin","https://www.chatvice.app").send({identifier:"linked@example.test",pinCode:"123456"}).expect(200);
  await owner.get("/api/messages/private_store").expect(200);await owner.get("/uploads/private.png").expect("Cache-Control","private, no-store").expect(200);
  for(const path of ["/api/messages/private_store","/api/messages/private_store/","/API/MESSAGES/private_store"])
    await request(application).get(path).expect(403);
  await request(application).post("/api/chat/ask").send({sessionId:"private_store"}).expect(403);
  for(const path of ["/api/messages/private_message/reactions","/API/MESSAGES/private_message/REACTIONS/"])
    await request(application).delete(path).send({sessionId:"public_visitor"}).expect(403);
  for(const path of ["/uploads/private.png","/uploads/%70rivate.png","/UPLOADS/private.png"])
    await request(application).get(path).expect(403);
  await request(application).get("/api/messages/public_visitor").expect(200);await request(application).get("/uploads/public.png").expect(200);
  await pool.query("UPDATE customers SET auth_version=1 WHERE id='cust_linked'");await owner.get("/uploads/private.png").expect(401);
});
test("Railway rate limiting uses validated X-Real-IP rather than spoofable forwarded hops",async()=>{
  process.env.CUSTOMER_AUTH_PROXY_MODE="railway";const application=app();
  for(let i=0;i<21;i++)await request(application).post("/api/customer/email/request-otp").set("Origin","https://chatvice.app")
    .set("X-Forwarded-For",`198.51.100.${i+1}, 203.0.113.7`).set("X-Real-IP","203.0.113.7")
    .send({email:`synthetic_${i}@example.test`,purpose:"signup"}).expect(i<20?202:429);
  assert.equal(sent.length,20);
});
test("invalid and multiple X-Real-IP values fall back to the socket address",async()=>{
  process.env.CUSTOMER_AUTH_PROXY_MODE="railway";const application=app();
  for(let i=0;i<21;i++)await request(application).post("/api/customer/email/request-otp").set("Origin","https://chatvice.app")
    .set("X-Forwarded-For",`198.51.100.${i+1}`).set("X-Real-IP",i%2?`198.51.100.${i+1}, 203.0.113.7`:`invalid_${i}`)
    .send({email:`fallback_${i}@example.test`,purpose:"signup"}).expect(i<20?202:429);
  assert.equal(sent.length,20);
});
