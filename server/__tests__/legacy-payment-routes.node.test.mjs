import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

// Exercise the actual registered handlers without booting unrelated services.
// Real provider identity/state transitions are covered by the PostgreSQL suite;
// these checks cover ownership and truthful HTTP responses at every retained
// route, with unexpected entitlement writes rejected by the storage fixture.
const source = ts.createSourceFile('routes.ts',
  readFileSync(new URL('../routes.ts', import.meta.url), 'utf8'),
  ts.ScriptTarget.Latest, true);
function matchingNodes(predicate) {
  const matches = [];
  function visit(node) {
    if (predicate(node)) matches.push(node);
    ts.forEachChild(node, visit);
  }
  visit(source);
  return matches;
}
function evaluate(code, bindings = {}) {
  const { outputText } = ts.transpileModule(code, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  return runInNewContext(outputText, { console, ...bindings }, { timeout: 1000 });
}
function routeHandler(method, path, bindings = {}) {
  const registrations = matchingNodes(node =>
    ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
    && node.expression.expression.getText(source) === 'app'
    && node.expression.name.text === method
    && ts.isStringLiteral(node.arguments[0]) && node.arguments[0].text === path);
  assert.equal(registrations.length, 1, `${method.toUpperCase()} ${path} has one handler`);
  return evaluate(`(${registrations[0].arguments.at(-1).getText(source)})`, bindings);
}
const addonParsers = matchingNodes(node => ts.isFunctionDeclaration(node)
  && node.name?.text === 'parseAddonGatewayFields');
assert.equal(addonParsers.length, 1);
const parseAddonGatewayFields = evaluate(`(${addonParsers[0].getText(source)})`);
function response() {
  return {
    statusCode: 200,
    body: undefined,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}
function boundedStorage(allowed) {
  return new Proxy(allowed, {
    get(target, key) {
      if (key in target) return target[key];
      return () => { throw new Error(`Unexpected storage operation: ${String(key)}`); };
    },
  });
}
const request = {
  params: { transactionId: 'legacy-1' },
  session: { merchantId: 'merchant-1' },
  query: {},
};
const stored = {
  id: 'row-1', merchantId: 'merchant-1', externalId: 'legacy-1', amount: 100000,
  status: 'pending', currency: 'IDR', subscriptionMonths: 1,
  gatewayResponse: { type: 'addon', addonType: 'appointment_scheduling' },
};
const review = { ...stored, status: 'paid_review', paidAt: new Date('2026-12-01T12:00:00Z') };
const merchantRoutes = [
  '/api/billing/payment-status/:transactionId',
  '/api/billing/check-payment/:transactionId',
  '/api/merchant/addons/payment-status/:transactionId',
];
for (const path of merchantRoutes) {
  test(`${path} reports verified funds pending review without activating a product`, async () => {
    let polls = 0;
    const storage = boundedStorage({ getPaymentTransactionByExternalId: async () => stored });
    const pollLegacyMerchantPayment = async (id, owner) => {
      assert.equal(id, 'legacy-1');
      assert.equal(owner, 'merchant-1');
      polls++;
      return { transaction: review, verified: true };
    };
    const res = response();
    await routeHandler('get', path, { storage, pollLegacyMerchantPayment, parseAddonGatewayFields })(request, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.status, 'PAID_REVIEW');
    assert.equal(res.body.reconciliationPending, true);
    if (path.includes('/addons/')) assert.equal(res.body.isAddonActive, false);
    assert.equal(polls, 1);
  });

  test(`${path} rejects another merchant's transaction before polling`, async () => {
    let polls = 0;
    const storage = boundedStorage({
      getPaymentTransactionByExternalId: async () => ({ ...stored, merchantId: 'other-owner' }),
    });
    const res = response();
    await routeHandler('get', path, {
      storage,
      pollLegacyMerchantPayment: async () => { polls++; throw new Error('Foreign transaction was polled'); },
      parseAddonGatewayFields,
    })(request, res);
    assert.equal(res.statusCode, 404);
    assert.equal(polls, 0);
  });
}

test('billing sync does not claim activation for a payment requiring reconciliation', async () => {
  let cleanup = 0;
  const storage = boundedStorage({
    getMerchant: async () => ({ id: 'merchant-1', pendingTransactionId: 'legacy-1' }),
  });
  const res = response();
  await routeHandler('post', '/api/billing/sync', {
    storage,
    pollLegacyMerchantPayment: async () => ({ transaction: review }),
    clearClosedLegacyPendingPayment: async (owner, id) => {
      assert.equal(owner, 'merchant-1'); assert.equal(id, 'legacy-1'); cleanup++;
    },
  })(request, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.synced, false);
  assert.equal(res.body.status, 'paid_review');
  assert.equal(res.body.reconciliationPending, true);
  assert.equal(cleanup, 1);
});

for (const concurrentExpiry of [false, true]) {
  test(`pending details preserve payment review ${concurrentExpiry ? 'when expiry races a callback' : 'without attempting expiry'}`, async () => {
    const row = {
      ...stored,
      expiresAt: new Date(Date.now() - 60000),
      createdAt: new Date(Date.now() - 120000),
    };
    let expiry = 0;
    const storage = boundedStorage({
      getMerchant: async () => ({ id: 'merchant-1', pendingTransactionId: 'legacy-1' }),
      getPaymentTransactionByExternalId: async () => row,
    });
    const res = response();
    await routeHandler('get', '/api/billing/pending-payment-details', {
      storage,
      pollLegacyMerchantPayment: async () => ({ transaction: concurrentExpiry ? row : review }),
      clearClosedLegacyPendingPayment: async () => {},
      expireLegacyMerchantPayment: async () => { expiry++; return review; },
    })(request, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.hasPendingPayment, false);
    assert.equal(res.body.reason, 'paid_review');
    assert.equal(res.body.reconciliationPending, true);
    assert.equal(expiry, concurrentExpiry ? 1 : 0);
  });
}

test('coin status preserves verified payment without inventing a coin credit', async () => {
  const order = { orderId: 'coin-1', status: 'PENDING', amount: 100000, creditedAt: null };
  const res = response();
  await routeHandler('get', '/api/payment/status', {
    storage: boundedStorage({ getCoinOrderByOrderId: async () => order }),
    pollLegacyCoinOrder: async () => ({ ...order, status: 'PAID_BUT_NOT_CREDITED', paidAt: new Date() }),
  })({ query: { order_id: 'coin-1' } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.status, 'PAID_BUT_NOT_CREDITED');
  assert.equal(res.body.credited_at, null);
  assert.equal(res.body.reconciliationPending, true);
});

test('billing refresh exposes payment review while the subscription stays inactive', async () => {
  const merchant = {
    id: 'merchant-1', pendingTransactionId: 'legacy-1', subscriptionPlanId: 'free',
    subscriptionStatus: 'inactive', conversationsUsed: 0,
  };
  const plan = { name: 'Free', conversationsLimit: 10, agentsLimit: 1, supervisorsLimit: 1, sourcesLimit: 1, domainsLimit: 1 };
  let polls = 0;
  const storage = boundedStorage({
    getMerchant: async () => merchant,
    getPaymentTransactionByExternalId: async () => stored,
    getAgents: async () => [],
    getSupervisorsByMerchant: async () => [],
    getMerchantDomains: async () => [],
    getSources: async () => [],
    getSessionsByMerchant: async () => [],
  });
  const res = response();
  await routeHandler('get', '/api/billing/status', {
    storage,
    merchantBillingPlan: value => value,
    getEffectiveSubscriptionPlan: async () => plan,
    pollLegacyMerchantPayment: async () => { polls++; return { transaction: review }; },
  })({ ...request, query: { refresh: 'true' } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.pendingTransaction.status, 'PAID_REVIEW');
  assert.equal(res.body.pendingTransaction.reconciliationPending, true);
  assert.equal(res.body.hasActiveSubscription, false);
  assert.equal(polls, 1);
});
