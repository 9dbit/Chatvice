import React,{useEffect,useState} from 'react';
import {createRoot} from 'react-dom/client';
import PayPalButton from '../client/src/components/PayPalButton';
function SandboxQA(){
 const [token,setToken]=useState(''),[state,setState]=useState<any>(null),[message,setMessage]=useState(''),[renewal,setRenewal]=useState<any>(null);
 const [requestKey]=useState(()=>crypto.randomUUID());
 async function api(path:string,body?:unknown,headers?:Record<string,string>){const res=await fetch(path,{method:body===undefined?'GET':'POST',credentials:'include',headers:{'Content-Type':'application/json',...headers},...(body===undefined?{}:{body:JSON.stringify(body)})});const data=await res.json();if(!res.ok)throw Error(data.error || 'Request failed');return data;}
 async function refresh(){try{setState(await api('/qa/status'));try{setRenewal(await api('/api/paypal/subscription/status'));}catch{setRenewal(null);}}catch{setState(null);}}
 useEffect(()=>{void refresh();},[]);
 async function action(run:()=>Promise<void>){try{setMessage('Working…');await run();setMessage('Completed.');await refresh();}catch(error){setMessage(error instanceof Error?error.message:'Request failed');}}
 return <main><h1>Chatvice PayPal Sandbox QA</h1><p>Test funds only. Production accounts, plans, receipts and balances are isolated.</p>
 {!state?<form onSubmit={e=>{e.preventDefault();void action(async()=>{await api('/qa/login',{token});setToken('');});}}><label>QA access code<input type="password" value={token} onChange={e=>setToken(e.target.value)} autoComplete="off"/></label><button>Open sandbox QA</button></form>:<>
 <section><h2>One-time checkout · $19 USD sandbox</h2><PayPalButton productType="subscription" productId="starter" billingInterval="monthly" onCancel={()=>setMessage('Approval cancelled. No capture requested.')} onError={()=>setMessage('Checkout needs review. Refresh the evidence below.')} /></section>
 <section><h2>Monthly renewal · $19 USD sandbox</h2><p>The fixture allows an immediate first sandbox charge after approval.</p>
 <button onClick={()=>void action(async()=>{const r=await api('/api/paypal/subscription',{}, {'Idempotency-Key':requestKey});if(r.approveUrl)window.location.href=r.approveUrl;})}>Start sandbox renewal approval</button>
 {renewal?.approveUrl&&<a href={renewal.approveUrl}>Continue existing approval</a>}
 {renewal&&<><p>PayPal status: {renewal.status}</p>{!['APPROVAL_PENDING','CANCELLED','EXPIRED'].includes(renewal.status)&&<button onClick={()=>void action(async()=>{await api('/api/paypal/subscription/cancel',{});})}>Cancel sandbox renewal</button>}</>}
 </section><section><h2>Evidence</h2><button onClick={()=>void refresh()}>Refresh evidence</button><pre>{JSON.stringify({renewal,...state},null,2)}</pre></section></>}
 <p role="status">{message}</p></main>;
}
createRoot(document.getElementById('root')!).render(<SandboxQA/>);
