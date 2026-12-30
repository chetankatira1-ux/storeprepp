"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const ROOT_DIR = __dirname;
const DATA_DIR = path.join(ROOT_DIR, "data");
const STORE_PATH = path.join(DATA_DIR, "orders.json");
const ENV_PATH = path.join(ROOT_DIR, ".env");
const INDEX_PATH = path.join(ROOT_DIR, "index.html");
const SKILL_PATH = path.join(ROOT_DIR, "private", "storeprep.skill");
const SKILL_DOWNLOAD_NAME = "storeprep.skill";
const TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  const content = fs.readFileSync(filePath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key && process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

loadEnvFile(ENV_PATH);

const PORT = Number(process.env.PORT) || 3001;
const HOST = process.env.HOST || "127.0.0.1";
const RAZORPAY_KEY_ID = (process.env.RAZORPAY_KEY_ID || "").trim();
const RAZORPAY_KEY_SECRET = (process.env.RAZORPAY_KEY_SECRET || "").trim();
const RAZORPAY_PLAN_ID = (process.env.RAZORPAY_PLAN_ID || "").trim();
const KEY_MODE = RAZORPAY_KEY_ID.startsWith("rzp_test_")
  ? "test"
  : RAZORPAY_KEY_ID.startsWith("rzp_live_")
    ? "live"
    : "unconfigured";

const PLANS = {
  "storeprep-toolkit": {
    name: "StorePrep One-Time Access",
    currency: "INR",
    amount: 69900, // ₹699.00 one-time payment (total_count: 1)
    period: "yearly",
    interval: 1,
    totalCount: 1,
    billing: "one_time",
    razorpayPlanId: RAZORPAY_PLAN_ID
  }
};

function loadStore() {
  try {
    if (!fs.existsSync(STORE_PATH)) {
      return { orders: {}, subscriptions: {} };
    }
    const parsed = JSON.parse(fs.readFileSync(STORE_PATH, "utf8"));
    return {
      orders: parsed && typeof parsed.orders === "object" ? parsed.orders : {},
      subscriptions: parsed && typeof parsed.subscriptions === "object" ? parsed.subscriptions : {}
    };
  } catch (err) {
    console.warn("Could not read order store, starting fresh:", err.message);
    return { orders: {}, subscriptions: {} };
  }
}

const store = loadStore();

function saveStore() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmpPath = STORE_PATH + ".tmp";
  fs.writeFileSync(tmpPath, JSON.stringify(store, null, 2), "utf8");
  fs.renameSync(tmpPath, STORE_PATH);
}

function getCorsOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return "";
  if (origin === "null") return "null"; // file://
  if (/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin)) {
    return origin;
  }
  return "";
}

function applyCorsHeaders(req, res) {
  const allowedOrigin = getCorsOrigin(req);
  if (allowedOrigin) {
    res.setHeader("Access-Control-Allow-Origin", allowedOrigin);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
}

function sendJson(req, res, statusCode, payload) {
  applyCorsHeaders(req, res);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", chunk => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("Request body too large."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("Invalid JSON body."));
      }
    });
    req.on("error", reject);
  });
}

function findActiveSubscriptionByRequestKey(requestKey) {
  if (!requestKey) return null;
  for (const sub of Object.values(store.subscriptions)) {
    if (sub && sub.status === "active" && sub.requestKey === requestKey) {
      return sub;
    }
  }
  return null;
}

function ensureKeysConfigured() {
  if (!RAZORPAY_KEY_ID || !RAZORPAY_KEY_SECRET) {
    return "Razorpay API keys are missing. Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in .env and restart server.js.";
  }
  return null;
}

function verifySubscriptionSignature(paymentId, subscriptionId, signature) {
  const expected = crypto
    .createHmac("sha256", RAZORPAY_KEY_SECRET)
    .update(paymentId + "|" + subscriptionId)
    .digest("hex");
  const expectedBuf = Buffer.from(expected, "utf8");
  const actualBuf = Buffer.from(String(signature || ""), "utf8");
  if (expectedBuf.length !== actualBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, actualBuf);
}

function createDownloadToken(subscriptionId, paymentId) {
  const payload = Buffer.from(
    JSON.stringify({
      sub: subscriptionId,
      pay: paymentId || "",
      exp: Date.now() + TOKEN_TTL_MS
    }),
    "utf8"
  ).toString("base64url");
  const sig = crypto
    .createHmac("sha256", RAZORPAY_KEY_SECRET)
    .update("dl:" + payload)
    .digest("base64url");
  return payload + "." + sig;
}

function verifyDownloadToken(token) {
  if (!RAZORPAY_KEY_SECRET || !token || typeof token !== "string") return null;
  const dot = token.indexOf(".");
  if (dot <= 0) return null;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!payload || !sig) return null;
  const expected = crypto
    .createHmac("sha256", RAZORPAY_KEY_SECRET)
    .update("dl:" + payload)
    .digest("base64url");
  const expectedBuf = Buffer.from(expected, "utf8");
  const actualBuf = Buffer.from(sig, "utf8");
  if (expectedBuf.length !== actualBuf.length) return null;
  if (!crypto.timingSafeEqual(expectedBuf, actualBuf)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!parsed || !parsed.sub || !parsed.exp || Date.now() > Number(parsed.exp)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function withDownloadUrl(subscription) {
  if (!subscription || subscription.status !== "active" || !subscription.subscriptionId) {
    return subscription;
  }
  const token = createDownloadToken(subscription.subscriptionId, subscription.paymentId || "");
  return {
    ...subscription,
    downloadUrl: "/api/download-skill?token=" + encodeURIComponent(token)
  };
}

async function razorpayRequest(method, apiPath, payload) {
  const auth = Buffer.from(RAZORPAY_KEY_ID + ":" + RAZORPAY_KEY_SECRET).toString("base64");
  const options = {
    method,
    headers: {
      Authorization: "Basic " + auth
    }
  };
  if (payload !== undefined) {
    options.headers["Content-Type"] = "application/json";
    options.body = JSON.stringify(payload);
  }

  const response = await fetch("https://api.razorpay.com" + apiPath, options);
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

async function ensureRazorpayPlanId(planId, plan) {
  if (plan.razorpayPlanId) return plan.razorpayPlanId;
  const created = await razorpayRequest("POST", "/v1/plans", {
    period: plan.period,
    interval: plan.interval,
    item: {
      name: plan.name,
      amount: plan.amount,
      currency: plan.currency,
      description: "StorePrep app launch toolkit subscription (" + KEY_MODE + " mode)"
    },
    notes: {
      product: "StorePrep",
      planId
    }
  });
  plan.razorpayPlanId = created.id;
  return created.id;
}

async function createRazorpaySubscription(razorpayPlanId, totalCount, notes) {
  return razorpayRequest("POST", "/v1/subscriptions", {
    plan_id: razorpayPlanId,
    total_count: totalCount,
    quantity: 1,
    customer_notify: 1,
    notes
  });
}

async function handleApi(req, res, url) {
  if (req.method === "OPTIONS") {
    applyCorsHeaders(req, res);
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/health") {
    return sendJson(req, res, 200, {
      ok: true,
      mode: KEY_MODE,
      flow: "subscriptions",
      hasKeyId: Boolean(RAZORPAY_KEY_ID),
      hasKeySecret: Boolean(RAZORPAY_KEY_SECRET),
      hasPlanId: Boolean(PLANS["storeprep-toolkit"].razorpayPlanId),
      planId: PLANS["storeprep-toolkit"].razorpayPlanId || null
    });
  }

  if (req.method === "GET" && url.pathname === "/api/subscription/status") {
    const subscriptionId = url.searchParams.get("subscriptionId") || "";
    const orderId = url.searchParams.get("orderId") || "";
    let sub = null;
    if (subscriptionId && store.subscriptions[subscriptionId]) {
      sub = store.subscriptions[subscriptionId];
    } else if (orderId) {
      sub = Object.values(store.subscriptions).find(s => s && s.orderId === orderId) || null;
    }
    if (sub && sub.status === "active") {
      return sendJson(req, res, 200, { active: true, subscription: withDownloadUrl(sub) });
    }
    return sendJson(req, res, 200, { active: false });
  }

  if (req.method === "GET" && url.pathname === "/api/download-skill") {
    const token = url.searchParams.get("token") || "";
    const claims = verifyDownloadToken(token);
    if (!claims) {
      return sendJson(req, res, 401, {
        error: "Valid payment verification token required to download storeprep.skill."
      });
    }
    const sub = store.subscriptions[claims.sub];
    if (!sub || sub.status !== "active") {
      return sendJson(req, res, 403, {
        error: "No active verified subscription found for this download link."
      });
    }
    if (!fs.existsSync(SKILL_PATH)) {
      return sendJson(req, res, 500, {
        error: "storeprep.skill file is missing on the server."
      });
    }
    applyCorsHeaders(req, res);
    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": 'attachment; filename="' + SKILL_DOWNLOAD_NAME + '"',
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff"
    });
    fs.createReadStream(SKILL_PATH).pipe(res);
    return;
  }

  if (
    req.method === "POST" &&
    (url.pathname === "/api/razorpay/create-subscription" || url.pathname === "/api/create-subscription")
  ) {
    const keyError = ensureKeysConfigured();
    if (keyError) {
      return sendJson(req, res, 500, { error: keyError });
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      return sendJson(req, res, 400, { error: err.message });
    }

    const planId = String(body.planId || "storeprep-toolkit");
    const plan = PLANS[planId];
    if (!plan) {
      return sendJson(req, res, 400, { error: "Unknown planId: " + planId });
    }

    const requestKey = String(body.requestKey || "").slice(0, 120);
    const existingSub = findActiveSubscriptionByRequestKey(requestKey);
    if (existingSub) {
      return sendJson(req, res, 409, {
        alreadySubscribed: true,
        subscription: existingSub,
        error: "An active StorePrep subscription already exists for this session."
      });
    }

    try {
      const razorpayPlanId = await ensureRazorpayPlanId(planId, plan);
      const rzpSub = await createRazorpaySubscription(razorpayPlanId, plan.totalCount, {
        planId,
        billing: "one_time",
        requestKey: requestKey || "none"
      });

      store.subscriptions[rzpSub.id] = {
        subscriptionId: rzpSub.id,
        razorpayPlanId,
        planId,
        currency: plan.currency,
        amount: plan.amount,
        billing: "one_time",
        period: "one_time",
        totalCount: plan.totalCount,
        interval: plan.interval,
        requestKey,
        status: "created",
        razorpayStatus: rzpSub.status,
        mode: KEY_MODE,
        createdAt: new Date().toISOString()
      };
      saveStore();

      return sendJson(req, res, 200, {
        id: rzpSub.id,
        subscriptionId: rzpSub.id,
        key: RAZORPAY_KEY_ID,
        keyId: RAZORPAY_KEY_ID,
        razorpayPlanId,
        amount: plan.amount,
        currency: plan.currency,
        billing: "one_time",
        period: "one_time",
        totalCount: plan.totalCount,
        mode: KEY_MODE
      });
    } catch (err) {
      console.error("create-subscription error:", err.message);
      return sendJson(req, res, err.statusCode || 502, {
        error: err.message || "Could not create Razorpay subscription."
      });
    }
  }

  if (req.method === "POST" && url.pathname === "/api/razorpay/verify-payment") {
    const keyError = ensureKeysConfigured();
    if (keyError) {
      return sendJson(req, res, 500, { verified: false, error: keyError });
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      return sendJson(req, res, 400, { verified: false, error: err.message });
    }

    const subscriptionId = String(body.razorpay_subscription_id || "").trim();
    const paymentId = String(body.razorpay_payment_id || "").trim();
    const signature = String(body.razorpay_signature || "").trim();

    if (!subscriptionId || !paymentId || !signature) {
      return sendJson(req, res, 400, {
        verified: false,
        error: "Missing Razorpay subscription verification fields."
      });
    }

    const subscription = store.subscriptions[subscriptionId];
    if (!subscription) {
      return sendJson(req, res, 404, {
        verified: false,
        error: "Subscription not found on server. Please start checkout again."
      });
    }

    if (!verifySubscriptionSignature(paymentId, subscriptionId, signature)) {
      subscription.status = "signature_failed";
      subscription.updatedAt = new Date().toISOString();
      saveStore();
      return sendJson(req, res, 400, {
        verified: false,
        error: "Invalid Razorpay subscription signature. Subscription was not activated."
      });
    }

    if (subscription.status === "active" && subscription.paymentId) {
      return sendJson(req, res, 200, {
        verified: true,
        subscription: withDownloadUrl(subscription)
      });
    }

    subscription.paymentId = paymentId;
    subscription.status = "active";
    subscription.verifiedAt = new Date().toISOString();
    saveStore();

    return sendJson(req, res, 200, {
      verified: true,
      subscription: withDownloadUrl(subscription)
    });
  }

  if (req.method === "POST" && url.pathname === "/api/razorpay/payment-failed") {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      return sendJson(req, res, 400, { error: err.message });
    }

    const subscriptionId = String(body.subscriptionId || "").trim();
    if (
      subscriptionId &&
      store.subscriptions[subscriptionId] &&
      store.subscriptions[subscriptionId].status !== "active"
    ) {
      store.subscriptions[subscriptionId].status = "failed";
      store.subscriptions[subscriptionId].failure = {
        code: String(body.code || ""),
        description: String(body.description || ""),
        reason: String(body.reason || ""),
        failedAt: new Date().toISOString()
      };
      saveStore();
    }
    return sendJson(req, res, 200, { recorded: true });
  }

  return sendJson(req, res, 404, { error: "API endpoint not found." });
}

function handleStatic(req, res, url) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Method Not Allowed");
    return;
  }

  if (url.pathname === "/" || url.pathname === "/index.html") {
    fs.readFile(INDEX_PATH, (err, content) => {
      if (err) {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Could not read index.html");
        return;
      }
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "strict-origin-when-cross-origin"
      });
      if (req.method === "HEAD") {
        res.end();
      } else {
        res.end(content);
      }
    });
    return;
  }

  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("Not Found");
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", "http://" + (req.headers.host || HOST + ":" + PORT));
  if (url.pathname.startsWith("/api/")) {
    handleApi(req, res, url);
    return;
  }
  handleStatic(req, res, url);
});

server.listen(PORT, HOST, () => {
  const keyStatus =
    RAZORPAY_KEY_ID && RAZORPAY_KEY_SECRET
      ? "loaded (" + KEY_MODE + " mode: " + RAZORPAY_KEY_ID + ")"
      : "MISSING — set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in .env";
  console.log("StorePrep server running at http://" + HOST + ":" + PORT);
  console.log("Razorpay keys: " + keyStatus);
  console.log("Razorpay flow: subscriptions (plan: " + (PLANS["storeprep-toolkit"].razorpayPlanId || "auto-create on checkout") + ")");
});
