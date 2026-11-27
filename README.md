# Biashara Boost – one repo, one Render service

Everything lives here: the API/server (`server.js`, `chat-server.js`, `push.js`, `ai.js`, `kyc-check.js`) and the website (`public/`).
The server serves the website, so your Render URL opens the live site, and `/api/...` is the API on the same address.

## Update the live site
Edit a file on GitHub (or push from your phone/PC) -> commit -> Render redeploys automatically.
- Website pages / images: `public/` (index.html, admin-approve.html, assets/…)
- Backend: `server.js` etc.

## Render settings
Build command: `npm install`   Start command: `npm start`   (Node 18+)

Environment variables (Render -> Environment):
MONGODB_URI, JWT_SECRET, CLOUDINARY_CLOUD_NAME/API_KEY/API_SECRET, RESEND_API_KEY, HASHPAY_*, SMSGATE_* (your existing ones, unchanged) plus the new ones:
VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY (`npx web-push generate-vapid-keys`), VAPID_SUBJECT, ANTHROPIC_API_KEY (or GEMINI_API_KEY), AI_KB.
Optional: SITE_URL (defaults to the Render URL), KYC_AI_STRICT, AI_CHAT=off, MAGIC_LINK=off.

## Pages
/ (customer app) · /admin-approve.html · /admin-installs.html · /admin-cleanup.html · /privacy.html · /terms.html · /health (status)
