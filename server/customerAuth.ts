import {createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual} from "node:crypto";
import type {Pool, PoolClient} from "pg";
import bcrypt from "bcryptjs";
import type {CustomerAuthMail, CustomerAuthPurpose} from "./customerAuthMail";

export class CustomerAuthError extends Error {
  constructor(public status: number, message: string, public code = "AUTH_FAILED") { super(message); }
}
export function normalizeCustomerEmail(value: string): string {
  return value.trim().toLowerCase();
}
export function customerAuthSecret() {
  const value = process.env.CUSTOMER_AUTH_OTP_SECRET || "";
  if (!/^[a-f0-9]{64,}$/i.test(value)) throw new CustomerAuthError(503,"Email sign-in is temporarily unavailable");
  return value;
}
export function customerAuthDigest(value: string) {
  return createHmac("sha256",customerAuthSecret()).update(value).digest("hex");
}
const codeHash = (id:string,purpose:string,code:string) => customerAuthDigest(`code|${id}|${purpose}|${code}`);
const equal = (a:string,b:string) => a.length === b.length && timingSafeEqual(Buffer.from(a),Buffer.from(b));
const invalid = () => new CustomerAuthError(400,"This code is invalid or expired. Request a new code.","INVALID_CODE");
export interface CustomerAuthIdentity {id:string; auth_version:number; email:string|null; phone_number:string|null; pin_code:string|null; display_name:string|null; is_profile_completed:boolean;}
type Delivery = (message: CustomerAuthMail) => Promise<void>;

export class CustomerAuthEngine {
  constructor(readonly pool: Pool, private deliver: Delivery) {}

  async limit(key:string,maximum:number,seconds:number) {
    const bucket = new Date(Math.floor(Date.now()/(seconds*1000))*seconds*1000);
    const q = await this.pool.query(`INSERT INTO customer_auth_limits(key_hash,window_start,attempts) VALUES($1,$2,1)
      ON CONFLICT(key_hash,window_start) DO UPDATE SET attempts=customer_auth_limits.attempts+1 RETURNING attempts`,
      [customerAuthDigest(`rate|${key}`),bucket]);
    if (q.rows[0].attempts > maximum) throw new CustomerAuthError(429,"Too many attempts. Please try again later.","RATE_LIMITED");
  }

  async request(email:string,purpose:CustomerAuthPurpose,ip:string,actor?:{id:string;version:number}) {
    email = normalizeCustomerEmail(email);
    await this.limit(`request-ip|${ip}`,20,3600);
    await this.limit(`request-email|${email}`,6,3600);
    const id=randomUUID(),code=String(randomInt(0,1_000_000)).padStart(6,"0");
    const expiresAt=new Date(Date.now()+10*60_000);
    const c=await this.pool.connect(); let eligible=false;
    try {
      await c.query("BEGIN");
      await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",[`customer-email|${email}`]);
      const last=await c.query(`SELECT id FROM customer_auth_challenges WHERE email=$1 AND created_at>now()-interval '60 seconds' LIMIT 1`,[email]);
      if(last.rowCount)throw new CustomerAuthError(429,"Wait 60 seconds before requesting another code.","RESEND_COOLDOWN");
      const known=await c.query(`SELECT c.id,c.auth_version FROM customer_email_identities i JOIN customers c ON c.id=i.customer_id WHERE i.email=$1`,[email]);
      let customerId=known.rows[0]?.id || null,version=known.rows[0]?.auth_version ?? null;
      if(purpose==="link_email") {
        if(!actor)throw new CustomerAuthError(401,"Sign in with your PIN before linking an email");
        const current=await c.query("SELECT id,auth_version FROM customers WHERE id=$1 FOR UPDATE",[actor.id]);
        if(!current.rowCount||current.rows[0].auth_version!==actor.version)throw new CustomerAuthError(401,"Please sign in again");
        customerId=actor.id; version=actor.version;
        eligible=!known.rowCount||known.rows[0].id===actor.id;
      } else eligible=purpose==="signup"?!known.rowCount:!!known.rowCount;
      // Resend invalidates prior challenges of this purpose; it never grants a new purpose.
      await c.query(`UPDATE customer_auth_challenges SET consumed_at=COALESCE(consumed_at,now()),grant_used_at=COALESCE(grant_used_at,now())
        WHERE email=$1 AND purpose=$2 AND (consumed_at IS NULL OR (grant_hash IS NOT NULL AND grant_used_at IS NULL))`,[email,purpose]);
      await c.query(`INSERT INTO customer_auth_challenges(id,purpose,email,customer_id,auth_version,code_hash,eligible,expires_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,[id,purpose,email,customerId,version,codeHash(id,purpose,code),eligible,expiresAt]);
      await c.query("COMMIT");
    } catch(e) {await c.query("ROLLBACK");throw e;} finally {c.release();}
    if(eligible) {
      try {
        await this.deliver({version:1,idempotencyKey:id,purpose,to:email,code,expiresAt:expiresAt.toISOString()});
        await this.pool.query("UPDATE customer_auth_challenges SET delivered_at=now() WHERE id=$1",[id]);
      } catch {
        await this.pool.query("UPDATE customer_auth_challenges SET consumed_at=now() WHERE id=$1",[id]);
        throw new CustomerAuthError(503,"Email delivery is temporarily unavailable. Please try again shortly.","DELIVERY_UNAVAILABLE");
      }
    }
    return {challengeId:id,expiresAt:expiresAt.toISOString(),retryAfterSeconds:60,
      message:"If this email is eligible, a verification code will arrive shortly. Use your existing PIN to link a recovery email to an older account."};
  }

  async verify(id:string,purpose:CustomerAuthPurpose,code:string,ip:string,actorId?:string) {
    await this.limit(`verify-ip|${ip}`,40,3600);
    const c=await this.pool.connect();
    let result: {customer?:CustomerAuthIdentity;resetProof?:string;challengeId?:string;linked?:boolean}|undefined;
    let failure: CustomerAuthError|undefined;
    try {
      await c.query("BEGIN");
      const q=await c.query("SELECT * FROM customer_auth_challenges WHERE id=$1 FOR UPDATE",[id]);
      const row=q.rows[0];
      if(!row||row.purpose!==purpose||row.consumed_at||new Date(row.expires_at).getTime()<=Date.now()||row.attempts>=5) failure=invalid();
      else {
        // Commit failed attempts; never roll them back with a validation exception.
        await c.query("UPDATE customer_auth_challenges SET attempts=attempts+1 WHERE id=$1",[id]);
        if(!row.eligible||!row.delivered_at||!equal(row.code_hash,codeHash(id,purpose,code))) failure=invalid();
        else {
          await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",[`customer-email|${row.email}`]);
          const identity=await c.query("SELECT customer_id FROM customer_email_identities WHERE email=$1",[row.email]);
          let customer: CustomerAuthIdentity|undefined;
          if(purpose==="signup") {
            if(identity.rowCount) failure=invalid();
            else {
              // Serialized sequence only for the public personal-ID generator; no phone identity is fabricated.
              await c.query("SELECT pg_advisory_xact_lock(hashtextextended('customer-personal-id',0))");
              const next=await c.query("SELECT COALESCE(MAX(SUBSTRING(personal_id FROM 'P-A01-([0-9]+)')::bigint),0)+1 AS n FROM customers");
              const cid=`cust_${randomBytes(12).toString('hex')}`;
              const created=await c.query(`INSERT INTO customers(id,personal_id,email,phone_number,is_phone_verified,auth_version,created_at,updated_at)
                VALUES($1,$2,$3,NULL,false,0,now(),now()) RETURNING *`,[cid,`P-A01-${String(next.rows[0].n).padStart(5,"0")}`,row.email]);
              customer=created.rows[0];
              await c.query("INSERT INTO customer_email_identities(customer_id,email) VALUES($1,$2)",[cid,row.email]);
              await c.query("UPDATE customer_auth_challenges SET customer_id=$2,auth_version=0 WHERE id=$1",[id,cid]);
            }
          } else {
            const current=await c.query("SELECT * FROM customers WHERE id=$1 FOR UPDATE",[row.customer_id]);
            customer=current.rows[0];
            if(!customer||customer.auth_version!==row.auth_version) failure=invalid();
            else if(purpose==="link_email") {
              if(actorId!==customer.id||(identity.rowCount&&identity.rows[0].customer_id!==customer.id)) failure=invalid();
              else {
                await c.query(`INSERT INTO customer_email_identities(customer_id,email) VALUES($1,$2)
                  ON CONFLICT(customer_id) DO UPDATE SET email=EXCLUDED.email,verified_at=now()`,[customer.id,row.email]);
                await c.query("UPDATE customers SET email=$2,auth_version=auth_version+1,updated_at=now() WHERE id=$1",[customer.id,row.email]);
                customer.auth_version++; customer.email=row.email;
                await this.revoke(c,customer.id,id);
              }
            } else if(!identity.rowCount||identity.rows[0].customer_id!==customer.id) failure=invalid();
          }
          if(!failure&&customer) {
            await c.query("UPDATE customer_auth_challenges SET consumed_at=now() WHERE id=$1",[id]);
            if(purpose==="pin_reset") {
              const proof=randomBytes(32).toString("hex");
              await c.query(`UPDATE customer_auth_challenges SET grant_hash=$2,grant_expires_at=now()+interval '5 minutes' WHERE id=$1`,[id,customerAuthDigest(`reset|${proof}`)]);
              result={resetProof:proof,challengeId:id};
            } else result={customer,linked:purpose==="link_email"};
          }
        }
      }
      await c.query("COMMIT");
    } catch(e) {await c.query("ROLLBACK");throw e;} finally {c.release();}
    if(failure||!result)throw failure||invalid();
    return result;
  }

  private async revoke(c:PoolClient,customerId:string,except?:string) {
    await c.query(`UPDATE customer_auth_challenges SET consumed_at=COALESCE(consumed_at,now()),grant_used_at=now()
      WHERE customer_id=$1 AND ($2::uuid IS NULL OR id<>$2::uuid)`,[customerId,except||null]);
    // Committed with version change; all app instances close authenticated sockets on this notification.
    await c.query("SELECT pg_notify('customer_auth_revoked',$1)",[customerId]);
  }

  async resetPin(id:string,proof:string,pin:string) {
    if(!/^\d{6}$/.test(pin))throw new CustomerAuthError(400,"PIN must contain exactly 6 digits");
    const hash=await bcrypt.hash(pin,12),c=await this.pool.connect();
    try {
      await c.query("BEGIN");
      const q=await c.query("SELECT * FROM customer_auth_challenges WHERE id=$1 FOR UPDATE",[id]);
      const row=q.rows[0];
      if(!row||row.purpose!=="pin_reset"||!row.consumed_at||row.grant_used_at||!row.grant_hash||
        new Date(row.grant_expires_at).getTime()<=Date.now()||!equal(row.grant_hash,customerAuthDigest(`reset|${proof}`)))throw invalid();
      const updated=await c.query(`UPDATE customers SET pin_code=$2,auth_version=auth_version+1,updated_at=now()
        WHERE id=$1 AND auth_version=$3 RETURNING id`,[row.customer_id,hash,row.auth_version]);
      if(!updated.rowCount)throw invalid();
      await this.revoke(c,row.customer_id);
      await c.query("COMMIT");
    } catch(e) {await c.query("ROLLBACK");throw e;} finally {c.release();}
  }

  async pinLogin(identifier:string,pin:string,ip:string) {
    const key=identifier.trim().toLowerCase();
    await this.limit(`pin-ip|${ip}`,30,900); await this.limit(`pin-id|${key}`,8,900);
    const q=key.includes("@")?
      await this.pool.query("SELECT c.* FROM customers c JOIN customer_email_identities i ON i.customer_id=c.id WHERE i.email=$1",[key]):
      await this.pool.query("SELECT * FROM customers WHERE phone_number=$1",[key]);
    const customer=q.rows[0] as CustomerAuthIdentity|undefined;
    // Fixed bcrypt work for absent accounts avoids a cheap existence timing oracle.
    const hash=customer?.pin_code||"$2b$12$C6UzMDM.H6dfI/f/IKcEe.OFX0QWpVOyq6ZKgkK96J4H8m5H2k7cW";
    if(!await bcrypt.compare(pin,hash)||!customer?.pin_code)throw new CustomerAuthError(401,"Email/phone or PIN is incorrect");
    return customer;
  }

  async checkPin(customerId:string,pin:string,ip:string) {
    await this.limit(`reauth|${customerId}|${ip}`,8,900);
    const q=await this.pool.query("SELECT * FROM customers WHERE id=$1",[customerId]);
    if(!q.rows[0]?.pin_code||!await bcrypt.compare(pin,q.rows[0].pin_code))throw new CustomerAuthError(401,"Current PIN is incorrect");
    return q.rows[0] as CustomerAuthIdentity;
  }

  async updateProfile(customerId:string,version:number,data:{displayName?:string;avatarUrl?:string;notificationsEnabled?:boolean;pinCode?:string;email?:string},recentProof:boolean) {
    const hash=data.pinCode?await bcrypt.hash(data.pinCode,12):undefined;
    const c=await this.pool.connect();
    try {
      await c.query("BEGIN");
      const q=await c.query("SELECT c.*,i.email AS verified_email FROM customers c LEFT JOIN customer_email_identities i ON i.customer_id=c.id WHERE c.id=$1 FOR UPDATE OF c",[customerId]);
      const row=q.rows[0];
      if(!row||row.auth_version!==version)throw new CustomerAuthError(401,"Please sign in again");
      if(data.email!==undefined&&normalizeCustomerEmail(data.email)!==row.verified_email)throw new CustomerAuthError(409,"Verify your recovery email in Security before changing it","EMAIL_PROOF_REQUIRED");
      if(hash&&(!recentProof||!row.verified_email))throw new CustomerAuthError(403,"Verify your email or current PIN before setting a PIN","RECENT_AUTH_REQUIRED");
      const name=data.displayName??row.display_name,pin=hash??row.pin_code;
      await c.query(`UPDATE customers SET display_name=$2,avatar_url=$3,notifications_enabled=$4,pin_code=$5,
        is_profile_completed=$6,auth_version=auth_version+$7,updated_at=now() WHERE id=$1`,
        [customerId,name,data.avatarUrl??row.avatar_url,data.notificationsEnabled??row.notifications_enabled,pin,!!(name&&row.verified_email&&pin),hash?1:0]);
      if(hash)await this.revoke(c,customerId);
      await c.query("COMMIT");
      return {version:version+(hash?1:0)};
    } catch(e){await c.query("ROLLBACK");throw e;} finally {c.release();}
  }
}
