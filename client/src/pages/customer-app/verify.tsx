import {useState} from "react";
import {useLocation} from "wouter";
import {useMutation} from "@tanstack/react-query";
import {Button} from "@/components/ui/button";
import {Card,CardContent,CardHeader,CardTitle,CardDescription} from "@/components/ui/card";
import {Input} from "@/components/ui/input";
import {Label} from "@/components/ui/label";
import {apiRequest,queryClient} from "@/lib/queryClient";
import {chatRoutes} from "@/lib/chat-routes";
import {readEmailChallenge,clearEmailChallenge,rememberEmailChallenge} from "@/lib/customer-auth";
export default function CustomerVerifyPage(){
  const [,navigate]=useLocation();const [challenge,setChallenge]=useState(readEmailChallenge);const [code,setCode]=useState("");const [resetReady,setResetReady]=useState(false);const [pin,setPin]=useState("");const [confirm,setConfirm]=useState("");const [done,setDone]=useState(false);
  const params=new URLSearchParams(window.location.search);
  const valid=challenge&&challenge.challengeId===params.get("challenge")&&challenge.purpose===params.get("purpose");
  const verify=useMutation({mutationFn:async()=>{
    if(resetReady){if(pin!==confirm)throw new Error("PINs do not match");return (await apiRequest("POST","/api/customer/pin-reset/complete",{pinCode:pin})).json();}
    return (await apiRequest("POST","/api/customer/email/verify-otp",{challengeId:challenge!.challengeId,purpose:challenge!.purpose,code})).json();
  },onSuccess:data=>{
    setCode("");queryClient.clear();
    if(data.resetReady){setResetReady(true);return;}
    clearEmailChallenge();if(resetReady){setPin("");setConfirm("");setDone(true);return;}
    navigate(data.linked?chatRoutes.settings():data.profileCompleted?chatRoutes.inbox():chatRoutes.register());
  }});
  const resend=useMutation({mutationFn:async()=>{
    const path=challenge!.purpose==="link_email"?"/api/customer/email/link/request":"/api/customer/email/request-otp";
    return (await apiRequest("POST",path,{email:challenge!.email,...(challenge!.purpose==="link_email"?{}:{purpose:challenge!.purpose})})).json();
  },onSuccess:data=>{const next={...challenge!,...data,requestedAt:Date.now()};rememberEmailChallenge(next);setChallenge(next);setCode("");navigate(chatRoutes.emailVerify(next.challengeId,next.purpose));}});
  return <main className="min-h-screen bg-gradient-to-br from-violet-950 via-background to-primary/20 flex items-center justify-center p-4"><Card className="w-full max-w-md rounded-3xl"><CardHeader><CardTitle>{done?"PIN updated":resetReady?"Choose a new PIN":"Check your email"}</CardTitle><CardDescription>{done?"Your previous sessions have been signed out. Sign in with your new PIN.":resetReady?"Set a new 6-digit PIN to finish recovery.":valid?`Enter the code sent to ${challenge.email}. It expires in 10 minutes.`:"Request a fresh code to continue."}</CardDescription></CardHeader><CardContent className="space-y-4">
    {!done&&valid&&<form className="space-y-4" onSubmit={e=>{e.preventDefault();verify.mutate();}}>
      {resetReady?<><Label htmlFor="new-pin">New PIN</Label><Input id="new-pin" type="password" inputMode="numeric" pattern="[0-9]{6}" maxLength={6} autoComplete="new-password" value={pin} onChange={e=>setPin(e.target.value.replace(/\D/g,""))} required/><Label htmlFor="confirm-pin">Confirm PIN</Label><Input id="confirm-pin" type="password" inputMode="numeric" pattern="[0-9]{6}" maxLength={6} autoComplete="new-password" value={confirm} onChange={e=>setConfirm(e.target.value.replace(/\D/g,""))} required/></>:<><Label htmlFor="email-code">Verification code</Label><Input id="email-code" data-testid="input-email-code" type="text" inputMode="numeric" pattern="[0-9]{6}" maxLength={6} autoComplete="one-time-code" value={code} onChange={e=>setCode(e.target.value.replace(/\D/g,""))} className="text-center text-2xl tracking-widest" required/></>}
      {verify.error&&<p role="alert" className="text-sm text-destructive">{verify.error.message}</p>}
      <Button type="submit" className="w-full rounded-full" disabled={verify.isPending}>{verify.isPending?"Verifying…":resetReady?"Save new PIN":"Verify email"}</Button>
    </form>}
    {!done&&!resetReady&&valid&&<><Button variant="outline" className="w-full rounded-full" onClick={()=>resend.mutate()} disabled={resend.isPending}>{resend.isPending?"Sending…":"Resend code"}</Button><p className="text-xs text-muted-foreground">Allow 60 seconds between requests. Only the most recent code works.</p>{resend.error&&<p role="alert" className="text-sm text-destructive">{resend.error.message}</p>}</>}
    <Button variant="ghost" className="w-full rounded-full" onClick={()=>navigate(chatRoutes.login())}>Back to sign in</Button>
  </CardContent></Card></main>;
}
