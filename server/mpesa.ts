import crypto from 'node:crypto';
import {
  DEFAULT_FINANCIAL_CONFIG,
  centsToKes,
  normalizeKenyanPhone,
} from '../src/shared/finance.ts';
import { generateReference, signWebhookPayload } from './crypto.ts';

const EPHEMERAL_CALLBACK_SECRET = crypto.randomBytes(32).toString('hex');

function isConfiguredValue(value?: string): boolean {
  const trimmed = value?.trim();
  if (!trimmed) return false;
  return !/^(MY_|YOUR_|CHANGE_ME|PLACEHOLDER)/i.test(trimmed);
}

export function getMpesaDarajaEnv(): 'production' | 'sandbox' {
  return process.env.MPESA_ENV?.trim().toLowerCase() === 'production' ? 'production' : 'sandbox';
}

export function getMpesaDarajaBaseUrl(): string {
  return getMpesaDarajaEnv() === 'production'
    ? 'https://api.safaricom.co.ke'
    : 'https://sandbox.safaricom.co.ke';
}

export function getMpesaStkPushEndpoint(): string {
  return `${getMpesaDarajaBaseUrl()}/mpesa/stkpush/v1/processrequest`;
}

export function getMpesaCallbackSecret(): string {
  if (process.env.MPESA_CALLBACK_SECRET && process.env.MPESA_CALLBACK_SECRET.trim().length >= 16) {
    return process.env.MPESA_CALLBACK_SECRET.trim();
  }
  const fallbackSeed =
    (isConfiguredValue(process.env.APP_ENCRYPTION_KEY) && process.env.APP_ENCRYPTION_KEY?.trim()) ||
    (isConfiguredValue(process.env.MPESA_PASSKEY) && process.env.MPESA_PASSKEY?.trim()) ||
    '';
  if (fallbackSeed) {
    return crypto
      .createHash('sha256')
      .update(`trade-invest-mpesa-callback:${fallbackSeed}`)
      .digest('hex');
  }
  return EPHEMERAL_CALLBACK_SECRET;
}

export function isMpesaDarajaConfigured(): boolean {
  return (
    isConfiguredValue(process.env.MPESA_CONSUMER_KEY) &&
    isConfiguredValue(process.env.MPESA_CONSUMER_SECRET) &&
    isConfiguredValue(process.env.MPESA_PASSKEY) &&
    (isConfiguredValue(process.env.MPESA_SHORTCODE) ||
      isConfiguredValue(process.env.MPESA_TILL_NUMBER) ||
      Boolean(DEFAULT_FINANCIAL_CONFIG.mpesaTillNumber))
  );
}

export function isMpesaLiveConfigured(): boolean {
  return getMpesaDarajaEnv() === 'production' && isMpesaDarajaConfigured();
}

export function getEastAfricaTimestamp(nowMs: number = Date.now()): string {
  const eatDate = new Date(nowMs + 3 * 3600 * 1000);
  const yyyy = eatDate.getUTCFullYear();
  const mm = String(eatDate.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(eatDate.getUTCDate()).padStart(2, '0');
  const hh = String(eatDate.getUTCHours()).padStart(2, '0');
  const min = String(eatDate.getUTCMinutes()).padStart(2, '0');
  const ss = String(eatDate.getUTCSeconds()).padStart(2, '0');
  return `${yyyy}${mm}${dd}${hh}${min}${ss}`;
}

export function signCallbackReferenceToken(reference: string): string {
  return signWebhookPayload(`ref:${reference}`, getMpesaCallbackSecret()).slice(0, 32);
}

export function verifyCallbackReferenceToken(reference: string, providedToken?: string): boolean {
  if (!reference || !providedToken) return false;
  const expected = signCallbackReferenceToken(reference);
  const a = Buffer.from(providedToken.trim());
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function fetchDarajaAccessToken(): Promise<string> {
  const consumerKey = process.env.MPESA_CONSUMER_KEY!.trim();
  const consumerSecret = process.env.MPESA_CONSUMER_SECRET!.trim();
  const auth = Buffer.from(`${consumerKey}:${consumerSecret}`).toString('base64');

  const tokenRes = await fetch(
    `${getMpesaDarajaBaseUrl()}/oauth/v1/generate?grant_type=client_credentials`,
    {
      headers: { Authorization: `Basic ${auth}` },
    }
  );

  const tokenText = await tokenRes.text();
  let tokenJson: { access_token?: string; errorMessage?: string; error?: string } = {};
  try {
    tokenJson = JSON.parse(tokenText) as typeof tokenJson;
  } catch {
    // Non-JSON response handled below
  }

  if (!tokenRes.ok || !tokenJson.access_token) {
    throw new Error(
      tokenJson.errorMessage ||
        tokenJson.error ||
        `Failed to authenticate with Safaricom Daraja API (${tokenRes.status})`
    );
  }
  return tokenJson.access_token;
}

export interface StkPushInitResult {
  mode: 'SANDBOX' | 'PRODUCTION';
  darajaConnected: boolean;
  endpoint: string;
  merchantRequestId: string;
  checkoutRequestId: string;
  customerMessage: string;
  normalizedPhone: string;
  tillNumber: string;
  transactionType: 'CustomerBuyGoodsOnline' | 'CustomerPayBillOnline';
}

export async function initiateMpesaStkPush(params: {
  phone: string;
  amountCents: number;
  accountReference: string;
  callbackUrl: string;
  tillNumber?: string;
  transactionType?: 'CustomerBuyGoodsOnline' | 'CustomerPayBillOnline';
}): Promise<StkPushInitResult> {
  const normalizedPhone = normalizeKenyanPhone(params.phone);
  if (!normalizedPhone) {
    throw new Error('Invalid Kenyan M-Pesa phone number. Use 07XXXXXXXX, 01XXXXXXXX, or 2547XXXXXXXX.');
  }

  const amountKes = Math.round(centsToKes(params.amountCents));
  if (amountKes < 10) {
    throw new Error('Minimum M-Pesa deposit amount is KSh 10.00');
  }

  const tillNumber =
    params.tillNumber?.trim() ||
    process.env.MPESA_TILL_NUMBER?.trim() ||
    DEFAULT_FINANCIAL_CONFIG.mpesaTillNumber;
  const transactionType =
    params.transactionType ||
    (process.env.MPESA_TRANSACTION_TYPE === 'CustomerPayBillOnline'
      ? 'CustomerPayBillOnline'
      : 'CustomerBuyGoodsOnline');
  const endpoint = getMpesaStkPushEndpoint();
  const mode: 'SANDBOX' | 'PRODUCTION' =
    getMpesaDarajaEnv() === 'production' ? 'PRODUCTION' : 'SANDBOX';

  if (isMpesaDarajaConfigured()) {
    const shortcode = isConfiguredValue(process.env.MPESA_SHORTCODE)
      ? process.env.MPESA_SHORTCODE!.trim()
      : tillNumber;
    const passkey = process.env.MPESA_PASSKEY!.trim();
    const accessToken = await fetchDarajaAccessToken();
    const timestamp = getEastAfricaTimestamp();
    const password = Buffer.from(`${shortcode}${passkey}${timestamp}`).toString('base64');

    const stkRes = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        BusinessShortCode: shortcode,
        Password: password,
        Timestamp: timestamp,
        TransactionType: transactionType,
        Amount: amountKes,
        PartyA: normalizedPhone,
        PartyB: tillNumber,
        PhoneNumber: normalizedPhone,
        CallBackURL: params.callbackUrl,
        AccountReference: params.accountReference.slice(0, 12),
        TransactionDesc: `Trade Invest Till ${tillNumber}`,
      }),
    });

    const stkText = await stkRes.text();
    let stkJson: {
      MerchantRequestID?: string;
      CheckoutRequestID?: string;
      ResponseCode?: string;
      ResponseDescription?: string;
      CustomerMessage?: string;
      errorMessage?: string;
    } = {};
    try {
      stkJson = JSON.parse(stkText) as typeof stkJson;
    } catch {
      // Non-JSON response handled below
    }

    if (
      !stkRes.ok ||
      (stkJson.ResponseCode && stkJson.ResponseCode !== '0') ||
      !stkJson.CheckoutRequestID
    ) {
      throw new Error(
        stkJson.errorMessage ||
          stkJson.ResponseDescription ||
          `Safaricom STK Push request failed (${stkRes.status})`
      );
    }

    return {
      mode,
      darajaConnected: true,
      endpoint,
      merchantRequestId: stkJson.MerchantRequestID || `MR-${crypto.randomBytes(6).toString('hex').toUpperCase()}`,
      checkoutRequestId: stkJson.CheckoutRequestID,
      customerMessage:
        stkJson.CustomerMessage ||
        `Success. Request accepted for processing. Enter your M-Pesa PIN on ${normalizedPhone} to pay KSh ${amountKes.toLocaleString('en-KE')} to Till ${tillNumber}.`,
      normalizedPhone,
      tillNumber,
      transactionType,
    };
  }

  // Local offline sandbox mode when Daraja credentials are not configured
  return {
    mode: 'SANDBOX',
    darajaConnected: false,
    endpoint,
    merchantRequestId: `MR-${crypto.randomBytes(6).toString('hex').toUpperCase()}`,
    checkoutRequestId: `ws_CO_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
    customerMessage: `Success. Request accepted for processing. Enter your M-Pesa PIN on ${normalizedPhone} to pay KSh ${amountKes.toLocaleString('en-KE')} to Till ${tillNumber}.`,
    normalizedPhone,
    tillNumber,
    transactionType,
  };
}

export interface StkPushQueryResult {
  pending: boolean;
  resultCode?: number;
  resultDesc: string;
  rawPayload: string;
}

export async function queryMpesaStkPushStatus(params: {
  checkoutRequestId: string;
  tillNumber?: string;
}): Promise<StkPushQueryResult> {
  if (!isMpesaDarajaConfigured()) {
    throw new Error('Safaricom Daraja API credentials are not configured on the server.');
  }

  const tillNumber =
    params.tillNumber?.trim() ||
    process.env.MPESA_TILL_NUMBER?.trim() ||
    DEFAULT_FINANCIAL_CONFIG.mpesaTillNumber;
  const shortcode = isConfiguredValue(process.env.MPESA_SHORTCODE)
    ? process.env.MPESA_SHORTCODE!.trim()
    : tillNumber;
  const passkey = process.env.MPESA_PASSKEY!.trim();
  const accessToken = await fetchDarajaAccessToken();
  const timestamp = getEastAfricaTimestamp();
  const password = Buffer.from(`${shortcode}${passkey}${timestamp}`).toString('base64');

  const queryRes = await fetch(`${getMpesaDarajaBaseUrl()}/mpesa/stkpushquery/v1/query`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      BusinessShortCode: shortcode,
      Password: password,
      Timestamp: timestamp,
      CheckoutRequestID: params.checkoutRequestId,
    }),
  });

  const rawPayload = await queryRes.text();
  let json: {
    ResultCode?: string | number;
    ResultDesc?: string;
    ResponseCode?: string;
    ResponseDescription?: string;
    errorCode?: string;
    errorMessage?: string;
  } = {};
  try {
    json = JSON.parse(rawPayload) as typeof json;
  } catch {
    // Non-JSON handled below
  }

  // Daraja returns 500.001.1001 while customer prompt is still awaiting PIN entry
  if (
    json.errorCode === '500.001.1001' ||
    /being processed/i.test(json.errorMessage || '')
  ) {
    return {
      pending: true,
      resultDesc: json.errorMessage || 'Transaction is still being processed on M-Pesa.',
      rawPayload,
    };
  }

  if (!queryRes.ok && json.ResultCode === undefined) {
    throw new Error(
      json.errorMessage ||
        json.ResponseDescription ||
        `Safaricom STK status query failed (${queryRes.status})`
    );
  }

  const parsedCode = json.ResultCode !== undefined ? Number(json.ResultCode) : NaN;
  if (Number.isNaN(parsedCode)) {
    return {
      pending: true,
      resultDesc: json.ResponseDescription || 'Awaiting M-Pesa confirmation.',
      rawPayload,
    };
  }

  return {
    pending: false,
    resultCode: parsedCode,
    resultDesc: json.ResultDesc || json.ResponseDescription || 'Status received from Safaricom.',
    rawPayload,
  };
}

export function verifyMpesaCallbackSignature(rawBody: string, providedSig?: string): boolean {
  if (!providedSig) return false;
  const expected = signWebhookPayload(rawBody, getMpesaCallbackSecret());
  const a = Buffer.from(providedSig);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function buildSandboxStkCallback(params: {
  merchantRequestId: string;
  checkoutRequestId: string;
  outcome: 'SUCCESS' | 'CANCELLED' | 'INSUFFICIENT_FUNDS' | 'TIMEOUT';
  amountKes: number;
  phone: string;
}) {
  const outcomes = {
    SUCCESS: { code: 0, desc: 'The service request is processed successfully.' },
    CANCELLED: { code: 1032, desc: 'Request cancelled by user' },
    INSUFFICIENT_FUNDS: { code: 1, desc: 'The balance is insufficient for the transaction.' },
    TIMEOUT: { code: 1037, desc: 'DS timeout user cannot be reached' },
  } as const;

  const chosen = outcomes[params.outcome];
  const mpesaReceipt =
    params.outcome === 'SUCCESS' ? generateReference('MPESA').replace(/-/g, '').slice(0, 10) : '';

  const payload = {
    Body: {
      stkCallback: {
        MerchantRequestID: params.merchantRequestId,
        CheckoutRequestID: params.checkoutRequestId,
        ResultCode: chosen.code,
        ResultDesc: chosen.desc,
        CallbackMetadata:
          params.outcome === 'SUCCESS'
            ? {
                Item: [
                  { Name: 'Amount', Value: params.amountKes },
                  { Name: 'MpesaReceiptNumber', Value: mpesaReceipt },
                  { Name: 'PhoneNumber', Value: params.phone },
                ],
              }
            : undefined,
      },
    },
  };

  const raw = JSON.stringify(payload);
  const signature = signWebhookPayload(raw, getMpesaCallbackSecret());

  return { payload, raw, signature, mpesaReceipt };
}
