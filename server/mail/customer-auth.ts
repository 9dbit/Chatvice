/** Internal transactional OTP delivery. Core owns identity/OTP validation; Mail
 * accepts only signed, fixed-purpose requests and never an arbitrary mail body.
 * The durable encrypted queue is separate from customers' webmail and sessions.
 */
import express, {type Express, type Request, type Response} from "express";
import {createHash,createHmac,randomUUID,timingSafeEqual} from "node:crypto";
import {z} from "zod";
import {pool} from "../db";
import {encryptMailField,decryptMailField,isMailEncryptionReady} from "./crypto";
import {normalizeEmail} from "./security";
import {MailProviderError,sendResendMail} from "./provider";

export const CUSTOMER_AUTH_SEND_PATH="/api/internal/customer-auth/send";
const MAX_BODY_BYTES=2048;
const TIMESTAMP_TOLERANCE_SECONDS=300;
const MAX_CODE_TTL_MS=10*60*1000;
const MIN_CODE_TTL_MS=15*1000;
const LEASE_SECONDS=60;
const MAX_ATTEMPTS=8;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const requestData=z.object({
  version:z.literal(1),
  idempotencyKey:z.string().regex(UUID),
  purpose:z.enum(["login","signup","pin_reset","link_email"]),
  to:z.string().email().max(254).refine(value=>normalizeEmail(value)===value),
  code:z.string().regex(/^[0-9]{6}$/),
  expiresAt:z.string().datetime({offset:false}),
}).strict();
type AuthRequest=z.infer<typeof requestData>;
type StoredMail={from:string;to:string;subject:string;text:string};

function settings(){
  const secret=process.env.CHATVICE_MAIL_SERVICE_SECRET||"";
  const from=process.env.CHATVICE_MAIL_CUSTOMER_AUTH_FROM||"";
  const tenant=process.env.CHATVICE_MAIL_INITIAL_TENANT||"";
  if(process.env.CHATVICE_MAIL_APP_ROLE!=="isolated-mail" ||
    process.env.CHATVICE_MAIL_CUSTOMER_AUTH_ENABLED!=="true" ||
    process.env.CHATVICE_MAIL_ENABLED!=="true" ||
    process.env.CHATVICE_MAIL_OUTBOUND_ENABLED!=="true" ||
    process.env.CHATVICE_MAIL_PROVIDER!=="resend" ||
    !/^[0-9a-f]{64}$/i.test(secret) ||
    !process.env.RESEND_API_KEY || process.env.RESEND_API_KEY.length<12 ||
    !isMailEncryptionReady() || !/^[a-zA-Z0-9_-]{1,32}$/.test(tenant) ||
    from.length>254 || normalizeEmail(from)!==from || from.split("@")[1]!=="chatvice.app")return null;
  return {secret,from,tenant,apiKey:process.env.RESEND_API_KEY};
}
export function customerAuthConfigured():boolean{return settings()!==null;}

/** Secret is the exact UTF-8 environment value, not a hex-decoded buffer. */
export function verifyCustomerAuthSignature(raw:Buffer,timestamp:string,nonce:string,signature:string,
  secret:string,now=Date.now()):boolean{
  if(!/^[0-9a-f]{64}$/i.test(secret) || !/^[0-9]{10}$/.test(timestamp) ||
    !UUID.test(nonce) || !/^[0-9a-f]{64}$/.test(signature) ||
    !Buffer.isBuffer(raw) || raw.length===0 || raw.length>MAX_BODY_BYTES ||
    Math.abs(now/1000-Number(timestamp))>TIMESTAMP_TOLERANCE_SECONDS)return false;
  const canonical=["POST",CUSTOMER_AUTH_SEND_PATH,timestamp,nonce,
    createHash("sha256").update(raw).digest("hex")].join("\n");
  const expected=createHmac("sha256",secret).update(canonical).digest();
  return timingSafeEqual(Buffer.from(signature,"hex"),expected);
}

function template(input:AuthRequest,from:string):StoredMail{
  const action={login:"masuk ke akun",signup:"memverifikasi pendaftaran",
    pin_reset:"mengatur ulang PIN",link_email:"memverifikasi alamat email"}[input.purpose];
  return {from,to:input.to,subject:"Kode verifikasi Chatvice",
    text:`Kode verifikasi Chatvice Anda: ${input.code}\n\nGunakan kode ini untuk ${action}. `+
      `Kode berlaku sampai ${input.expiresAt} (UTC).\n\n`+
      "Jangan bagikan kode ini kepada siapa pun. Jika Anda tidak meminta kode ini, abaikan email ini."};
}
const digest=(secret:string,scope:string,value:Buffer|string)=>
  createHmac("sha256",secret).update(scope+"\n").update(value).digest("hex");
const failure=(res:Response,status:number)=>res.status(status).json({error:
  status===401?"Service authentication required":
  status===409?"Request already used":
  status===429?"Please wait before requesting another code":
  status===400?"Invalid authentication delivery request":"Authentication delivery unavailable"});

export function registerCustomerAuthDelivery(app:Express):void{
  // Register before any general JSON parser: signatures bind the exact bytes.
  app.post(CUSTOMER_AUTH_SEND_PATH,express.raw({type:"application/json",limit:MAX_BODY_BYTES,inflate:false}),
    async(req:Request,res:Response)=>{
      res.setHeader("Cache-Control","no-store");
      const config=settings();
      if(!config){failure(res,503);return;}
      if(req.originalUrl!==CUSTOMER_AUTH_SEND_PATH || req.get("origin") ||
        !req.is("application/json") || !Buffer.isBuffer(req.body)){
        failure(res,400);return;
      }
      const raw=req.body as Buffer,timestamp=req.get("x-chatvice-timestamp")||"",
        nonce=req.get("x-chatvice-nonce")||"",signature=req.get("x-chatvice-signature")||"";
      if(!verifyCustomerAuthSignature(raw,timestamp,nonce,signature,config.secret)){
        failure(res,401);return;
      }
      let input:AuthRequest;
      try{
        input=requestData.parse(JSON.parse(raw.toString("utf8")));
        const ttl=Date.parse(input.expiresAt)-Date.now();
        if(!Number.isFinite(ttl) || ttl<MIN_CODE_TTL_MS || ttl>MAX_CODE_TTL_MS)throw Error("invalid expiry");
      }catch{failure(res,400);return;}
      const payloadDigest=digest(config.secret,"customer-auth-payload-v1",raw);
      const recipientKey=digest(config.secret,"customer-auth-recipient-v1",input.to);
      const client=await pool.connect().catch(()=>null);
      if(!client){failure(res,503);return;}
      let transaction=false;
      try{
        await client.query("BEGIN");transaction=true;
        await client.query("SET LOCAL lock_timeout='5s'");
        await client.query("SET LOCAL statement_timeout='5s'");
        // Atomic nonce consumption survives restarts and concurrent instances.
        const consumed=await client.query(`INSERT INTO mail_customer_auth_nonces(nonce,expires_at)
          VALUES($1,to_timestamp($2::bigint+301)) ON CONFLICT DO NOTHING RETURNING nonce`,[nonce,timestamp]);
        if(!consumed.rowCount){await client.query("ROLLBACK");transaction=false;failure(res,409);return;}
        // Serialize one challenge before checking/inserting its durable result.
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",["customer-auth:"+input.idempotencyKey]);
        const prior=await client.query<{id:string;payload_digest:string;status:string}>(
          "SELECT id,payload_digest,status FROM mail_customer_auth_deliveries WHERE idempotency_key=$1",[input.idempotencyKey]);
        if(prior.rowCount){
          await client.query("COMMIT");transaction=false;
          const existing=prior.rows[0];
          if(existing.payload_digest!==payloadDigest){failure(res,409);return;}
          if(existing.status==="failed" || existing.status==="expired"){failure(res,503);return;}
          res.status(202).json({accepted:true,deliveryId:existing.id});return;
        }
        // Inbound domain ownership is checked again by the worker. Provider must
        // independently authorize the configured sender before accepting email.
        const domain=await client.query(`SELECT id FROM mail_domains
          WHERE tenant_id=$1 AND domain='chatvice.app' AND status='verified' FOR SHARE`,[config.tenant]);
        if(!domain.rowCount){await client.query("COMMIT");transaction=false;failure(res,503);return;}
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",["customer-auth-recipient:"+recipientKey]);
        const recent=await client.query<{count:number}>(`SELECT count(*)::integer AS count
          FROM mail_customer_auth_deliveries WHERE recipient_key=$1 AND created_at>now()-interval '10 minutes'`,[recipientKey]);
        if(recent.rows[0].count>=5){
          await client.query("COMMIT");transaction=false;
          res.setHeader("Retry-After","60");failure(res,429);return;
        }
        const id=randomUUID();
        // Persist the rendered provider payload so retries remain byte-identical
        // even if a later release changes the template or sender configuration.
        const encrypted=encryptMailField(config.tenant,id,"customer-auth-payload",JSON.stringify(template(input,config.from)));
        await client.query(`INSERT INTO mail_customer_auth_deliveries
          (id,idempotency_key,tenant_id,payload_digest,recipient_key,encrypted_payload,expires_at)
          VALUES($1,$2,$3,$4,$5,$6,$7)`,[id,input.idempotencyKey,config.tenant,payloadDigest,recipientKey,encrypted,input.expiresAt]);
        await client.query("COMMIT");transaction=false;
        res.status(202).json({accepted:true,deliveryId:id});
      }catch{
        if(transaction)await client.query("ROLLBACK").catch(()=>{});
        failure(res,503);
      }finally{client.release();}
    });
}

type Queued={id:string;tenant_id:string;encrypted_payload:string;expires_at:Date;attempt_count:number;claim_token:string};
export async function processCustomerAuthOutboxOnce():Promise<{sent:number;failed:number;expired:number}>{
  const result={sent:0,failed:0,expired:0},config=settings();
  if(!config)return result;
  // Clear OTP/email ciphertext promptly on expiry. Do not steal a live lease.
  const expired=await pool.query(`UPDATE mail_customer_auth_deliveries SET status='expired',encrypted_payload=NULL,
    lock_acquired_at=NULL,claim_token=NULL WHERE expires_at<=now()+interval '15 seconds'
    AND (status='queued' OR (status='sending' AND lock_acquired_at<now()-interval '60 seconds'))`);
  result.expired=expired.rowCount||0;
  await pool.query("DELETE FROM mail_customer_auth_nonces WHERE expires_at<=now()");
  await pool.query(`DELETE FROM mail_customer_auth_deliveries
    WHERE status IN ('sent','failed','expired') AND created_at<now()-interval '7 days'`);
  const claimed=await pool.query<Queued>(`WITH pending AS (
    SELECT id FROM mail_customer_auth_deliveries WHERE tenant_id=$1 AND expires_at>now()+interval '15 seconds'
    AND ((status='queued' AND next_attempt_at<=now()) OR
      (status='sending' AND lock_acquired_at<now()-($2::integer*interval '1 second')))
    ORDER BY next_attempt_at,id LIMIT 5 FOR UPDATE SKIP LOCKED
  ) UPDATE mail_customer_auth_deliveries d SET status='sending',lock_acquired_at=now(),claim_token=$3,
    attempt_count=d.attempt_count+1 FROM pending WHERE d.id=pending.id
    RETURNING d.id,d.tenant_id,d.encrypted_payload,d.expires_at,d.attempt_count,d.claim_token`,
    [config.tenant,LEASE_SECONDS,randomUUID()]);
  await Promise.all(claimed.rows.map(async item=>{
    let providerAccepted=false;
    try{
      if(new Date(item.expires_at).getTime()-Date.now()<=MIN_CODE_TTL_MS){
        const done=await pool.query(`UPDATE mail_customer_auth_deliveries SET status='expired',encrypted_payload=NULL,
          lock_acquired_at=NULL,claim_token=NULL WHERE id=$1 AND status='sending' AND claim_token=$2`,[item.id,item.claim_token]);
        result.expired+=done.rowCount||0;return;
      }
      const domain=await pool.query(`SELECT id FROM mail_domains
        WHERE tenant_id=$1 AND domain='chatvice.app' AND status='verified'`,[item.tenant_id]);
      if(!domain.rowCount)throw new MailProviderError(0,false);
      let message:StoredMail;
      try{message=JSON.parse(decryptMailField(item.tenant_id,item.id,"customer-auth-payload",item.encrypted_payload)) as StoredMail;}
      catch{throw new MailProviderError(0,false);}
      if(message.from!==config.from || normalizeEmail(message.to)!==message.to ||
        typeof message.subject!=="string" || typeof message.text!=="string")throw new MailProviderError(0,false);
      const providerId=await sendResendMail({id:item.id,from:message.from,to:[message.to],cc:[],bcc:[],
        subject:message.subject,text:message.text},config.apiKey);
      providerAccepted=true;
      const done=await pool.query(`UPDATE mail_customer_auth_deliveries SET status='sent',provider_message_id=$3,
        sent_at=now(),encrypted_payload=NULL,lock_acquired_at=NULL,claim_token=NULL
        WHERE id=$1 AND status='sending' AND claim_token=$2`,[item.id,item.claim_token,providerId]);
      result.sent+=done.rowCount||0;
    }catch(error){
      // A database failure after provider acceptance leaves a recoverable lease.
      // Reclaiming uses the same provider idempotency key and encrypted payload.
      if(providerAccepted)return;
      const delay=Math.min(30,2**Math.min(item.attempt_count-1,5));
      // An unreadable success response or transient DB error is ambiguous; the
      // unchanged provider idempotency key makes a bounded retry safe.
      const retry=(!(error instanceof MailProviderError) || error.retryable) && item.attempt_count<MAX_ATTEMPTS &&
        new Date(item.expires_at).getTime()-Date.now()>(delay*1000+MIN_CODE_TTL_MS);
      const done=await pool.query(`UPDATE mail_customer_auth_deliveries SET status=$3,
        encrypted_payload=CASE WHEN $3='queued' THEN encrypted_payload ELSE NULL END,
        next_attempt_at=now()+($4::integer*interval '1 second'),lock_acquired_at=NULL,claim_token=NULL
        WHERE id=$1 AND status='sending' AND claim_token=$2`,[item.id,item.claim_token,retry?"queued":"failed",delay]);
      if(!retry)result.failed+=done.rowCount||0;
    }
  }));
  return result;
}

let timer:ReturnType<typeof setInterval>|null=null;
let ticking=false;
export function startCustomerAuthOutboxWorker():void{
  if(timer || !customerAuthConfigured())return;
  const tick=async()=>{
    if(ticking)return;ticking=true;
    try{await processCustomerAuthOutboxOnce();}
    catch{console.warn("[chatvice-mail] authentication delivery cycle unavailable");}
    finally{ticking=false;}
  };
  timer=setInterval(()=>void tick(),1000);timer.unref?.();void tick();
}
