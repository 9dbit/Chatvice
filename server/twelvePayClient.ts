import crypto from 'crypto';
import { storage } from './storage';
import { moneyMinor } from './payments/protocol';
import type { PaymentGateway } from '@shared/schema';

let cachedGateway: PaymentGateway | null = null;
let cacheTime = 0;
const CACHE_TTL = 60000;

interface PaymentGatewayCredentials {
  clientKey: string;
  clientSecret: string;
  gatewayName: string;
  apiBaseUrl: string;
  environment: string;
}

async function getGatewayCredentials(externalOrderId?: string): Promise<PaymentGatewayCredentials> {
  if (externalOrderId) {
    const { legacyGatewayForOrder } = await import('./payments/legacy');
    return extractCredentials(await legacyGatewayForOrder(externalOrderId));
  }
  if (!process.env.LEGACY_TWELVEPAY_GATEWAY_ID) throw new Error('12Pay is retired; legacy gateway mapping is required');
  const gateway = await storage.getPaymentGateway(process.env.LEGACY_TWELVEPAY_GATEWAY_ID);
  if (!gateway) throw new Error('Legacy 12Pay gateway not found');
  return extractCredentials(gateway);
}

export function extractCredentials(gateway: PaymentGateway): PaymentGatewayCredentials {
  const config = gateway.config as Record<string, any> || {};
  
  let clientKey = config.clientKey || '';
  let clientSecret = config.clientSecret || '';
  
  if (!clientKey && gateway.clientKeyEnvVar) {
    if (gateway.clientKeyEnvVar.startsWith('CK-') || gateway.clientKeyEnvVar.includes('-')) {
      clientKey = gateway.clientKeyEnvVar;
    } else {
      clientKey = process.env[gateway.clientKeyEnvVar] || '';
    }
  }
  if (!clientSecret && gateway.clientSecretEnvVar) {
    if (gateway.clientSecretEnvVar.startsWith('SK-') || gateway.clientSecretEnvVar.includes('-')) {
      clientSecret = gateway.clientSecretEnvVar;
    } else {
      clientSecret = process.env[gateway.clientSecretEnvVar] || '';
    }
  }
  
  if (!clientKey || !clientSecret) {
    console.error('Payment gateway credentials missing:', { 
      gatewayName: gateway.name,
      hasClientKey: !!clientKey, 
      hasClientSecret: !!clientSecret 
    });
    throw new Error(`Payment gateway "${gateway.name}" credentials not configured. Please update in admin panel.`);
  }
  
  const apiBaseUrl = config.apiBaseUrl || config.baseUrl || 'https://api.12pay.id';
  
  return {
    clientKey,
    clientSecret,
    gatewayName: gateway.name,
    apiBaseUrl,
    environment: gateway.environment || 'production',
  };
}

export function clearGatewayCache() {
  cachedGateway = null;
  cacheTime = 0;
}

function generateSignatureWithCredentials(payload: string, timestamp: string, clientKey: string, clientSecret: string, requestTarget: string): string {
  const bodyDigest = crypto.createHash('sha256').update(payload).digest('base64');
  
  const rawStringData = [
    `Client-Key:${clientKey}`,
    `Request-Timestamp:${timestamp}`,
    `Request-Target:${requestTarget}`,
    `Digest:${bodyDigest}`
  ];
  
  const stringToSign = rawStringData.join('\n');
  const signature = crypto.createHmac('sha256', clientSecret).update(stringToSign).digest('hex');
  
  return signature;
}

function generateTimestamp(): string {
  return new Date().toISOString();
}

const toStr = (v: any): string | null =>
  typeof v === 'string' && v.trim() ? v : null;

export interface CreateQRISRequest {
  merchantId: string;
  orderId: string;
  amount: number;
  customerName?: string;
  customerEmail?: string;
  description?: string;
  expiryMinutes?: number;
  callbackUrl?: string;
  metadata?: Record<string, string>;
}

export interface CreateQRISResponse {
  success: boolean;
  gatewayName?: string;
  data?: {
    transactionId: string;
    orderId: string;
    qrisString: string;
    qrisImageUrl: string;
    amount: number;
    expiryTime: string;
    status: string;
  };
  error?: string;
  message?: string;
}

export interface CreateVARequest {
  merchantId: string;
  orderId: string;
  amount: number;
  bankCode: string;
  customerName?: string;
  customerEmail?: string;
  description?: string;
  expiryMinutes?: number;
  callbackUrl?: string;
  metadata?: Record<string, string>;
}

export interface CreateVAResponse {
  success: boolean;
  gatewayName?: string;
  data?: {
    transactionId: string;
    orderId: string;
    vaNumber: string;
    bankCode: string;
    amount: number;
    expiryTime: string;
    status: string;
  };
  error?: string;
  message?: string;
}

export interface CreateBankTransferRequest {
  merchantId: string;
  orderId: string;
  amount: number;
  bankCode: string;
  customerName?: string;
  customerEmail?: string;
  description?: string;
  expiryMinutes?: number;
  callbackUrl?: string;
  metadata?: Record<string, string>;
}

export interface CreateBankTransferResponse {
  success: boolean;
  gatewayName?: string;
  data?: {
    transactionId: string;
    orderId: string;
    accountNumber: string;
    accountName: string;
    bankCode: string;
    bankName: string;
    amount: number;
    expiryTime: string;
    status: string;
    uniqueCode?: number;
    totalAmount?: number;
  };
  error?: string;
  message?: string;
}

export interface CreatePaymentLinkRequest {
  merchantId: string;
  orderId: string;
  amount: number;
  customerName?: string;
  customerEmail?: string;
  description?: string;
  expiryMinutes?: number;
  callbackUrl?: string;
  metadata?: Record<string, string>;
}

export interface CreatePaymentLinkResponse {
  success: boolean;
  gatewayName?: string;
  data?: {
    transactionId: string;
    orderId: string;
    paymentUrl: string;
    amount: number;
    expiryTime: string;
    status: string;
  };
  error?: string;
  message?: string;
}

export interface PaymentStatusResponse {
  success: boolean;
  data?: {
    transactionId: string;
    orderId: string;
    amount: number;
    status: 'PENDING' | 'WAITING_FOR_PAYMENT' | 'PAID' | 'SETTLED' | 'EXPIRED' | 'CANCELLED' | 'FAILED';
    paidAt?: string;
    paymentMethod?: string;
  };
  error?: string;
}

export interface BalanceResponse {
  success: boolean;
  data?: {
    balance: number;
    currency: string;
  };
  error?: string;
}

export async function createQRISPayment(request: CreateQRISRequest): Promise<CreateQRISResponse> {
  return { success: false, gatewayName: '12Pay (retired)', error: '12Pay checkout is retired. Select PayPal or E2Pay.' };
}

export async function createVAPayment(request: CreateVARequest): Promise<CreateVAResponse> {
  return { success: false, gatewayName: '12Pay (retired)', error: '12Pay checkout is retired. Select PayPal or E2Pay.' };
}

export async function createBankTransferPayment(request: CreateBankTransferRequest): Promise<CreateBankTransferResponse> {
  return { success: false, gatewayName: '12Pay (retired)', error: '12Pay checkout is retired. Select PayPal or E2Pay.' };
}

export async function createPaymentLinkPayment(request: CreatePaymentLinkRequest): Promise<CreatePaymentLinkResponse> {
  return { success: false, gatewayName: '12Pay (retired)', error: '12Pay checkout is retired. Select PayPal or E2Pay.' };
}

export async function checkPaymentStatus(transactionId: string, externalOrderId = transactionId): Promise<PaymentStatusResponse> {
  try {
    const { clientKey, apiBaseUrl } = await getGatewayCredentials(externalOrderId);

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 15000);
    
    let response: Response;
    try {
      response = await fetch(`${apiBaseUrl}/transaction/check-status?identifier_id=${encodeURIComponent(transactionId)}`, {
        method: 'GET',
        headers: {
          'Client-key': clientKey,
        },
        signal: controller.signal,
        redirect: 'error',
      });
    } catch (fetchError: any) {
      clearTimeout(timeoutId);
      if (fetchError.name === 'AbortError') {
        console.warn('Payment status check timeout - gateway tidak merespons');
        return {
          success: false,
          error: 'Gateway timeout - silakan coba lagi',
        };
      }
      console.warn('Payment status fetch error:', fetchError.message);
      return {
        success: false,
        error: `Connection error: ${fetchError.message}`,
      };
    }
    clearTimeout(timeoutId);
    
    let rawText = '';
    let data: any;
    try {
      rawText = await response.text();
      data = JSON.parse(rawText);
    } catch {
      console.warn('Payment status returned non-JSON response:', {
        status: response.status,
        preview: rawText.substring(0, 200),
      });
      return {
        success: false,
        error: 'Unexpected response format from gateway',
      };
    }

    if (!response.ok || (typeof data.status === 'number' && data.status !== 200)) {
      console.warn('Payment status API error:', data);
      return {
        success: false,
        error: data.message || JSON.stringify(data) || 'Failed to check status',
      };
    }
    
    const responseData = data.data || data;
    const returnedReference = typeof responseData.identifier_id === 'string'
      ? responseData.identifier_id
      : Number.isSafeInteger(responseData.identifier_id) ? String(responseData.identifier_id) : null;
    if (returnedReference !== transactionId) {
      return { success: false, error: 'Payment reference does not match the stored legacy order' };
    }
    const amount = moneyMinor(responseData.amount, 'IDR');
    const rawStatus = typeof responseData.status === 'string' ? responseData.status.toUpperCase() : '';
    const normalizedStatus: 'PENDING' | 'WAITING_FOR_PAYMENT' | 'PAID' | 'SETTLED' | 'EXPIRED' | 'CANCELLED' | 'FAILED' =
      rawStatus === 'PAID' ? 'PAID' :
      rawStatus === 'SETTLED' ? 'SETTLED' :
      rawStatus === 'WAITING_FOR_PAYMENT' ? 'WAITING_FOR_PAYMENT' :
      rawStatus === 'EXPIRED' ? 'EXPIRED' :
      rawStatus === 'CANCELLED' ? 'CANCELLED' :
      rawStatus === 'FAILED' ? 'FAILED' :
      'PENDING';

    return {
      success: true,
      data: {
        transactionId: returnedReference,
        orderId: externalOrderId,
        amount,
        status: normalizedStatus,
        paidAt: responseData.transaction_time,
        paymentMethod: responseData.payment_code || responseData.bank_name,
      },
    };
  } catch (error: any) {
    console.error('Payment status check error:', error);
    return {
      success: false,
      error: error.message || 'Network error',
    };
  }
}

export async function getBalance(): Promise<BalanceResponse> {
  try {
    const { clientKey, clientSecret, apiBaseUrl } = await getGatewayCredentials();
    const timestamp = generateTimestamp();
    const requestTarget = '/partner/balance';
    const signature = generateSignatureWithCredentials('', timestamp, clientKey, clientSecret, requestTarget);

    const response = await fetch(`${apiBaseUrl}${requestTarget}`, {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        'Client-key': clientKey,
        'Request-Timestamp': timestamp,
        'Signature': signature,
      },
    });

    const data = await response.json();
    
    if (!response.ok) {
      console.error('Balance API error:', data);
      return {
        success: false,
        error: data.message || data.error || 'Request failed',
      };
    }
    
    return {
      success: true,
      data,
    };
  } catch (error: any) {
    console.error('Balance request error:', error);
    return {
      success: false,
      error: error.message || 'Network error',
    };
  }
}

// Raw bytes and an immutable order binding are mandatory; the old synchronous
// verifier has been retired to prevent accidental use of cached default keys.
export function verifyWebhookSignature(_payload: string, _timestamp: string, _signature: string): boolean { return false; }

export async function verifyWebhookSignatureAsync(rawPayload: string | Buffer, timestamp: string, receivedSignature: string, webhookPath = '/webhook/twelvepay', externalOrderId = ''): Promise<boolean> {
  try {
    const { verifyLegacySignature } = await import('./payments/legacy');
    return await verifyLegacySignature(rawPayload, timestamp, receivedSignature, webhookPath, externalOrderId);
  } catch { return false; }
}

// Kept for historical imports; new 12Pay initiation is permanently retired.
export async function isPaymentGatewayConfigured(): Promise<boolean> { return false; }
export function isTwelvePayConfigured(): boolean { return false; }

export function convertToIDR(usdAmount: number): number {
  const exchangeRate = 15500;
  return Math.round(usdAmount * exchangeRate);
}

export function formatIDR(amount: number): string {
  return new Intl.NumberFormat('id-ID', {
    style: 'currency',
    currency: 'IDR',
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
  }).format(amount);
}

export async function getActiveGatewayName(): Promise<string> { return '12Pay (legacy)'; }
