import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
process.env.DATABASE_URL ||= 'postgresql://unused@127.0.0.1:1/unused';
const {parseRouterMail,registerMailRouterRaw}=await import('./router-raw');
const {default:worker}=await import('../../workers/mail-router/worker.mjs');
const secret='a'.repeat(64);
const env={CHATVICE_MAIL_ROUTER_SECRET:secret,CHATVICE_MAIL_APP_ORIGIN:'https://mail.example.invalid',CHATVICE_MAIL_ROUTER_DOMAINS:'chatvice.app',CHATVICE_MAIL_ROUTER_FORWARD_TO:'router@transport.example.invalid'};
const raw=Buffer.from('From: Dreamina <dreamina@mail.capcut.com>\r\nTo: other@chatvice.app\r\nSubject: MIME compatibility test\r\nMessage-ID: <mime-test@example.invalid>\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<p>'+ 'x'.repeat(4000)+'</p>');
function message(to='Hello@chatvice.app'){return {to,rawSize:raw.length,raw:new ReadableStream({start(c){c.enqueue(raw);c.close();}}),headers:new Headers({'message-id':'<mime-test@example.invalid>'}),async forward(){assert.fail('hello must not use SMTP forwarding: cannot forward email to same worker');},setReject(){throw Error('unexpected rejection');}};}
test('long unwrapped HTML parses and routes only to the SMTP envelope, with stable retry identity',async()=>{
 const a=await parseRouterMail(raw,'hello@chatvice.app'),b=await parseRouterMail(raw,'hello@chatvice.app');
 assert.equal(a.data.html?.trimEnd(),'<p>'+'x'.repeat(4000)+'</p>');
 assert.deepEqual(a.data.envelopeRecipients,['hello@chatvice.app']);assert.deepEqual(a.data.to,['other@chatvice.app']);
 assert.equal(a.data.eventId,b.data.eventId);
 const c=await parseRouterMail(raw,'other@chatvice.app');
 assert.deepEqual(c.data.envelopeRecipients,['other@chatvice.app']);assert.notEqual(c.data.eventId,a.data.eventId);
 await assert.rejects(parseRouterMail(raw,'invalid address'));
});
test('multipart MIME preserves binary attachments and decoded subject',async()=>{
 const input=Buffer.from('From: sender@example.com\r\nTo: hello@chatvice.app\r\nSubject: =?UTF-8?B?VGVzdCDwn5iA?=\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nTest\r\n--b\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename="test.bin"\r\nContent-Transfer-Encoding: base64\r\n\r\nAAEC/w==\r\n--b--\r\n');
 const out=await parseRouterMail(input,'hello@chatvice.app');assert.equal(out.data.subject,'Test 😀');
 assert.equal(out.files.length,1);assert.deepEqual(out.files[0].bytes,Buffer.from([0,1,2,255]));
});
test('raw ingress rejects unauthenticated and wrong-mailbox requests before parsing',async()=>{
 process.env.CHATVICE_MAIL_ENABLED='true';process.env.CHATVICE_MAIL_ROUTER_SECRET=secret;process.env.CHATVICE_MAIL_ROUTER_DOMAINS='chatvice.app';
 const app=express();registerMailRouterRaw(app);
 await request(app).post('/api/mail/router/raw').set('Content-Type','message/rfc822').send(raw).expect(401);
 await request(app).post('/api/mail/router/raw').set('Authorization','Bearer '+secret).set('X-Chatvice-Recipient','other@foreign.example').send(raw).expect(403);
 await request(app).post('/api/mail/router/raw').set('Authorization','Bearer '+secret).set('X-Chatvice-Recipient','hello@chatvice.app').send({raw:'bad'}).expect(415);
});
test('hello uses authenticated raw ingress without attempting same-Worker SMTP forwarding',async()=>{
 const original=globalThis.fetch;let calls=0;
 globalThis.fetch=(async(url:any,init:any)=>{calls++;assert.equal(url,env.CHATVICE_MAIL_APP_ORIGIN+'/api/mail/router/raw');
  assert.equal(init.headers.Authorization,'Bearer '+secret);assert.equal(init.redirect,'manual');
  assert.equal(init.headers['X-Chatvice-Recipient'],'hello@chatvice.app');assert.deepEqual(Buffer.from(init.body),raw);
  return Response.json({accepted:true,saved:1});}) as any;
 try{await worker.email(message(),env);assert.equal(calls,1);
 }finally{globalThis.fetch=original;}
});
test('unavailable raw storage retries then fails instead of silently acknowledging',async()=>{
 const original=globalThis.fetch;let calls=0;
 globalThis.fetch=(async()=>{calls++;return new Response(null,{status:503});}) as any;
 try{await assert.rejects(worker.email(message(),env),/Raw mail delivery unavailable/);assert.equal(calls,2);}
 finally{globalThis.fetch=original;}
});

test('universal worker routes a new mailbox directly without SMTP forwarding',async()=>{
 const original=globalThis.fetch;let calls=0;
 globalThis.fetch=(async(url:any,init:any)=>{calls++;
  assert.equal(url,env.CHATVICE_MAIL_APP_ORIGIN+'/api/mail/router/raw');
  assert.equal(init.headers['X-Chatvice-Recipient'],'wetube.qa@chatvice.app');
  assert.deepEqual(Buffer.from(init.body),raw);
  return Response.json({accepted:true,saved:1});
 }) as any;
 try{await worker.email(message('WeTube.QA@chatvice.app'),{...env,CHATVICE_MAIL_ROUTER_RAW_UNIVERSAL:'true'});assert.equal(calls,1);}
 finally{globalThis.fetch=original;}
});
test('universal worker rejects nonexistent recipients, not missing endpoints',async()=>{
 const original=globalThis.fetch;let rejected='';
 const m={...message('missing@chatvice.app'),setReject:(reason:string)=>{rejected=reason;}};
 globalThis.fetch=(async()=>Response.json({accepted:false,error:'unknown_recipient'},{status:404})) as any;
 try{await worker.email(m,{...env,CHATVICE_MAIL_ROUTER_RAW_UNIVERSAL:'true'});assert.match(rejected,/does not exist/);}
 finally{globalThis.fetch=original;}
 globalThis.fetch=(async()=>new Response(null,{status:404})) as any;
 try{await assert.rejects(worker.email(message('missing@chatvice.app'),{...env,CHATVICE_MAIL_ROUTER_RAW_UNIVERSAL:'true'}),/delivery unavailable/);}
 finally{globalThis.fetch=original;}
});
test('universal worker retries with same delivery id and never acknowledges zero saves',async()=>{
 const original=globalThis.fetch;const ids:string[]=[];
 globalThis.fetch=(async(_url:any,init:any)=>{ids.push(init.headers['X-Chatvice-Delivery-Id']);return Response.json({accepted:true,saved:0});}) as any;
 try{await assert.rejects(worker.email(message('wetube.qa@chatvice.app'),{...env,CHATVICE_MAIL_ROUTER_RAW_UNIVERSAL:'true'}),/delivery unavailable/);
 assert.equal(ids.length,2);assert.ok(ids[0]);assert.equal(ids[0],ids[1]);}
 finally{globalThis.fetch=original;}
});
test('raw ingress accepts a new verified mailbox, consumes setup probes and fails closed on ambiguity',async()=>{
 const box={id:'new-box',tenant_id:'new-tenant'};
 let boxes=[box],probed=false,saves=0;
 const deps={
  findInboundMailboxes:async(addresses:string[])=>{assert.deepEqual(addresses,['wetube.qa@chatvice.app']);return boxes;},
  acceptProvisioningProbe:async(id:string)=>{assert.equal(id,box.id);return probed;},
  ingestIncomingMail:async(data:any,expected?:any)=>{assert.deepEqual(expected,box);assert.deepEqual(data.envelopeRecipients,['wetube.qa@chatvice.app']);saves++;
   return {saved:1,duplicate:0,unmatched:false,messages:[{id:'message',tenantId:box.tenant_id,mailboxId:box.id}]};},
  persistInboundMailAttachments:async()=>({stored:0,duplicates:0}),
 };
 process.env.CHATVICE_MAIL_ENABLED='true';process.env.CHATVICE_MAIL_ROUTER_SECRET=secret;process.env.CHATVICE_MAIL_ROUTER_DOMAINS='chatvice.app';
 const app=express();registerMailRouterRaw(app,deps);
 const send=()=>request(app).post('/api/mail/router/raw').set('Authorization','Bearer '+secret)
  .set('X-Chatvice-Recipient','wetube.qa@chatvice.app').set('Content-Type','message/rfc822').send(raw);
 assert.equal((await send().expect(200)).body.saved,1);
 probed=true;assert.equal((await send().expect(200)).body.setupVerified,true);assert.equal(saves,1);
 boxes=[];assert.equal((await send().expect(404)).body.error,'unknown_recipient');
 boxes=[box,{id:'wrong-box',tenant_id:'wrong-tenant'}];await send().expect(503);assert.equal(saves,1);
});
test('MIME identity ignores transit headers but preserves different recipients and contents',async()=>{
 const a=await parseRouterMail(raw,'wetube.qa@chatvice.app');
 const transit=Buffer.concat([Buffer.from('Received: from relay.example.invalid\r\n'),raw]);
 const b=await parseRouterMail(transit,'wetube.qa@chatvice.app');
 assert.equal(a.data.eventId,b.data.eventId);
 const c=await parseRouterMail(Buffer.from(raw.toString().replace('MIME compatibility test','Different subject')),'wetube.qa@chatvice.app');
 assert.notEqual(a.data.eventId,c.data.eventId);
});
