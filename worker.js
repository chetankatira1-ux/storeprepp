import storeprepSkill from "./storeprepu/private/storeprep.skill";

const PLANS = {
  "storeprep-toolkit": {
    name: "StorePrep One-Time Access",
    currency: "INR",
    amount: 69900, // ₹699.00 one-time payment (total_count: 1)
    period: "yearly",
    interval: 1,
    totalCount: 1,
    billing: "one_time"
  }
};

const ACTIVE_RAZORPAY_STATUSES = new Set(["active", "authenticated", "completed", "pending"]);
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

async function verifySubscriptionSignature(paymentId, subscriptionId, signature, secret) {
  const expected = toHex(await hmacSign(paymentId + "|" + subscriptionId, secret));
  return timingSafeEqual(expected, String(signature || "").trim().toLowerCase());
}

async function createDownloadToken(subscriptionId, paymentId, secret) {
  const payload = toBase64Url(
    new TextEncoder().encode(
      JSON.stringify({
        sub: subscriptionId,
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
    if (!parsed || !parsed.sub || !parsed.exp || Date.now() > Number(parsed.exp)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function getKeyMode(keyId) {
  if (keyId.startsWith("rzp_test_")) return "test";
  if (keyId.startsWith("rzp_live_")) return "live";
  return "unconfigured";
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
  const configuredPlanId = String(env.RAZORPAY_PLAN_ID || "").trim();
  const mode = getKeyMode(keyId);

  if (request.method === "GET" && url.pathname === "/api/health") {
    return jsonResponse(request, {
      ok: true,
      runtime: "cloudflare-worker",
      mode,
      flow: "subscriptions",
      hasKeyId: Boolean(keyId),
      hasKeySecret: Boolean(keySecret),
      hasPlanId: Boolean(configuredPlanId),
      planId: configuredPlanId || null,
      hasSkillAsset: Boolean(storeprepSkill && storeprepSkill.byteLength > 0)
    });
  }

  if (
    request.method === "POST" &&
    (url.pathname === "/api/razorpay/create-subscription" ||
      url.pathname === "/api/create-subscription")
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
      let razorpayPlanId = configuredPlanId;
      if (!razorpayPlanId) {
        const createdPlan = await razorpayRequest(keyId, keySecret, "POST", "/v1/plans", {
          period: plan.period,
          interval: plan.interval,
          item: {
            name: plan.name,
            amount: plan.amount,
            currency: plan.currency,
            description: "StorePrep app launch toolkit subscription (" + mode + " mode)"
          },
          notes: {
            product: "StorePrep",
            planId
          }
        });
        razorpayPlanId = createdPlan.id;
      }

      const rzpSub = await razorpayRequest(keyId, keySecret, "POST", "/v1/subscriptions", {
        plan_id: razorpayPlanId,
        total_count: plan.totalCount,
        quantity: 1,
        customer_notify: 1,
        notes: {
          planId,
          billing: "one_time",
          requestKey: requestKey || "none"
        }
      });

      return jsonResponse(request, {
        id: rzpSub.id,
        subscriptionId: rzpSub.id,
        key: keyId,
        keyId,
        razorpayPlanId,
        amount: plan.amount,
        currency: plan.currency,
        billing: "one_time",
        period: "one_time",
        totalCount: plan.totalCount,
        mode
      });
    } catch (err) {
      return jsonResponse(
        request,
        { error: err.message || "Could not create Razorpay subscription." },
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

    const subscriptionId = String(body.razorpay_subscription_id || "").trim();
    const paymentId = String(body.razorpay_payment_id || "").trim();
    const signature = String(body.razorpay_signature || "").trim();

    if (!subscriptionId || !paymentId || !signature) {
      return jsonResponse(
        request,
        { verified: false, error: "Missing Razorpay subscription verification fields." },
        400
      );
    }

    const valid = await verifySubscriptionSignature(paymentId, subscriptionId, signature, keySecret);
    if (!valid) {
      return jsonResponse(
        request,
        {
          verified: false,
          error: "Invalid Razorpay subscription signature. Subscription was not activated."
        },
        400
      );
    }

    const auth = btoa(keyId + ":" + keySecret);
    const rzpResp = await fetch(
      "https://api.razorpay.com/v1/subscriptions/" + encodeURIComponent(subscriptionId),
      { headers: { Authorization: "Basic " + auth } }
    );
    const rzpSub = await rzpResp.json().catch(() => null);
    if (!rzpResp.ok || !rzpSub || rzpSub.id !== subscriptionId) {
      return jsonResponse(
        request,
        { verified: false, error: "Could not confirm subscription status with Razorpay." },
        502
      );
    }

    if (configuredPlanId && rzpSub.plan_id && rzpSub.plan_id !== configuredPlanId) {
      return jsonResponse(
        request,
        { verified: false, error: "Subscription plan does not match StorePrep plan." },
        400
      );
    }

    const token = await createDownloadToken(rzpSub.id, paymentId, keySecret);
    const subscription = {
      subscriptionId: rzpSub.id,
      razorpayPlanId: rzpSub.plan_id || configuredPlanId || null,
      paymentId,
      planId: "storeprep-toolkit",
      currency: "INR",
      amount: 69900,
      billing: "one_time",
      period: "one_time",
      interval: 1,
      status: "active",
      razorpayStatus: rzpSub.status || "active",
      mode,
      verifiedAt: new Date().toISOString(),
      downloadUrl: "/api/download-skill?token=" + encodeURIComponent(token)
    };

    return jsonResponse(request, {
      verified: true,
      subscription
    });
  }

  if (request.method === "GET" && url.pathname === "/api/subscription/status") {
    const subscriptionId = String(url.searchParams.get("subscriptionId") || "").trim();
    if (!subscriptionId || !keyId || !keySecret) {
      return jsonResponse(request, { active: false });
    }

    try {
      const auth = btoa(keyId + ":" + keySecret);
      const resp = await fetch(
        "https://api.razorpay.com/v1/subscriptions/" + encodeURIComponent(subscriptionId),
        { headers: { Authorization: "Basic " + auth } }
      );
      if (!resp.ok) {
        return jsonResponse(request, { active: false });
      }
      const rzpSub = await resp.json().catch(() => null);
      if (!rzpSub || !ACTIVE_RAZORPAY_STATUSES.has(rzpSub.status)) {
        return jsonResponse(request, { active: false });
      }

      const token = await createDownloadToken(rzpSub.id, "", keySecret);
      return jsonResponse(request, {
        active: true,
        subscription: {
          subscriptionId: rzpSub.id,
          razorpayPlanId: rzpSub.plan_id || null,
          planId: "storeprep-toolkit",
          currency: "INR",
          amount: 69900,
          billing: "one_time",
          period: "one_time",
          status: "active",
          razorpayStatus: rzpSub.status,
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
