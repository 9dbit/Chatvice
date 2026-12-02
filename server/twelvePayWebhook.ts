import { verifyWebhookSignatureAsync, getActiveGatewayName } from './twelvePayClient';
import { reconcileLegacyNotification, reconcileUnclaimedLegacyBooster } from './payments/legacy';
import { quotaColumns } from './payments/protocol';
import { storage } from './storage';
import { subscriptionPlans, type SubscriptionPlanId, type BoosterEntitlementSnapshot, type PaymentTransaction } from '@shared/schema';
import { getEffectiveSubscriptionPlan } from './subscriptionPlanUtils';

export interface CustomSubscriptionMetadata {
  merchantId: string;
  planId: 'custom';
  billingInterval: 'monthly' | 'annual';
  type: 'custom_subscription';
  customConversationsLimit: number;
  customAgentsLimit: number;
  customSupervisorsLimit: number;
  customMonthlyPrice: number;
  customAnnualPrice: number;
}

export interface PaymentWebhookPayload {
  transaction_id: string;
  external_id: string;
  status: 'PENDING' | 'PAID' | 'EXPIRED' | 'CANCELLED' | 'FAILED';
  amount: number;
  paid_at?: string;
  payment_method?: string;
  metadata?: {
    merchantId?: string;
    planId?: string;
    billingInterval?: string;
    type?: string;
    addonType?: string;
    boosterType?: string;
    isDowngrade?: string;
    scheduledActivationDate?: string;
    customConversationsLimit?: number | string;
    customAgentsLimit?: number | string;
    customSupervisorsLimit?: number | string;
    customMonthlyPrice?: number | string;
    customAnnualPrice?: number | string;
  };
}

export class PaymentWebhookHandler {
  static async processWebhook(
    payload: PaymentWebhookPayload,
    signature: string,
    timestamp: string,
    rawBody?: Buffer,
    requestPath = '/api/payment/webhook'
  ): Promise<{ success: boolean; message: string }> {
    const gatewayName = await getActiveGatewayName();
    if (!rawBody) return { success: false, message: 'Raw request body required' };
    const persisted = await storage.getPaymentTransactionByExternalId(payload.external_id);
    if (!persisted || (persisted.currency && persisted.currency !== 'IDR') || persisted.amount !== payload.amount || (payload.metadata?.merchantId && payload.metadata.merchantId !== persisted.merchantId)) return { success: false, message: 'Payment does not match a stored legacy order' };
    const isValid = await verifyWebhookSignatureAsync(rawBody, timestamp, signature, requestPath, payload.external_id);
    
    if (!isValid) {
      console.warn(`Invalid ${gatewayName} webhook signature - rejecting request`);
      return { success: false, message: 'Invalid signature' };
    }

    // Only legacy boosters have a tested atomic entitlement claim. Retained
    // subscription/custom/add-on orders are durably reconciled instead of
    // acknowledging success before a separate, crash-prone entitlement write.
    const saved=(persisted.gatewayResponse || {}) as {type?:string;snapshot?:BoosterEntitlementSnapshot};
    const validBooster=saved.type==='booster' && Object.prototype.hasOwnProperty.call(quotaColumns, saved.snapshot?.quotaField || '') && Number.isSafeInteger(saved.snapshot?.quotaAmount) && saved.snapshot!.quotaAmount!>0 && ['pending','paid','completed'].includes(persisted.status || '');
    if (!validBooster || payload.status!=='PAID') {
      await reconcileLegacyNotification(persisted.id,payload.status,payload.amount,payload.external_id);
      return {success:true,message:payload.status==='PAID'?'Payment verified; entitlement confirmation pending':'Payment notification recorded'};
    }

    console.log(`Processing ${gatewayName} webhook:`, {
      transactionId: payload.transaction_id,
      status: payload.status,
      amount: payload.amount,
    });

    try {
      return await this.handlePaymentSuccess(payload, persisted, saved.snapshot!);
    } catch (error: any) {
      console.error('Webhook processing error:', error);
      return { success: false, message: error.message };
    }
  }

  private static async handlePaymentSuccess(
    payload: PaymentWebhookPayload,
    transaction: PaymentTransaction,
    entitlement: BoosterEntitlementSnapshot,
  ): Promise<{ success: boolean; message: string }> {
    // Only the verified stored row and its immutable snapshot determine the
    // beneficiary and quota. Callback metadata cannot select a different
    // product path, including when the historical boosterType label is absent.
    const { external_id, amount, paid_at } = payload;
    const outcome = await storage.fulfillBoosterPaymentAtomic({
      paymentTransactionId: transaction.id,
      merchantId: transaction.merchantId,
      entitlement,
      paidAt: paid_at ? new Date(paid_at) : new Date(),
    });
    if (outcome === 'tx_not_found') return { success: false, message: 'Unknown transaction' };
    if (outcome === 'already_processed') {
      const review = await reconcileUnclaimedLegacyBooster(transaction.id, amount, external_id);
      const current = await storage.getPaymentTransactionByExternalId(external_id);
      if (review.rowCount || current?.status === 'paid_review') {
        return { success: true, message: 'Payment verified; entitlement confirmation pending' };
      }
      return { success: true, message: 'Already processed' };
    }

    await storage.createMerchantNotification({
      merchantId: transaction.merchantId,
      type: 'invoice',
      title: 'Booster Activated',
      message: `Your ${entitlement.name} has been added to your account.`,
      metadata: { transactionId: external_id, amount },
      isRead: false,
    });
    return { success: true, message: 'Booster applied' };
  }

  static async activateSubscription(
    merchantId: string,
    planId: SubscriptionPlanId,
    billingInterval: string,
    transactionId: string
  ): Promise<void> {
    const plan = await getEffectiveSubscriptionPlan(planId);
    if (!plan) {
      const basePlan = subscriptionPlans[planId];
      if (!basePlan) {
        throw new Error(`Invalid plan: ${planId}`);
      }
    }

    const periodEnd = new Date();
    if (billingInterval === 'annual') {
      periodEnd.setFullYear(periodEnd.getFullYear() + 1);
    } else {
      periodEnd.setMonth(periodEnd.getMonth() + 1);
    }

    await storage.updateMerchantSubscription(merchantId, {
      subscriptionStatus: 'active',
      subscriptionPlanId: planId,
      billingInterval,
      currentPeriodEnd: periodEnd,
      paymentSubscriptionId: transactionId,
      lastInvoiceId: transactionId,
      pendingTransactionId: null,
      conversationsUsed: 0,
      conversationsResetAt: new Date(),
      expiryReminder7dSentAt: null,
      expiryReminder3dSentAt: null,
      // Clear any scheduled downgrade when activating a new subscription
      scheduledPlanId: null,
      scheduledBillingInterval: null,
      scheduledPlanActivatesAt: null,
      scheduledPlanTransactionId: null,
    });

    await storage.clearSessionLimitFallback(merchantId);

    // Create notification for plan activation
    const planName = plan?.name || subscriptionPlans[planId]?.name || planId;
    const billingText = billingInterval === 'annual' ? 'Annual' : 'Monthly';
    await storage.createMerchantNotification({
      merchantId,
      type: "subscription",
      title: "Plan Activated",
      message: `Your ${planName} plan (${billingText}) is now active until ${periodEnd.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' })}.`,
      metadata: { planId, planName, billingInterval, expiresAt: periodEnd.toISOString(), status: "active" },
      isRead: false,
    });

    console.log(`Subscription activated for merchant ${merchantId}: ${planId} (${billingInterval})`);
  }

  static async scheduleSubscriptionDowngrade(
    merchantId: string,
    planId: SubscriptionPlanId,
    billingInterval: string,
    transactionId: string,
    activationDate: Date
  ): Promise<void> {
    const plan = await getEffectiveSubscriptionPlan(planId);
    if (!plan) {
      const basePlan = subscriptionPlans[planId];
      if (!basePlan) {
        throw new Error(`Invalid plan: ${planId}`);
      }
    }

    // Schedule the plan change - current subscription continues until activation date
    await storage.updateMerchantSubscription(merchantId, {
      pendingTransactionId: null,
      scheduledPlanId: planId,
      scheduledBillingInterval: billingInterval,
      scheduledPlanActivatesAt: activationDate,
      scheduledPlanTransactionId: transactionId,
    });

    // Create notification for scheduled plan change
    const planName = plan?.name || subscriptionPlans[planId]?.name || planId;
    const billingText = billingInterval === 'annual' ? 'Annual' : 'Monthly';
    await storage.createMerchantNotification({
      merchantId,
      type: "subscription",
      title: "Plan Change Scheduled",
      message: `Your plan will change to ${planName} (${billingText}) on ${activationDate.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' })}.`,
      metadata: { planId, planName, billingInterval, activatesAt: activationDate.toISOString(), status: "scheduled" },
      isRead: false,
    });

    console.log(`Subscription downgrade scheduled for merchant ${merchantId}: ${planId} (${billingInterval}) activates on ${activationDate.toISOString()}`);
  }

  private static async handlePaymentExpired(payload: PaymentWebhookPayload): Promise<{ success: boolean; message: string }> {
    const { metadata, transaction_id, external_id, amount, payment_method } = payload;
    
    let merchantId = metadata?.merchantId;
    let planId = metadata?.planId as SubscriptionPlanId | undefined;
    let billingInterval = metadata?.billingInterval || 'monthly';
    
    if (!merchantId) {
      const parts = external_id.split('_');
      merchantId = parts[1];
      planId = parts[2] as SubscriptionPlanId;
      billingInterval = parts[3] || 'monthly';
    }
    
    if (merchantId) {
      const merchant = await storage.getMerchant(merchantId);
      if (merchant) {
        if (merchant.pendingTransactionId === transaction_id) {
          await storage.updateMerchantSubscription(merchantId, {
            pendingTransactionId: null,
          });
        }
        
        const existingTransaction = await storage.getPaymentTransactionByExternalId(external_id);
        if (!existingTransaction) {
          const plan = planId ? await getEffectiveSubscriptionPlan(planId) : null;
          const planName = plan?.name || subscriptionPlans[planId as SubscriptionPlanId]?.name || planId || 'Unknown';
          const subscriptionMonths = billingInterval === 'annual' ? 12 : 1;
          
          await storage.createPaymentTransaction({
            merchantId,
            gatewayName: await getActiveGatewayName(),
            externalId: external_id,
            amount: amount || 0,
            currency: 'IDR',
            status: 'expired',
            paymentMethod: payment_method || 'QRIS',
            planId: planId || 'unknown',
            planName,
            subscriptionMonths,
            merchantEmail: merchant.email,
            merchantCompanyName: merchant.companyName || merchant.email.split('@')[0],
            gatewayResponse: payload,
          });
          
          console.log(`Expired transaction recorded for merchant ${merchantId}`);
        }
      }
    }
    
    console.log(`Payment expired for transaction ${transaction_id}`);
    return { success: true, message: 'Payment expiry recorded' };
  }

  private static async handlePaymentFailed(payload: PaymentWebhookPayload): Promise<{ success: boolean; message: string }> {
    const { metadata, transaction_id, external_id, status, amount, payment_method } = payload;
    
    let merchantId = metadata?.merchantId;
    let planId = metadata?.planId as SubscriptionPlanId | undefined;
    let billingInterval = metadata?.billingInterval || 'monthly';
    
    if (!merchantId) {
      const parts = external_id.split('_');
      merchantId = parts[1];
      planId = parts[2] as SubscriptionPlanId;
      billingInterval = parts[3] || 'monthly';
    }
    
    if (merchantId) {
      const merchant = await storage.getMerchant(merchantId);
      if (merchant) {
        if (merchant.pendingTransactionId === transaction_id) {
          await storage.updateMerchantSubscription(merchantId, {
            pendingTransactionId: null,
          });
        }
        
        const existingTransaction = await storage.getPaymentTransactionByExternalId(external_id);
        if (!existingTransaction) {
          const plan = planId ? await getEffectiveSubscriptionPlan(planId) : null;
          const planName = plan?.name || subscriptionPlans[planId as SubscriptionPlanId]?.name || planId || 'Unknown';
          const subscriptionMonths = billingInterval === 'annual' ? 12 : 1;
          const transactionStatus = status.toLowerCase() as 'failed' | 'cancelled';
          
          await storage.createPaymentTransaction({
            merchantId,
            gatewayName: await getActiveGatewayName(),
            externalId: external_id,
            amount: amount || 0,
            currency: 'IDR',
            status: transactionStatus,
            paymentMethod: payment_method || 'QRIS',
            planId: planId || 'unknown',
            planName,
            subscriptionMonths,
            merchantEmail: merchant.email,
            merchantCompanyName: merchant.companyName || merchant.email.split('@')[0],
            gatewayResponse: payload,
          });
          
          console.log(`${status} transaction recorded for merchant ${merchantId}`);
        }
      }
    }
    
    console.log(`Payment ${status.toLowerCase()} for transaction ${transaction_id}`);
    return { success: true, message: `Payment ${status.toLowerCase()} recorded` };
  }
}

export async function checkAndRenewExpiredSubscriptions(): Promise<void> {
  try {
    console.log('[subscription-expiry] Checking for expired subscriptions...');
    const allMerchants = await storage.getAllMerchants();
    const now = new Date();
    let expiredCount = 0;

    for (const merchant of allMerchants) {
      const isExpiredTrial = merchant.subscriptionStatus === 'trial'
        && !!merchant.trialEndsAt
        && new Date(merchant.trialEndsAt) <= now;
      const isExpiredPaidSubscription = merchant.subscriptionStatus === 'active'
        && !!merchant.currentPeriodEnd
        && new Date(merchant.currentPeriodEnd) <= now;

      if (!isExpiredTrial && !isExpiredPaidSubscription) continue;

      const expiresAt = new Date(
        isExpiredTrial ? merchant.trialEndsAt! : merchant.currentPeriodEnd!,
      );
      if (expiresAt > now) continue;

      // A billing agreement being ACTIVE is not proof of a successful charge.
      // Verified sale fulfilment atomically extends currentPeriodEnd; an overdue
      // account can expire without erasing its cancellable PayPal agreement.

      // Mark as expired and reset usage counter
      await storage.updateMerchantSubscription(merchant.id, {
        subscriptionStatus: 'expired',
        conversationsUsed: 0,
      });
      expiredCount++;

      console.log(`[subscription-expiry] Marked merchant ${merchant.id} (${merchant.email}) as expired`);

      // Send expired notification
      const planName = merchant.subscriptionPlanId === 'custom' ? 'Custom Plan'
        : merchant.subscriptionPlanId?.replace('_', ' ').replace(/\b\w/g, (c: string) => c.toUpperCase()) || 'Plan';

      await storage.createMerchantNotification({
        merchantId: merchant.id,
        type: 'subscription_expired',
        title: isExpiredTrial ? 'Trial Expired' : 'Subscription Expired',
        message: isExpiredTrial
          ? `Your trial has expired. Choose a plan to restore your AI agent.`
          : `Your ${planName} subscription has expired. Renew now to restore your AI agent.`,
        metadata: { planName, expiredAt: expiresAt.toISOString() },
        actionUrl: '/dashboard/billing',
        actionLabel: 'Renew Now',
        isRead: false,
      });

      // Send email (non-blocking)
      const { sendSubscriptionExpiringEmail } = await import('./resendClient');
      sendSubscriptionExpiringEmail({
        merchantEmail: merchant.email,
        merchantName: merchant.companyName || merchant.email.split('@')[0],
        planName,
        expiresAt,
        daysRemaining: 0,
      }).catch(err => console.error('[subscription-expiry] Failed to send expired email:', err));
    }

    if (expiredCount > 0) {
      console.log(`[subscription-expiry] Expired ${expiredCount} subscription(s)`);
    }
  } catch (error) {
    console.error('[subscription-expiry] Error checking expired subscriptions:', error);
  }
}
