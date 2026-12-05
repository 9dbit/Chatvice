import express, {type Express} from "express";
import {createHash, timingSafeEqual} from "node:crypto";
import PostalMime, {type Address} from "postal-mime";
import {findInboundMailboxes,ingestIncomingMail} from "./ingest";
import {persistInboundMailAttachments} from "./attachments";
import {cleanMailFilename} from "./resend-attachments";
import {isMailMessageId,normalizeEmail} from "./security";
import {acceptProvisioningProbe,routerDomains} from "./onboarding";
import {MAX_MAIL_INBOUND_ATTACHMENTS, MAX_MAIL_INBOUND_ATTACHMENT_BYTES} from "../../shared/mail-policy";

// Authenticated direct MIME ingress for all enabled, verified recipients.
const DELIVERY_ID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
export const RAW_ROUTER_LIMIT=25*1024*1024;
function addresses(values:Address[]=[]):string[]{
  return values.flatMap(value=>value.group ? addresses(value.group) :
    value.address ? [value.address] : []).slice(0,50);
}
export async function parseRouterMail(raw:Buffer,recipient:string,deliveryId?:string){
  if(!recipient||normalizeEmail(recipient)!==recipient||!raw.length||raw.length>RAW_ROUTER_LIMIT)
    throw new Error("Invalid router message");
  const mail=await PostalMime.parse(raw,{maxNestingDepth:30,maxHeadersSize:256*1024,forceRfc822Attachments:true});
  const from=normalizeEmail(mail.from?.address);
  if(!from)throw new Error("Invalid sender");
  if(mail.attachments.length>MAX_MAIL_INBOUND_ATTACHMENTS)throw new Error("Too many attachments");
  let total=0;
  const files=mail.attachments.map((file,index)=>{
    if(typeof file.content==="string")throw new Error("Invalid binary attachment");
    const bytes=Buffer.from(file.content);
    total+=bytes.length;
    if(total>MAX_MAIL_INBOUND_ATTACHMENT_BYTES)throw new Error("Attachments too large");
    return {providerId:"cfraw-"+index+"-"+createHash("sha256").update(bytes).digest("hex"),
      filename:cleanMailFilename(file.filename),mediaType:file.mimeType.slice(0,100),bytes};
  });
  const to=addresses(mail.to),cc=addresses(mail.cc),subject=mail.subject||"",text=mail.text||"",html=mail.html||null;
  // With a usable Message-ID, bind the identity to the envelope and parsed
  // content, not changing SMTP transit headers or Message-ID alone.
  // Without one, use a per-invocation UUID for HTTP retries; don't collapse
  // independent messages with identical bodies. Legacy workers remain compatible.
  const fingerprint=isMailMessageId(mail.messageId)?
    JSON.stringify([from,to,cc,subject,text,html,mail.messageId,mail.inReplyTo||null,mail.date||null,
      files.map(f=>[f.providerId,f.filename,f.mediaType])]):
    deliveryId&&DELIVERY_ID.test(deliveryId)?"delivery:"+deliveryId:null;
  const hash=createHash("sha256").update(recipient+"\0");
  const digest=(fingerprint===null?hash.update(raw):hash.update(fingerprint)).digest("hex");
  return {files,data:{eventId:"cfraw:"+digest,from,to,cc,
    envelopeRecipients:[recipient],subject,text,html,messageId:mail.messageId||null,inReplyTo:mail.inReplyTo||null}};
}
type RawDependencies={
  findInboundMailboxes:typeof findInboundMailboxes;
  ingestIncomingMail:typeof ingestIncomingMail;
  acceptProvisioningProbe:typeof acceptProvisioningProbe;
  persistInboundMailAttachments:typeof persistInboundMailAttachments;
};
const defaults:RawDependencies={findInboundMailboxes,ingestIncomingMail,acceptProvisioningProbe,persistInboundMailAttachments};
export function registerMailRouterRaw(app:Express,deps:RawDependencies=defaults){
  let active=0;
  app.post("/api/mail/router/raw",(req,res,next)=>{
    const secret=process.env.CHATVICE_MAIL_ROUTER_SECRET||"";
    const supplied=Buffer.from(req.get("authorization")||"");
    const expected=Buffer.from("Bearer "+secret);
    if(process.env.CHATVICE_MAIL_ENABLED!=="true"||!/^[a-f0-9]{64}$/i.test(secret)||
      supplied.length!==expected.length||!timingSafeEqual(supplied,expected))return res.sendStatus(401);
    const recipient=req.get("x-chatvice-recipient")||"";
    if(!recipient||normalizeEmail(recipient)!==recipient||!routerDomains().includes(recipient.split("@")[1]))
      return res.sendStatus(403);
    const deliveryId=req.get("x-chatvice-delivery-id");
    if(deliveryId&&!DELIVERY_ID.test(deliveryId))return res.sendStatus(400);
    if(!req.is("message/rfc822"))return res.sendStatus(415);
    if(active>=2){res.setHeader("Retry-After","5");return res.sendStatus(503);}
    active++;
    let released=false;
    const release=()=>{if(!released){released=true;active--;}};
    res.once("finish",release);res.once("close",release);next();
  },express.raw({type:"message/rfc822",limit:RAW_ROUTER_LIMIT,inflate:false}),async(req,res)=>{
    try{
      if(!Buffer.isBuffer(req.body))return res.sendStatus(400);
      const recipient=req.get("x-chatvice-recipient")||"";
      const boxes=await deps.findInboundMailboxes([recipient]);
      if(!boxes.length)return res.status(404).json({accepted:false,error:"unknown_recipient"});
      if(boxes.length!==1){
        console.error("[Mail] raw router ambiguous recipient");
        return res.sendStatus(503);
      }
      const {data,files}=await parseRouterMail(req.body,recipient,req.get("x-chatvice-delivery-id"));
      if(files.length&&process.env.CHATVICE_MAIL_ATTACHMENTS_ENABLED!=="true")return res.sendStatus(503);
      // The old forwarding path consumes authenticated mailbox setup probes
      // in its webhook. Preserve this onboarding gate in direct ingress.
      if(!files.length&&await deps.acceptProvisioningProbe(boxes[0].id,data.text)){
        console.info("[Mail] raw router setup verified");
        return res.json({accepted:true,setupVerified:true});
      }
      const result=await deps.ingestIncomingMail(data,boxes[0]);
      if(result.unmatched||result.saved+result.duplicate!==1||result.messages.length!==1||
        result.messages[0].mailboxId!==boxes[0].id||result.messages[0].tenantId!==boxes[0].tenant_id)
        return res.sendStatus(503);
      await deps.persistInboundMailAttachments(result.messages,files);
      // Never log message bodies, subjects, OTPs, or addresses.
      console.info("[Mail] raw router accepted",{saved:result.saved,duplicate:result.duplicate,attachments:files.length});
      return res.json({accepted:true,saved:result.saved,deduplicated:result.duplicate});
    }catch{return res.status(503).json({error:"Mail processing unavailable"});}
  });
}
