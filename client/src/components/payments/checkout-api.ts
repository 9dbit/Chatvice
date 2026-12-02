import { useEffect, useState } from 'react';
export type ProductChoice={productType?:'subscription'|'addon'|'booster';productId?:string;planId?:string;addonType?:string;billingInterval?:string;promoCode?:string;invoiceId?:string};
export async function paymentFetch(path:string,init:RequestInit={}) {
  const response=await fetch(path,{...init,credentials:'include',headers:{'Content-Type':'application/json',...init.headers}});
  const result=await response.json();
  if (!response.ok) throw new Error(result.error || 'Payment service is unavailable');
  return result;
}
export function usePaymentQuote(identity:string) {
  const [quote,setQuote]=useState<any>(null);const [error,setError]=useState('');
  useEffect(()=>{
    let stopped=false;setQuote(null);setError('');
    paymentFetch('/api/payments/quote',{method:'POST',body:identity}).then(result=>{if (!stopped) setQuote({...result,identity});}).catch(error=>{if (!stopped) setError(error.message);});
    return ()=>{stopped=true;};
  },[identity]);
  return {quote:quote?.identity===identity?quote:null,error};
}
