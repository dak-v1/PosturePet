# PosturePet
A webcam-powered posture pet that spots forward leaning on-device, uses Gemini to suggest a desk adjustment, and shows whether you lean less afterward.

## Run the focus session locally

Use Node.js 24 and npm.

```sh
npm ci
npm run dev
```

Open [localhost:3000](http://localhost:3000) in Chrome. The browser downloads the MediaPipe model and its runtime when you start a session. Camera frames and pose landmarks stay on the device.

## Chrome checkpoint

1. Enable **Demo mode**, click **Start session**, and allow the camera.
2. With your face and shoulders in frame, click **Calibrate** and sit comfortably until the pet says **Looking good**.
3. Type and move normally. Then lean toward the screen for about five seconds until the pet says **Leaning forward**. Sit back to clear the nudge.
4. Step out of frame, switch tabs, then return. Tracking should resume when you are back in frame. Click **Stop session** and check that Chrome releases the camera.

If the nudge is hard to trigger, open **Tracking details** and note the lean score while typing normally and while leaning forward. The starting threshold is 112% of your calibrated shoulder width. Camera position and framing affect the reading.

## Desk adjustment checkpoint

Open **Help me adjust** after calibrating. The **Sample tip** works without an API key. Keep working as usual until the before measurement is ready, then try the tip and click **I tried this**. Repeat the same task for the after measurement and select how the adjustment felt.

Each window uses 30 seconds of valid tracking. Hidden tabs, out-of-frame time, and gaps in camera samples do not count. The comparison stays in the current session and resets when you recalibrate or stop.

## Deployment (Vercel)

The workspace analysis endpoint is protected by an access code and a distributed rate limiter. Copy the variables from `.env.example` into the project's environment settings. Two are required in production:

- `ANALYSIS_ACCESS_CODE` - shared code users enter in the app. Without it the endpoint returns HTTP 503 rather than running unmetered.
- `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` - a free [Upstash Redis](https://console.upstash.com) REST database. Counters, cooldowns and concurrency locks live there so limits hold across serverless instances.

Rate-limit store rules:

- `auto` (default) uses Upstash when credentials exist and otherwise the in-memory limiter. In production, `auto` without credentials fails closed with HTTP 503.
- `redis` always requires Upstash and also fails closed when credentials are missing.
- `memory` is for local development and tests only. Production rejects it, because per-instance memory would multiply every client's quota by the number of instances.

Other notes:

- Production never trusts client-supplied forwarding headers. On Vercel the platform headers are used; elsewhere set `ANALYSIS_TRUSTED_CLIENT_IP_HEADER` to the header your own proxy writes.
- Redis commands have a hard deadline (`ANALYSIS_RATE_LIMIT_REDIS_TIMEOUT_MS`, 3s by default). Store timeouts and outages return HTTP 503 instead of allowing unmeasured analysis.
- Concurrency locks are claimed atomically with `SET NX PX`, refreshed while a request is in flight, and only released by the request that owns them. They also expire after `ANALYSIS_CONCURRENCY_LOCK_SECONDS` so a crashed instance cannot keep a slot.
- Run `npm run test:security` to verify the gate, limits and Redis semantics without calling Gemini. It compiles to `.test-build/`, which is git-ignored and can be deleted afterwards.
