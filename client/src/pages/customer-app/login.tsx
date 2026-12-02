import {useState} from "react";
import {useLocation} from "wouter";
import {useMutation,useQuery} from "@tanstack/react-query";
import {Button} from "@/components/ui/button";
import {Card,CardContent,CardHeader,CardTitle,CardDescription} from "@/components/ui/card";
import {Input} from "@/components/ui/input";
import {Label} from "@/components/ui/label";
import {apiRequest,queryClient} from "@/lib/queryClient";
import {chatRoutes} from "@/lib/chat-routes";
import {rememberEmailChallenge,type EmailAuthPurpose} from "@/lib/customer-auth";
import chatviceLogoLight from "@assets/Chatvice-02_1769691434945.png";
import chatviceLogoDark from "@assets/Chatvice-04_1769691434945.png";

export default function CustomerLoginPage(){
  const [,navigate]=useLocation();const [email,setEmail]=useState("");const [phone,setPhone]=useState("");const [pin,setPin]=useState("");
  const [legacy,setLegacy]=useState(false);const [withPin,setWithPin]=useState(false);const [purpose,setPurpose]=useState<EmailAuthPurpose>("login");
  const {data:config}=useQuery<{emailEnabled:boolean}>({queryKey:["/api/customer/auth/config"]});
  const request=useMutation({mutationFn:async()=>{
    if(legacy||withPin){const res=await apiRequest("POST","/api/customer/login-pin",{identifier:legacy?phone.trim():email.trim(),pinCode:pin});return {...await res.json(),pinLogin:true};}
    const res=await apiRequest("POST","/api/customer/email/request-otp",{email,purpose});return res.json();
  },onSuccess:data=>{
    setPin("");queryClient.clear();
    if(data.pinLogin){navigate(data.profileCompleted?chatRoutes.inbox():chatRoutes.settings());return;}
    rememberEmailChallenge({...data,email,purpose,requestedAt:Date.now()});navigate(chatRoutes.emailVerify(data.challengeId,purpose));
  }});
  const select=(next:EmailAuthPurpose)=>{setPurpose(next);setWithPin(false);setLegacy(false);setPin("");request.reset();};
  return <div className="min-h-screen bg-gradient-to-br from-violet-950 via-background to-primary/20 flex flex-col">
    <header className="p-5 flex items-center justify-between"><a href="https://chatvice.app"><img className="h-8 dark:hidden" src={chatviceLogoLight} alt="Chatvice"/><img className="h-8 hidden dark:block" src={chatviceLogoDark} alt="Chatvice"/></a><a href="https://chatvice.app" className="text-sm text-muted-foreground">Visit website</a></header>
    <main className="flex-1 flex items-center justify-center p-4"><Card className="w-full max-w-md rounded-3xl">
      <CardHeader><CardTitle>{legacy?"Sign in with phone & PIN":purpose==="signup"?"Create your Chatvice account":purpose==="pin_reset"?"Reset your PIN":"Welcome to Chatvice"}</CardTitle><CardDescription>{legacy?"Use your existing phone number in international format.":purpose==="pin_reset"?"We’ll send a code to your verified recovery email.":"Use your email to access your conversations."}</CardDescription></CardHeader>
      <CardContent className="space-y-5">
        <form onSubmit={e=>{e.preventDefault();request.mutate();}} className="space-y-4">
          <div className="space-y-2"><Label htmlFor="customer-identity">{legacy?"Phone number":"Email"}</Label><Input id="customer-identity" data-testid="input-customer-identity" type={legacy?"tel":"email"} autoComplete={legacy?"tel":"email"} value={legacy?phone:email} onChange={e=>legacy?setPhone(e.target.value):setEmail(e.target.value)} placeholder={legacy?"+628123456789":"you@example.com"} required /></div>
          {(legacy||withPin)&&<div className="space-y-2"><Label htmlFor="customer-pin">PIN</Label><Input id="customer-pin" type="password" inputMode="numeric" autoComplete="current-password" pattern="[0-9]{6}" maxLength={6} value={pin} onChange={e=>setPin(e.target.value.replace(/\D/g,""))} required /></div>}
          {config?.emailEnabled===false&&!legacy&&!withPin&&<p role="status" className="text-sm text-muted-foreground">Email verification is temporarily unavailable. You can still use your PIN.</p>}
          {request.error&&<p role="alert" className="text-sm text-destructive">{request.error.message}</p>}
          <Button type="submit" data-testid="button-customer-continue" className="w-full rounded-full" disabled={request.isPending||(!legacy&&!withPin&&config?.emailEnabled===false)}>{request.isPending?"Please wait…":legacy||withPin?"Sign in":"Send email code"}</Button>
        </form>
        {purpose==="login"&&!legacy&&<Button variant="outline" className="w-full rounded-full" onClick={()=>{setWithPin(!withPin);request.reset();}}>{withPin?"Use an email code":"Use my PIN"}</Button>}
        <div className="flex flex-wrap justify-center gap-3 text-sm"><button onClick={()=>select("login")}>Sign in</button><button onClick={()=>select("signup")}>Create account</button><button onClick={()=>select("pin_reset")}>Forgot PIN?</button></div>
        <Button variant="ghost" className="w-full rounded-full" onClick={()=>{setLegacy(!legacy);setPurpose("login");setPin("");request.reset();}}>{legacy?"Use email instead":"Existing account? Phone + PIN"}</Button>
        {(legacy||purpose==="pin_reset")&&<p className="text-xs text-muted-foreground">For older accounts, sign in with your phone and PIN, then verify a recovery email in Profile. If you have never linked an email and cannot remember your PIN, <a href="mailto:hello@chatvice.app" className="underline">contact support</a>.</p>}
      </CardContent>
    </Card></main>
  </div>;
}
