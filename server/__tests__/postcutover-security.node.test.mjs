import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import jwt from "jsonwebtoken";
import ts from "typescript";
import { getTopupJwtSecret } from "../topupTokenSecurity.ts";
import { backgroundJobsEnabled } from "../backgroundJobs.ts";

const key = "UNIT_TEST_ONLY_0123456789abcdef".repeat(3);

// Execute the registered handler without importing the full application or
// allowing database/provider calls. This also detects duplicate registrations.
function routeHandler(method, path, bindings = {}) {
  const source = ts.createSourceFile("routes.ts",
    readFileSync(new URL("../routes.ts", import.meta.url), "utf8"),
    ts.ScriptTarget.Latest, true);
  const handlers = [];
  function visit(node) {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
        && node.expression.expression.getText(source) === "app"
        && node.expression.name.text === method
        && ts.isStringLiteral(node.arguments[0]) && node.arguments[0].text === path) {
      handlers.push(node.arguments.at(-1));
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  assert.equal(handlers.length, 1, `${method.toUpperCase()} ${path} has one handler`);
  const { outputText } = ts.transpileModule(`(${handlers[0].getText(source)})`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
      esModuleInterop: true },
  });
  return runInNewContext(outputText, bindings, { timeout: 1000 });
}

function response() {
  return {
    statusCode: 200,
    body: undefined,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

test("missing or weak top-up JWT secrets fail closed", () => {
  assert.equal(getTopupJwtSecret({}), null);
  assert.equal(getTopupJwtSecret({ JWT_SECRET: "" }), null);
  assert.equal(getTopupJwtSecret({ JWT_SECRET: "short" }), null);
  assert.equal(getTopupJwtSecret({ JWT_SECRET: key + " " }), null);
  assert.equal(getTopupJwtSecret({ JWT_SECRET: key }), key);
});

test("top-up JWT requires HS256 and expires after 30 minutes", () => {
  const secret = getTopupJwtSecret({ JWT_SECRET: key });
  assert.ok(secret);
  const token = jwt.sign({ type: "topup_session", site_id: "test" }, secret,
    { algorithm: "HS256", expiresIn: "30m" });
  const [head] = token.split(".");
  const header = JSON.parse(Buffer.from(head, "base64url").toString());
  assert.equal(header.alg, "HS256");
  const payload = jwt.verify(token, secret, { algorithms: ["HS256"] });
  assert.equal(payload.type, "topup_session");
  assert.equal(payload.exp - payload.iat, 1800);
  assert.throws(() => jwt.verify(token, "wrong", { algorithms: ["HS256"] }));
});

test("retained top-up token routes fail closed before signing or verifying without a key", async () => {
  let jwtCalls = 0;
  const forbiddenJwt = () => { jwtCalls++; throw new Error("JWT operation without a key"); };
  const bindings = {
    getTopupJwtSecret: () => getTopupJwtSecret({}),
    require(name) {
      assert.equal(name, "jsonwebtoken");
      return { sign: forbiddenJwt, verify: forbiddenJwt };
    },
    storage: {
      getWidgetSiteBySiteKey: async () => ({ id: "site", merchantId: "merchant",
        siteCode: "site-code", isActive: true, isTopupEnabled: true }),
      getMerchant: async () => ({ id: "merchant" }),
      getCurrentDomain: async () => ({ domain: "example.test" }),
    },
  };
  for (const [method, path, req] of [
    ["post", "/api/start-topup", { body: { site_key: "site-key", user_id: "user" } }],
    ["get", "/api/topup/verify", { query: { token: "test-token" } }],
  ]) {
    const handler = routeHandler(method, path, bindings);
    const res = response();
    await handler(req, res);
    assert.equal(res.statusCode, 503, path);
    assert.equal(res.body.error, "Top-up temporarily unavailable", path);
  }
  assert.equal(jwtCalls, 0);
});

test("retired top-up creation rejects requests without database or payment-provider access", async () => {
  const handler = routeHandler("post", "/api/payment/create-order");
  const res = response();
  await handler({ body: { token: "old-token", amount: 25000 } }, res);
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.code, "TOPUP_PAYMENTS_UNAVAILABLE");
});

test("registered token routes issue thirty-minute HS256 sessions and reject other algorithms", async () => {
  const site = { id: "site", merchantId: "merchant", siteCode: "site-code",
    siteName: "Test site", isActive: true, isTopupEnabled: true };
  const bindings = {
    getTopupJwtSecret: () => getTopupJwtSecret({ JWT_SECRET: key }),
    require(name) { assert.equal(name, "jsonwebtoken"); return jwt; },
    process: { env: { PAYMENT_BASE_URL: "https://payments.example.test" } },
    storage: {
      getWidgetSiteBySiteKey: async () => site,
      getWidgetSite: async () => site,
      getMerchant: async () => ({ id: "merchant" }),
      getCurrentDomain: async () => ({ domain: "example.test" }),
      getTopupNominals: async () => [],
    },
  };
  const start = routeHandler("post", "/api/start-topup", bindings);
  const started = response();
  await start({ body: { site_key: "site-key", user_id: "user" } }, started);
  assert.equal(started.statusCode, 200);
  const token = started.body.token;
  const decoded = jwt.verify(token, key, { algorithms: ["HS256"] });
  assert.equal(decoded.type, "topup_session");
  assert.equal(decoded.exp - decoded.iat, 1800);

  const verify = routeHandler("get", "/api/topup/verify", bindings);
  const verified = response();
  await verify({ query: { token } }, verified);
  assert.equal(verified.statusCode, 200);
  assert.equal(verified.body.success, true);

  const unsupported = jwt.sign({ type: "topup_session", merchant_id: "merchant",
    site_id: "site" }, key, { algorithm: "HS384", expiresIn: "30m" });
  const rejected = response();
  await verify({ query: { token: unsupported } }, rejected);
  assert.equal(rejected.statusCode, 401);
  assert.equal(rejected.body.error, "Invalid token");
});

test("Railway background jobs remain disabled unless explicitly enabled", () => {
  assert.equal(backgroundJobsEnabled({ RAILWAY_PROJECT_ID: "test" }), false);
  assert.equal(backgroundJobsEnabled({ RAILWAY_PROJECT_ID: "test", ENABLE_BACKGROUND_JOBS: "false" }), false);
  assert.equal(backgroundJobsEnabled({ RAILWAY_PROJECT_ID: "test", ENABLE_BACKGROUND_JOBS: "true" }), true);
});
