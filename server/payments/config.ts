import { PaymentError, type Mode, type Provider } from "./protocol";

export const paypalBase = (mode: Mode) => mode === "live" ? "https://api-m.paypal.com" : "https://api-m.sandbox.paypal.com";
export const e2payBase = (mode: Mode) => mode === "live" ? "https://pg.e2pay.co.id" : "https://pg-sandbox.e2pay.co.id";
export function paymentConfig(provider: Provider, env: NodeJS.ProcessEnv = process.env) {
  const prefix = provider.toUpperCase();
  const rawMode = env[`${prefix}_MODE`];
  const mode = rawMode === "sandbox" || rawMode === "live" ? rawMode : null;
  const missing: string[] = [];
  if (!mode) missing.push(`${prefix}_MODE`);
  const required = provider === "paypal" ? ["PAYPAL_CLIENT_ID", "PAYPAL_CLIENT_SECRET", "PAYPAL_WEBHOOK_ID"] : ["E2PAY_MERCHANT_ID", "E2PAY_VERIFY_KEY", "E2PAY_SECRET_KEY"];
  for (const name of required) if (!env[name]?.trim()) missing.push(name);
  let origin = "";
  try { const u = new URL(env.APP_URL || ""); if (u.protocol === "https:" && u.pathname === "/" && !u.username && !u.password) origin = u.origin; } catch {}
  if (!origin) missing.push("APP_URL (HTTPS origin)");
  if (provider === "e2pay") {
    if (env.E2PAY_API_FAMILY !== "fiuu-id-hosted") missing.push("E2PAY_API_FAMILY=fiuu-id-hosted");
    if (env.E2PAY_CONTRACT_VERIFIED !== "true") missing.push("E2PAY_CONTRACT_VERIFIED");
    if (env.E2PAY_CALLBACK_REGISTERED !== "true") missing.push("E2PAY_CALLBACK_REGISTERED");
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(env.E2PAY_MERCHANT_ID || "")) missing.push("valid E2PAY_MERCHANT_ID");
  }
  const enabled = env[`${prefix}_ENABLED`] === "true";
  const configured = missing.length === 0;
  return { provider, mode, enabled, configured, ready: enabled && configured, missing, origin,
    credentialVersion: env[`${prefix}_CREDENTIAL_VERSION`] || "v1" };
}
export function requirePaymentConfig(provider: Provider, allowDisabled = false) {
  const config = paymentConfig(provider);
  if (!config.configured || (!allowDisabled && !config.enabled)) throw new PaymentError(503, "PAYMENT_UNAVAILABLE", `${provider === "paypal" ? "PayPal" : "E2Pay"} is not ready for payments`);
  return { ...config, mode: config.mode as Mode };
}
export function assertSameOrigin(origin: string | undefined, expected: string) {
  if (!origin || origin !== expected) throw new PaymentError(403, "ORIGIN_REQUIRED", "Please retry from the Chatvice website");
}
