import { Clock } from 'lucide-react';

type LegacyPaymentStatus = { status?: string; reason?: string; reconciliationPending?: boolean };

export const legacyPaymentReviewMessage = 'Your payment has been received. Confirmation of your purchase is pending. Please do not pay again for this purchase.';

export function needsLegacyPaymentReview(payment?: LegacyPaymentStatus | null) {
  return payment?.reconciliationPending === true ||
    [payment?.status, payment?.reason].some(value =>
      ['PAID_REVIEW', 'PAID_BUT_NOT_CREDITED'].includes(value?.toUpperCase() || ''));
}

export default function LegacyPaymentReview({ transactionId }: { transactionId?: string }) {
  return <section role="status" className="rounded-lg border border-amber-500/50 bg-amber-500/5 p-4 space-y-2" data-testid="legacy-payment-review">
    <h3 className="font-semibold flex items-center gap-2"><Clock className="h-5 w-5 shrink-0" />Payment received — confirmation pending</h3>
    <p className="text-sm text-muted-foreground">{legacyPaymentReviewMessage}</p>
    {transactionId && <p className="text-xs break-all">Transaction: {transactionId}</p>}
  </section>;
}
