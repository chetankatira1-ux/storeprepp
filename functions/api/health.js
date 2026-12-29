function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff"
    }
  });
}

export async function onRequestGet({ env }) {
  const keyId = String(env.RAZORPAY_KEY_ID || "").trim();
  const keySecret = String(env.RAZORPAY_KEY_SECRET || "").trim();
  const planId = String(env.RAZORPAY_PLAN_ID || "").trim();
  const mode = keyId.startsWith("rzp_test_")
    ? "test"
    : keyId.startsWith("rzp_live_")
      ? "live"
      : "unconfigured";

  return jsonResponse({
    ok: true,
    runtime: "cloudflare-pages",
    mode,
    flow: "subscriptions",
    hasKeyId: Boolean(keyId),
    hasKeySecret: Boolean(keySecret),
    hasPlanId: Boolean(planId),
    planId: planId || null
  });
}
