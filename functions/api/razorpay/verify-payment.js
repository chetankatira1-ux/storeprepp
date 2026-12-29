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

function toHex(buffer) {
  return Array.from(new Uint8Array(buffer))
    .map(b => b.toString(16).padStart(2, "0"))
    .join("");
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) {
    mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return mismatch === 0;
}

async function verifySubscriptionSignature(paymentId, subscriptionId, signature, secret) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signed = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(paymentId + "|" + subscriptionId)
  );
  const expected = toHex(signed);
  return timingSafeEqual(expected, String(signature || "").trim().toLowerCase());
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
        verified: false,
        error:
          "Razorpay API keys are missing. Add RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in Cloudflare Pages Settings -> Environment variables and redeploy."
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
      {
        verified: false,
        error: "Could not confirm subscription status with Razorpay."
      },
      502
    );
  }

  if (configuredPlanId && rzpSub.plan_id && rzpSub.plan_id !== configuredPlanId) {
    return jsonResponse(
      request,
      {
        verified: false,
        error: "Subscription plan does not match StorePrep plan."
      },
      400
    );
  }

  const mode = keyId.startsWith("rzp_test_")
    ? "test"
    : keyId.startsWith("rzp_live_")
      ? "live"
      : "unconfigured";

  const subscription = {
    subscriptionId: rzpSub.id,
    razorpayPlanId: rzpSub.plan_id || configuredPlanId || null,
    paymentId,
    planId: "storeprep-toolkit",
    currency: "INR",
    amount: 69900,
    period: "monthly",
    interval: 1,
    status: "active",
    razorpayStatus: rzpSub.status || "active",
    mode,
    verifiedAt: new Date().toISOString()
  };

  return jsonResponse(request, {
    verified: true,
    subscription
  });
}
