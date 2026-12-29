const ACTIVE_RAZORPAY_STATUSES = new Set(["active", "authenticated", "completed", "pending"]);

function jsonResponse(request, payload, status = 200) {
  const origin = request.headers.get("Origin");
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  };
  if (origin) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers.Vary = "Origin";
  }
  return new Response(JSON.stringify(payload), { status, headers });
}

export async function onRequestGet({ request, env }) {
  const keyId = String(env.RAZORPAY_KEY_ID || "").trim();
  const keySecret = String(env.RAZORPAY_KEY_SECRET || "").trim();
  const url = new URL(request.url);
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
    const mode = keyId.startsWith("rzp_test_")
      ? "test"
      : keyId.startsWith("rzp_live_")
        ? "live"
        : "unconfigured";

    return jsonResponse(request, {
      active: true,
      subscription: {
        subscriptionId: rzpSub.id,
        razorpayPlanId: rzpSub.plan_id || null,
        planId: "storeprep-toolkit",
        currency: "INR",
        amount: 69900,
        period: "monthly",
        status: "active",
        razorpayStatus: rzpSub.status,
        mode
      }
    });
  } catch {
    return jsonResponse(request, { active: false });
  }
}
