import { createHash, timingSafeEqual } from "node:crypto";

export type Provider = "paypal" | "e2pay";
export type Mode = "sandbox" | "live";
export const quotaColumns: Record<string, string> = {
  extraSupervisorSlots: "extra_supervisor_slots", extraAgentSlots: "extra_agent_slots",
  extraDomainSlots: "extra_domain_slots", extraSourceSlots: "extra_source_slots",
  extraVisionQuota: "extra_vision_quota", extraConversationsBalance: "extra_conversations_balance",
};
export class PaymentError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}
export function moneyMinor(value: unknown, currency: string): number {
  if (!['USD','IDR'].includes(currency)) throw new PaymentError(400, "UNSUPPORTED_CURRENCY", "Unsupported payment currency");
  if (typeof value !== "string" && typeof value !== "number") throw new PaymentError(400, "INVALID_AMOUNT", "Invalid payment amount");
  const text = String(value);
  if (!/^(0|[1-9]\d{0,10})(\.\d{1,2})?$/.test(text)) throw new PaymentError(400, "INVALID_AMOUNT", "Invalid payment amount");
  const [whole, fraction = ""] = text.split(".");
  if (currency === "IDR" && /[1-9]/.test(fraction)) throw new PaymentError(400, "INVALID_AMOUNT", "IDR amounts must be whole rupiah");
  const result = currency === "IDR" ? Number(whole) : Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  if (!Number.isSafeInteger(result) || result <= 0 || result > 2147483647) throw new PaymentError(400, "INVALID_AMOUNT", "Payment amount is outside the supported range");
  return result;
}
export function moneyText(minor: number, currency: string): string {
  if (!Number.isSafeInteger(minor) || minor <= 0) throw new PaymentError(400, "INVALID_AMOUNT", "Invalid payment amount");
  return currency === "IDR" ? String(minor) : (minor / 100).toFixed(2);
}
export function addBillingMonths(start: Date, months: number, anchorDay?: number): Date {
  const result = new Date(start);
  const day = anchorDay && Number.isInteger(anchorDay) && anchorDay>=1 && anchorDay<=31 ? anchorDay : result.getUTCDate();
  result.setUTCDate(1);
  result.setUTCMonth(result.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0)).getUTCDate();
  result.setUTCDate(Math.min(day, lastDay));
  return result;
}
export function verifyPaidIdentity(expected: { orderId: string; merchantId: string; currency: string; amountMinor: number }, actual: { orderId: string; merchantId: string; currency: string; amount: unknown }) {
  if (actual.orderId !== expected.orderId || actual.merchantId !== expected.merchantId || actual.currency !== expected.currency || moneyMinor(actual.amount, actual.currency) !== expected.amountMinor) {
    throw new PaymentError(409, "PAYMENT_MISMATCH", "Payment does not match this checkout");
  }
}
export function exactHexEqual(expected: string, actual: unknown): boolean {
  return typeof actual === "string" && /^[a-f0-9]{32}$/i.test(actual) && timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(actual, "hex"));
}
const md5 = (text: string) => createHash("md5").update(text, "utf8").digest("hex");
// E2Pay Fiuu ID Hosted contract. Do not use these signatures with OPSG/Direct APIs.
export const e2payVcode = (amount: string, merchantId: string, orderId: string, verifyKey: string) => md5(amount + merchantId + orderId + verifyKey);
export function e2paySkey(fields: Record<string, string>, secretKey: string): string {
  const pre = md5(fields.tranID + fields.orderid + fields.status + fields.domain + fields.amount + fields.currency);
  return md5(fields.paydate + fields.domain + pre + fields.appcode + secretKey);
}
export function validateE2payCallback(fields: Record<string, unknown>, secretKey: string): Record<string, string> {
  const parsed: Record<string, string> = {};
  for (const key of ["tranID", "orderid", "status", "domain", "amount", "currency", "appcode", "paydate", "skey"]) {
    if (typeof fields[key] !== "string" || (fields[key] as string).length > 256 || (key !== "appcode" && !(fields[key] as string).length)) throw new PaymentError(400, "INVALID_CALLBACK", "Invalid payment notification");
    parsed[key] = fields[key] as string;
  }
  if (!secretKey || !exactHexEqual(e2paySkey(parsed, secretKey), parsed.skey)) throw new PaymentError(401, "INVALID_SIGNATURE", "Invalid payment signature");
  if (!["00", "11", "22"].includes(parsed.status) || !/^[A-Za-z0-9]{1,32}$/.test(parsed.orderid)) throw new PaymentError(400, "INVALID_CALLBACK", "Invalid payment notification");
  return parsed;
}
export function monotonicCoinTransition(current: string, incoming: string): string | null {
  if (incoming === "PAID" && ["PENDING", "FAILED", "EXPIRED", "PAID"].includes(current)) return "PAID_BUT_NOT_CREDITED";
  if (["FAILED", "EXPIRED"].includes(incoming) && current === "PENDING") return incoming;
  return null;
}
