import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { paymentFetch, usePaymentQuote, type ProductChoice } from './checkout-api';
export default function E2PayButton(props:ProductChoice) {
  const identity=JSON.stringify({...props,provider:'e2pay'});const {quote,error}=usePaymentQuote(identity);
  const [ready,setReady]=useState(false);const [mode,setMode]=useState('');const [busy,setBusy]=useState(false);const [message,setMessage]=useState('Checking E2Pay availability…');
  const requestKey=useRef(crypto.randomUUID());
  useEffect(()=>{
    requestKey.current=crypto.randomUUID();let stopped=false;
    paymentFetch('/api/payments/readiness').then(data=>{if (stopped) return;setReady(data.e2pay.ready);setMode(data.e2pay.mode);setMessage(data.e2pay.ready?'':'E2Pay is being prepared. Please choose PayPal or another available method.');}).catch(()=>{if (!stopped) setMessage('E2Pay is temporarily unavailable.');});
    return ()=>{stopped=true;};
  },[identity]);
  const checkout=async()=>{
    setBusy(true);
    try {
      const order=await paymentFetch('/api/e2pay/order',{method:'POST',headers:{'Idempotency-Key':requestKey.current},body:identity});
      const expected=order.mode==='live'?'https://pg.e2pay.co.id':'https://pg-sandbox.e2pay.co.id';
      if (new URL(order.action).origin!==expected || !new URL(order.action).pathname.startsWith('/RMS/pay/')) throw new Error('E2Pay checkout URL could not be verified');
      const form=document.createElement('form');form.method='POST';form.action=order.action;form.enctype='application/x-www-form-urlencoded';
      for (const [name,value] of Object.entries(order.fields)) {const input=document.createElement('input');input.type='hidden';input.name=name;input.value=String(value);form.appendChild(input);}
      document.body.appendChild(form);form.submit();
    } catch(error) {setMessage(error instanceof Error?error.message:'E2Pay checkout is unavailable');setBusy(false);}
  };
  return <div className="space-y-2" data-testid="e2pay-checkout">
    {quote && <p className="text-sm font-medium">Total charged: Rp {Number(quote.idr).toLocaleString('id-ID')}{quote.months===12?' for 12 months':''}</p>}
    {mode==='sandbox' && <p className="text-xs text-amber-700">Sandbox checkout — no live purchase</p>}
    {(error || message) && <p role="status" className="text-xs text-muted-foreground">{error || message}</p>}
    <Button type="button" disabled={!ready || !quote || !!error || busy} onClick={checkout}>{busy?'Opening E2Pay…':'Continue to E2Pay'}</Button>
  </div>;
}
