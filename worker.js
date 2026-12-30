import storeprepSkill from "./storeprepu/private/storeprep.skill";

const PLANS = {
  "storeprep-toolkit": {
    name: "StorePrep One-Time Access",
    currency: "INR",
    amount: 69900, // ₹699.00 one-time payment
    billing: "one_time"
  }
};

const VALID_PAYMENT_STATUSES = new Set(["captured", "authorized"]);
const SKILL_DOWNLOAD_NAME = "storeprep.skill";
const TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

function getCorsHeaders(request) {
  const origin = request.headers.get("Origin");
  const headers = {
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type"
  };
  if (origin) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers.Vary = "Origin";
  }
  return headers;
}

function jsonResponse(request, payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...getCorsHeaders(request)
    }
  });
}

function toHex(buffer) {
  return Array.from(new Uint8Array(buffer))
    .map(b => b.toString(16).padStart(2, "0"))
    .join("");
}

function toBase64Url(bytes) {
  let binary = "";
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < view.length; i++) {
    binary += String.fromCharCode(view[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(str) {
  const normalized = str.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) {
    mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return mismatch === 0;
}

async function hmacSign(message, secret) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  return crypto.subtle.sign("HMAC", key, encoder.encode(message));
}

async function verifyOrderSignature(orderId, paymentId, signature, secret) {
  const expected = toHex(await hmacSign(orderId + "|" + paymentId, secret));
  return timingSafeEqual(expected, String(signature || "").trim().toLowerCase());
}

async function createDownloadToken(orderId, paymentId, secret) {
  const payload = toBase64Url(
    new TextEncoder().encode(
      JSON.stringify({
        ord: orderId,
        pay: paymentId || "",
        exp: Date.now() + TOKEN_TTL_MS
      })
    )
  );
  const sig = toBase64Url(await hmacSign("dl:" + payload, secret));
  return payload + "." + sig;
}

async function verifyDownloadToken(token, secret) {
  if (!secret || !token || typeof token !== "string") return null;
  const dot = token.indexOf(".");
  if (dot <= 0) return null;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!payload || !sig) return null;
  const expected = toBase64Url(await hmacSign("dl:" + payload, secret));
  if (!timingSafeEqual(expected, sig)) return null;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(fromBase64Url(payload)));
    if (!parsed || !parsed.ord || !parsed.exp || Date.now() > Number(parsed.exp)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function getKeyMode(keyId) {
  if (keyId.startsWith("rzp_live_")) return "live";
  if (keyId.startsWith("rzp_test_")) return "test";
  return "unconfigured";
}

function makeReceipt() {
  const rand = crypto.getRandomValues(new Uint8Array(4));
  return ("sp_" + Date.now() + "_" + toHex(rand)).slice(0, 40);
}

async function razorpayRequest(keyId, keySecret, method, apiPath, payload) {
  const auth = btoa(keyId + ":" + keySecret);
  const headers = { Authorization: "Basic " + auth };
  const init = { method, headers };
  if (payload !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(payload);
  }

  const response = await fetch("https://api.razorpay.com" + apiPath, init);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const desc =
      (data && data.error && (data.error.description || data.error.reason || data.error.code)) ||
      "Razorpay API rejected the request (HTTP " + response.status + ").";
    const err = new Error(desc);
    err.statusCode = response.status === 401 ? 500 : 400;
    throw err;
  }
  return data;
}

async function handleApi(request, env, url) {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: getCorsHeaders(request) });
  }

  const keyId = String(env.RAZORPAY_KEY_ID || "").trim();
  const keySecret = String(env.RAZORPAY_KEY_SECRET || "").trim();
  const mode = getKeyMode(keyId);

  if (request.method === "GET" && url.pathname === "/api/health") {
    return jsonResponse(request, {
      ok: true,
      runtime: "cloudflare-worker",
      mode,
      flow: "orders",
      hasKeyId: Boolean(keyId),
      hasKeySecret: Boolean(keySecret),
      hasSkillAsset: Boolean(storeprepSkill && storeprepSkill.byteLength > 0)
    });
  }

  if (
    request.method === "POST" &&
    (url.pathname === "/api/razorpay/create-order" || url.pathname === "/api/create-order")
  ) {
    if (!keyId || !keySecret) {
      return jsonResponse(
        request,
        {
          error:
            "Razorpay API keys are missing. Add RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in Cloudflare Workers Settings -> Variables and Secrets and redeploy."
        },
        500
      );
    }

    let body = {};
    try {
      const raw = await request.text();
      body = raw ? JSON.parse(raw) : {};
    } catch {
      return jsonResponse(request, { error: "Invalid JSON body." }, 400);
    }

    const planId = String(body.planId || "storeprep-toolkit");
    const plan = PLANS[planId];
    if (!plan) {
      return jsonResponse(request, { error: "Unknown planId: " + planId }, 400);
    }

    const requestKey = String(body.requestKey || "").slice(0, 120);

    try {
      const order = await razorpayRequest(keyId, keySecret, "POST", "/v1/orders", {
        amount: plan.amount,
        currency: plan.currency,
        receipt: makeReceipt(),
        notes: {
          product: "StorePrep",
          planId,
          billing: "one_time",
          requestKey: requestKey || "none"
        }
      });

      return jsonResponse(request, {
        id: order.id,
        orderId: order.id,
        key: keyId,
        keyId,
        amount: order.amount,
        currency: order.currency,
        billing: "one_time",
        mode
      });
    } catch (err) {
      return jsonResponse(
        request,
        { error: err.message || "Could not create Razorpay order." },
        err.statusCode || 502
      );
    }
  }

  if (request.method === "POST" && url.pathname === "/api/razorpay/verify-payment") {
    if (!keyId || !keySecret) {
      return jsonResponse(
        request,
        {
          verified: false,
          error:
            "Razorpay API keys are missing. Add RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in Cloudflare Workers Settings -> Variables and Secrets and redeploy."
        },
        500
      );
    }

    let body = {};
    try {
      const raw = await request.text();
      body = raw ? JSON.parse(raw) : {};
    } catch {
      return jsonResponse(request, { verified: false, error: "Invalid JSON body." }, 400);
    }

    const orderId = String(body.razorpay_order_id || "").trim();
    const paymentId = String(body.razorpay_payment_id || "").trim();
    const signature = String(body.razorpay_signature || "").trim();

    if (!orderId || !paymentId || !signature) {
      return jsonResponse(
        request,
        { verified: false, error: "Missing Razorpay payment verification fields." },
        400
      );
    }

    const valid = await verifyOrderSignature(orderId, paymentId, signature, keySecret);
    if (!valid) {
      return jsonResponse(
        request,
        {
          verified: false,
          error: "Invalid Razorpay payment signature. Payment was not verified."
        },
        400
      );
    }

    const auth = btoa(keyId + ":" + keySecret);
    const payResp = await fetch(
      "https://api.razorpay.com/v1/payments/" + encodeURIComponent(paymentId),
      { headers: { Authorization: "Basic " + auth } }
    );
    const payment = await payResp.json().catch(() => null);
    const plan = PLANS["storeprep-toolkit"];

    if (!payResp.ok || !payment || payment.id !== paymentId || payment.order_id !== orderId) {
      return jsonResponse(
        request,
        { verified: false, error: "Could not confirm payment with Razorpay." },
        502
      );
    }

    if (
      !VALID_PAYMENT_STATUSES.has(payment.status) ||
      Number(payment.amount) !== plan.amount ||
      String(payment.currency || "").toUpperCase() !== plan.currency
    ) {
      return jsonResponse(
        request,
        { verified: false, error: "Payment status or amount does not match StorePrep order." },
        400
      );
    }

    const token = await createDownloadToken(orderId, paymentId, keySecret);
    const purchase = {
      orderId,
      paymentId,
      planId: "storeprep-toolkit",
      currency: payment.currency,
      amount: payment.amount,
      billing: "one_time",
      status: "paid",
      razorpayStatus: payment.status,
      mode,
      verifiedAt: new Date().toISOString(),
      downloadUrl: "/api/download-skill?token=" + encodeURIComponent(token)
    };

    return jsonResponse(request, {
      verified: true,
      purchase
    });
  }

  if (
    request.method === "GET" &&
    (url.pathname === "/api/order/status" || url.pathname === "/api/subscription/status")
  ) {
    const orderId = String(url.searchParams.get("orderId") || "").trim();
    if (!orderId || !keyId || !keySecret) {
      return jsonResponse(request, { active: false });
    }

    try {
      const auth = btoa(keyId + ":" + keySecret);
      const resp = await fetch(
        "https://api.razorpay.com/v1/orders/" + encodeURIComponent(orderId),
        { headers: { Authorization: "Basic " + auth } }
      );
      if (!resp.ok) {
        return jsonResponse(request, { active: false });
      }
      const order = await resp.json().catch(() => null);
      const plan = PLANS["storeprep-toolkit"];
      if (
        !order ||
        order.status !== "paid" ||
        Number(order.amount) !== plan.amount ||
        String(order.currency || "").toUpperCase() !== plan.currency
      ) {
        return jsonResponse(request, { active: false });
      }

      const token = await createDownloadToken(order.id, "", keySecret);
      return jsonResponse(request, {
        active: true,
        purchase: {
          orderId: order.id,
          planId: "storeprep-toolkit",
          currency: order.currency,
          amount: order.amount,
          billing: "one_time",
          status: "paid",
          mode,
          downloadUrl: "/api/download-skill?token=" + encodeURIComponent(token)
        }
      });
    } catch {
      return jsonResponse(request, { active: false });
    }
  }

  if (request.method === "GET" && url.pathname === "/api/download-skill") {
    if (!keyId || !keySecret) {
      return jsonResponse(request, { error: "Server keys are not configured." }, 500);
    }

    const token = String(url.searchParams.get("token") || "");
    const claims = await verifyDownloadToken(token, keySecret);
    if (!claims) {
      return jsonResponse(
        request,
        { error: "Valid payment verification token required to download storeprep.skill." },
        401
      );
    }

    return new Response(storeprepSkill, {
      status: 200,
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": 'attachment; filename="' + SKILL_DOWNLOAD_NAME + '"',
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        ...getCorsHeaders(request)
      }
    });
  }

  if (request.method === "POST" && url.pathname === "/api/razorpay/payment-failed") {
    return jsonResponse(request, { recorded: true });
  }

  return jsonResponse(request, { error: "API endpoint not found." }, 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname.startsWith("/api/")) {
      return handleApi(request, env, url);
    }

    // Defense in depth: never expose private skill files or backend code statically.
    if (
      url.pathname.startsWith("/private/") ||
      /\.skill$/i.test(url.pathname) ||
      url.pathname.startsWith("/.env")
    ) {
      return new Response("Not Found", { status: 404 });
    }

    return env.ASSETS.fetch(request);
  }
};
