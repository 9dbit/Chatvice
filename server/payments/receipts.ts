import type { Pool } from 'pg';
import { getUncachableResendClient } from '../resendClient';
import { moneyText } from './protocol';

export async function deliverPaymentReceipt(pool: Pool, send?: (payload: any, id: string)=>Promise<void>) {
  const row=(await pool.query(`UPDATE payment_receipt_outbox_v2 SET lease_until=now()+interval '2 minutes',attempts=attempts+1
    WHERE id=(SELECT id FROM payment_receipt_outbox_v2 WHERE sent_at IS NULL AND next_attempt_at<=now() AND (lease_until IS NULL OR lease_until<now()) AND attempts<10 ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING *`)).rows[0];
  if (!row) return false;
  try {
    // Provider idempotency is bounded (24h). After an uncertain send has aged
    // beyond that window, require review instead of possibly sending twice.
    if (row.attempts>1 && Date.now()-new Date(row.created_at).getTime()>23*3600000) throw new Error('RECEIPT_REVIEW_REQUIRED');
    if (send) await send(row.payload,row.id);
    else {
      const {client,fromEmail}=await getUncachableResendClient();
      const p=row.payload;
      const result=await fetch('https://api.resend.com/emails',{method:'POST',redirect:'error',signal:AbortSignal.timeout(20000),headers:{Authorization:'Bearer '+client.key,'Content-Type':'application/json','Idempotency-Key':row.id},body:JSON.stringify({from:fromEmail,to:p.to,subject:`Chatvice receipt ${p.invoiceNumber}`,text:`Hello ${p.name},\n\nPayment received for ${p.product}.\nAmount: ${p.originalCurrency} ${moneyText(p.originalAmountMinor,p.originalCurrency)}\nInvoice: ${p.invoiceNumber}\nPayment date: ${p.paidAt}\n\nThank you,\nChatvice`})});
      if (!result.ok) throw new Error('MAIL_PROVIDER_UNAVAILABLE');
    }
    await pool.query("WITH marked AS (UPDATE payment_receipt_outbox_v2 SET sent_at=now(),lease_until=NULL,last_error=NULL WHERE id=$1 RETURNING transaction_id) UPDATE payment_transactions SET receipt_sent_at=now() WHERE id IN (SELECT transaction_id FROM marked)",[row.id]);
  } catch(error) {
    const code=error instanceof Error && error.message==='RECEIPT_REVIEW_REQUIRED'?'RECEIPT_REVIEW_REQUIRED':'MAIL_PROVIDER_UNAVAILABLE';
    await pool.query("UPDATE payment_receipt_outbox_v2 SET lease_until=NULL,last_error=$2,next_attempt_at=now()+interval '5 minutes',attempts=CASE WHEN $2='RECEIPT_REVIEW_REQUIRED' THEN 10 ELSE attempts END WHERE id=$1",[row.id,code]);
  }
  return true;
}
