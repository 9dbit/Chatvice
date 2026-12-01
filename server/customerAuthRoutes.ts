import type {Express, Request, Response, NextFunction} from "express";
import type {Pool,PoolClient} from "pg";
import type {Session, SessionData} from "express-session";
import type {WebSocket} from "ws";
import {posix} from "node:path";
import {isIP} from "node:net";
import {z} from "zod";
import {CustomerAuthEngine,CustomerAuthError,customerAuthSecret} from "./customerAuth";
import {customerMailConfigured,sendCustomerAuthMail} from "./customerAuthMail";

declare module "express-session" {
  interface SessionData {
    customerAuthVersion?:number;
    customerRecentAuthAt?:number;
    customerReset?:{challengeId:string;proof:string;expiresAt:number};
  }
}
const email=z.string().trim().email().max(254).transform(v=>v.toLowerCase());
const pin=z.string().regex(/^\d{6}$/,"PIN must contain exactly 6 digits");
const purpose=z.enum(["login","signup","pin_reset","link_email"]);
const recent=(req:Request)=>!!req.session.customerRecentAuthAt&&Date.now()-req.session.customerRecentAuthAt<5*60_000;
// Railway documents X-Real-IP as its edge-provided client address. This explicit
// deployment mode avoids trusting arbitrary forwarded headers on other hosts.
const sourceIp=(req:Request)=>{
  const value=req.get("x-real-ip")?.trim();
  if(process.env.CUSTOMER_AUTH_PROXY_MODE==="railway"&&value&&isIP(value))return value.toLowerCase();
  return req.socket.remoteAddress||"unknown";
};
const save=(req:Request)=>new Promise<void>((resolve,reject)=>req.session.save(e=>e?reject(e):resolve()));
const regenerate=(req:Request)=>new Promise<void>((resolve,reject)=>req.session.regenerate(e=>e?reject(e):resolve()));
function customerPinAuthReady() {try{customerAuthSecret();return true;}catch{return false;}}
export function customerEmailAuthReady() {
  return customerPinAuthReady()&&process.env.CUSTOMER_EMAIL_AUTH_ENABLED==="true"&&customerMailConfigured();
}
export async function customerAuthSchemaReady(pool:Pool) {
  try {
    const q=await pool.query(`SELECT to_regclass('customer_email_identities') IS NOT NULL
      AND to_regclass('customer_auth_challenges') IS NOT NULL AND to_regclass('customer_auth_limits') IS NOT NULL
      AND EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='customers' AND column_name='auth_version') AS ready`);
    return q.rows[0]?.ready===true;
  }catch{return false;}
}
export function customerOriginAllowed(origin:string|undefined) {
  if(!origin)return false;
  const allowed=new Set(["https://chatvice.app","https://www.chatvice.app","https://chat.chatvice.app"]);
  for(const value of [process.env.APP_URL,...(process.env.CUSTOMER_AUTH_ALLOWED_ORIGINS||"").split(",")]) {
    if(value)try{allowed.add(new URL(value.trim()).origin);}catch{}
  }
  if(allowed.has(origin))return true;
  if(process.env.NODE_ENV!=="production")try{const url=new URL(origin);return ["localhost","127.0.0.1"].includes(url.hostname)&&["http:","https:"].includes(url.protocol);}catch{}
  return false;
}
async function establish(req:Request,id:string,version:number) {
  await regenerate(req);
  req.session.userId=id;req.session.userType="customer";
  req.session.customerAuthVersion=version;req.session.customerRecentAuthAt=Date.now();
  await save(req);
}
const wrap=(fn:(req:Request,res:Response)=>Promise<unknown>)=>(req:Request,res:Response)=>{
  Promise.resolve(fn(req,res)).catch(e=>{
    const status=e instanceof CustomerAuthError?e.status:e instanceof z.ZodError?400:503;
    res.status(status).json({error:e instanceof CustomerAuthError?e.message:status===400?"Check the information and try again":"Authentication is temporarily unavailable",code:e instanceof CustomerAuthError?e.code:"AUTH_UNAVAILABLE"});
  });
};
export async function customerSessionValid(pool:Pool,session:Partial<SessionData>|undefined) {
  if(session?.userType!=="customer")return true;
  if(!session.userId)return false;
  const q=await pool.query("SELECT auth_version FROM customers WHERE id=$1",[session.userId]);
  return !!q.rowCount&&q.rows[0].auth_version===(session.customerAuthVersion??0);
}

/** Public widgets use capability session IDs; customer-owned conversations require identity. */
export async function customerChatSessionAccess(pool:Pool,id:string,session:Partial<SessionData>|undefined) {
  const owners=await pool.query("SELECT customer_id,merchant_id FROM customer_store_chats WHERE session_id=$1",[id]);
  const personal=owners.rowCount?undefined:await pool.query("SELECT participant1_id,participant2_id FROM personal_chats WHERE id=$1",[id]);
  if(!owners.rowCount&&!personal?.rowCount)return {privateSession:false,allowed:true};
  if(!session?.userId)return {privateSession:true,allowed:false};
  let allowed=false;
  if(session.userType==="customer") {
    const owns=owners.rows.some(row=>row.customer_id===session.userId)||personal?.rows.some(row=>row.participant1_id===session.userId||row.participant2_id===session.userId);
    allowed=!!owns&&await customerSessionValid(pool,session);
  } else if(session.userType==="merchant"||session.userType==="supervisor") {
    allowed=owners.rows.some(row=>row.merchant_id===session.merchantId);
  } else allowed=session.userType==="admin"&&session.isAdmin===true;
  return {privateSession:true,allowed};
}

/** Also used after multipart parsing, where JSON middleware cannot inspect sessionId. */
export async function guardCustomerChatSession(pool:Pool,req:Request,res:Response,id:string) {
  const access=await customerChatSessionAccess(pool,id,req.session);
  if(!access.privateSession)return true;
  res.setHeader("Cache-Control","private, no-store");
  if(!access.allowed) {res.status(403).json({error:"Conversation access denied"});return false;}
  if(req.session.userType==="customer"&&!["GET","HEAD","OPTIONS"].includes(req.method)&&!customerOriginAllowed(req.get("origin"))) {
    res.status(403).json({error:"Request origin is not allowed"});return false;
  }
  return true;
}

/** Must run after express-session and before customer and shared media handlers. */
export function registerCustomerAuthRoutes(app:Express,pool:Pool,engine=new CustomerAuthEngine(pool,sendCustomerAuthMail)) {
  app.use((req:Request,res:Response,next:NextFunction)=>{
    if(/^\/api\/customer(?:\/|$)/i.test(req.path)) {
      res.setHeader("Cache-Control","no-store");
      if(!["GET","HEAD","OPTIONS"].includes(req.method)&&!customerOriginAllowed(req.get("origin")))return res.status(403).json({error:"Request origin is not allowed"});
    }
    if(req.session?.userType!=="customer")return next();
    customerSessionValid(pool,req.session).then(valid=>{
      if(valid)return next();
      req.session.destroy(()=>{});
      res.clearCookie("connect.sid",{path:"/"});
      return res.status(401).json({error:"Your session has expired. Please sign in again.",code:"SESSION_REVOKED"});
    }).catch(()=>res.status(503).json({error:"Authentication is temporarily unavailable"}));
  });
  // The shared widget/message paths must not turn a known private session ID into
  // an anonymous capability after logout. Resolve reactions from the message,
  // and uploads from stored attachment metadata, rather than trusting request IDs.
  app.use((req:Request,res:Response,next:NextFunction)=>{
    void (async()=>{
      const ids=new Set<string>();
      if(/^\/api\//i.test(req.path)&&typeof req.body?.sessionId==="string")ids.add(req.body.sessionId);
      const readPath=req.path.match(/^\/api\/(?:messages|reactions|widget\/session-info)\/([^/]+)\/?$/i);
      if(readPath)ids.add(decodeURIComponent(readPath[1]));
      const reaction=req.path.match(/^\/api\/messages\/([^/]+)\/reactions\/?$/i);
      if(reaction) {
        const message=await pool.query("SELECT session_id FROM messages WHERE id=$1",[decodeURIComponent(reaction[1])]);
        if(message.rowCount)ids.add(message.rows[0].session_id);
      }
      if(/^\/uploads\//i.test(req.path)) {
        const filePath=posix.normalize(decodeURIComponent(req.path)).replace(/^\/uploads(?=\/|$)/i,"/uploads");
        const attachments=await pool.query("SELECT session_id FROM media_attachments WHERE url=$1",[filePath]);
        attachments.rows.forEach(row=>{if(row.session_id)ids.add(row.session_id);});
      }
      for(const id of Array.from(ids))if(!await guardCustomerChatSession(pool,req,res,id))return;
      next();
    })().catch(()=>res.status(503).json({error:"Conversation access is temporarily unavailable"}));
  });
  const ready=()=>{if(!customerEmailAuthReady())throw new CustomerAuthError(503,"Email sign-in is temporarily unavailable");};
  app.get("/api/customer/auth/config",wrap(async(_req,res)=>{
    const schemaReady=await customerAuthSchemaReady(pool);
    res.json({emailEnabled:schemaReady&&customerEmailAuthReady(),phonePinEnabled:schemaReady&&customerPinAuthReady()});
  }));
  app.post("/api/customer/email/request-otp",wrap(async(req,res)=>{
    ready();const d=z.object({email,purpose:z.enum(["login","signup","pin_reset"])}).strict().parse(req.body);
    res.status(202).json(await engine.request(d.email,d.purpose,sourceIp(req)));
  }));
  app.post("/api/customer/email/link/request",wrap(async(req,res)=>{
    ready();const d=z.object({email,pinCode:pin.optional()}).strict().parse(req.body);
    if(req.session.userType!=="customer"||!req.session.userId)throw new CustomerAuthError(401,"Sign in with your PIN first");
    if(d.pinCode){await engine.checkPin(req.session.userId,d.pinCode,sourceIp(req));req.session.customerRecentAuthAt=Date.now();}
    if(!recent(req))throw new CustomerAuthError(403,"Enter your current PIN to link a recovery email","RECENT_AUTH_REQUIRED");
    const result=await engine.request(d.email,"link_email",sourceIp(req),{id:req.session.userId,version:req.session.customerAuthVersion??0});
    await save(req);res.status(202).json(result);
  }));
  app.post("/api/customer/email/verify-otp",wrap(async(req,res)=>{
    ready();const d=z.object({challengeId:z.string().uuid(),purpose,code:pin}).strict().parse(req.body);
    const result=await engine.verify(d.challengeId,d.purpose,d.code,sourceIp(req),req.session.userType==="customer"?req.session.userId:undefined);
    if(result.resetProof) {
      await regenerate(req);
      req.session.customerReset={challengeId:d.challengeId,proof:result.resetProof,expiresAt:Date.now()+5*60_000};
      await save(req);res.json({success:true,resetReady:true});
    } else if(result.customer) {
      await establish(req,result.customer.id,result.customer.auth_version);
      res.json({success:true,linked:!!result.linked,profileCompleted:!!result.customer.is_profile_completed});
    }
  }));
  app.post("/api/customer/pin-reset/complete",wrap(async(req,res)=>{
    ready();const d=z.object({pinCode:pin}).strict().parse(req.body),grant=req.session.customerReset;
    if(!grant||grant.expiresAt<=Date.now())throw new CustomerAuthError(401,"Verify your recovery email again");
    await engine.resetPin(grant.challengeId,grant.proof,d.pinCode);
    await new Promise<void>((resolve,reject)=>req.session.destroy(e=>e?reject(e):resolve()));
    res.clearCookie("connect.sid",{path:"/"});res.json({success:true,message:"PIN updated. Please sign in with your new PIN."});
  }));
  app.post("/api/customer/login-pin",wrap(async(req,res)=>{
    const d=z.object({identifier:z.string().min(3).max(254).optional(),phoneNumber:z.string().min(3).max(254).optional(),pinCode:pin}).strict().parse(req.body);
    const identifier=d.identifier||d.phoneNumber;
    if(!identifier)throw new CustomerAuthError(400,"Enter your email or phone number");
    const customer=await engine.pinLogin(identifier,d.pinCode,sourceIp(req));
    await establish(req,customer.id,customer.auth_version);
    res.json({success:true,profileCompleted:!!customer.is_profile_completed});
  }));
  // Retire Twilio completely, including requests from cached older browser bundles.
  for(const path of ["request-otp","verify-otp","check-phone"])app.post(`/api/customer/${path}`,(_req,res)=>res.status(410).json({error:"Use email verification or sign in with your existing phone and PIN. Refresh this page.",code:"EMAIL_AUTH_REQUIRED"}));
  app.patch("/api/customer/profile",wrap(async(req,res)=>{
    if(req.session.userType!=="customer"||!req.session.userId)throw new CustomerAuthError(401,"Please sign in");
    const d=z.object({displayName:z.string().trim().min(1).max(100).optional(),email:email.optional(),avatarUrl:z.string().max(2048).optional(),notificationsEnabled:z.boolean().optional(),pinCode:pin.optional(),currentPin:pin.optional()}).strict().parse(req.body);
    if(d.currentPin){await engine.checkPin(req.session.userId,d.currentPin,sourceIp(req));req.session.customerRecentAuthAt=Date.now();}
    const result=await engine.updateProfile(req.session.userId,req.session.customerAuthVersion??0,d,recent(req));
    if(d.pinCode)await establish(req,req.session.userId,result.version);
    else await save(req);
    res.json({success:true});
  }));
  app.post("/api/customer/logout",wrap(async(req,res)=>{
    await new Promise<void>((resolve,reject)=>req.session.destroy(e=>e?reject(e):resolve()));
    res.clearCookie("connect.sid",{path:"/"});res.json({success:true});
  }));
}

// Revocation notifications close sockets on every app instance. Polling also covers
// lost notifications and ordinary logout (which deletes a persisted session).
const customerSockets=new Map<string,Set<WebSocket>>();
const socketContexts=new WeakMap<WebSocket,{pool:Pool;session:Session&Partial<SessionData>}>();
const socketSendQueues=new WeakMap<WebSocket,Promise<void>>();
let listening=false;
let listener:PoolClient|undefined;
export async function customerSocketSessionValid(pool:Pool,session:Session&Partial<SessionData>) {
  if(session?.userType!=="customer")return true;
  const q=await pool.query("SELECT sess FROM session WHERE sid=$1 AND expire>now()",[session.id]);
  return !!q.rowCount&&q.rows[0].sess.userType==="customer"&&q.rows[0].sess.userId===session.userId&&await customerSessionValid(pool,q.rows[0].sess);
}
/** Await before processing an inbound authenticated customer message. */
export async function allowCustomerSocketMessage(ws:WebSocket) {
  if(ws.readyState!==1)return false;
  const context=socketContexts.get(ws);if(!context)return true;
  try {
    if(await customerSocketSessionValid(context.pool,context.session))return true;
    ws.close(1008,"session expired");
  }catch{ws.close(1011,"authentication unavailable");}
  return false;
}
/** Queue outgoing messages so async session reads preserve socket message order. */
export function sendCustomerSocketMessage(ws:WebSocket,message:string) {
  if(!socketContexts.has(ws)){if(ws.readyState===1)ws.send(message);return Promise.resolve();}
  const next=(socketSendQueues.get(ws)||Promise.resolve()).catch(()=>{}).then(async()=>{
    if(await allowCustomerSocketMessage(ws)&&ws.readyState===1)ws.send(message);
  }).catch(()=>{ws.close(1011,"authentication unavailable");});
  socketSendQueues.set(ws,next);return next;
}
export function stopCustomerSocketMonitor() {
  customerSockets.forEach(sockets=>sockets.forEach(ws=>ws.close(1001,"server shutdown")));
  customerSockets.clear();if(listener){listener.release(true);listener=undefined;}listening=false;
}
export function monitorCustomerSocket(pool:Pool,session:Session&Partial<SessionData>,ws:WebSocket) {
  if(session.userType!=="customer"||!session.userId)return;
  socketContexts.set(ws,{pool,session});
  const customerId=session.userId;
  const sockets=customerSockets.get(customerId)||new Set<WebSocket>();sockets.add(ws);customerSockets.set(customerId,sockets);
  const check=async()=>{
    try {
      if(!await customerSocketSessionValid(pool,session))ws.close(1008,"session expired");
    }catch{ws.close(1011,"authentication unavailable");}
  };
  const interval=setInterval(()=>void check(),10_000);interval.unref();
  ws.on("close",()=>{clearInterval(interval);sockets.delete(ws);if(!sockets.size)customerSockets.delete(customerId);socketContexts.delete(ws);socketSendQueues.delete(ws);});
  void check();
  if(!listening){listening=true;void pool.connect().then(async c=>{
    listener=c;
    c.on("notification",n=>{if(n.channel==="customer_auth_revoked"&&n.payload)customerSockets.get(n.payload)?.forEach(socket=>socket.close(1008,"session expired"));});
    c.once("error",()=>{if(listener===c){listener=undefined;listening=false;c.release(true);}});
    try {await c.query("LISTEN customer_auth_revoked");}catch {if(listener===c){listener=undefined;c.release(true);}listening=false;}
  }).catch(()=>{listening=false;});}
}
