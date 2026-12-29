# storeprepp
a claude skill for creating app logo, images and all the required documents for app and play store.

## Cloudflare Worker Setup (`storeprepp.chetankatira1.workers.dev`)

This repository deploys as a **Cloudflare Worker with Static Assets** using `wrangler.jsonc` and `worker.js`:
- Serves `storeprepu/index.html` statically (while `storeprepu/.assetsignore` keeps `private/storeprep.skill`, `server.js`, `.env*`, and `data/` private).
- Routes all `/api/*` requests to `worker.js` via `"run_worker_first": ["/api/*"]`.
- Bundles `storeprepu/private/storeprep.skill` securely inside the Worker and serves it **only** through `GET /api/download-skill?token=...` after server-verified payment.

### Variables & Secrets (Worker Settings → Variables and Secrets)
Add these in Cloudflare Workers and redeploy:
- `RAZORPAY_KEY_ID` (e.g. `rzp_test_...`)
- `RAZORPAY_KEY_SECRET` (your Razorpay key secret — mark as **Secret**)
- `RAZORPAY_PLAN_ID` (e.g. `plan_UHTfZ3dD3XMiFy` — optional; if omitted, the Worker creates a ₹699/month INR plan automatically)

### Deployed API Routes (`worker.js` & `functions/`)
- `GET /api/health`
- `POST /api/razorpay/create-subscription` (alias: `POST /api/create-subscription`)
- `POST /api/razorpay/verify-payment` (returns a signed `downloadUrl`)
- `POST /api/razorpay/payment-failed`
- `GET /api/subscription/status?subscriptionId=...`
- `GET /api/download-skill?token=...` (streams `storeprep.skill` only with a valid HMAC token)

## Local Development
Copy `storeprepu/.env.example` to `storeprepu/.env`, fill in your Razorpay test keys, and run:
```bash
cd storeprepu
npm start
```
Then open `http://127.0.0.1:3001`.
