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
const KEY_MODE = RAZORPAY_KEY_ID.startsWith("rzp_live_")
  ? "live"
  : RAZORPAY_KEY_ID.startsWith("rzp_test_")
    ? "test"
    : "unconfigured";

const PLANS = {
  "storeprep-toolkit": {
    name: "StorePrep One-Time Access",
    currency: "INR",
    amount: 69900, // ₹699.00 one-time payment
    billing: "one_time"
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

function ensureKeysConfigured() {
  if (!RAZORPAY_KEY_ID || !RAZORPAY_KEY_SECRET) {
    return "Razorpay API keys are missing. Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in .env and restart server.js.";
  }
  return null;
}

function verifyOrderSignature(orderId, paymentId, signature) {
  const expected = crypto
    .createHmac("sha256", RAZORPAY_KEY_SECRET)
    .update(orderId + "|" + paymentId)
    .digest("hex");
  const expectedBuf = Buffer.from(expected, "utf8");
  const actualBuf = Buffer.from(String(signature || "").trim().toLowerCase(), "utf8");
  if (expectedBuf.length !== actualBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, actualBuf);
}

function createDownloadToken(orderId, paymentId) {
  const payload = Buffer.from(
    JSON.stringify({
      ord: orderId,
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
    if (!parsed || !parsed.ord || !parsed.exp || Date.now() > Number(parsed.exp)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function withDownloadUrl(purchase) {
  if (!purchase || purchase.status !== "paid" || !purchase.orderId) {
    return purchase;
  }
  const token = createDownloadToken(purchase.orderId, purchase.paymentId || "");
  return {
    ...purchase,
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
      flow: "orders",
      hasKeyId: Boolean(RAZORPAY_KEY_ID),
      hasKeySecret: Boolean(RAZORPAY_KEY_SECRET),
      hasSkillAsset: fs.existsSync(SKILL_PATH)
    });
  }

  if (
    req.method === "GET" &&
    (url.pathname === "/api/order/status" || url.pathname === "/api/subscription/status")
  ) {
    const orderId = url.searchParams.get("orderId") || "";
    const order = orderId ? store.orders[orderId] : null;
    if (order && order.status === "paid") {
      return sendJson(req, res, 200, { active: true, purchase: withDownloadUrl(order) });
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
    const order = store.orders[claims.ord];
    if (!order || order.status !== "paid") {
      return sendJson(req, res, 403, {
        error: "No verified paid order found for this download link."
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
    (url.pathname === "/api/razorpay/create-order" || url.pathname === "/api/create-order")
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
    const receipt = ("sp_" + Date.now() + "_" + crypto.randomBytes(3).toString("hex")).slice(0, 40);

    try {
      const order = await razorpayRequest("POST", "/v1/orders", {
        amount: plan.amount,
        currency: plan.currency,
        receipt,
        notes: {
          product: "StorePrep",
          planId,
          billing: "one_time",
          requestKey: requestKey || "none"
        }
      });

      store.orders[order.id] = {
        orderId: order.id,
        planId,
        currency: order.currency,
        amount: order.amount,
        billing: "one_time",
        receipt: order.receipt,
        requestKey,
        status: "created",
        mode: KEY_MODE,
        createdAt: new Date().toISOString()
      };
      saveStore();

      return sendJson(req, res, 200, {
        id: order.id,
        orderId: order.id,
        key: RAZORPAY_KEY_ID,
        keyId: RAZORPAY_KEY_ID,
        amount: order.amount,
        currency: order.currency,
        billing: "one_time",
        mode: KEY_MODE
      });
    } catch (err) {
      console.error("create-order error:", err.message);
      return sendJson(req, res, err.statusCode || 502, {
        error: err.message || "Could not create Razorpay order."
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

    const orderId = String(body.razorpay_order_id || "").trim();
    const paymentId = String(body.razorpay_payment_id || "").trim();
    const signature = String(body.razorpay_signature || "").trim();

    if (!orderId || !paymentId || !signature) {
      return sendJson(req, res, 400, {
        verified: false,
        error: "Missing Razorpay payment verification fields."
      });
    }

    const order = store.orders[orderId];
    if (!order) {
      return sendJson(req, res, 404, {
        verified: false,
        error: "Order not found on server. Please start checkout again."
      });
    }

    if (!verifyOrderSignature(orderId, paymentId, signature)) {
      order.status = "signature_failed";
      order.updatedAt = new Date().toISOString();
      saveStore();
      return sendJson(req, res, 400, {
        verified: false,
        error: "Invalid Razorpay payment signature. Payment was not verified."
      });
    }

    order.paymentId = paymentId;
    order.status = "paid";
    order.verifiedAt = new Date().toISOString();
    saveStore();

    return sendJson(req, res, 200, {
      verified: true,
      purchase: withDownloadUrl(order)
    });
  }

  if (req.method === "POST" && url.pathname === "/api/razorpay/payment-failed") {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      return sendJson(req, res, 400, { error: err.message });
    }

    const orderId = String(body.orderId || "").trim();
    if (orderId && store.orders[orderId] && store.orders[orderId].status !== "paid") {
      store.orders[orderId].status = "failed";
      store.orders[orderId].failure = {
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
  console.log("Razorpay flow: orders (one-time INR 699)");
});
