// Fresh synthetic regression fixture, recreated after the original runner was lost.
// Uses real application components/providers/CSS. All provider/API traffic is mocked.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import postcss from 'postcss';
import tailwindcss from 'tailwindcss';
import loadConfig from 'tailwindcss/loadConfig.js';
import autoprefixer from 'autoprefixer';
import { chromium, expect } from '@playwright/test';

const root = process.cwd();
const directory = await mkdtemp(join(tmpdir(), 'chatvice-payment-browser-'));
const choice = { productType: 'subscription', productId: 'professional', billingInterval: 'annual', promoCode: 'SYNTHETIC' };
const quote = { usd: '119.00', idr: '1785000', months: 12 };
const orderId = 'SYNTHETIC-PAYPAL-ORDER';
const sdkSource = `
  window.chatvicePayPal = { Buttons(options) {
    let button;
    return {
      async render(target) {
        button = document.createElement('button');
        button.type = 'button';
        button.textContent = 'Mock PayPal checkout';
        button.className = 'w-full rounded-md border p-3';
        button.onclick = async () => {
          try {
            // The SDK may request the same order more than once before approval.
            const first = await options.createOrder();
            const second = await options.createOrder();
            if (first !== second) throw new Error('Repeated SDK callback changed order');
            await options.onApprove({ orderID: second });
          } catch (error) { options.onError(error); }
        };
        target.appendChild(button);
      },
      close() { button?.remove(); }
    };
  }};
`;
const fixture = `
  import React from 'react';
  import { createRoot } from 'react-dom/client';
  import { QueryClientProvider } from '@tanstack/react-query';
  import { queryClient } from './client/src/lib/queryClient';
  import { ThemeProvider } from './client/src/components/theme-provider';
  import { LanguageProvider } from './client/src/hooks/use-language';
  import { Toaster } from './client/src/components/ui/toaster';
  import PayPalButton from './client/src/components/PayPalButton';
  import E2PayButton from './client/src/components/payments/E2PayButton';
  import PaymentRecovery from './client/src/components/payments/PaymentRecovery';
  import PaymentProviderSettings from './client/src/components/payments/PaymentProviderSettings';
  import { ProductPopup } from './client/src/components/dashboard/marketplace-preview-section';
  import BillingPage from './client/src/pages/dashboard/billing';
  import BillingDetailsPage from './client/src/pages/dashboard/billing-details';
  import CheckoutPage from './client/src/pages/dashboard/checkout';
  const choice = ${JSON.stringify(choice)};
  const component = new URLSearchParams(location.search).get('component');
  const views = {
    billing: <BillingPage />,
    billing_details: <BillingDetailsPage />,
    checkout: <CheckoutPage />,
    paypal: <PayPalButton {...choice} amount="0.01" currency="IDR" intent="authorize"
      onSuccess={result => window.__paymentResults.success.push(result)}
      onError={error => window.__paymentResults.errors.push(String(error))} />,
    e2pay: <E2PayButton {...choice} />,
    recovery: <PaymentRecovery />,
    settings: <PaymentProviderSettings />,
    marketplace: <ProductPopup productId="booster-conversations_2k" addonsData={{items:[]}} merchantAddons={[]}
      boostersData={{items:[{boosterType:'conversations_2k',name:'Synthetic conversations',priceUsd:19,priceIdr:300000,
        priceIdrFormatted:'Rp 300.000',billingMode:'one_time',quotaAmount:2000,quotaField:'conversations',
        iconName:'MessageSquare',gradientFrom:'from-blue-500',gradientTo:'to-indigo-500',isFeatured:false}]}}
      onClose={() => { window.__paymentResults.closed = true; }} />
  };
  createRoot(document.getElementById('root')).render(
    <ThemeProvider defaultTheme="light"><LanguageProvider><QueryClientProvider client={queryClient}>
      <main className="mx-auto w-full max-w-2xl p-4">{views[component]}</main>
      <Toaster />
      {['billing','billing_details'].includes(component) && <button type="button" onClick={() => queryClient.refetchQueries({queryKey:['/api/billing/pending-payment-details']})}>Refresh fixture payment</button>}
    </QueryClientProvider></LanguageProvider></ThemeProvider>
  );
`;
let server;
let browser;
let origin;
let passed = 0;
const timeout = setTimeout(() => {
  console.error('Payment browser regression exceeded 120 seconds');
  process.exit(1);
}, 120_000);
timeout.unref();

function json(body, status = 200) { return { status, contentType: 'application/json', body: JSON.stringify(body) }; }
function callsAt(calls, path) { return calls.filter(call => call.path === path); }
function assertIdentity(calls, path, provider, expectedCount) {
  const selected = callsAt(calls, path);
  assert.equal(selected.length, expectedCount, `${path} call count`);
  for (const call of selected) {
    assert.equal(call.method, 'POST');
    assert.deepEqual(call.body, { ...choice, provider });
    assert.equal(Object.hasOwn(call.body, 'amount'), false);
    assert.equal(Object.hasOwn(call.body, 'currency'), false);
    if (path !== '/api/payments/quote') assert.match(call.headers['idempotency-key'], /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i);
  }
  if (selected.length > 1 && path !== '/api/payments/quote') {
    assert.equal(new Set(selected.map(call => call.headers['idempotency-key'])).size, 1, 'Retries must reuse the checkout idempotency key');
  }
}

async function scenario(width, name, component, response, check, params = {}) {
  const context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: 'block' });
  const calls = [];
  const sdkRequests = [];
  const unexpected = [];
  const pageErrors = [];
  await context.addInitScript(() => {
    localStorage.setItem('merchantId', 'synthetic-merchant');
    window.__paymentResults = { success: [], errors: [], forms: [] };
    HTMLFormElement.prototype.submit = function () {
      window.__paymentResults.forms.push({
        action: this.action, method: this.method.toUpperCase(), enctype: this.enctype,
        fields: Object.fromEntries(new FormData(this)),
        allHidden: [...this.elements].every(element => element.type === 'hidden')
      });
    };
  });
  await context.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === origin && url.pathname.startsWith('/api/')) {
      const call = { path: url.pathname, method: request.method(), body: request.postData() ? request.postDataJSON() : undefined, headers: request.headers() };
      calls.push(call);
      const answer = await response(call, calls);
      if (answer) return route.fulfill(answer);
      if (call.path === '/api/payments/quote') return route.fulfill(json(quote));
      unexpected.push(`${call.method} ${call.path}`);
      return route.fulfill(json({ error: 'Unexpected synthetic API request' }, 500));
    }
    if (url.origin === 'https://www.paypal.com' && url.pathname === '/sdk/js') {
      sdkRequests.push(request.url());
      return route.fulfill({ status: 200, contentType: 'text/javascript', body: sdkSource });
    }
    // Preserve the real stylesheet while keeping its optional font import offline.
    if (url.origin === 'https://fonts.googleapis.com' && url.pathname === '/css2') {
      return route.fulfill({ status: 200, contentType: 'text/css', body: '/* Synthetic run uses the system-font fallback. */' });
    }
    if (url.origin === origin && ['/', '/app.js', '/app.css'].includes(url.pathname)) return route.continue();
    unexpected.push(`${request.method()} ${url.origin}${url.pathname}`);
    return route.abort('blockedbyclient');
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);
  page.setDefaultNavigationTimeout(12_000);
  page.on('pageerror', error => pageErrors.push(error.message));
  try {
    await page.goto(`${origin}/?${new URLSearchParams({component, ...params})}`);
    await check({ page, calls, sdkRequests });
    assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--primary').trim().length > 0), true, 'Real application CSS must load');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true, `Unexpected horizontal overflow at ${width}px`);
    assert.deepEqual(unexpected, [], 'Every network request must be explicitly local or mocked');
    assert.deepEqual(pageErrors, [], 'Browser runtime errors');
    passed++;
    console.log(`PASS ${width}px ${name}`);
  } catch (error) {
    console.error(`FAIL ${width}px ${name}: ${error.message}`);
    console.error(JSON.stringify({ unexpected, pageErrors, calls: calls.map(({ path, method }) => ({ path, method })) }));
    throw error;
  } finally { await context.close(); }
}

try {
  await build({
    stdin: { contents: fixture, loader: 'tsx', resolveDir: root }, outfile: join(directory, 'app.js'), bundle: true,
    platform: 'browser', format: 'esm', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' },
    alias: { '@': resolve(root, 'client/src'), '@assets': resolve(root, 'attached_assets'), '@shared': resolve(root, 'shared') },
    loader: { '.png': 'dataurl', '.jpg': 'dataurl', '.jpeg': 'dataurl', '.webp': 'dataurl', '.svg': 'dataurl' }, logLevel: 'silent'
  });
  const tailwind = loadConfig(resolve(root, 'tailwind.config.ts'));
  const css = await postcss([tailwindcss({ ...tailwind, content: [
    { raw: fixture, extension: 'tsx' }, resolve(root, 'client/src/components/PayPalButton.tsx'),
    resolve(root, 'client/src/components/payments/**/*.tsx'), resolve(root, 'client/src/components/ui/**/*.tsx'),
    resolve(root, 'client/src/components/dashboard/marketplace-preview-section.tsx'),
    resolve(root, 'client/src/pages/dashboard/billing.tsx'),
    resolve(root, 'client/src/pages/dashboard/billing-details.tsx'),
    resolve(root, 'client/src/pages/dashboard/checkout.tsx')
  ] }), autoprefixer()]).process(await readFile(resolve(root, 'client/src/index.css'), 'utf8'), { from: resolve(root, 'client/src/index.css') });
  await writeFile(join(directory, 'app.css'), css.css);
  const html = '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"><link rel="stylesheet" href="/app.css"></head><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>';
  const assets = new Map([
    ['/app.js', ['text/javascript', await readFile(join(directory, 'app.js'))]],
    ['/app.css', ['text/css', await readFile(join(directory, 'app.css'))]]
  ]);
  server = createServer((request, response) => {
    const path = new URL(request.url, 'http://127.0.0.1').pathname;
    const asset = assets.get(path);
    response.setHeader('Content-Type', asset?.[0] || 'text/html');
    response.end(asset?.[1] || html);
  });
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || chromium.executablePath(), headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });

  for (const width of [1280, 390]) {
    const legacyTransaction = {
      transactionId: 'SYNTHETIC-LEGACY-ORDER', orderId: 'SYNTHETIC-INVOICE', status: 'PENDING',
      amount: 100000, amountFormatted: 'Rp 100.000', paymentMethod: 'qris', qrisString: 'SYNTHETIC-QR',
      planId: 'starter', planName: 'Starter', billingInterval: 'monthly', expiryTime: new Date(Date.now() + 120_000).toISOString(),
    };
    const legacyResponse = call => {
      const emptyLists = ['/api/subscription-plans','/api/promotions/active','/api/billing/transactions','/api/addon-configs',
        '/api/merchant/addons','/api/merchant/custom-invoices','/api/merchant/custom-plan-requests','/api/payments/pending'];
      if (emptyLists.includes(call.path)) return json([]);
      if (call.path === '/api/billing/status') return json({planId:'free',planName:'Free',status:'active',billingInterval:'monthly',conversationsUsed:0,conversationsLimit:100,supervisorsLimit:1,hasActiveSubscription:true});
      if (call.path === '/api/merchant/me' || call.path === '/api/merchant/synthetic-merchant') return json({id:'synthetic-merchant',companyName:'Synthetic merchant',email:'merchant@example.test'});
      if (call.path === '/api/billing/payment-confirmation-status') return json({hasPendingConfirmation:false});
      if (call.path === '/api/platform-settings') return json({});
      if (call.path === '/api/payments/readiness') return json({paypal:{ready:false},e2pay:{ready:false},subscriptionsEnabled:false});
      if (call.path === '/api/billing/ai-savings') return json({totalThisMonth:0,aiDeflected:0});
      if (call.path === '/api/billing/gateway-status') return json({configured:false,availableMethods:[]});
      if (call.path === '/api/exchange-rate') return json({rate:16000});
    };

    await scenario(width, 'Free plan does not offer paid automatic renewal', 'billing', call => {
      if (call.path === '/api/payments/readiness') return json({paypal:{ready:true},e2pay:{ready:false},subscriptionsEnabled:true});
      if (call.path === '/api/billing/pending-payment-details') return json({hasPendingPayment:false});
      return legacyResponse(call);
    }, async ({page,calls}) => {
      await expect.poll(()=>callsAt(calls,'/api/payments/readiness').length).toBe(1);
      await expect(page.getByTestId('card-paypal-auto-renewal')).toHaveCount(0);
      assert.equal(callsAt(calls,'/api/paypal/subscription/status').length,0);
    });

    const renewalBilling = {planId:'starter',planName:'Starter',status:'active',billingInterval:'monthly',conversationsUsed:0,conversationsLimit:2000,supervisorsLimit:1,hasActiveSubscription:true,currentPeriodEnd:'2030-01-31T05:00:00Z'};
    for (const [remoteStatus, provider, label] of [['ACTIVE','qris','Active'],['SUSPENDED','paypal','Suspended'],['UNAVAILABLE','paypal','Status unavailable']]) {
      await scenario(width, `Renewal status comes from PayPal: ${remoteStatus}, previous payment ${provider}`, 'billing', call => {
        if (call.path === '/api/billing/status') return json({...renewalBilling,paypalSubscriptionId:'I-RENEWAL',paymentProvider:provider});
        if (call.path === '/api/paypal/subscription/status') return remoteStatus === 'UNAVAILABLE' ? json({error:'Provider unavailable'},503) : json({subscriptionId:'I-RENEWAL',status:remoteStatus,nextBillingTime:'2030-01-31T05:00:00Z',lastPaymentStatus:remoteStatus==='SUSPENDED'?'failed':'pending',approveUrl:null});
        if (call.path === '/api/billing/pending-payment-details') return json({hasPendingPayment:false});
        return legacyResponse(call);
      }, async ({page,calls}) => {
        await expect(page.getByTestId('paypal-renewal-state')).toHaveText(label);
        const card=page.getByTestId('card-paypal-auto-renewal');
        if (remoteStatus === 'ACTIVE') await expect(page.getByTestId('text-paypal-next-billing-date')).toHaveText('Jan 31, 2030');
        else await expect(card.getByText('Auto-renewing monthly via PayPal',{exact:true})).toHaveCount(0);
        if (remoteStatus === 'SUSPENDED') await expect(page.getByTestId('text-paypal-last-payment-status')).toHaveText('failed');
        if (remoteStatus === 'UNAVAILABLE') await expect(page.getByTestId('paypal-subscription-status-panel')).toHaveCount(0);
        assert.equal(calls.some(call=>call.method!=='GET'),false);
      });
    }
    let renewalCancelled=false;
    await scenario(width, 'Renewal approval survives return without offering unsupported cancellation', 'billing', call => {
      if (call.path === '/api/billing/status') return json({...renewalBilling,paypalSubscriptionId:null,paymentProvider:'qris'});
      if (call.path === '/api/payments/readiness') return json({paypal:{ready:true},e2pay:{ready:false},subscriptionsEnabled:true});
      if (call.path === '/api/paypal/subscription/status') return json({subscriptionId:'I-PENDING',status:renewalCancelled?'CANCELLED':'APPROVAL_PENDING',approveUrl:renewalCancelled?null:'https://www.paypal.com/webapps/billing/subscriptions?ba_token=SYNTHETIC',lastPaymentStatus:'pending'});
      if (call.path === '/api/paypal/subscription/cancel') {renewalCancelled=true;return json({success:true});}
      if (call.path === '/api/billing/pending-payment-details') return json({hasPendingPayment:false});
      return legacyResponse(call);
    }, async ({page,calls}) => {
      await expect(page.getByTestId('button-resume-paypal-renewal')).toHaveAttribute('href','https://www.paypal.com/webapps/billing/subscriptions?ba_token=SYNTHETIC');
      await expect(page.getByTestId('paypal-renewal-state')).toHaveText('Pending Approval');
      await page.reload();
      await expect(page.getByTestId('button-resume-paypal-renewal')).toBeVisible();
      await expect(page.getByTestId('button-cancel-paypal-renewal')).toHaveCount(0);
      assert.equal(calls.some(call=>call.method!=='GET'),false);
    });
    await scenario(width, 'Active renewal cancellation refreshes the authoritative state', 'billing', call => {
      if (call.path === '/api/billing/status') return json({...renewalBilling,paypalSubscriptionId:renewalCancelled?null:'I-ACTIVE',paymentProvider:'paypal'});
      if (call.path === '/api/payments/readiness') return json({paypal:{ready:true},e2pay:{ready:false},subscriptionsEnabled:true});
      if (call.path === '/api/paypal/subscription/status') return json({subscriptionId:'I-ACTIVE',status:renewalCancelled?'CANCELLED':'ACTIVE',approveUrl:null,lastPaymentStatus:'succeeded'});
      if (call.path === '/api/paypal/subscription/cancel') {renewalCancelled=true;return json({success:true});}
      if (call.path === '/api/billing/pending-payment-details') return json({hasPendingPayment:false});
      return legacyResponse(call);
    }, async ({page,calls}) => {
      await expect(page.getByTestId('paypal-renewal-state')).toHaveText('Active');
      await page.getByTestId('button-cancel-paypal-renewal').click();
      await expect(page.getByTestId('button-enable-paypal-renewal')).toBeEnabled();
      assert.deepEqual(calls.filter(call=>call.method!=='GET').map(call=>call.path),['/api/paypal/subscription/cancel']);
    });

    for (const component of ['billing', 'billing_details']) {
      let reviewed = false;
      await scenario(width, `${component}: verified payment replaces pending instructions without a failure/retry notice`, component, call => {
        if (call.path === '/api/billing/pending-payment-details') return json(reviewed
          ? {hasPendingPayment:false,reason:'paid_review',reconciliationPending:true}
          : {hasPendingPayment:true,...legacyTransaction,status:'pending'});
        return legacyResponse(call);
      }, async ({ page, calls }) => {
        await expect.poll(() => callsAt(calls, '/api/billing/pending-payment-details').length).toBe(1);
        await expect(page.getByTestId('legacy-payment-review')).toHaveCount(0);
        reviewed = true;
        await page.getByRole('button', {name:'Refresh fixture payment',exact:true}).click();
        await expect(page.getByTestId('legacy-payment-review')).toContainText('Please do not pay again for this purchase.');
        await expect(page.getByText('Payment Unsuccessful', {exact:true})).toHaveCount(0);
        await expect(page.getByText('Your payment did not go through. Please try again.', {exact:true})).toHaveCount(0);
        await expect(page.getByTestId('button-cancel-pending-payment')).toHaveCount(0);
        assert.equal(calls.some(call => call.method !== 'GET'), false, 'Status refresh must not create or cancel a payment');
        await page.reload();
        await expect(page.getByTestId('legacy-payment-review')).toContainText('Payment received');
      });
    }

    await scenario(width, 'Checkout resume: verified payment remains in review past the old expiry', 'checkout', (call, calls) => {
      if (call.path === '/api/billing/payment-status/SYNTHETIC-LEGACY-ORDER') return json(callsAt(calls, call.path).length === 1
        ? {...legacyTransaction,expiryTime:new Date(Date.now()+5000).toISOString()}
        : {...legacyTransaction,status:'PAID_REVIEW',reconciliationPending:true});
      if (call.path === '/api/billing/pending-payment-details') return json({hasPendingPayment:false,reason:'paid_review',reconciliationPending:true});
      return legacyResponse(call);
    }, async ({ page, calls }) => {
      await expect(page.getByTestId('legacy-payment-review')).toContainText('Please do not pay again for this purchase.');
      const pollCount = callsAt(calls, '/api/billing/payment-status/SYNTHETIC-LEGACY-ORDER').length;
      await page.waitForTimeout(5500);
      await expect(page.getByTestId('legacy-payment-review')).toBeVisible();
      await expect(page.getByRole('button', {name:/Try Again|Create New Transaction/})).toHaveCount(0);
      await expect(page.getByText('Payment Expired', {exact:true})).toHaveCount(0);
      assert.equal(callsAt(calls, '/api/billing/payment-status/SYNTHETIC-LEGACY-ORDER').length,pollCount,'Review must stop payment polling');
      assert.equal(calls.some(call => call.method !== 'GET'),false,'Resume must not create another payment');
    }, {resume:'SYNTHETIC-LEGACY-ORDER'});

    await scenario(width, 'Billing return: a review response does not claim subscription activation', 'billing', call => {
      if (call.path === '/api/billing/sync') return json({synced:false,status:'paid_review',reconciliationPending:true,message:'Payment received; entitlement confirmation is pending'});
      if (call.path === '/api/billing/pending-payment-details') return json({hasPendingPayment:false,reason:'paid_review',reconciliationPending:true});
      return legacyResponse(call);
    }, async ({ page, calls }) => {
      await expect(page.getByTestId('legacy-payment-review')).toContainText('Payment received');
      await expect.poll(() => callsAt(calls,'/api/billing/sync').length).toBe(1);
      await expect(page.getByText('Subscription activated!',{exact:true})).toHaveCount(0);
      await expect(page.getByText(/plan has been upgraded|payment was successful/i)).toHaveCount(0);
      assert.deepEqual(calls.filter(call=>call.method==='POST').map(call=>call.path),['/api/billing/sync']);
    }, {success:'true'});

    await scenario(width, 'PayPal disabled: no SDK or order', 'paypal', call => {
      if (call.path === '/api/paypal/setup') return json({ error: 'PayPal is disabled pending configuration' }, 503);
    }, async ({ page, calls, sdkRequests }) => {
      await expect(page.getByRole('status')).toHaveText('PayPal is disabled pending configuration');
      assert.equal(sdkRequests.length, 0);
      assert.equal(callsAt(calls, '/api/paypal/order').length, 0);
      assertIdentity(calls, '/api/payments/quote', 'paypal', 1);
    });

    await scenario(width, 'PayPal live completion: server quote and stable idempotency', 'paypal', call => {
      if (call.path === '/api/paypal/setup') return json({ clientId: 'synthetic-public-client', mode: 'live' });
      if (call.path === '/api/paypal/order') return json({ id: orderId });
      if (call.path === `/api/paypal/order/${orderId}/capture`) return json({ status: 'COMPLETED', sandbox: false });
    }, async ({ page, calls, sdkRequests }) => {
      await expect(page.getByText('Total charged: $119.00 USD for 12 months', { exact: true })).toBeVisible();
      await page.getByRole('button', { name: 'Mock PayPal checkout', exact: true }).click();
      await expect(page.getByRole('status')).toHaveText('Payment confirmed.');
      assertIdentity(calls, '/api/paypal/order', 'paypal', 2);
      assertIdentity(calls, '/api/payments/quote', 'paypal', 1);
      const capture = callsAt(calls, `/api/paypal/order/${orderId}/capture`);
      assert.equal(capture.length, 1); assert.equal(capture[0].method, 'POST'); assert.equal(capture[0].body, undefined);
      assert.equal(await page.evaluate(() => window.__paymentResults.success.length), 1);
      assert.equal(sdkRequests.length, 1);
      const sdk = new URL(sdkRequests[0]);
      assert.equal(sdk.searchParams.get('client-id'), 'synthetic-public-client');
      assert.equal(sdk.searchParams.get('currency'), 'USD'); assert.equal(sdk.searchParams.get('intent'), 'capture');
    });

    await scenario(width, 'PayPal capture recovery: 202 stays pending', 'paypal', call => {
      if (call.path === '/api/paypal/setup') return json({ clientId: 'synthetic-public-client', mode: 'live' });
      if (call.path === '/api/paypal/order') return json({ id: orderId });
      if (call.path.endsWith('/capture')) return json({ error: 'Synthetic uncertain capture' }, 503);
      if (call.path.endsWith('/recover')) return json({ status: 'PENDING' }, 202);
    }, async ({ page, calls }) => {
      await page.getByRole('button', { name: 'Mock PayPal checkout', exact: true }).click();
      await expect(page.getByRole('status')).toContainText('Payment is awaiting confirmation.');
      assert.equal(await page.evaluate(() => window.__paymentResults.success.length), 0);
      assert.equal(callsAt(calls, `/api/paypal/order/${orderId}/capture`).length, 1);
      const recovery = callsAt(calls, `/api/paypal/order/${orderId}/recover`);
      assert.equal(recovery.length, 1); assert.equal(recovery[0].method, 'POST');
    });

    await scenario(width, 'PayPal sandbox: no live-success callback', 'paypal', call => {
      if (call.path === '/api/paypal/setup') return json({ clientId: 'synthetic-sandbox-client', mode: 'sandbox' });
      if (call.path === '/api/paypal/order') return json({ id: orderId });
      if (call.path.endsWith('/capture')) return json({ status: 'COMPLETED', sandbox: true });
    }, async ({ page }) => {
      await expect(page.getByText('Sandbox checkout — no live purchase', { exact: true })).toBeVisible();
      await page.getByRole('button', { name: 'Mock PayPal checkout', exact: true }).click();
      await expect(page.getByRole('status')).toHaveText('Sandbox payment confirmed. Your live plan and balance were not changed.');
      assert.equal(await page.evaluate(() => window.__paymentResults.success.length), 0);
    });

    await scenario(width, 'E2Pay not ready: disabled checkout', 'e2pay', call => {
      if (call.path === '/api/payments/readiness') return json({ e2pay: { ready: false, mode: 'sandbox' } });
    }, async ({ page, calls }) => {
      await expect(page.getByRole('status')).toContainText('E2Pay is being prepared.');
      await expect(page.getByRole('button', { name: 'Continue to E2Pay', exact: true })).toBeDisabled();
      assert.equal(callsAt(calls, '/api/e2pay/order').length, 0);
      assertIdentity(calls, '/api/payments/quote', 'e2pay', 1);
    });

    const hosted = { mode: 'sandbox', action: 'https://pg-sandbox.e2pay.co.id/RMS/pay/SYNTHETIC/', fields: { orderid: 'SYNTHETIC-E2-ORDER', amount: '1785000', currency: 'IDR', vcode: 'synthetic-signature' } };
    await scenario(width, 'E2Pay ready: verified hosted POST and server fields', 'e2pay', call => {
      if (call.path === '/api/payments/readiness') return json({ e2pay: { ready: true, mode: 'sandbox' } });
      if (call.path === '/api/e2pay/order') return json(hosted);
    }, async ({ page, calls }) => {
      await expect(page.getByText('Total charged: Rp 1.785.000 for 12 months', { exact: true })).toBeVisible();
      await page.getByRole('button', { name: 'Continue to E2Pay', exact: true }).click();
      await expect.poll(() => page.evaluate(() => window.__paymentResults.forms.length)).toBe(1);
      const [form] = await page.evaluate(() => window.__paymentResults.forms);
      assert.deepEqual(form, { action: hosted.action, method: 'POST', enctype: 'application/x-www-form-urlencoded', fields: hosted.fields, allHidden: true });
      assertIdentity(calls, '/api/e2pay/order', 'e2pay', 1);
      assertIdentity(calls, '/api/payments/quote', 'e2pay', 1);
      assert.equal(new URL(page.url()).origin, origin, 'The synthetic form must never navigate to a provider');
    });

    const unsafeActions = [
      { ...hosted, action: 'https://checkout.example.invalid/RMS/pay/SYNTHETIC/' },
      { ...hosted, action: 'https://pg-sandbox.e2pay.co.id/other/SYNTHETIC/' },
      { ...hosted, mode: 'live' }
    ];
    await scenario(width, 'E2Pay rejects wrong host, path, and environment', 'e2pay', (call, calls) => {
      if (call.path === '/api/payments/readiness') return json({ e2pay: { ready: true, mode: 'sandbox' } });
      if (call.path === '/api/e2pay/order') return json(unsafeActions[callsAt(calls, call.path).length - 1]);
    }, async ({ page, calls }) => {
      const button = page.getByRole('button', { name: 'Continue to E2Pay', exact: true });
      for (let attempt = 1; attempt <= unsafeActions.length; attempt++) {
        await button.click();
        await expect.poll(() => callsAt(calls, '/api/e2pay/order').length).toBe(attempt);
        await expect(button).toBeEnabled();
        await expect(page.getByRole('status')).toHaveText('E2Pay checkout URL could not be verified');
      }
      assert.equal(await page.evaluate(() => window.__paymentResults.forms.length), 0);
      assertIdentity(calls, '/api/e2pay/order', 'e2pay', 3);
    });

    await scenario(width, 'Recovery UI: pending 202 and E2Pay notification', 'recovery', call => {
      if (call.path === '/api/payments/pending') return json([
        { id: 'synthetic-paypal', product_name: 'Pro plan', provider: 'paypal', mode: 'live', provider_order_id: orderId },
        { id: 'synthetic-e2', product_name: 'Pro plan', provider: 'e2pay', mode: 'sandbox', provider_order_id: 'SYNTHETIC-E2-ORDER' }
      ]);
      if (call.path.endsWith('/recover')) return json({ status: 'PENDING' }, 202);
    }, async ({ page, calls }) => {
      await expect(page.getByText('Awaiting E2Pay notification', { exact: true })).toBeVisible();
      await page.getByRole('button', { name: 'Check confirmation', exact: true }).click();
      await expect(page.getByRole('status')).toHaveText('Awaiting payment confirmation.');
      await expect(page.getByText('Payment confirmed.', { exact: true })).toHaveCount(0);
      const recovery = callsAt(calls, `/api/paypal/order/${orderId}/recover`);
      assert.equal(recovery.length, 1); assert.equal(recovery[0].method, 'POST');
      assert.equal(calls.some(call => call.path.startsWith('/api/e2pay/order')), false);
    });

    let configured = false;
    await scenario(width, 'Provider settings: readiness, migration gate, explicit credential test', 'settings', call => {
      if (call.path === '/api/admin/payment/providers') return json({
        paypal: { ready: configured, configured, enabled: configured, mode: 'sandbox', missing: configured ? [] : ['PAYPAL_CLIENT_ID'] },
        e2pay: { ready: false, configured: false, enabled: false, mode: 'sandbox', missing: ['E2PAY_MERCHANT_ID'] },
        schemaReady: configured, subscriptionsEnabled: false, receiptsEnabled: false, pendingReceipts: 0, legacyPaymentsToReview: 0
      });
      if (call.path === '/api/admin/payment/paypal/test') return json({ message: 'Synthetic sandbox credentials verified' });
    }, async ({ page, calls }) => {
      const button = page.getByRole('button', { name: 'Verify PayPal credentials', exact: true });
      await expect(button).toBeDisabled();
      await expect(page.getByText('Not ready', { exact: true })).toHaveCount(2);
      await expect(page.getByText('The payment database migration is required.', { exact: true })).toBeVisible();
      assert.equal(callsAt(calls, '/api/admin/payment/paypal/test').length, 0);
      configured = true;
      await page.reload();
      await expect(button).toBeEnabled();
      await expect(page.getByText('Ready', { exact: true })).toHaveCount(1);
      await expect(page.getByText('Not ready', { exact: true })).toHaveCount(1);
      await button.click();
      await expect(page.getByRole('status')).toHaveText('Synthetic sandbox credentials verified');
      const tests = callsAt(calls, '/api/admin/payment/paypal/test');
      assert.equal(tests.length, 1); assert.equal(tests[0].method, 'POST');
    });

    await scenario(width, 'Marketplace popup: unconfigured crypto cannot open payment instructions', 'marketplace', call => {
      if (call.path === '/api/paypal/setup') return json({ error: 'Synthetic PayPal setup remains disabled' }, 503);
    }, async ({ page, calls, sdkRequests }) => {
      const dialog = page.getByRole('dialog');
      const cryptoButton = page.getByTestId('button-payment-method-crypto');
      const buy = page.getByTestId('button-buy-popup-booster-conversations_2k');
      await expect(dialog).toBeVisible();
      await expect(cryptoButton).toBeDisabled();
      await expect(cryptoButton).toContainText('menunggu konfigurasi');
      await expect(cryptoButton).toHaveAttribute('title', 'Menunggu konfigurasi wallet terverifikasi');
      await expect(buy).toHaveText('Beli via PayPal');
      // A physical click on the disabled selector must not switch the payment method.
      await cryptoButton.click({ force: true });
      await expect(buy).toHaveText('Beli via PayPal');
      await expect(page.locator('[data-testid^="button-copy-crypto-"]')).toHaveCount(0);
      await expect(page.getByTestId('input-crypto-txhash')).toHaveCount(0);
      await expect(page.getByTestId('button-submit-crypto-proof')).toHaveCount(0);
      await expect(page.getByTestId('marketplace-crypto-unavailable')).toHaveCount(0);
      const visibleText = await dialog.innerText();
      assert.doesNotMatch(visibleText, /\b(?:0x[a-fA-F0-9]{40}|bc1[a-z0-9]{25,90}|[1-9A-HJ-NP-Za-km-z]{32,44})\b/, 'No payable wallet address should be visible');
      assert.equal(calls.length, 0, 'Opening or attempting disabled crypto must not start any payment request');
      await buy.click();
      await expect(page.getByRole('status')).toHaveText('Synthetic PayPal setup remains disabled');
      assert.equal(sdkRequests.length, 0);
      assert.equal(calls.some(call => /\/(?:initiate-payment|confirm-payment)$/.test(call.path)), false);
      assert.equal(calls.some(call => call.body?.paymentMethod === 'crypto'), false);
      assert.deepEqual(calls.map(call => call.path), ['/api/payments/quote', '/api/paypal/setup']);
      assert.equal(calls[0].body.provider, 'paypal');
      assert.equal(await page.evaluate(() => window.__paymentResults.forms.length), 0);
    });
  }
  assert.equal(passed, 40);
  console.log(`PASS ${passed}/40 payment browser scenarios; desktop 1280px and mobile 390px; all provider/API responses synthetic.`);
} finally {
  clearTimeout(timeout);
  await browser?.close();
  if (server) { server.closeAllConnections(); await new Promise(resolveClose => server.close(resolveClose)); }
  await rm(directory, { recursive: true, force: true });
}
