import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { paymentFetch } from './checkout-api';
export default function PaymentRecovery() {
  const queryClient=useQueryClient();const [message,setMessage]=useState('');const [busy,setBusy]=useState('');
  const {data}=useQuery({queryKey:['/api/payments/pending'],queryFn:()=>paymentFetch('/api/payments/pending'),retry:false});
  if (!data?.length) return null;
  return <section className="rounded-lg border p-4 space-y-3"><h3 className="font-semibold">Payment confirmations</h3><p className="text-sm text-muted-foreground">If a payment completed but your plan has not updated, check its confirmation here before starting another checkout.</p>
    {data.map((payment:any)=><div key={payment.id} className="flex items-center justify-between gap-3 text-sm"><span>{payment.product_name} · {payment.provider==='paypal'?'PayPal':'E2Pay'}{payment.mode==='sandbox'?' · Sandbox':''}</span>{payment.provider==='paypal'?<Button size="sm" variant="outline" disabled={!!busy} onClick={async()=>{setBusy(payment.id);try {const result=await paymentFetch(`/api/paypal/order/${encodeURIComponent(payment.provider_order_id)}/recover`,{method:'POST'});setMessage(result.sandbox?'Sandbox payment confirmed.':result.status==='COMPLETED'?'Payment confirmed.':'Awaiting payment confirmation.');queryClient.invalidateQueries();}catch(e){setMessage(e instanceof Error?e.message:'Confirmation is temporarily unavailable');}finally{setBusy('');}}}>{busy===payment.id?'Checking…':'Check confirmation'}</Button>:<span className="text-muted-foreground">Awaiting E2Pay notification</span>}</div>)}
    {message && <p role="status" className="text-sm">{message}</p>}
  </section>;
}
