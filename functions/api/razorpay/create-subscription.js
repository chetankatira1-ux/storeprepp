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

const CORS_HEADERS = {
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type"
};

function getCorsHeaders(request) {
  const origin = request.headers.get("Origin");
  if (!origin) return { ...CORS_HEADERS };
  return {
    ...CORS_HEADERS,
    "Access-Control-Allow-Origin": origin,
    Vary: "Origin"
  };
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

async function razorpayRequest(keyId, keySecret, method, apiPath, payload) {
  const auth = btoa(keyId + ":" + keySecret);
  const headers = {
    Authorization: "Basic " + auth
  };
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

export async function onRequestOptions({ request }) {
  return new Response(null, {
    status: 204,
    headers: getCorsHeaders(request)
  });
}

export async function onRequestPost({ request, env }) {
  const keyId = String(env.RAZORPAY_KEY_ID || "").trim();
  const keySecret = String(env.RAZORPAY_KEY_SECRET || "").trim();
  const configuredPlanId = String(env.RAZORPAY_PLAN_ID || "").trim();

  if (!keyId || !keySecret) {
    return jsonResponse(
      request,
      {
        error:
          "Razorpay API keys are missing. Add RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in Cloudflare Pages Settings -> Environment variables and redeploy."
      },
      500
    );
  }

  const mode = keyId.startsWith("rzp_test_")
    ? "test"
    : keyId.startsWith("rzp_live_")
      ? "live"
      : "unconfigured";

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
