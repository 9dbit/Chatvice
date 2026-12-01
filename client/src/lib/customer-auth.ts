export type EmailAuthPurpose="login"|"signup"|"pin_reset"|"link_email";
export interface EmailChallenge {challengeId:string;email:string;purpose:EmailAuthPurpose;expiresAt:string;requestedAt:number;}
const key="chatvice-customer-email-challenge";
export function rememberEmailChallenge(value:EmailChallenge){sessionStorage.setItem(key,JSON.stringify(value));}
export function readEmailChallenge():EmailChallenge|null {
  try {const value=JSON.parse(sessionStorage.getItem(key)||"null");return value&&new Date(value.expiresAt).getTime()>Date.now()?value:null;}catch{return null;}
}
export function clearEmailChallenge(){sessionStorage.removeItem(key);}
