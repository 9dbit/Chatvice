import {createHash,createHmac,randomUUID} from 'node:crypto';
import {pathToFileURL} from 'node:url';

// Read-only provider acceptance before the reviewed Core rollout. This command
// never creates a payment, sends an email, or changes provider configuration.
function required(env,name){
  const value=env[name];
  if(!value?.trim())throw Error(`${name} is required`);
  return value;
}
function origin(value,name){
  const url=new URL(value);
  if(url.protocol!=='https:'||url.username||url.password||url.pathname!=='/'||url.search||url.hash)throw Error(`${name} must be an HTTPS origin`);
  return url.origin;
}
async function jsonResponse(response,label){
  if(!response.ok)throw Error(`${label} failed (HTTP ${response.status})`);
  try{return await response.json();}catch{throw Error(`${label} returned an invalid response`);}
}
export async function runReleasePreflight(env=process.env,fetcher=fetch){
  const result={mail:{enabled:false},paypal:{enabled:false},e2pay:{enabled:env.E2PAY_ENABLED==='true'}};
  const request=(url,options={})=>fetcher(url,{redirect:'error',signal:AbortSignal.timeout(20000),...options});
  if(env.CUSTOMER_EMAIL_AUTH_ENABLED==='true'){
    const base=origin(required(env,'CHATVICE_MAIL_SERVICE_URL'),'CHATVICE_MAIL_SERVICE_URL');
    const secret=required(env,'CHATVICE_MAIL_SERVICE_SECRET');
    if(!/^[a-f0-9]{64}$/i.test(secret))throw Error('Mail service secret must contain exactly 64 hex characters');
    const health=await jsonResponse(await request(base+'/health'),'Chatvice Mail health check');
    if(health.status!=='ok'||health.service!=='chatvice-mail')throw Error('Chatvice Mail is not healthy');
    // This deliberately invalid version is checked only after HMAC verification.
    // It cannot enqueue a message: no recipient, purpose, code, or challenge exists.
    const path='/api/internal/customer-auth/send',body=JSON.stringify({version:0});
    const timestamp=String(Math.floor(Date.now()/1000)),nonce=randomUUID();
    const digest=createHash('sha256').update(body).digest('hex');
    const signature=createHmac('sha256',secret).update(`POST\n${path}\n${timestamp}\n${nonce}\n${digest}`).digest('hex');
    const response=await request(base+path,{method:'POST',headers:{'Content-Type':'application/json','X-Chatvice-Timestamp':timestamp,'X-Chatvice-Nonce':nonce,'X-Chatvice-Signature':signature},body});
    let payload;try{payload=await response.json();}catch{}
    if(response.status!==400||payload?.error!=='Invalid authentication delivery request')throw Error('Chatvice Mail authentication contract check failed');
    result.mail={enabled:true,healthy:true,signatureAccepted:true,noMessageEnqueued:true};
  }
  if(env.PAYPAL_ENABLED==='true'){
    const mode=required(env,'PAYPAL_MODE');
    if(!['live','sandbox'].includes(mode))throw Error('PAYPAL_MODE must be live or sandbox');
    const base=mode==='live'?'https://api-m.paypal.com':'https://api-m.sandbox.paypal.com';
    const clientId=required(env,'PAYPAL_CLIENT_ID'),clientSecret=required(env,'PAYPAL_CLIENT_SECRET');
    const webhookId=required(env,'PAYPAL_WEBHOOK_ID');
    if(!/^[A-Za-z0-9_-]{1,128}$/.test(webhookId))throw Error('Invalid PayPal webhook identifier');
    const appOrigin=origin(required(env,'APP_URL'),'APP_URL');
    const token=await jsonResponse(await request(base+'/v1/oauth2/token',{method:'POST',headers:{Authorization:'Basic '+Buffer.from(clientId+':'+clientSecret).toString('base64'),'Content-Type':'application/x-www-form-urlencoded'},body:'grant_type=client_credentials'}),'PayPal credential check');
    if(typeof token.access_token!=='string'||!token.access_token)throw Error('PayPal access token unavailable');
    const webhook=await jsonResponse(await request(base+'/v1/notifications/webhooks/'+webhookId,{headers:{Authorization:'Bearer '+token.access_token}}),'PayPal webhook check');
    let destination;try{destination=new URL(webhook.url);}catch{throw Error('PayPal webhook destination is invalid');}
    if(webhook.id!==webhookId||destination.origin!==appOrigin||destination.pathname.replace(/\/+$/,'')!=='/api/paypal/webhook'||destination.search||destination.hash||destination.username||destination.password)throw Error('PayPal webhook does not target this Chatvice deployment');
    const events=new Set((webhook.event_types||[]).map(event=>event.name));
    const needed=['PAYMENT.CAPTURE.COMPLETED'];
    if(env.PAYPAL_SUBSCRIPTIONS_ENABLED==='true')needed.push('PAYMENT.SALE.COMPLETED','BILLING.SUBSCRIPTION.ACTIVATED','BILLING.SUBSCRIPTION.CANCELLED','BILLING.SUBSCRIPTION.EXPIRED','BILLING.SUBSCRIPTION.SUSPENDED');
    if(!events.has('*')&&needed.some(event=>!events.has(event)))throw Error('PayPal webhook is missing required payment events');
    result.paypal={enabled:true,mode,credentialsVerified:true,webhookVerified:true,noPaymentCreated:true};
  }
  return result;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try{console.log(JSON.stringify(await runReleasePreflight()));}
  catch(error){
    // Only locally constructed messages are safe; do not print provider bodies,
    // fetch errors, Authorization headers, tokens, or service credentials.
    const message=error instanceof Error?error.message:'';
    const known=/^(CHATVICE_MAIL_|PAYPAL_|APP_URL|Mail service secret|Chatvice Mail|PayPal |Invalid PayPal)/.test(message);
    console.error(known?message:'Provider preflight could not complete; check configuration and connectivity');
    process.exitCode=1;
  }
}
