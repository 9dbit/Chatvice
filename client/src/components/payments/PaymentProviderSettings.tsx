import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { paymentFetch } from './checkout-api';
export default function PaymentProviderSettings() {
  const {data,isLoading}=useQuery({queryKey:['/api/admin/payment/providers'],queryFn:()=>paymentFetch('/api/admin/payment/providers')});
  const [result,setResult]=useState('');const [testing,setTesting]=useState(false);
  if (isLoading) return <p>Loading payment configuration…</p>;
  return <Card><CardHeader><CardTitle>PayPal and E2Pay</CardTitle><CardDescription>Separate provider readiness and payment environments. 12Pay accepts historical callbacks only.</CardDescription></CardHeader><CardContent className="space-y-4">
    {(['paypal','e2pay'] as const).map(provider=>{const status=data?.[provider];return <section key={provider} className="rounded-lg border p-4 space-y-2">
      <div className="flex items-center gap-2"><h3 className="font-semibold">{provider==='paypal'?'PayPal':'E2Pay'}</h3><Badge variant={status?.ready?'default':'secondary'}>{status?.ready?'Ready':'Not ready'}</Badge></div>
      <p className="text-sm">Environment: {status?.mode || 'Not selected'} · Payments {status?.enabled?'enabled':'disabled'}</p>
      {!!status?.missing?.length && <p className="text-xs text-muted-foreground">Configuration required: {status.missing.join(', ')}</p>}
      {provider==='e2pay' && <p className="text-xs text-muted-foreground">Fiuu ID Hosted only. Confirm the merchant family, credentials, registered callback and environment before enabling.</p>}
      {provider==='paypal' && <Button variant="outline" disabled={!status?.configured || testing} onClick={async()=>{setTesting(true);try {const r=await paymentFetch('/api/admin/payment/paypal/test',{method:'POST'});setResult(r.message);}catch(e){setResult(e instanceof Error?e.message:'Connection unavailable');}finally{setTesting(false);}}}>{testing?'Checking…':'Verify PayPal credentials'}</Button>}
    </section>;})}
    {!data?.schemaReady && <p className="text-sm">The payment database migration is required.</p>}
    <p className="text-xs text-muted-foreground">Annual pricing: {data?.annualPriceMode || 'Awaiting confirmation'}. Automatic renewal: {data?.subscriptionsEnabled?'enabled':'awaiting validation'}.</p>
    <p className="text-xs text-muted-foreground">Receipt delivery: {data?.receiptsEnabled?'enabled':'paused'} · Pending receipts: {data?.pendingReceipts ?? '—'} · Legacy payments needing review: {data?.legacyPaymentsToReview ?? '—'}</p>
    {result && <p role="status" className="text-sm">{result}</p>}
  </CardContent></Card>;
}
