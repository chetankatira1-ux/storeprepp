# storeprepp
a claude skill for creating app logo, images and all the required documents for app and play store.

## Cloudflare Worker Setup (`storeprepp.chetankatira1.workers.dev`)

This repository deploys as a **Cloudflare Worker with Static Assets** using `wrangler.jsonc` and `worker.js`:
- Serves `storeprepu/index.html` statically (while `storeprepu/.assetsignore` keeps `private/storeprep.skill`, `server.js`, `.env*`, and `data/` private).
- Routes all `/api/*` requests to `worker.js` via `"run_worker_first": ["/api/*"]`.
- Bundles `storeprepu/private/storeprep.skill` securely inside the Worker and serves it **only** through `GET /api/download-skill?token=...` after server-verified payment.

### Variables & Secrets (Worker Settings → Variables and Secrets)
- `RAZORPAY_KEY_ID` (`rzp_live_...`, persisted in `wrangler.jsonc` `vars`)
- `RAZORPAY_KEY_SECRET` (mark as **Secret** in Cloudflare Dashboard — never commit)

### Deployed API Routes (`worker.js`)
- `GET /api/health`
- `POST /api/razorpay/create-order` (alias: `POST /api/create-order`) — creates a true one-time ₹699 INR order
- `POST /api/razorpay/verify-payment` (verifies `order_id|payment_id` HMAC-SHA256 + confirms payment with Razorpay + returns a signed `downloadUrl`)
- `POST /api/razorpay/payment-failed`
- `GET /api/order/status?orderId=...` (alias: `GET /api/subscription/status?orderId=...`)
- `GET /api/download-skill?token=...` (streams `storeprep.skill` only with a valid HMAC token)

## Local Development
Copy `storeprepu/.env.example` to `storeprepu/.env`, fill in your Razorpay test keys, and run:
```bash
cd storeprepu
npm start
```
Then open `http://127.0.0.1:3001`.
