import test from "node:test";
import assert from "node:assert/strict";
import {createHash,createHmac,randomUUID} from "node:crypto";

process.env.DATABASE_URL ||= "postgresql://synthetic:synthetic@127.0.0.1:5432/not_used";
const {verifyCustomerAuthSignature,CUSTOMER_AUTH_SEND_PATH}=await import("./customer-auth");
const secret="a7".repeat(32),now=Date.now(),timestamp=String(Math.floor(now/1000)),nonce=randomUUID();
const body=Buffer.from(JSON.stringify({version:1,code:"654321"}));
function signature(raw=body,ts=timestamp,n=nonce,path=CUSTOMER_AUTH_SEND_PATH,key:string|Buffer=secret){
  return createHmac("sha256",key).update(["POST",path,ts,n,createHash("sha256").update(raw).digest("hex")].join("\n")).digest("hex");
}
test("internal signature binds exact raw body, route, timestamp, nonce and UTF-8 secret",()=>{
  assert.equal(verifyCustomerAuthSignature(body,timestamp,nonce,signature(),secret,now),true);
  for(const [raw,ts,n,sig,key] of [
    [Buffer.from(body.toString()+" "),timestamp,nonce,signature(),secret],
    [body,timestamp,randomUUID(),signature(),secret],
    [body,timestamp,nonce,signature(body,timestamp,nonce,"/api/mail/compose"),secret],
    [body,timestamp,nonce,signature(body,timestamp,nonce,CUSTOMER_AUTH_SEND_PATH,Buffer.from(secret,"hex")),secret],
    [body,timestamp,nonce,"0".repeat(64),secret],
    [body,timestamp,nonce,signature(),"short"],
    [body,timestamp,"not-a-uuid",signature(),secret],
    [body,timestamp,nonce,signature()+", "+signature(),secret],
    [Buffer.alloc(2049),timestamp,nonce,signature(),secret],
    [Buffer.alloc(0),timestamp,nonce,signature(),secret],
  ] as const){assert.equal(verifyCustomerAuthSignature(raw as Buffer,ts as string,n as string,sig as string,key as string,now),false);}
});
test("stale and excessively future timestamps fail even with valid signatures",()=>{
  for(const offset of [-301,301]){
    const ts=String(Math.floor(now/1000)+offset);
    assert.equal(verifyCustomerAuthSignature(body,ts,nonce,signature(body,ts),secret,now),false);
  }
  const ts=String(Math.floor(now/1000)-299);
  assert.equal(verifyCustomerAuthSignature(body,ts,nonce,signature(body,ts),secret,now),true);
});
