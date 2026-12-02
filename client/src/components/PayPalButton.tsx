import { useEffect, useRef, useState } from 'react';
import type { ProductChoice } from './payments/checkout-api';
import { paymentFetch, usePaymentQuote } from './payments/checkout-api';

interface PayPalButtonProps extends ProductChoice {
  /** Display-only compatibility props. Prices are always computed by the server. */
  amount?: string; currency?: string; intent?: string;
  onSuccess?: (data: any) => void; onError?: (error: any) => void; onCancel?: () => void;
}
const sdkLoads=new Map<string,Promise<any>>();
function loadSdk(clientId:string) {
  const source='https://www.paypal.com/sdk/js?'+new URLSearchParams({'client-id':clientId,currency:'USD',intent:'capture',components:'buttons'});
  if (!sdkLoads.has(source)) sdkLoads.set(source,new Promise((resolve,reject)=>{
    const script=document.createElement('script');script.src=source;script.async=true;script.dataset.namespace='chatvicePayPal';
    script.onload=()=>resolve((window as any).chatvicePayPal);
    script.onerror=()=>{sdkLoads.delete(source);script.remove();reject(new Error('PayPal could not load. Please try again.'));};
    document.head.appendChild(script);
  }));
  return sdkLoads.get(source)!;
}
export default function PayPalButton(props:PayPalButtonProps) {
  const choice={productType:props.productType,productId:props.productId,planId:props.planId,addonType:props.addonType,billingInterval:props.billingInterval,promoCode:props.promoCode,invoiceId:props.invoiceId,provider:'paypal'};
  const identity=JSON.stringify(choice);
  const {quote,error:quoteError}=usePaymentQuote(identity);
  const [message,setMessage]=useState('');const [mode,setMode]=useState('');
  const mount=useRef<HTMLDivElement>(null);const callbacks=useRef(props);callbacks.current=props;
  useEffect(()=>{
    let stopped=false;let buttons:any;const requestKey=crypto.randomUUID();
    setMessage('Loading PayPal…');
    if (!quote) return;
    (async()=>{
      const setup=await paymentFetch('/api/paypal/setup');
      const sdk=await loadSdk(setup.clientId);
      if (stopped || !mount.current) return;
      setMode(setup.mode);setMessage('');
      buttons=sdk.Buttons({style:{layout:'vertical'},
        createOrder:async()=>{
          const order=await paymentFetch('/api/paypal/order',{method:'POST',headers:{'Idempotency-Key':requestKey},body:identity});
          return order.id;
        },
        onApprove:async(data:any)=>{
          try {
            setMessage('Confirming your payment…');
            let result;
            try {result=await paymentFetch(`/api/paypal/order/${encodeURIComponent(data.orderID)}/capture`,{method:'POST'});}
            catch {result=await paymentFetch(`/api/paypal/order/${encodeURIComponent(data.orderID)}/recover`,{method:'POST'});}
            if (result.status!=='COMPLETED') throw new Error('Payment is awaiting confirmation. Check Billing before starting another payment.');
            if (result.sandbox) {setMessage('Sandbox payment confirmed. Your live plan and balance were not changed.');return;}
            setMessage(result.scheduled?'Payment confirmed. Your plan change is scheduled.':'Payment confirmed.');
            callbacks.current.onSuccess?.(result);
          } catch(error) {setMessage(error instanceof Error?error.message:'Payment needs confirmation. Check Billing before retrying.');callbacks.current.onError?.(error);}
        },
        onCancel:()=>{setMessage('Payment cancelled.');callbacks.current.onCancel?.();},
        onError:(error:any)=>{setMessage('PayPal could not complete checkout. Please retry the same checkout.');callbacks.current.onError?.(error);},
      });
      await buttons.render(mount.current);
    })().catch(error=>{if (!stopped) setMessage(error instanceof Error?error.message:'PayPal is temporarily unavailable.');});
    return ()=>{stopped=true;buttons?.close?.();};
  },[identity,quote]);
  return <div className="w-full space-y-2" data-testid="paypal-checkout">
    {quote && <p className="text-sm font-medium">Total charged: ${quote.usd} USD{quote.months===12?' for 12 months':''}</p>}
    {mode==='sandbox' && <p className="text-xs text-amber-700">Sandbox checkout — no live purchase</p>}
    {(quoteError || message) && <p role="status" className="text-xs text-muted-foreground">{quoteError || message}</p>}
    <div ref={mount} />
  </div>;
}
