import { storage } from "../storage";
import { getEffectiveSubscriptionPlan } from "../subscriptionPlanUtils";
import { PaymentError, moneyMinor, quotaColumns, addBillingMonths } from "./protocol";
export type ProductSnapshot = {
  type: "subscription" | "addon" | "booster";
  productId: string; name: string; months: number; usdMinor: number; amountIdr: number;
  exchangeRate: number; startsAt?: string; invoiceId?: string; invoice?: Record<string, unknown>;
  quotaField?: string; quotaAmount?: number; promoId?: string; originalMinor?: number;
  creditedFrom?: { planId: string; periodEnd: string };
  recurringSubscriptionId?: string;
  billingAnchorDay?: number;
  pricingCurrency?: 'USD' | 'IDR';
  originalIdr?: number;
};
export async function quoteProduct(merchantId: string, input: Record<string, unknown>, now = new Date()): Promise<ProductSnapshot> {
  const merchant = await storage.getMerchant(merchantId);
  if (!merchant) throw new PaymentError(404, "MERCHANT_NOT_FOUND", "Account not found");
  const type = String(input.productType || (input.addonType ? "addon" : "subscription"));
  const provider=input.provider || 'paypal';
  if (!['paypal','e2pay'].includes(String(provider))) throw new PaymentError(400,'INVALID_PROVIDER','Select a payment provider');
  const productId = String(input.productId || input.addonType || input.planId || "");
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(productId)) throw new PaymentError(400, "INVALID_PRODUCT", "Select a product");
  const rate = Number(await storage.getPlatformSetting("exchange_rate"));
  if (!Number.isFinite(rate) || rate <= 0 || rate > 1000000) throw new PaymentError(503, "PRICING_UNAVAILABLE", "The payment exchange rate needs configuration");
  let snapshot: ProductSnapshot;
  let overrides: Record<string, any>;
  try { overrides=JSON.parse(await storage.getPlatformSetting('subscription_plans_custom') || '{}');if (!overrides || typeof overrides!=='object' || Array.isArray(overrides)) throw new Error('invalid'); }
  catch { throw new PaymentError(503,'PRICING_UNAVAILABLE','Plan prices need configuration'); }
  const effectivePlan=async(id:string)=>{
    const plan=await getEffectiveSubscriptionPlan(id);
    if (!plan) return null;
    // Read current database prices even during the general plan helper's cache
    // window. This also fails closed on invalid/missing pricing storage.
    return {...plan,monthlyPrice:overrides[id]?.monthlyPrice ?? plan.monthlyPrice,annualPrice:overrides[id]?.annualPrice ?? plan.annualPrice,monthlyPriceIdr:overrides[id]?.monthlyPriceIdr ?? plan.monthlyPriceIdr,annualPriceIdr:overrides[id]?.annualPriceIdr ?? plan.annualPriceIdr};
  };
  if (type === "booster") {
    const config = await storage.getBoosterConfig(productId);
    if (!config?.isEnabled || !quotaColumns[config.quotaField] || !Number.isSafeInteger(config.quotaAmount) || config.quotaAmount <= 0) throw new PaymentError(400, "INVALID_PRODUCT", "Booster unavailable");
    snapshot = { type, productId, name: config.name, months: 0, usdMinor: moneyMinor(String(config.priceUsd), "USD"), amountIdr: 0, exchangeRate: rate, quotaField: config.quotaField, quotaAmount: config.quotaAmount };
  } else if (type === "addon") {
    const config = await storage.getAddonConfig(productId);
    if (!config?.isEnabled) throw new PaymentError(400, "INVALID_PRODUCT", "Add-on unavailable");
    snapshot = { type, productId, name: config.name, months: 1, usdMinor: moneyMinor(String(config.monthlyPriceUsd), "USD"), amountIdr: 0, exchangeRate: rate };
  } else if (type === "subscription") {
    if (merchant.scheduledPlanTransactionId) throw new PaymentError(409,'SCHEDULED_PLAN_REVIEW_REQUIRED','Your existing paid plan change needs review before another checkout');
    const interval = input.billingInterval || "monthly";
    if (!["monthly", "annual"].includes(String(interval))) throw new PaymentError(400, "INVALID_INTERVAL", "Select a billing interval");
    if (merchant.paypalSubscriptionId && (merchant.subscriptionPlanId!==productId || merchant.billingInterval!==interval)) throw new PaymentError(409,'CANCEL_RENEWAL_FIRST','Cancel your PayPal automatic renewal before changing your plan or billing interval');
    const months = interval === "annual" ? 12 : 1;
    const customTerms=[merchant.customMonthlyPrice,merchant.customAnnualPrice,merchant.customConversationsLimit,merchant.customAgentsLimit,merchant.customSupervisorsLimit,merchant.customSourcesLimit,merchant.customSuggestedQuestionsLimit].some(value=>value!==null && value!==undefined);
    if (typeof input.invoiceId==='string' && productId!=='custom') throw new PaymentError(400,'INVALID_INVOICE','A custom invoice requires its custom plan');
    if (productId === "custom" && typeof input.invoiceId === "string") {
      const invoice = await storage.getCustomPlanInvoice(input.invoiceId);
      if (!invoice || invoice.merchantId !== merchantId || invoice.status !== "pending" || (invoice.dueDate && invoice.dueDate < now)) throw new PaymentError(400, "INVALID_INVOICE", "Invoice unavailable");
      const unit = invoice.currency==='USD' ? process.env.PAYMENT_CUSTOM_INVOICE_USD_AMOUNT_UNIT : process.env.PAYMENT_CUSTOM_INVOICE_AMOUNT_UNIT;
      if (!['major','minor'].includes(unit || "") || !['USD','IDR'].includes(invoice.currency || "")) throw new PaymentError(503, "INVOICE_PRICING_UNCONFIRMED", "Invoice currency and amount units need confirmation");
      const currency = invoice.currency!;
      const minor = unit === "minor" && currency === "USD" ? invoice.amount : moneyMinor(String(invoice.amount), currency);
      const usdMinor = currency === "USD" ? minor : Math.round(minor * 100 / rate);
      snapshot = { type, productId, name: "Custom Plan", months: invoice.billingInterval === "annual" ? 12 : 1, usdMinor, amountIdr: currency === "IDR" ? minor : Math.round(usdMinor * rate / 100), pricingCurrency:currency as 'USD'|'IDR',exchangeRate: rate, invoiceId: invoice.id, invoice: {
        originalCurrency:currency,originalAmountMinor:minor,
        conversationsLimit: invoice.conversationsLimit, agentsLimit: invoice.agentsLimit, supervisorsLimit: invoice.supervisorsLimit,
        sourcesLimit: invoice.sourcesLimit, suggestedQuestionsLimit: invoice.suggestedQuestionsLimit,
      } };
    } else {
      // The published Enterprise tier also has ID "custom". Only accounts with
      // bespoke terms require an invoice; ordinary catalog purchases remain available.
      if (customTerms && (productId==='custom' || (merchant.subscriptionPlanId==='custom' && merchant.subscriptionStatus==='active' && merchant.currentPeriodEnd && merchant.currentPeriodEnd>now))) throw new PaymentError(400,'INVOICE_REQUIRED','Use your custom plan invoice to preserve your agreed prices and limits');
      const plan = await effectivePlan(productId);
      if (!plan || productId === "free") throw new PaymentError(400, "INVALID_PRODUCT", "Paid plan unavailable");
      const annualMode = process.env.PAYMENT_ANNUAL_PRICE_MODE;
      if (months === 12 && !['total','monthly_equivalent'].includes(annualMode || "")) throw new PaymentError(503, "ANNUAL_PRICING_UNCONFIRMED", "Annual billing needs price confirmation");
      const annualMultiplier = annualMode === "monthly_equivalent" ? 12 : 1;
      const baseMinor = moneyMinor(String(months === 12 ? plan.annualPrice * annualMultiplier : plan.monthlyPrice), "USD");
      const baseIdr=provider==='e2pay'?moneyMinor(String(months===12?plan.annualPriceIdr*annualMultiplier:plan.monthlyPriceIdr),'IDR'):0;
      snapshot = { type, productId, name: plan.name, months, usdMinor: baseMinor, amountIdr: baseIdr, pricingCurrency:provider==='e2pay'?'IDR':'USD',exchangeRate: rate, originalMinor: baseMinor,originalIdr:baseIdr || undefined };
      if (typeof input.promoCode === "string" && input.promoCode) {
        const promo = await storage.getPromotionByCode(input.promoCode);
        if (!promo?.isActive || promo.startDate > now || promo.endDate < now || (promo.maxUses && (promo.usedCount || 0) >= promo.maxUses) || !['both',interval].includes(promo.billingCycle || 'both') || !promo.targetPlans.some(x => x === 'all' || x === productId || (x === 'upgrade' && productId !== 'free')) || promo.discountPercent < 0 || promo.discountPercent >= 100) throw new PaymentError(400, "PROMOTION_UNAVAILABLE", "Promotion unavailable");
        snapshot.usdMinor = Math.round(baseMinor * (100 - promo.discountPercent) / 100);
        if (provider==='e2pay') snapshot.amountIdr=Math.round(baseIdr*(100-promo.discountPercent)/100);
        snapshot.promoId = promo.id;
      }
      if (merchant.subscriptionStatus === "active" && merchant.currentPeriodEnd && merchant.currentPeriodEnd > now && merchant.subscriptionPlanId !== productId && merchant.subscriptionPlanId !== "free") {
        const current = await effectivePlan(merchant.subscriptionPlanId!);
        const currentMonthly=current && (provider==='e2pay'?current.monthlyPriceIdr:current.monthlyPrice);
        const nextMonthly=provider==='e2pay'?plan.monthlyPriceIdr:plan.monthlyPrice;
        if (current && currentMonthly! > nextMonthly) throw new PaymentError(409,'DOWNGRADE_NOT_READY','You can choose a lower plan after your current paid period ends');
        else if (current && currentMonthly! < nextMonthly) {
          if (merchant.billingInterval === 'annual' && !['total','monthly_equivalent'].includes(annualMode || '')) throw new PaymentError(503,'ANNUAL_PRICING_UNCONFIRMED','Annual billing needs price confirmation');
          const periodStart=addBillingMonths(merchant.currentPeriodEnd,merchant.billingInterval==='annual'?-12:-1);
          const remainingFraction=Math.min(1,Math.max(0,(merchant.currentPeriodEnd.getTime()-now.getTime())/(merchant.currentPeriodEnd.getTime()-periodStart.getTime())));
          const currentMinor = moneyMinor(String(merchant.billingInterval === 'annual' ? current.annualPrice * annualMultiplier : current.monthlyPrice), "USD");
          const credit = Math.round(currentMinor * remainingFraction);
          snapshot.usdMinor = Math.max(0, snapshot.usdMinor - credit);
          if (provider==='e2pay') {
            const currentIdr=moneyMinor(String(merchant.billingInterval==='annual'?current.annualPriceIdr*annualMultiplier:current.monthlyPriceIdr),'IDR');
            snapshot.amountIdr=Math.max(0,snapshot.amountIdr-Math.round(currentIdr*remainingFraction));
          }
          snapshot.creditedFrom = { planId: merchant.subscriptionPlanId!, periodEnd: merchant.currentPeriodEnd.toISOString() };
        }
      }
    }
  } else throw new PaymentError(400, "INVALID_PRODUCT", "Invalid product type");
  if (!Number.isSafeInteger(snapshot.usdMinor) || snapshot.usdMinor <= 0) throw new PaymentError(400, "NO_PAYMENT_DUE", "No positive payment is due; review the plan change in Billing");
  if (provider==='paypal' || snapshot.pricingCurrency!=='IDR') snapshot.amountIdr=Math.round(snapshot.usdMinor * rate / 100);
  if (!Number.isSafeInteger(snapshot.amountIdr) || snapshot.amountIdr <= 0 || snapshot.amountIdr > 2147483647) throw new PaymentError(400, "INVALID_AMOUNT", "Payment amount is outside the supported range");
  return snapshot;
}
