/**
 * Logan Lee 음악 라운지 — Pi Network user_to_app (U2A) 결제 서버
 *
 * Cloudflare Workers 무료 플랜용 단일 파일 Worker. 외부 npm 의존성 없음.
 * Cloudflare 대시보드의 Worker 에디터에 이 파일 내용을 그대로 붙여넣어도 동작한다.
 *
 * 비밀값
 *   - Pi 서버 API 키는 Cloudflare Secret 환경변수 `PI_NETWORK_API_KEY` 로만 받는다.
 *   - 이 파일 어디에도 키 값을 적지 않으며, 응답·로그·에러 메시지에 키를 출력하지 않는다.
 *
 * 엔드포인트
 *   GET  /health                    → { ok, service, configured }
 *   POST /api/payments/approve      { paymentId }
 *   POST /api/payments/complete     { paymentId, txid }
 *   POST /api/payments/incomplete   { payment: { identifier, transaction?: { txid } } }
 *
 * 서버 소유 상품 카탈로그(CATALOG)와 결제의 metadata.productId·amount를 대조해
 * 금액이 다르면 승인/완료하지 않는다.
 */

export const SERVICE_NAME = "logan-lee-pi-payments";

/** 서버가 진실의 원천인 상품 카탈로그. 프론트엔드는 metadata.productId 로 이 키를 보낸다. */
export const CATALOG = Object.freeze({
  "tip-0.1": Object.freeze({ amount: 0.1, memo: "Logan Lee 음악 라운지 응원 (0.1 Pi)" }),
  "tip-0.5": Object.freeze({ amount: 0.5, memo: "Logan Lee 음악 라운지 응원 (0.5 Pi)" }),
  "tip-1": Object.freeze({ amount: 1, memo: "Logan Lee 음악 라운지 응원 (1 Pi)" }),
  "custom-song-3": Object.freeze({ amount: 3, memo: "Logan Lee 맞춤 노래 제작 신청 (3 Pi)" }),
});

const PI_API_BASE = "https://api.minepi.com/v2";

/** 정확히 일치시킬 Origin (경로·포트 변형 불허) */
const EXACT_ALLOWED_ORIGINS = Object.freeze([
  "https://duckhyeonglee.github.io",
  "https://loganlee8912.pinet.com",
]);

/** *.pinet.com, *.minepi.com (Pi 가 호스팅하는 앱 도메인). apex 도메인은 https만 허용. */
const WILDCARD_BASE_DOMAINS = Object.freeze(["pinet.com", "minepi.com"]);

const MAX_BODY_BYTES = 64 * 1024;
const ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;

/* ------------------------------------------------------------------ */
/* CORS                                                                */
/* ------------------------------------------------------------------ */

/**
 * 요청 Origin이 허용 목록과 정확히/패턴 일치할 때만 true.
 * wildcard "*" 는 절대 반환하지 않는다.
 */
export function isAllowedOrigin(origin) {
  if (typeof origin !== "string" || origin.length === 0 || origin.length > 256) return false;
  if (origin === "null") return false;

  let url;
  try {
    url = new URL(origin);
  } catch (_e) {
    return false;
  }
  if (url.protocol !== "https:") return false;
  if (url.username || url.password) return false;
  if (url.port && url.port !== "443") return false;
  if (url.search || url.hash) return false;
  if (url.pathname !== "/") return false;

  const normalized = url.origin;
  if (EXACT_ALLOWED_ORIGINS.includes(normalized)) return true;

  const host = url.hostname.toLowerCase();
  for (const base of WILDCARD_BASE_DOMAINS) {
    if (host === base) return true;
    if (host.endsWith("." + base) && host.length > base.length + 1) return true;
  }
  return false;
}

function corsHeadersFor(origin) {
  const headers = {
    Vary: "Origin",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
  };
  if (origin && isAllowedOrigin(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return headers;
}

/* ------------------------------------------------------------------ */
/* 공통 응답/요청 유틸                                                 */
/* ------------------------------------------------------------------ */

function jsonResponse(body, status, origin, extraHeaders) {
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    Vary: "Origin",
  };
  if (origin && isAllowedOrigin(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  if (extraHeaders) {
    for (const key of Object.keys(extraHeaders)) headers[key] = extraHeaders[key];
  }
  return new Response(JSON.stringify(body), { status, headers });
}

function errorResponse(err, origin) {
  const body = { ok: false, error: err.error || "ERROR" };
  if (typeof err.upstreamStatus === "number") body.upstreamStatus = err.upstreamStatus;
  if (typeof err.upstreamMessage === "string" && err.upstreamMessage.length > 0) {
    body.upstreamMessage = err.upstreamMessage.slice(0, 200);
  }
  return jsonResponse(body, err.status || 500, origin);
}

/**
 * env.PI_NETWORK_API_KEY 를 정규화한다.
 *   - 앞뒤 공백·줄바꿈(.trim()) 제거
 *   - 복사·붙여넣기 실수로 앞에 붙은 `Key ` 접두사(/^Key\s+/i) 제거 후 다시 trim
 * 설정이 없거나 문자열이 아니면 빈 문자열을 돌려준다.
 * 반환값(키)은 절대 로그·에러·응답에 담지 않는다.
 */
export function normalizeApiKey(env) {
  if (!env || typeof env.PI_NETWORK_API_KEY !== "string") return "";
  let key = env.PI_NETWORK_API_KEY.trim();
  if (/^Key\s+/i.test(key)) key = key.replace(/^Key\s+/i, "").trim();
  // "Key " 처럼 접두사만 붙여넣은 경우(trim 후 "Key"만 남음)도 미설정으로 본다.
  if (/^Key$/i.test(key)) key = "";
  return key;
}

function hasApiKey(env) {
  return normalizeApiKey(env).length > 0;
}

function isValidId(value) {
  return typeof value === "string" && ID_PATTERN.test(value);
}

function amountsEqual(a, b) {
  const numA = Number(a);
  const numB = Number(b);
  if (!Number.isFinite(numA) || !Number.isFinite(numB)) return false;
  // Pi는 소수점 8자리(1e-8 Pi) 단위까지 다룬다. 부동소수점 오차를 피하려고 정수로 올려 비교.
  const scaledA = Math.round(numA * 1e8);
  const scaledB = Math.round(numB * 1e8);
  return scaledA === scaledB;
}

function normalizeStatus(st) {
  const s = st && typeof st === "object" ? st : {};
  return {
    developer_approved: s.developer_approved === true,
    transaction_verified: s.transaction_verified === true,
    developer_completed: s.developer_completed === true,
    cancelled: s.cancelled === true,
    user_cancelled: s.user_cancelled === true,
  };
}

async function readJsonBody(request) {
  const declaredLength = Number(request.headers.get("Content-Length"));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    return { error: "BODY_TOO_LARGE", status: 413 };
  }
  let text;
  try {
    text = await request.text();
  } catch (_e) {
    return { error: "INVALID_BODY", status: 400 };
  }
  if (typeof text !== "string" || text.length === 0) {
    return { error: "INVALID_BODY", status: 400 };
  }
  if (text.length > MAX_BODY_BYTES) {
    return { error: "BODY_TOO_LARGE", status: 413 };
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (_e) {
    return { error: "INVALID_JSON", status: 400 };
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return { error: "INVALID_BODY", status: 400 };
  }
  return { data };
}

/* ------------------------------------------------------------------ */
/* Pi Network API                                                      */
/* ------------------------------------------------------------------ */

/**
 * Pi 서버 API 호출. Authorization 헤더에 env.PI_NETWORK_API_KEY 를 붙이지만
 * 그 값은 반환값·에러·로그 어디에도 담지 않는다.
 */
async function piRequest(env, method, path, body) {
  const headers = {
    Authorization: "Key " + normalizeApiKey(env),
    Accept: "application/json",
  };
  const init = { method, headers };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }

  let res;
  try {
    res = await fetch(PI_API_BASE + path, init);
  } catch (_networkError) {
    return { ok: false, status: 502, data: null, unreachable: true };
  }

  let text = "";
  try {
    text = await res.text();
  } catch (_e) {
    text = "";
  }
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch (_e) {
      data = null;
    }
  }
  return { ok: res.ok, status: res.status, data, unreachable: false };
}

function piUpstreamError(res) {
  let upstreamMessage;
  if (res.data && typeof res.data === "object") {
    if (typeof res.data.error === "string") upstreamMessage = res.data.error;
    else if (typeof res.data.message === "string") upstreamMessage = res.data.message;
  }
  return {
    ok: false,
    status: res.unreachable ? 502 : 502,
    error: res.unreachable ? "PI_API_UNREACHABLE" : "PI_API_ERROR",
    upstreamStatus: typeof res.status === "number" && res.status > 0 ? res.status : undefined,
    upstreamMessage,
  };
}

async function fetchPiPayment(env, paymentId) {
  const res = await piRequest(env, "GET", "/payments/" + encodeURIComponent(paymentId));
  if (res.unreachable) return piUpstreamError(res);
  if (res.status === 404) return { ok: false, status: 404, error: "PAYMENT_NOT_FOUND" };
  if (!res.ok) return piUpstreamError(res);
  if (!res.data || typeof res.data !== "object") {
    return { ok: false, status: 502, error: "PI_API_BAD_RESPONSE" };
  }
  return { ok: true, payment: res.data };
}

/**
 * Pi가 돌려준 결제를 서버 카탈로그와 대조한다.
 * direction === "user_to_app", metadata.productId ∈ CATALOG, amount 일치, 취소되지 않음.
 */
function inspectPayment(payment) {
  if (!payment || typeof payment !== "object") {
    return { ok: false, status: 502, error: "PI_API_BAD_RESPONSE" };
  }
  if (payment.direction !== "user_to_app") {
    return { ok: false, status: 400, error: "UNSUPPORTED_DIRECTION" };
  }
  const metadata =
    payment.metadata && typeof payment.metadata === "object" ? payment.metadata : null;
  const productId = metadata ? metadata.productId : undefined;
  if (
    typeof productId !== "string" ||
    !Object.prototype.hasOwnProperty.call(CATALOG, productId)
  ) {
    return { ok: false, status: 400, error: "UNKNOWN_PRODUCT" };
  }
  const item = CATALOG[productId];
  if (!amountsEqual(payment.amount, item.amount)) {
    return { ok: false, status: 400, error: "AMOUNT_MISMATCH" };
  }
  const status = normalizeStatus(payment.status);
  if (status.cancelled || status.user_cancelled) {
    return { ok: false, status: 409, error: "PAYMENT_CANCELLED" };
  }
  return { ok: true, productId, item, status };
}

/* ------------------------------------------------------------------ */
/* 핸들러                                                              */
/* ------------------------------------------------------------------ */

function handleHealth(env, origin) {
  return jsonResponse(
    { ok: true, service: SERVICE_NAME, configured: hasApiKey(env) },
    200,
    origin
  );
}

async function handleApprove(request, env, origin) {
  if (!hasApiKey(env)) {
    return errorResponse({ status: 503, error: "PI_NETWORK_API_KEY_NOT_CONFIGURED" }, origin);
  }
  const parsed = await readJsonBody(request);
  if (parsed.error) {
    return errorResponse({ status: parsed.status, error: parsed.error }, origin);
  }
  const paymentId = parsed.data.paymentId;
  if (!isValidId(paymentId)) {
    return errorResponse({ status: 400, error: "INVALID_PAYMENT_ID" }, origin);
  }

  const fetched = await fetchPiPayment(env, paymentId);
  if (!fetched.ok) return errorResponse(fetched, origin);
  const payment = fetched.payment;

  const check = inspectPayment(payment);
  if (!check.ok) return errorResponse(check, origin);

  if (check.status.developer_approved === true) {
    return jsonResponse(
      {
        ok: true,
        paymentId,
        productId: check.productId,
        alreadyApproved: true,
        status: check.status,
      },
      200,
      origin
    );
  }

  const res = await piRequest(
    env,
    "POST",
    "/payments/" + encodeURIComponent(paymentId) + "/approve"
  );
  if (!res.ok) return errorResponse(piUpstreamError(res), origin);

  const updatedStatus =
    res.data && typeof res.data === "object" && res.data.status
      ? normalizeStatus(res.data.status)
      : { ...check.status, developer_approved: true };

  return jsonResponse(
    {
      ok: true,
      paymentId,
      productId: check.productId,
      alreadyApproved: false,
      status: updatedStatus,
    },
    200,
    origin
  );
}

async function handleComplete(request, env, origin) {
  if (!hasApiKey(env)) {
    return errorResponse({ status: 503, error: "PI_NETWORK_API_KEY_NOT_CONFIGURED" }, origin);
  }
  const parsed = await readJsonBody(request);
  if (parsed.error) {
    return errorResponse({ status: parsed.status, error: parsed.error }, origin);
  }
  const paymentId = parsed.data.paymentId;
  const txid = parsed.data.txid;
  if (!isValidId(paymentId)) {
    return errorResponse({ status: 400, error: "INVALID_PAYMENT_ID" }, origin);
  }
  if (!isValidId(txid)) {
    return errorResponse({ status: 400, error: "INVALID_TXID" }, origin);
  }

  const fetched = await fetchPiPayment(env, paymentId);
  if (!fetched.ok) return errorResponse(fetched, origin);
  const payment = fetched.payment;

  const check = inspectPayment(payment);
  if (!check.ok) return errorResponse(check, origin);

  const onChainTxid =
    payment.transaction && typeof payment.transaction === "object"
      ? payment.transaction.txid
      : undefined;

  if (check.status.developer_completed === true) {
    return jsonResponse(
      {
        ok: true,
        paymentId,
        productId: check.productId,
        alreadyCompleted: true,
        txid: typeof onChainTxid === "string" && onChainTxid ? onChainTxid : txid,
        status: check.status,
      },
      200,
      origin
    );
  }

  if (
    typeof onChainTxid === "string" &&
    onChainTxid.length > 0 &&
    onChainTxid.toLowerCase() !== txid.toLowerCase()
  ) {
    return errorResponse({ status: 400, error: "TXID_MISMATCH" }, origin);
  }

  const finalTxid =
    typeof onChainTxid === "string" && onChainTxid.length > 0 ? onChainTxid : txid;

  const res = await piRequest(
    env,
    "POST",
    "/payments/" + encodeURIComponent(paymentId) + "/complete",
    { txid: finalTxid }
  );
  if (!res.ok) return errorResponse(piUpstreamError(res), origin);

  const updatedStatus =
    res.data && typeof res.data === "object" && res.data.status
      ? normalizeStatus(res.data.status)
      : { ...check.status, developer_completed: true };

  return jsonResponse(
    {
      ok: true,
      paymentId,
      productId: check.productId,
      alreadyCompleted: false,
      txid: finalTxid,
      status: updatedStatus,
    },
    200,
    origin
  );
}

async function handleIncomplete(request, env, origin) {
  if (!hasApiKey(env)) {
    return errorResponse({ status: 503, error: "PI_NETWORK_API_KEY_NOT_CONFIGURED" }, origin);
  }
  const parsed = await readJsonBody(request);
  if (parsed.error) {
    return errorResponse({ status: parsed.status, error: parsed.error }, origin);
  }
  const bodyPayment = parsed.data.payment;
  const paymentId =
    bodyPayment && typeof bodyPayment === "object" ? bodyPayment.identifier : undefined;
  if (!isValidId(paymentId)) {
    return errorResponse({ status: 400, error: "INVALID_PAYMENT_ID" }, origin);
  }

  // 클라이언트가 보낸 payment 객체는 참고만 하고, 항상 Pi 서버에서 다시 조회해 검증한다.
  const fetched = await fetchPiPayment(env, paymentId);
  if (!fetched.ok) return errorResponse(fetched, origin);
  const payment = fetched.payment;

  const check = inspectPayment(payment);
  if (!check.ok) return errorResponse(check, origin);

  const alreadyApproved = check.status.developer_approved === true;
  const alreadyCompleted = check.status.developer_completed === true;
  let status = check.status;

  if (!alreadyApproved) {
    const res = await piRequest(
      env,
      "POST",
      "/payments/" + encodeURIComponent(paymentId) + "/approve"
    );
    if (!res.ok) return errorResponse(piUpstreamError(res), origin);
    status =
      res.data && typeof res.data === "object" && res.data.status
        ? normalizeStatus(res.data.status)
        : { ...status, developer_approved: true };
  }

  let completed = alreadyCompleted;
  let awaitingTxid = false;

  if (!alreadyCompleted) {
    const serverTxid =
      payment.transaction && typeof payment.transaction === "object"
        ? payment.transaction.txid
        : undefined;
    const hintTxid =
      bodyPayment &&
      typeof bodyPayment === "object" &&
      bodyPayment.transaction &&
      typeof bodyPayment.transaction === "object"
        ? bodyPayment.transaction.txid
        : undefined;

    const txid =
      typeof serverTxid === "string" && serverTxid.length > 0
        ? serverTxid
        : typeof hintTxid === "string" && hintTxid.length > 0
        ? hintTxid
        : null;

    if (!txid || !isValidId(txid)) {
      awaitingTxid = true;
    } else {
      const res = await piRequest(
        env,
        "POST",
        "/payments/" + encodeURIComponent(paymentId) + "/complete",
        { txid }
      );
      if (!res.ok) return errorResponse(piUpstreamError(res), origin);
      completed = true;
      status =
        res.data && typeof res.data === "object" && res.data.status
          ? normalizeStatus(res.data.status)
          : { ...status, developer_completed: true };
    }
  }

  return jsonResponse(
    {
      ok: true,
      paymentId,
      productId: check.productId,
      approved: true,
      alreadyApproved,
      completed,
      alreadyCompleted,
      awaitingTxid,
      status,
    },
    200,
    origin
  );
}

/* ------------------------------------------------------------------ */
/* Worker 엔트리                                                       */
/* ------------------------------------------------------------------ */

async function route(request, env, origin) {
  const url = new URL(request.url);
  let path = url.pathname;
  if (path.length > 1 && path.endsWith("/")) path = path.replace(/\/+$/, "");

  const method = request.method.toUpperCase();

  if (path === "/health") {
    if (method !== "GET") {
      return errorResponse({ status: 405, error: "METHOD_NOT_ALLOWED" }, origin);
    }
    return handleHealth(env, origin);
  }

  if (path === "/api/payments/approve") {
    if (method !== "POST") {
      return errorResponse({ status: 405, error: "METHOD_NOT_ALLOWED" }, origin);
    }
    return handleApprove(request, env, origin);
  }

  if (path === "/api/payments/complete") {
    if (method !== "POST") {
      return errorResponse({ status: 405, error: "METHOD_NOT_ALLOWED" }, origin);
    }
    return handleComplete(request, env, origin);
  }

  if (path === "/api/payments/incomplete") {
    if (method !== "POST") {
      return errorResponse({ status: 405, error: "METHOD_NOT_ALLOWED" }, origin);
    }
    return handleIncomplete(request, env, origin);
  }

  return errorResponse({ status: 404, error: "NOT_FOUND" }, origin);
}

export default {
  async fetch(request, env, _ctx) {
    const safeEnv = env || {};
    const origin = request.headers.get("Origin");

    try {
      // preflight
      if (request.method.toUpperCase() === "OPTIONS") {
        if (!origin) {
          return new Response(null, { status: 204, headers: corsHeadersFor(null) });
        }
        if (!isAllowedOrigin(origin)) {
          return jsonResponse({ ok: false, error: "ORIGIN_NOT_ALLOWED" }, 403, null);
        }
        return new Response(null, { status: 204, headers: corsHeadersFor(origin) });
      }

      // 허용되지 않은 브라우저 Origin은 처리하지 않는다 (Origin 헤더가 없는 서버 간 호출은 통과).
      if (origin && !isAllowedOrigin(origin)) {
        return jsonResponse({ ok: false, error: "ORIGIN_NOT_ALLOWED" }, 403, null);
      }

      return await route(request, safeEnv, origin);
    } catch (err) {
      // 키나 요청 본문은 로그에 남기지 않는다. 오류 이름만 기록.
      console.error("logan-lee-pi-payments unhandled error:", err && err.name ? err.name : "Error");
      return jsonResponse({ ok: false, error: "INTERNAL_ERROR" }, 500, origin);
    }
  },
};
