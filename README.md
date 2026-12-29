# storeprepp
a claude skill for creating app logo, images and all the required documents for app and play store.

## Cloudflare Pages Setup

- **Root directory:** *(leave empty)*
- **Build command:** *(leave empty)*
- **Build output directory:** `storeprepu`

### Environment Variables (Settings → Environment variables)
Add these in Cloudflare Pages (mark `RAZORPAY_KEY_SECRET` as Encrypted/Secret):
- `RAZORPAY_KEY_ID` (e.g. `rzp_test_...`)
- `RAZORPAY_KEY_SECRET` (your Razorpay key secret)
- `RAZORPAY_PLAN_ID` (e.g. `plan_UHTfZ3dD3XMiFy` — optional; if omitted, the function creates a ₹699/month INR plan automatically)

### Deployed API Routes (`functions/`)
- `GET /api/health`
- `POST /api/razorpay/create-subscription` (alias: `POST /api/create-subscription`)
- `POST /api/razorpay/verify-payment`
- `POST /api/razorpay/payment-failed`
- `GET /api/subscription/status?subscriptionId=...`

## Local Development
Copy `storeprepu/.env.example` to `storeprepu/.env`, fill in your Razorpay test keys, and run:
```bash
cd storeprepu
npm start
```
Then open `http://127.0.0.1:3001`.
