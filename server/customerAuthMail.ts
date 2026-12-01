import {createHash, createHmac, randomUUID} from "node:crypto";

export type CustomerAuthPurpose = "login" | "signup" | "pin_reset" | "link_email";
export interface CustomerAuthMail {
  version: 1;
  idempotencyKey: string;
  purpose: CustomerAuthPurpose;
  to: string;
  code: string;
  expiresAt: string;
}
export const CUSTOMER_MAIL_PATH = "/api/internal/customer-auth/send";
export function customerMailConfigured(env = process.env): boolean {
  try {
    const url = new URL(env.CHATVICE_MAIL_SERVICE_URL || "");
    return url.protocol === "https:" && !url.username && !url.password &&
      url.pathname === "/" && !url.search && !url.hash &&
      /^[a-f0-9]{64}$/i.test(env.CHATVICE_MAIL_SERVICE_SECRET || "");
  } catch { return false; }
}
export function signCustomerMail(body: string, timestamp: string, nonce: string, secret: string) {
  const digest = createHash("sha256").update(body).digest("hex");
  return createHmac("sha256", secret).update(`POST\n${CUSTOMER_MAIL_PATH}\n${timestamp}\n${nonce}\n${digest}`).digest("hex");
}
/** Dedicated service credential, never a Mail admin session or shared database. */
export async function sendCustomerAuthMail(message: CustomerAuthMail, fetcher: typeof fetch = fetch) {
  if (!customerMailConfigured()) throw new Error("Customer email delivery is unavailable");
  const body = JSON.stringify(message);
  for (let attempt = 0; attempt < 2; attempt++) {
    const timestamp = String(Math.floor(Date.now()/1000));
    const nonce = randomUUID();
    try {
      const response = await fetcher(new URL(CUSTOMER_MAIL_PATH, process.env.CHATVICE_MAIL_SERVICE_URL), {
        method: "POST", redirect: "manual", signal: AbortSignal.timeout(10_000),
        headers: {"Content-Type":"application/json", "X-Chatvice-Timestamp":timestamp,
          "X-Chatvice-Nonce":nonce, "X-Chatvice-Signature":signCustomerMail(body,timestamp,nonce,process.env.CHATVICE_MAIL_SERVICE_SECRET!)},
        body,
      });
      if (response.status === 202 && (await response.json()).accepted === true) return;
      if (response.status < 500 && response.status !== 429) break;
    } catch { /* Retry once with the same idempotency key, without exposing payloads. */ }
  }
  throw new Error("Customer email delivery is unavailable");
}
