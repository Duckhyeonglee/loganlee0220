/**
 * Logan Lee 음악 라운지 — Pi U2A 결제 Worker 단위 테스트
 *
 * 실행:   node worker/test.mjs        (또는  node --test worker/test.mjs )
 * 요구:   Node.js 18 이상 (내장 fetch / Request / Response 사용). 외부 패키지 없음.
 *
 * Pi API는 globalThis.fetch 를 mock 으로 바꿔 가짜 서버를 흉내 낸다.
 * 아래 DUMMY_KEY 는 테스트 전용 가짜 문자열이며 실제 키가 아니다.
 * 실제 키는 Cloudflare Secret `PI_NETWORK_API_KEY` 로만 주입된다.
 */
import test from "node:test";
import assert from "node:assert/strict";
import worker, { CATALOG, isAllowedOrigin, normalizeApiKey } from "./worker.js";

const DUMMY_KEY = "dummy-test-key-not-real";
const ENV = { PI_NETWORK_API_KEY: DUMMY_KEY };
const WORKER_URL = "https://logan-lee-pi-payments.example.workers.dev";
const PAGES_ORIGIN = "https://duckhyeonglee.github.io";
const PINET_ORIGIN = "https://loganlee8912.pinet.com";

/* ------------------------------------------------------------------ */
/* Mock Pi API                                                         */
/* ------------------------------------------------------------------ */

function respondJson(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

class MockPi {
  constructor(payments = []) {
    this.payments = new Map(payments.map((p) => [p.identifier, structuredClone(p)]));
    this.calls = [];
    this.originalFetch = null;
    this.failApprove = false;
    this.failComplete = false;
    this.failGet = false;
  }

  install() {
    this.originalFetch = globalThis.fetch;
    globalThis.fetch = async (input, init = {}) => {
      const url = typeof input === "string" ? input : input.url;
      const method = (init.method || "GET").toUpperCase();
      const headers = new Headers(init.headers || {});
      const bodyText = typeof init.body === "string" ? init.body : null;
      this.calls.push({ url, method, headers, bodyText });

      if (!url.startsWith("https://api.minepi.com/v2/payments/")) {
        throw new Error("unexpected fetch URL in test: " + url);
      }
      if (headers.get("Authorization") !== "Key " + DUMMY_KEY) {
        return respondJson({ error: "unauthorized" }, 401);
      }

      const rel = url.slice("https://api.minepi.com/v2".length);
      const m = rel.match(/^\/payments\/([^/]+)(\/approve|\/complete)?$/);
      if (!m) return respondJson({ error: "not found" }, 404);

      const id = decodeURIComponent(m[1]);
      const action = m[2] || "";
      const payment = this.payments.get(id);
      if (!payment) return respondJson({ error: "Payment not found" }, 404);

      if (!action && method === "GET") {
        if (this.failGet) return respondJson({ error: "upstream exploded" }, 500);
        return respondJson(payment, 200);
      }
      if (action === "/approve" && method === "POST") {
        if (this.failApprove) return respondJson({ error: "approve upstream failure" }, 500);
        payment.status.developer_approved = true;
        return respondJson(payment, 200);
      }
      if (action === "/complete" && method === "POST") {
        if (this.failComplete) return respondJson({ error: "complete upstream failure" }, 500);
        const body = JSON.parse(bodyText || "{}");
        if (!body.txid) return respondJson({ error: "txid is required" }, 400);
        if (payment.transaction && payment.transaction.txid && payment.transaction.txid !== body.txid) {
          return respondJson({ error: "txid mismatch" }, 400);
        }
        if (!payment.transaction) payment.transaction = { txid: body.txid, verified: true };
        payment.status.developer_completed = true;
        return respondJson(payment, 200);
      }
      return respondJson({ error: "method not allowed" }, 405);
    };
    return this;
  }

  restore() {
    if (this.originalFetch) globalThis.fetch = this.originalFetch;
    this.originalFetch = null;
  }

  posts() {
    return this.calls.filter((c) => c.method === "POST");
  }
}

function useMock(t, payments = []) {
  const mock = new MockPi(payments).install();
  t.after(() => mock.restore());
  return mock;
}

function makePayment(overrides = {}) {
  return {
    identifier: "pay_1234567890abcdef",
    amount: 0.5,
    memo: "Logan Lee 음악 라운지 응원 (0.5 Pi)",
    direction: "user_to_app",
    metadata: { productId: "tip-0.5" },
    status: {
      developer_approved: false,
      transaction_verified: false,
      developer_completed: false,
      cancelled: false,
      user_cancelled: false,
    },
    transaction: null,
    ...overrides,
  };
}

async function callWorker({ method = "GET", path = "/health", origin, body, rawBody, env = ENV } = {}) {
  const headers = new Headers();
  if (origin) headers.set("Origin", origin);
  let payload;
  if (rawBody !== undefined) {
    headers.set("Content-Type", "application/json");
    payload = rawBody;
  } else if (body !== undefined) {
    headers.set("Content-Type", "application/json");
    payload = JSON.stringify(body);
  }
  const request = new Request(WORKER_URL + path, { method, headers, body: payload });
  const response = await worker.fetch(request, env, {});
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch (_e) {
    json = null;
  }
  return { response, text, json, headers: response.headers };
}

/* ------------------------------------------------------------------ */
/* /health                                                             */
/* ------------------------------------------------------------------ */

test("GET /health: configured=true when PI_NETWORK_API_KEY is set, adds CORS only for allowed origin", async () => {
  const r = await callWorker({ path: "/health", origin: PAGES_ORIGIN });
  assert.equal(r.response.status, 200);
  assert.deepEqual(r.json, {
    ok: true,
    service: "logan-lee-pi-payments",
    configured: true,
  });
  assert.equal(r.headers.get("Access-Control-Allow-Origin"), PAGES_ORIGIN);
  assert.equal(r.headers.get("Vary"), "Origin");
  assert.equal(r.headers.get("Cache-Control"), "no-store");
  assert.ok(!r.text.includes(DUMMY_KEY), "response must never contain the API key");

  const noOrigin = await callWorker({ path: "/health" });
  assert.equal(noOrigin.response.status, 200);
  assert.equal(noOrigin.headers.get("Access-Control-Allow-Origin"), null);
  assert.equal(noOrigin.headers.get("Vary"), "Origin");
});

test("GET /health: configured=false and still 200 when PI_NETWORK_API_KEY is missing", async () => {
  const r = await callWorker({ path: "/health", env: {} });
  assert.equal(r.response.status, 200);
  assert.equal(r.json.configured, false);
  assert.equal(r.json.service, "logan-lee-pi-payments");
});

test("GET /health: trailing slash normalized; wrong method → 405", async () => {
  const slash = await callWorker({ path: "/health/" });
  assert.equal(slash.response.status, 200);
  assert.equal(slash.json.ok, true);

  const post = await callWorker({ method: "POST", path: "/health" });
  assert.equal(post.response.status, 405);
  assert.equal(post.json.error, "METHOD_NOT_ALLOWED");
});

/* ------------------------------------------------------------------ */
/* CORS                                                                */
/* ------------------------------------------------------------------ */

test("CORS: allowlist exact + *.pinet.com / *.minepi.com, rejects look-alikes and http", () => {
  const allowed = [
    "https://duckhyeonglee.github.io",
    "https://loganlee8912.pinet.com",
    "https://foo.pinet.com",
    "https://sub.app.minepi.com",
    "https://pinet.com",
    "https://minepi.com",
  ];
  for (const o of allowed) assert.equal(isAllowedOrigin(o), true, "should allow " + o);

  const blocked = [
    "",
    "null",
    "http://loganlee8912.pinet.com",
    "http://duckhyeonglee.github.io",
    "https://evil.example",
    "https://pinet.com.evil.example",
    "https://evilpinet.com",
    "https://evil-minepi.com",
    "https://duckhyeonglee.github.io.evil.example",
    "https://duckhyeonglee.github.io:8443",
    "https://foo.pinet.com:8443",
    "https://user@foo.pinet.com",
    "https://foo.pinet.com/path",
    "https://pinet.co",
    "https://notpinet.com",
  ];
  for (const o of blocked) assert.equal(isAllowedOrigin(o), false, "should block " + o);
});

test("CORS preflight OPTIONS: allowed origin gets 204 + echoed ACAO (never *), blocked gets 403 without ACAO", async () => {
  for (const origin of [PAGES_ORIGIN, PINET_ORIGIN, "https://app.minepi.com"]) {
    const r = await callWorker({ method: "OPTIONS", path: "/api/payments/approve", origin });
    assert.equal(r.response.status, 204);
    assert.equal(r.headers.get("Access-Control-Allow-Origin"), origin);
    assert.notEqual(r.headers.get("Access-Control-Allow-Origin"), "*");
    assert.equal(r.headers.get("Vary"), "Origin");
    assert.match(r.headers.get("Access-Control-Allow-Methods"), /POST/);
    assert.match(r.headers.get("Access-Control-Allow-Headers"), /Content-Type/i);
  }

  const blocked = await callWorker({
    method: "OPTIONS",
    path: "/api/payments/approve",
    origin: "https://evil.example",
  });
  assert.equal(blocked.response.status, 403);
  assert.equal(blocked.headers.get("Access-Control-Allow-Origin"), null);
  assert.equal(blocked.json.error, "ORIGIN_NOT_ALLOWED");
});

test("CORS: non-OPTIONS request from disallowed origin is rejected with 403 and no ACAO", async (t) => {
  const mock = useMock(t, [makePayment()]);
  const r = await callWorker({
    method: "POST",
    path: "/api/payments/approve",
    origin: "https://pinet.com.evil.example",
    body: { paymentId: "pay_1234567890abcdef" },
  });
  assert.equal(r.response.status, 403);
  assert.equal(r.json.error, "ORIGIN_NOT_ALLOWED");
  assert.equal(r.headers.get("Access-Control-Allow-Origin"), null);
  assert.equal(mock.calls.length, 0, "must not call Pi API for disallowed origin");
});

/* ------------------------------------------------------------------ */
/* approve                                                             */
/* ------------------------------------------------------------------ */

test("approve: valid tip-0.5 U2A payment is fetched, verified and approved", async (t) => {
  const mock = useMock(t, [makePayment()]);
  const r = await callWorker({
    method: "POST",
    path: "/api/payments/approve",
    origin: PINET_ORIGIN,
    body: { paymentId: "pay_1234567890abcdef" },
  });
  assert.equal(r.response.status, 200);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.alreadyApproved, false);
  assert.equal(r.json.productId, "tip-0.5");
  assert.equal(r.json.status.developer_approved, true);
  assert.equal(r.headers.get("Access-Control-Allow-Origin"), PINET_ORIGIN);
  assert.equal(mock.payments.get("pay_1234567890abcdef").status.developer_approved, true);
  assert.deepEqual(
    mock.calls.map((c) => c.method + " " + c.url.replace("https://api.minepi.com/v2", "")),
    [
      "GET /payments/pay_1234567890abcdef",
      "POST /payments/pay_1234567890abcdef/approve",
    ]
  );
  assert.equal(mock.calls[0].headers.get("Authorization"), "Key " + DUMMY_KEY);
  assert.ok(!r.text.includes(DUMMY_KEY), "response must never contain the API key");
});

test("approve: amount tampering (productId tip-0.5 but amount 0.05) → 400 AMOUNT_MISMATCH, no approve call", async (t) => {
  const mock = useMock(t, [makePayment({ amount: 0.05 })]);
  const r = await callWorker({
    method: "POST",
    path: "/api/payments/approve",
    body: { paymentId: "pay_1234567890abcdef" },
  });
  assert.equal(r.response.status, 400);
  assert.equal(r.json.error, "AMOUNT_MISMATCH");
  assert.equal(mock.posts().length, 0);
  assert.equal(mock.payments.get("pay_1234567890abcdef").status.developer_approved, false);
});

test("approve: wrong direction (app_to_user) → 400 UNSUPPORTED_DIRECTION", async (t) => {
  const mock = useMock(t, [makePayment({ direction: "app_to_user" })]);
  const r = await callWorker({
    method: "POST",
    path: "/api/payments/approve",
    body: { paymentId: "pay_1234567890abcdef" },
  });
  assert.equal(r.response.status, 400);
  assert.equal(r.json.error, "UNSUPPORTED_DIRECTION");
  assert.equal(mock.posts().length, 0);
});

test("approve: unknown productId and prototype keys → 400 UNKNOWN_PRODUCT", async (t) => {
  const mock = useMock(t);
  for (const productId of ["tip-100", "__proto__", "constructor", "toString", ""]) {
    mock.payments.set("pay_1234567890abcdef", makePayment({ metadata: { productId } }));
    const r = await callWorker({
      method: "POST",
      path: "/api/payments/approve",
      body: { paymentId: "pay_1234567890abcdef" },
    });
    assert.equal(r.response.status, 400, "productId=" + productId);
    assert.equal(r.json.error, "UNKNOWN_PRODUCT", "productId=" + productId);
  }
  assert.equal(mock.posts().length, 0);
});

test("approve: missing metadata → 400 UNKNOWN_PRODUCT", async (t) => {
  const mock = useMock(t, [makePayment({ metadata: null })]);
  const r = await callWorker({
    method: "POST",
    path: "/api/payments/approve",
    body: { paymentId: "pay_1234567890abcdef" },
  });
  assert.equal(r.response.status, 400);
  assert.equal(r.json.error, "UNKNOWN_PRODUCT");
});

test("approve: invalid paymentId (path tricks, short, missing) → 400 INVALID_PAYMENT_ID, no Pi API call", async (t) => {
  const mock = useMock(t, [makePayment()]);
  const bad = ["", "abc", "../payments/other", "pay 123 456", "pay_1234567890abcdef/approve", "a".repeat(129), null, 123];
  for (const paymentId of bad) {
    const r = await callWorker({
      method: "POST",
      path: "/api/payments/approve",
      body: { paymentId },
    });
    assert.equal(r.response.status, 400, "paymentId=" + String(paymentId));
    assert.equal(r.json.error, "INVALID_PAYMENT_ID", "paymentId=" + String(paymentId));
  }
  assert.equal(mock.calls.length, 0);
});

test("approve: already developer_approved → idempotent success without POST approve", async (t) => {
  const payment = makePayment();
  payment.status.developer_approved = true;
  const mock = useMock(t, [payment]);
  const r = await callWorker({
    method: "POST",
    path: "/api/payments/approve",
    body: { paymentId: "pay_1234567890abcdef" },
  });
  assert.equal(r.response.status, 200);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.alreadyApproved, true);
  assert.equal(mock.posts().length, 0);
  assert.equal(mock.calls.length, 1);
});

test("approve: payment not found upstream → 404 PAYMENT_NOT_FOUND", async (t) => {
  useMock(t, []);
  const r = await callWorker({
    method: "POST",
    path: "/api/payments/approve",
    body: { paymentId: "pay_missing_000000" },
  });
  assert.equal(r.response.status, 404);
  assert.equal(r.json.error, "PAYMENT_NOT_FOUND");
});

test("approve: cancelled payment → 409 PAYMENT_CANCELLED", async (t) => {
  const payment = makePayment();
  payment.status.user_cancelled = true;
  const mock = useMock(t, [payment]);
  const r = await callWorker({
    method: "POST",
    path: "/api/payments/approve",
    body: { paymentId: "pay_1234567890abcdef" },
  });
  assert.equal(r.response.status, 409);
  assert.equal(r.json.error, "PAYMENT_CANCELLED");
  assert.equal(mock.posts().length, 0);
});

test("approve: upstream 500 → 502 PI_API_ERROR, never leaks API key", async (t) => {
  const mock = useMock(t, [makePayment()]);
  mock.failApprove = true;
  const r = await callWorker({
    method: "POST",
    path: "/api/payments/approve",
    body: { paymentId: "pay_1234567890abcdef" },
  });
  assert.equal(r.response.status, 502);
  assert.equal(r.json.error, "PI_API_ERROR");
  assert.equal(r.json.upstreamStatus, 500);
  assert.ok(!r.text.includes(DUMMY_KEY));
});

test("approve: malformed JSON body → 400 INVALID_JSON", async () => {
  const r = await callWorker({
    method: "POST",
    path: "/api/payments/approve",
    rawBody: "{not json",
  });
  assert.equal(r.response.status, 400);
  assert.equal(r.json.error, "INVALID_JSON");
});

/* ------------------------------------------------------------------ */
/* complete                                                            */
/* ------------------------------------------------------------------ */

const TXID = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";

test("complete: approved payment with on-chain txid is completed", async (t) => {
  const payment = makePayment();
  payment.status.developer_approved = true;
  payment.transaction = { txid: TXID, verified: true };
  const mock = useMock(t, [payment]);

  const r = await callWorker({
    method: "POST",
    path: "/api/payments/complete",
    origin: PAGES_ORIGIN,
    body: { paymentId: "pay_1234567890abcdef", txid: TXID },
  });
  assert.equal(r.response.status, 200);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.alreadyCompleted, false);
  assert.equal(r.json.txid, TXID);
  assert.equal(r.json.status.developer_completed, true);
  assert.equal(mock.payments.get("pay_1234567890abcdef").status.developer_completed, true);
  const completeCall = mock.posts().find((c) => c.url.endsWith("/complete"));
  assert.ok(completeCall, "complete POST must be sent");
  assert.deepEqual(JSON.parse(completeCall.bodyText), { txid: TXID });
});

test("complete: txid mismatch with payment.transaction.txid → 400 TXID_MISMATCH, no complete call", async (t) => {
  const payment = makePayment();
  payment.status.developer_approved = true;
  payment.transaction = { txid: TXID, verified: true };
  const mock = useMock(t, [payment]);

  const r = await callWorker({
    method: "POST",
    path: "/api/payments/complete",
    body: { paymentId: "pay_1234567890abcdef", txid: "b".repeat(64) },
  });
  assert.equal(r.response.status, 400);
  assert.equal(r.json.error, "TXID_MISMATCH");
  assert.equal(mock.posts().length, 0);
});

test("complete: txid comparison is case-insensitive", async (t) => {
  const payment = makePayment();
  payment.status.developer_approved = true;
  payment.transaction = { txid: TXID.toLowerCase(), verified: true };
  const mock = useMock(t, [payment]);
  const r = await callWorker({
    method: "POST",
    path: "/api/payments/complete",
    body: { paymentId: "pay_1234567890abcdef", txid: TXID.toUpperCase() },
  });
  assert.equal(r.response.status, 200);
  assert.equal(r.json.alreadyCompleted, false);
  assert.equal(mock.payments.get("pay_1234567890abcdef").status.developer_completed, true);
});

test("complete: already developer_completed → idempotent success without POST complete", async (t) => {
  const payment = makePayment();
  payment.status.developer_approved = true;
  payment.status.developer_completed = true;
  payment.transaction = { txid: TXID, verified: true };
  const mock = useMock(t, [payment]);

  const r = await callWorker({
    method: "POST",
    path: "/api/payments/complete",
    body: { paymentId: "pay_1234567890abcdef", txid: TXID },
  });
  assert.equal(r.response.status, 200);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.alreadyCompleted, true);
  assert.equal(r.json.txid, TXID);
  assert.equal(mock.posts().length, 0);
});

test("complete: invalid/missing txid → 400 INVALID_TXID, no Pi API call", async (t) => {
  const mock = useMock(t, [makePayment()]);
  for (const txid of ["", "short", "tx id with space", "../tx", "z".repeat(129), null]) {
    const r = await callWorker({
      method: "POST",
      path: "/api/payments/complete",
      body: { paymentId: "pay_1234567890abcdef", txid },
    });
    assert.equal(r.response.status, 400, "txid=" + String(txid));
    assert.equal(r.json.error, "INVALID_TXID", "txid=" + String(txid));
  }
  assert.equal(mock.calls.length, 0);
});

test("complete: amount tampering → 400 AMOUNT_MISMATCH, no complete call", async (t) => {
  const payment = makePayment({ amount: 2.5 });
  payment.status.developer_approved = true;
  payment.transaction = { txid: TXID, verified: true };
  const mock = useMock(t, [payment]);
  const r = await callWorker({
    method: "POST",
    path: "/api/payments/complete",
    body: { paymentId: "pay_1234567890abcdef", txid: TXID },
  });
  assert.equal(r.response.status, 400);
  assert.equal(r.json.error, "AMOUNT_MISMATCH");
  assert.equal(mock.posts().length, 0);
});

/* ------------------------------------------------------------------ */
/* incomplete                                                          */
/* ------------------------------------------------------------------ */

test("incomplete: unapproved payment with transaction.txid is recovered (approve then complete in order)", async (t) => {
  const payment = makePayment();
  payment.transaction = { txid: TXID, verified: true };
  const mock = useMock(t, [payment]);

  const r = await callWorker({
    method: "POST",
    path: "/api/payments/incomplete",
    body: { payment: { identifier: "pay_1234567890abcdef", transaction: { txid: TXID } } },
  });
  assert.equal(r.response.status, 200);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.approved, true);
  assert.equal(r.json.alreadyApproved, false);
  assert.equal(r.json.completed, true);
  assert.equal(r.json.alreadyCompleted, false);
  assert.equal(r.json.awaitingTxid, false);

  assert.deepEqual(
    mock.calls.map((c) => c.method + " " + c.url.replace("https://api.minepi.com/v2", "")),
    [
      "GET /payments/pay_1234567890abcdef",
      "POST /payments/pay_1234567890abcdef/approve",
      "POST /payments/pay_1234567890abcdef/complete",
    ]
  );
  const state = mock.payments.get("pay_1234567890abcdef");
  assert.equal(state.status.developer_approved, true);
  assert.equal(state.status.developer_completed, true);
});

test("incomplete: approved but not completed → only complete is called", async (t) => {
  const payment = makePayment();
  payment.status.developer_approved = true;
  payment.transaction = { txid: TXID, verified: true };
  const mock = useMock(t, [payment]);

  const r = await callWorker({
    method: "POST",
    path: "/api/payments/incomplete",
    body: { payment: { identifier: "pay_1234567890abcdef", transaction: { txid: TXID } } },
  });
  assert.equal(r.response.status, 200);
  assert.equal(r.json.alreadyApproved, true);
  assert.equal(r.json.completed, true);
  assert.equal(r.json.alreadyCompleted, false);
  assert.equal(mock.posts().length, 1);
  assert.ok(mock.posts()[0].url.endsWith("/complete"));
});

test("incomplete: no txid available → approves only, reports awaitingTxid", async (t) => {
  const payment = makePayment();
  const mock = useMock(t, [payment]);

  const r = await callWorker({
    method: "POST",
    path: "/api/payments/incomplete",
    body: { payment: { identifier: "pay_1234567890abcdef" } },
  });
  assert.equal(r.response.status, 200);
  assert.equal(r.json.approved, true);
  assert.equal(r.json.completed, false);
  assert.equal(r.json.awaitingTxid, true);
  assert.equal(mock.posts().length, 1);
  assert.ok(mock.posts()[0].url.endsWith("/approve"));
  assert.equal(mock.payments.get("pay_1234567890abcdef").status.developer_completed, false);
});

test("incomplete: already approved and completed → no POST calls, idempotent", async (t) => {
  const payment = makePayment();
  payment.status.developer_approved = true;
  payment.status.developer_completed = true;
  payment.transaction = { txid: TXID, verified: true };
  const mock = useMock(t, [payment]);

  const r = await callWorker({
    method: "POST",
    path: "/api/payments/incomplete",
    body: { payment: { identifier: "pay_1234567890abcdef", transaction: { txid: TXID } } },
  });
  assert.equal(r.response.status, 200);
  assert.equal(r.json.alreadyApproved, true);
  assert.equal(r.json.alreadyCompleted, true);
  assert.equal(r.json.completed, true);
  assert.equal(mock.posts().length, 0);
});

test("incomplete: client-sent payment object is not trusted; server copy must match catalog", async (t) => {
  const payment = makePayment({ amount: 99 }); // 서버 쪽 금액이 카탈로그와 다름
  payment.transaction = { txid: TXID, verified: true };
  const mock = useMock(t, [payment]);
  const r = await callWorker({
    method: "POST",
    path: "/api/payments/incomplete",
    body: {
      payment: {
        identifier: "pay_1234567890abcdef",
        amount: 0.5,
        direction: "user_to_app",
        metadata: { productId: "tip-0.5" },
        transaction: { txid: TXID },
      },
    },
  });
  assert.equal(r.response.status, 400);
  assert.equal(r.json.error, "AMOUNT_MISMATCH");
  assert.equal(mock.posts().length, 0);
});

test("incomplete: missing payment.identifier → 400 INVALID_PAYMENT_ID, no Pi API call", async (t) => {
  const mock = useMock(t, []);
  const r = await callWorker({
    method: "POST",
    path: "/api/payments/incomplete",
    body: { payment: {} },
  });
  assert.equal(r.response.status, 400);
  assert.equal(r.json.error, "INVALID_PAYMENT_ID");
  assert.equal(mock.calls.length, 0);
});

/* ------------------------------------------------------------------ */
/* API 키 미설정 / 라우팅 / 키 미노출                                   */
/* ------------------------------------------------------------------ */

test("missing PI_NETWORK_API_KEY: approve / complete / incomplete → 503 and no Pi API call", async (t) => {
  const mock = useMock(t, [makePayment()]);
  const calls = [
    { path: "/api/payments/approve", body: { paymentId: "pay_1234567890abcdef" } },
    { path: "/api/payments/complete", body: { paymentId: "pay_1234567890abcdef", txid: TXID } },
    { path: "/api/payments/incomplete", body: { payment: { identifier: "pay_1234567890abcdef" } } },
  ];
  for (const c of calls) {
    for (const env of [
      {},
      { PI_NETWORK_API_KEY: "" },
      { PI_NETWORK_API_KEY: null },
      { PI_NETWORK_API_KEY: "   " },
      { PI_NETWORK_API_KEY: "\r\n\t " },
      { PI_NETWORK_API_KEY: "Key " },
      { PI_NETWORK_API_KEY: "  Key  \n" },
    ]) {
      const r = await callWorker({ method: "POST", path: c.path, body: c.body, env });
      assert.equal(r.response.status, 503, c.path + " " + JSON.stringify(env));
      assert.equal(r.json.error, "PI_NETWORK_API_KEY_NOT_CONFIGURED", c.path);
    }
  }
  assert.equal(mock.calls.length, 0);
});

/* ------------------------------------------------------------------ */
/* API 키 정규화 (앞뒤 공백·줄바꿈·Key 접두사)                          */
/* ------------------------------------------------------------------ */

test("normalizeApiKey: trims whitespace/newlines, strips one leading 'Key ' prefix, empty for blank", () => {
  const cases = [
    [DUMMY_KEY, DUMMY_KEY],
    ["  " + DUMMY_KEY + "  ", DUMMY_KEY],
    ["\n" + DUMMY_KEY + "\r\n", DUMMY_KEY],
    ["\t " + DUMMY_KEY + "\n", DUMMY_KEY],
    ["Key " + DUMMY_KEY, DUMMY_KEY],
    ["  Key   " + DUMMY_KEY + " \n", DUMMY_KEY],
    ["key " + DUMMY_KEY, DUMMY_KEY],
    ["KEY\t" + DUMMY_KEY + "\r\n", DUMMY_KEY],
    ["\nKey " + DUMMY_KEY + "\n", DUMMY_KEY],
    ["Key " + DUMMY_KEY + " trailer", DUMMY_KEY + " trailer"], // 앞쪽 접두사 하나만 제거
    ["   ", ""],
    ["\r\n\t ", ""],
    ["Key ", ""],
    ["  Key  \n", ""],
    ["", ""],
    [null, ""],
    [undefined, ""],
  ];
  for (const [input, expected] of cases) {
    assert.equal(
      normalizeApiKey({ PI_NETWORK_API_KEY: input }),
      expected,
      "input=" + JSON.stringify(input)
    );
  }
  assert.equal(normalizeApiKey({}), "");
  assert.equal(normalizeApiKey(null), "");
  assert.equal(normalizeApiKey({ PI_NETWORK_API_KEY: 12345 }), "");
});

test("GET /health: configured=true for padded / newline / 'Key '-prefixed key, never leaks the key", async () => {
  for (const value of [
    "  " + DUMMY_KEY + "  ",
    "\n" + DUMMY_KEY + "\r\n",
    "Key " + DUMMY_KEY,
    "  Key   " + DUMMY_KEY + "\n",
    "\tKEY\r\n" + DUMMY_KEY,
  ]) {
    const r = await callWorker({ path: "/health", env: { PI_NETWORK_API_KEY: value } });
    assert.equal(r.response.status, 200, JSON.stringify(value));
    assert.equal(r.json.configured, true, JSON.stringify(value));
    assert.ok(!r.text.includes(DUMMY_KEY), "response must never contain the API key");
  }
});

test("approve: padded / newline / 'Key '-prefixed PI_NETWORK_API_KEY is normalized before calling Pi", async (t) => {
  const envs = [
    "  " + DUMMY_KEY + "  ",
    "\n" + DUMMY_KEY + "\r\n",
    "Key " + DUMMY_KEY,
    "  Key   " + DUMMY_KEY + " \r\n",
  ];
  for (const value of envs) {
    const mock = useMock(t, [makePayment()]);
    const r = await callWorker({
      method: "POST",
      path: "/api/payments/approve",
      body: { paymentId: "pay_1234567890abcdef" },
      env: { PI_NETWORK_API_KEY: value },
    });
    assert.equal(r.response.status, 200, JSON.stringify(value) + " → " + r.text);
    assert.equal(r.json.ok, true, JSON.stringify(value));
    assert.equal(r.json.alreadyApproved, false, JSON.stringify(value));
    assert.equal(mock.calls.length, 2, JSON.stringify(value));
    for (const call of mock.calls) {
      assert.equal(call.headers.get("Authorization"), "Key " + DUMMY_KEY, JSON.stringify(value));
    }
    assert.ok(!r.text.includes(DUMMY_KEY), "response must never contain the API key");
  }
});

test("unknown route → 404; wrong method on payment routes → 405", async () => {
  const notFound = await callWorker({ path: "/api/payments/unknown" });
  assert.equal(notFound.response.status, 404);
  assert.equal(notFound.json.error, "NOT_FOUND");

  for (const path of ["/api/payments/approve", "/api/payments/complete", "/api/payments/incomplete"]) {
    const r = await callWorker({ method: "GET", path });
    assert.equal(r.response.status, 405, path);
    assert.equal(r.json.error, "METHOD_NOT_ALLOWED", path);
  }
});

test("CATALOG matches the brief (4 products with exact amounts and memos)", () => {
  assert.deepEqual(Object.keys(CATALOG).sort(), ["custom-song-3", "tip-0.1", "tip-0.5", "tip-1"]);
  assert.equal(CATALOG["tip-0.1"].amount, 0.1);
  assert.equal(CATALOG["tip-0.1"].memo, "Logan Lee 음악 라운지 응원 (0.1 Pi)");
  assert.equal(CATALOG["tip-0.5"].amount, 0.5);
  assert.equal(CATALOG["tip-0.5"].memo, "Logan Lee 음악 라운지 응원 (0.5 Pi)");
  assert.equal(CATALOG["tip-1"].amount, 1);
  assert.equal(CATALOG["tip-1"].memo, "Logan Lee 음악 라운지 응원 (1 Pi)");
  assert.equal(CATALOG["custom-song-3"].amount, 3);
  assert.equal(CATALOG["custom-song-3"].memo, "Logan Lee 맞춤 노래 제작 신청 (3 Pi)");
});

test("all payment flows: no response body or serialized output contains the API key", async (t) => {
  const payment = makePayment();
  payment.status.developer_approved = true;
  payment.transaction = { txid: TXID, verified: true };
  useMock(t, [payment]);

  const responses = await Promise.all([
    callWorker({ path: "/health", origin: PAGES_ORIGIN }),
    callWorker({ method: "POST", path: "/api/payments/approve", body: { paymentId: "pay_1234567890abcdef" } }),
    callWorker({ method: "POST", path: "/api/payments/complete", body: { paymentId: "pay_1234567890abcdef", txid: TXID } }),
    callWorker({ method: "POST", path: "/api/payments/incomplete", body: { payment: { identifier: "pay_1234567890abcdef" } } }),
    callWorker({ method: "POST", path: "/api/payments/approve", body: { paymentId: "bad id" } }),
  ]);
  for (const r of responses) {
    assert.ok(!r.text.includes(DUMMY_KEY), "leaked key in: " + r.text);
  }
});
