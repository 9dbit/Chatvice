import {useState} from "react";
import {useLocation} from "wouter";
import {useMutation} from "@tanstack/react-query";
import {Button} from "@/components/ui/button";
import {Input} from "@/components/ui/input";
import {Label} from "@/components/ui/label";
import {apiRequest} from "@/lib/queryClient";
import {chatRoutes} from "@/lib/chat-routes";
import {rememberEmailChallenge} from "@/lib/customer-auth";
export function CustomerEmailSecurity({verifiedEmail}:{verifiedEmail?:string|null}) {
  const [,navigate]=useLocation();const [email,setEmail]=useState("");const [pin,setPin]=useState("");
  const request=useMutation({mutationFn:async()=>{
    const res=await apiRequest("POST","/api/customer/email/link/request",{email,...(pin?{pinCode:pin}:{})});return res.json();
  },onSuccess:data=>{
    rememberEmailChallenge({...data,email,purpose:"link_email",requestedAt:Date.now()});setPin("");navigate(chatRoutes.emailVerify(data.challengeId,"link_email"));
  }});
  return <section className="rounded-2xl bg-muted/40 p-4 space-y-3" aria-label="Recovery email">
    <h3 className="font-medium">Sign-in & recovery email</h3>
    <p className="text-sm text-muted-foreground">{verifiedEmail?`Verified: ${verifiedEmail}`:"Verify an email to sign in and recover your PIN. Your existing phone and PIN continue to work."}</p>
    <form className="space-y-3" onSubmit={e=>{e.preventDefault();request.mutate();}}>
      <div className="space-y-1"><Label htmlFor="recovery-email">{verifiedEmail?"New email":"Recovery email"}</Label><Input id="recovery-email" type="email" autoComplete="email" required value={email} onChange={e=>setEmail(e.target.value)} /></div>
      <div className="space-y-1"><Label htmlFor="recovery-current-pin">Current PIN</Label><Input id="recovery-current-pin" type="password" inputMode="numeric" autoComplete="current-password" maxLength={6} value={pin} onChange={e=>setPin(e.target.value.replace(/\D/g,""))} /><p className="text-xs text-muted-foreground">Required if you have not signed in recently.</p></div>
      {request.error&&<p role="alert" className="text-sm text-destructive">{request.error.message}</p>}
      <Button type="submit" className="rounded-full" disabled={request.isPending}>{request.isPending?"Sending…":"Verify email"}</Button>
    </form>
  </section>;
}
