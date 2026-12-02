export function sandboxAcceptanceConfig(env:NodeJS.ProcessEnv) {
  const databaseName='chatvice_paypal_sandbox_20261203';
  const accessToken=env.QA_ACCESS_TOKEN || '';
  let base:URL,database:URL;
  try {base=new URL(env.APP_URL!);database=new URL(env.DATABASE_URL!);}catch{throw Error('SANDBOX_ACCEPTANCE_GUARD');}
  if(env.CHATVICE_PAYPAL_ACCEPTANCE!=='true'||env.PAYPAL_MODE!=='sandbox'||env.PAYPAL_ENABLED!=='true'||env.PAYMENT_RECEIPTS_ENABLED!=='false'||env.E2PAY_ENABLED!=='false'||env.RAILWAY_ENVIRONMENT_ID!=='08a3efa0-8a70-44db-a2fb-ca46ddb84b95'||accessToken.length<40||base.protocol!=='https:'||!base.hostname.endsWith('.up.railway.app')||base.pathname!=='/'||base.username||base.password)throw Error('SANDBOX_ACCEPTANCE_GUARD');
  if(database.hostname!=='postgres-c8lq.railway.internal'||!['postgres:','postgresql:'].includes(database.protocol))throw Error('SANDBOX_DATABASE_HOST_GUARD');
  return {databaseName,accessToken,base,database};
}
