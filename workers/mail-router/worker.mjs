// Cloudflare Email Worker. Secrets are bindings, never source-code constants.
// Existing exact-address rules keep precedence over this domain catch-all.
const encoder=new TextEncoder();
const header="X-Chatvice-Route-V1";
export default {
  async email(message,env){
    // Roll out the backend before enabling raw delivery for every mailbox.
    const universal=env.CHATVICE_MAIL_ROUTER_RAW_UNIVERSAL==="true";
    if(!/^[0-9a-f]{64}$/i.test(env.CHATVICE_MAIL_ROUTER_SECRET||"")||
      !/^https:\/\/[a-z0-9.-]+$/.test(env.CHATVICE_MAIL_APP_ORIGIN||"")||
      (!universal&&!/^[a-z0-9._+-]+@[a-z0-9.-]+$/.test(env.CHATVICE_MAIL_ROUTER_FORWARD_TO||"")))throw new Error("Router configuration unavailable");
    const recipient=message.to.trim().toLowerCase();
    const domains=(env.CHATVICE_MAIL_ROUTER_DOMAINS||"").split(",").map(x=>x.trim().toLowerCase());
    if(!domains.includes(recipient.split("@")[1]))return message.setReject("Unknown mail domain");
    // Never allow an incoming sender to smuggle a second routing envelope.
    if(message.headers.has(header))return message.setReject("Reserved mail routing header");
    // Universal mode delivers every configured-domain recipient over HTTPS;
    // the legacy hello exception is retained only for safe rollback.
    if(universal||recipient==="hello@chatvice.app"){
      // The raw MIME stream is single-use; buffer once for safe retry.
      if(message.rawSize>25*1024*1024)return message.setReject("Message exceeds inbound limit");
      const raw=await new Response(message.raw).arrayBuffer();
      if(!raw.byteLength||raw.byteLength>25*1024*1024)throw new Error("Invalid raw mail size");
      const deliveryId=crypto.randomUUID();
      for(let attempt=0;attempt<2;attempt++){
        try{
          const response=await fetch(env.CHATVICE_MAIL_APP_ORIGIN+"/api/mail/router/raw",{
            method:"POST",headers:{"Authorization":"Bearer "+env.CHATVICE_MAIL_ROUTER_SECRET,
              "Content-Type":"message/rfc822","X-Chatvice-Recipient":recipient,
              "X-Chatvice-Delivery-Id":deliveryId},
            body:raw,redirect:"manual",signal:AbortSignal.timeout(25000)
          });
          const reply=await response.json().catch(()=>null);
          if(response.ok&&reply?.accepted===true&&
            (reply.saved>0||reply.deduplicated>0||reply.setupVerified===true)){
            console.info("Raw mail accepted");return;
          }
          // Only a verified backend's explicit unknown-recipient result is
          // permanent. Missing endpoints, DB outages and auth errors retry.
          if(response.status===404&&reply?.error==="unknown_recipient"){
            message.setReject("Mailbox does not exist or is disabled");return;
          }
          console.error("Raw mail ingress rejected",response.status);
        }catch{ console.error("Raw mail ingress request failed"); }
      }
      // Propagate a temporary SMTP failure; never acknowledge an uncommitted
      // message or forward a possibly committed delivery into a second path.
      throw new Error("Raw mail delivery unavailable");
    }
    let lookup;
    try{
      lookup=await fetch(env.CHATVICE_MAIL_APP_ORIGIN+"/api/mail/router/recipient",{
        method:"POST",headers:{"Authorization":"Bearer "+env.CHATVICE_MAIL_ROUTER_SECRET,"Content-Type":"application/json"},
        body:JSON.stringify({address:recipient}),redirect:"manual",signal:AbortSignal.timeout(5000)
      });
    }catch{ /* Preserve mail in Resend during an app outage; its webhook will retry. */ }
    if(lookup?.status===404)return message.setReject("Mailbox does not exist or is disabled");
    if(lookup?.status===401||lookup?.status===403)throw new Error("Router authentication unavailable");
    const envelope={v:1,to:recipient,mid:message.headers.get("message-id")||"",id:crypto.randomUUID(),ts:Date.now()};
    const bytes=encoder.encode(JSON.stringify(envelope));
    const payload=btoa(String.fromCharCode(...bytes)).replace(/=/g,"").replace(/\+/g,"-").replace(/\//g,"_");
    const key=await crypto.subtle.importKey("raw",encoder.encode(env.CHATVICE_MAIL_ROUTER_SECRET),{name:"HMAC",hash:"SHA-256"},false,["sign"]);
    const signature=Array.from(new Uint8Array(await crypto.subtle.sign("HMAC",key,encoder.encode(payload)))).map(x=>x.toString(16).padStart(2,"0")).join("");
    await message.forward(env.CHATVICE_MAIL_ROUTER_FORWARD_TO,new Headers({[header]:payload+"."+signature}));
  },
  async fetch(){return new Response("Chatvice Mail router",{status:200,headers:{"Cache-Control":"no-store"}});}
};
