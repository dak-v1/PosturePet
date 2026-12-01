// Deterministic security tests for POST /api/analyze.
//
// No network access and no Gemini quota: GEMINI_API_KEY is removed and every
// accepted request stops at the "Gemini not configured" guard, which proves the
// security gate let it through. Time is controlled through Date.now.
//
// Run with: npm run test:security
//   (compiles the route and libs to .test-build with tsconfig.security-test.json)

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";

// The route and libs under test are compiled to CommonJS by
// tsconfig.security-test.json, so they must be loaded with require().
const require = createRequire(import.meta.url);

if (!existsSync("./.test-build/app/api/analyze/route.js")) {
  console.error("Compiled output missing. Run `npm run test:security` instead of node test-security.mjs.");
  process.exit(1);
}

const route = require("./.test-build/app/api/analyze/route.js");
const { MemoryRateLimitStore } = require("./.test-build/lib/rate-limit/memory-store.js");
const { enforceAnalysisRateLimit } = require("./.test-build/lib/rate-limit/index.js");
const { readRateLimitConfig, resolveRateLimitStore } = require("./.test-build/lib/rate-limit/config.js");
const { RateLimitStoreError } = require("./.test-build/lib/rate-limit/types.js");
const { UpstashRateLimitStore } = require("./.test-build/lib/rate-limit/upstash-store.js");

const ACCESS_CODE = "hackathon-test-code";
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]).toString("base64");
const VALID_BODY = { image: JPEG, mimeType: "image/jpeg" };

let fakeNow = Date.parse("2026-01-01T12:00:00.000Z");
Date.now = () => fakeNow;

let scenarioCounter = 0;
let failures = 0;

function resetEnv(overrides = {}) {
  for (const key of Object.keys(process.env)) {
    if (
      key.startsWith("ANALYSIS_") ||
      key.startsWith("UPSTASH_") ||
      key === "VERCEL" ||
      key === "GEMINI_API_KEY" ||
      key === "GEMINI_MODEL"
    ) {
      delete process.env[key];
    }
  }

  process.env.NODE_ENV = "test";
  process.env.ANALYSIS_RATE_LIMIT_STORE = "memory";
  process.env.ANALYSIS_RATE_LIMIT_KEY_PREFIX = `sec-test-${++scenarioCounter}`;
  process.env.ANALYSIS_ACCESS_CODE = ACCESS_CODE;

  for (const [key, value] of Object.entries(overrides)) {
    if (value === null) delete process.env[key];
    else process.env[key] = value;
  }
}

function advance(ms) {
  fakeNow += ms;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Deterministic stand-in for Upstash Redis. It applies the same atomic
 * semantics the real store relies on (SET NX PX, INCR+EXPIRE Lua,
 * compare-and-refresh/delete Lua) against the fake clock, and records every
 * command so tests can assert on the exact wire shape.
 */
class FakeRedis {
  constructor() {
    this.entries = new Map();
    this.commands = [];
  }

  read(key) {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= fakeNow) {
      this.entries.delete(key);
      return null;
    }
    return entry;
  }

  write(key, value, ttlMs) {
    this.entries.set(key, { value, expiresAt: fakeNow + Math.max(1, Math.ceil(ttlMs)) });
  }

  fetch = async (_url, init) => {
    const args = JSON.parse(init.body);
    this.commands.push(args);
    return Response.json({ result: this.execute(args) });
  };

  execute(args) {
    const [command, ...rest] = args;
    switch (command) {
      case "SET": {
        const [key, value, ...options] = rest;
        if (options.includes("NX") && this.read(key)) return null;
        const ttlIndex = options.indexOf("PX");
        this.write(key, value, Number(options[ttlIndex + 1]));
        return "OK";
      }
      case "GET":
        return this.read(rest[0])?.value ?? null;
      case "PTTL": {
        const entry = this.read(rest[0]);
        return entry ? entry.expiresAt - fakeNow : -2;
      }
      case "DEL":
        return this.entries.delete(rest[0]) ? 1 : 0;
      case "EVAL": {
        const script = rest[0];
        const key = rest[2];
        const argv = rest.slice(3);
        if (script.includes("INCR")) {
          const current = this.read(key);
          const next = (current ? Number(current.value) : 0) + 1;
          if (current) current.value = String(next);
          else this.write(key, String(next), Number(argv[0]) * 1000);
          return next;
        }
        if (script.includes("PEXPIRE")) {
          const entry = this.read(key);
          if (!entry || entry.value !== argv[0]) return 0;
          entry.expiresAt = fakeNow + Number(argv[1]);
          return 1;
        }
        if (script.includes("DEL")) {
          const entry = this.read(key);
          if (!entry || entry.value !== argv[0]) return 0;
          this.entries.delete(key);
          return 1;
        }
        return null;
      }
      default:
        throw new Error(`Unexpected Redis command: ${command}`);
    }
  }
}

function section(name) {
  console.log(`\n=== ${name} ===`);
}

function check(name, passed, details = "") {
  if (passed) {
    console.log(`  PASS ${name}`);
    return;
  }
  console.log(`  FAIL ${name}${details ? ` — ${details}` : ""}`);
  failures += 1;
}

function makeRequest({
  ip = "198.51.100.7",
  authCode = ACCESS_CODE,
  body = VALID_BODY,
  contentType = "application/json",
} = {}) {
  const headers = new Headers();
  if (contentType) headers.set("content-type", contentType);
  if (ip) headers.set("x-forwarded-for", ip);
  if (authCode !== null) headers.set("x-analysis-access-code", authCode);

  return new Request("http://localhost:3000/api/analyze", {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function send(options) {
  const response = await route.POST(makeRequest(options));
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, json, retryAfter: response.headers.get("retry-after") };
}

/** True when the request got past auth, rate limits and validation to the Gemini guard. */
function reachedGemini(result) {
  return (
    result.status === 500 &&
    result.json?.code === "not_configured" &&
    /not configured/i.test(result.json?.error ?? "")
  );
}

/** Fast settings for tests that only care about one limit. */
const WIDE_LIMITS = {
  ANALYSIS_RATE_LIMIT_COOLDOWN_SECONDS: "0",
  ANALYSIS_RATE_LIMIT_PER_MINUTE: "100",
  ANALYSIS_RATE_LIMIT_PER_HOUR: "1000",
  ANALYSIS_GLOBAL_REQUESTS_PER_MINUTE: "100",
  ANALYSIS_GLOBAL_REQUESTS_PER_HOUR: "1000",
  ANALYSIS_GLOBAL_MAX_CONCURRENT: "10",
};

function streamingRequest(ip) {
  let controller;
  let settled = false;
  let markReadStarted;
  const readStarted = new Promise((resolve) => {
    markReadStarted = resolve;
  });

  const stream = new ReadableStream({
    start(c) {
      controller = c;
    },
    pull() {
      markReadStarted();
    },
  });

  const request = new Request("http://localhost:3000/api/analyze", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-forwarded-for": ip,
      "x-analysis-access-code": ACCESS_CODE,
    },
    body: stream,
    duplex: "half",
  });

  return {
    request,
    readStarted,
    finish(payload) {
      if (settled) return;
      settled = true;
      controller.enqueue(new TextEncoder().encode(payload));
      controller.close();
    },
    fail() {
      if (settled) return;
      settled = true;
      controller.error(new Error("Simulated request failure"));
    },
  };
}

async function accessCodeTests() {
  section("1. Missing access code");
  resetEnv();
  let result = await send({ authCode: null });
  check("returns HTTP 401", result.status === 401, `got ${result.status}`);
  check("code is access_code_required", result.json?.code === "access_code_required");
  check("no Retry-After header", result.retryAfter === null);
  check("does not echo the configured code", !JSON.stringify(result.json).includes(ACCESS_CODE));

  section("2. Incorrect access code");
  resetEnv();
  result = await send({ authCode: "definitely-wrong" });
  check("returns HTTP 401", result.status === 401, `got ${result.status}`);
  check("code is access_code_invalid", result.json?.code === "access_code_invalid");
  check("does not echo the configured code", !JSON.stringify(result.json).includes(ACCESS_CODE));

  section("3. Correct access code");
  resetEnv();
  result = await send();
  check("passes the security gate and reaches the Gemini guard", reachedGemini(result), JSON.stringify(result.json));

  section("4a. Missing production configuration (no access code)");
  resetEnv({ NODE_ENV: "production", ANALYSIS_ACCESS_CODE: null });
  result = await send({ authCode: null });
  check("fails closed with HTTP 503", result.status === 503, `got ${result.status}`);
  check("code is not_configured", result.json?.code === "not_configured");

  section("4b. Production without a distributed rate-limit store");
  // Auto mode must not silently degrade to per-instance memory limits.
  resetEnv({ NODE_ENV: "production", ANALYSIS_RATE_LIMIT_STORE: null });
  result = await send();
  check("fails closed with HTTP 503", result.status === 503, `got ${result.status}`);
  check("code is rate_limit_unavailable", result.json?.code === "rate_limit_unavailable");
}

async function accessCodeLockoutTests() {
  section("5. Repeated incorrect access code attempts");
  resetEnv({ ANALYSIS_ACCESS_CODE_MAX_FAILURES: "3" });

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const result = await send({ authCode: `wrong-${attempt}` });
    check(`attempt ${attempt} returns 401`, result.status === 401, `got ${result.status}`);
  }

  const locked = await send({ authCode: "wrong-4" });
  check("lockout returns HTTP 429", locked.status === 429, `got ${locked.status}`);
  check("code is access_code_locked", locked.json?.code === "access_code_locked");
  check("Retry-After header is present", Number(locked.retryAfter) > 0, String(locked.retryAfter));
  check(
    "Retry-After matches the body",
    Number(locked.retryAfter) === locked.json?.retryAfterSeconds,
    `${locked.retryAfter} vs ${locked.json?.retryAfterSeconds}`,
  );

  const correctWhileLocked = await send();
  check(
    "a correct code is still rejected while locked out",
    correctWhileLocked.status === 429,
    `got ${correctWhileLocked.status}`,
  );

  advance(901_000);
  const afterWindow = await send({ authCode: "wrong-again" });
  check("lockout expires with its window", afterWindow.status === 401, `got ${afterWindow.status}`);
}

async function rateLimitTests() {
  section("6. Request cooldown (default 15s)");
  resetEnv();
  const first = await send();
  check("first request passes", reachedGemini(first), JSON.stringify(first.json));

  const cooled = await send();
  check("second request returns HTTP 429", cooled.status === 429, `got ${cooled.status}`);
  check("code is rate_limited", cooled.json?.code === "rate_limited");
  check("message mentions the cooldown", /too quickly/i.test(cooled.json?.error ?? ""), cooled.json?.error);
  check("Retry-After header is present and <= 15", Number(cooled.retryAfter) > 0 && Number(cooled.retryAfter) <= 15, String(cooled.retryAfter));
  check(
    "Retry-After matches the body",
    Number(cooled.retryAfter) === cooled.json?.retryAfterSeconds,
    `${cooled.retryAfter} vs ${cooled.json?.retryAfterSeconds}`,
  );

  advance(16_000);
  const afterCooldown = await send();
  check("request passes once the cooldown elapses", reachedGemini(afterCooldown), JSON.stringify(afterCooldown.json));

  section("7. Per-minute limit");
  resetEnv({
    ...WIDE_LIMITS,
    ANALYSIS_RATE_LIMIT_PER_MINUTE: "2",
    ANALYSIS_RATE_LIMIT_PER_HOUR: "100",
  });
  const minuteA = await send({ ip: "198.51.100.30" });
  const minuteB = await send({ ip: "198.51.100.30" });
  check("first two requests pass", reachedGemini(minuteA) && reachedGemini(minuteB));
  const minuteC = await send({ ip: "198.51.100.30" });
  check("third request returns HTTP 429", minuteC.status === 429, `got ${minuteC.status}`);
  check("message mentions the minute limit", /minute/i.test(minuteC.json?.error ?? ""), minuteC.json?.error);
  check("Retry-After is within the minute", Number(minuteC.retryAfter) > 0 && Number(minuteC.retryAfter) <= 60, String(minuteC.retryAfter));

  advance(61_000);
  const minuteAfterReset = await send({ ip: "198.51.100.30" });
  check("limit resets with the next minute window", reachedGemini(minuteAfterReset), JSON.stringify(minuteAfterReset.json));

  section("8. Per-hour limit");
  resetEnv({
    ...WIDE_LIMITS,
    ANALYSIS_RATE_LIMIT_PER_MINUTE: "100",
    ANALYSIS_RATE_LIMIT_PER_HOUR: "2",
  });
  const hourA = await send({ ip: "198.51.100.40" });
  const hourB = await send({ ip: "198.51.100.40" });
  check("first two requests pass", reachedGemini(hourA) && reachedGemini(hourB));
  const hourC = await send({ ip: "198.51.100.40" });
  check("third request returns HTTP 429", hourC.status === 429, `got ${hourC.status}`);
  check("message mentions the hourly limit", /hourly|hour/i.test(hourC.json?.error ?? ""), hourC.json?.error);
  check("Retry-After is within the hour", Number(hourC.retryAfter) > 0 && Number(hourC.retryAfter) <= 3600, String(hourC.retryAfter));
}

async function concurrencyTests() {
  section("9. Concurrent request rejection (per client)");
  resetEnv({ ...WIDE_LIMITS, ANALYSIS_RATE_LIMIT_MAX_CONCURRENT: "1" });

  const held = streamingRequest("198.51.100.50");
  const pending = route.POST(held.request);
  try {
    await held.readStarted;

    const blocked = await send({ ip: "198.51.100.50" });
    check("second concurrent request returns HTTP 429", blocked.status === 429, `got ${blocked.status}`);
    check("code is rate_limited", blocked.json?.code === "rate_limited");
    check("message mentions the running analysis", /already running/i.test(blocked.json?.error ?? ""), blocked.json?.error);
    check("Retry-After does not exceed the lock TTL", Number(blocked.retryAfter) > 0 && Number(blocked.retryAfter) <= 40, String(blocked.retryAfter));

    held.finish("{}");
    const heldResponse = await pending;
    check("the in-flight request completes", heldResponse.status === 400, `got ${heldResponse.status}`);
  } finally {
    held.finish("");
  }

  section("11. Lock release after success");
  const afterSuccess = await send({ ip: "198.51.100.50" });
  check("a new request is not treated as concurrent", reachedGemini(afterSuccess), JSON.stringify(afterSuccess.json));

  section("Global concurrency limit");
  resetEnv({ ...WIDE_LIMITS, ANALYSIS_GLOBAL_MAX_CONCURRENT: "1" });
  const globalHeld = streamingRequest("198.51.100.60");
  const globalPending = route.POST(globalHeld.request);
  try {
    await globalHeld.readStarted;
    const globalBlocked = await send({ ip: "198.51.100.61" });
    check("another client is rejected", globalBlocked.status === 429, `got ${globalBlocked.status}`);
    check(
      "message mentions the coach being busy",
      /busy with other analyses/i.test(globalBlocked.json?.error ?? ""),
      globalBlocked.json?.error,
    );
  } finally {
    globalHeld.fail();
  }
  const failedResponse = await globalPending;
  check("the failed request maps to HTTP 500", failedResponse.status === 500, `got ${failedResponse.status}`);

  section("12. Lock release after an error");
  const afterError = await send({ ip: "198.51.100.62" });
  check("the global lock is released", reachedGemini(afterError), JSON.stringify(afterError.json));

  section("12b. Lock release when the store fails");
  resetEnv({ ...WIDE_LIMITS });
  const store = new MemoryRateLimitStore();
  const config = readRateLimitConfig();
  const clientId = "unit-client";
  const failingStore = {
    kind: "memory",
    incrementWindow: async () => {
      throw new RateLimitStoreError("simulated store failure");
    },
    setIfAbsent: (key, value, ttlMs) => store.setIfAbsent(key, value, ttlMs),
    get: (key) => store.get(key),
    ttlMs: (key) => store.ttlMs(key),
    refreshIfValue: (key, value, ttlMs) => store.refreshIfValue(key, value, ttlMs),
    releaseIfValue: (key, value) => store.releaseIfValue(key, value),
    delete: (key) => store.delete(key),
  };

  await assert.rejects(
    enforceAnalysisRateLimit({ clientId, config, store: failingStore }),
    /simulated store failure/,
  );
  check(
    "client lock released after a store failure",
    (await store.get(`lock:client:${clientId}:0`)) === null,
  );
  check("global lock released after a store failure", (await store.get("lock:global:0")) === null);

  section("12c. Lock release when a request is denied");
  resetEnv();
  const deniedConfig = readRateLimitConfig();
  const denyStore = new MemoryRateLimitStore();
  const firstDecision = await enforceAnalysisRateLimit({
    clientId,
    config: deniedConfig,
    store: denyStore,
    now: fakeNow,
  });
  check("first decision is allowed", firstDecision.allowed === true);
  // Finish the first request (as the route's finally block does) so the second
  // request is new, then confirm the cooldown denial leaves no locks behind.
  if (firstDecision.allowed) await firstDecision.release();
  const secondDecision = await enforceAnalysisRateLimit({
    clientId,
    config: deniedConfig,
    store: denyStore,
    now: fakeNow,
  });
  check(
    "second decision is denied by the cooldown",
    secondDecision.allowed === false && secondDecision.reason === "cooldown",
    secondDecision.allowed ? "allowed" : secondDecision.reason,
  );
  check(
    "locks were released on denial",
    (await denyStore.get(`lock:client:${clientId}:0`)) === null &&
      (await denyStore.get("lock:global:0")) === null,
  );
}

async function globalBudgetTests() {
  section("10. Global request budget");
  resetEnv({
    ...WIDE_LIMITS,
    ANALYSIS_RATE_LIMIT_PER_MINUTE: "100",
    ANALYSIS_GLOBAL_REQUESTS_PER_MINUTE: "2",
    ANALYSIS_GLOBAL_REQUESTS_PER_HOUR: "100",
  });

  const one = await send({ ip: "198.51.100.70" });
  const two = await send({ ip: "198.51.100.71" });
  check("requests from two clients pass", reachedGemini(one) && reachedGemini(two));

  const three = await send({ ip: "198.51.100.72" });
  check("the next client is rejected by the global budget", three.status === 429, `got ${three.status}`);
  check("message mentions the shared limit", /shared limit/i.test(three.json?.error ?? ""), three.json?.error);
  check("Retry-After is present", Number(three.retryAfter) > 0, String(three.retryAfter));
}

async function configEndpointTests() {
  section("GET /api/analyze (access code discovery)");
  resetEnv();
  let response = await route.GET();
  let body = await response.json();
  check("reports the code as required", body.accessCodeRequired === true);
  check("never includes the code", !JSON.stringify(body).includes(ACCESS_CODE));

  resetEnv({ ANALYSIS_ACCESS_CODE: null, ANALYSIS_DISABLE_ACCESS_CODE: "1" });
  body = await (await route.GET()).json();
  check("reports the development opt-out as not required", body.accessCodeRequired === false);

  resetEnv({ NODE_ENV: "production", ANALYSIS_ACCESS_CODE: null });
  body = await (await route.GET()).json();
  check("reports no requirement when production is misconfigured", body.accessCodeRequired === false);
}

async function validationTests() {
  section("18. Existing backend validation scenarios");
  resetEnv({ ...WIDE_LIMITS });

  const cases = [
    {
      name: "malformed JSON",
      options: { body: "{\"image\":", ip: "203.0.113.1" },
      expect: 400,
    },
    {
      name: "missing Content-Type",
      options: { contentType: null, ip: "203.0.113.2" },
      expect: 400,
    },
    {
      name: "unsupported image type",
      options: { body: { image: JPEG, mimeType: "image/gif" }, ip: "203.0.113.3" },
      expect: 400,
    },
    {
      name: "invalid base64",
      options: { body: { image: "not valid base64!", mimeType: "image/jpeg" }, ip: "203.0.113.4" },
      expect: 400,
    },
    {
      name: "mismatched image signature",
      options: {
        body: {
          image: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]).toString("base64"),
          mimeType: "image/jpeg",
        },
        ip: "203.0.113.5",
      },
      expect: 400,
    },
    {
      name: "too many constraints",
      options: {
        body: {
          image: JPEG,
          mimeType: "image/jpeg",
          constraints: Array.from({ length: 11 }, (_, index) => `constraint ${index}`),
        },
        ip: "203.0.113.6",
      },
      expect: 400,
    },
    {
      name: "oversized posture summary",
      options: {
        body: { image: JPEG, mimeType: "image/jpeg", postureSummary: "x".repeat(1001) },
        ip: "203.0.113.7",
      },
      expect: 400,
    },
    {
      name: "oversized request body",
      options: { body: { image: "A".repeat(4 * 1024 * 1024), mimeType: "image/jpeg" }, ip: "203.0.113.8" },
      expect: 413,
    },
    {
      name: "oversized decoded image",
      options: {
        body: {
          image: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(2 * 1024 * 1024)]).toString("base64"),
          mimeType: "image/jpeg",
        },
        ip: "203.0.113.9",
      },
      expect: 413,
    },
  ];

  for (const testCase of cases) {
    const result = await send(testCase.options);
    check(`${testCase.name} returns ${testCase.expect}`, result.status === testCase.expect, `got ${result.status}`);
    check(
      `${testCase.name} returns a JSON error`,
      result.json?.status === "error" && typeof result.json?.error === "string",
    );
  }
}

async function mockModeTests() {
  section("17. Development mock mode");
  const mockPath = require.resolve("./.test-build/lib/mock-analysis.js");

  function loadMock() {
    delete require.cache[mockPath];
    return require(mockPath);
  }

  process.env.NODE_ENV = "development";
  process.env.NEXT_PUBLIC_ANALYSIS_MOCK = "1";
  const devMock = loadMock();
  check("mock mode is enabled in development when configured", devMock.MOCK_ANALYSIS_ENABLED === true);

  process.env.NODE_ENV = "production";
  const prodMock = loadMock();
  check("mock mode can never be enabled in production", prodMock.MOCK_ANALYSIS_ENABLED === false);

  const result = await devMock.runMockAnalysis("success_no_box");
  check(
    "mock responses are deterministic and quota-free",
    result.ok === true && result.analysis.status === "success" && Array.isArray(result.analysis.box_2d),
  );
  const wider = await devMock.runMockAnalysis("wider_photo");
  check("mock wider-photo scenario has no box", wider.ok === true && wider.analysis.status === "need_wider_photo" && wider.analysis.box_2d.length === 0);
  const rateLimited = await devMock.runMockAnalysis("error");
  check("mock error scenario reports 429", rateLimited.ok === false && rateLimited.status === 429);
}

async function productionStoreTests() {
  section("4c. Production refuses ANALYSIS_RATE_LIMIT_STORE=memory");
  resetEnv({ NODE_ENV: "production", ANALYSIS_RATE_LIMIT_STORE: "memory" });
  const resolution = resolveRateLimitStore(readRateLimitConfig());
  check(
    "store resolution fails closed",
    resolution.ok === false && resolution.reason === "memory-disallowed",
    resolution.ok ? "resolved anyway" : resolution.reason,
  );

  const result = await send();
  check("request fails closed with HTTP 503", result.status === 503, `got ${result.status}`);
  check("code is rate_limit_unavailable", result.json?.code === "rate_limit_unavailable");

  section("4d. The development memory store is preserved");
  resetEnv({ NODE_ENV: "development", ANALYSIS_RATE_LIMIT_STORE: "memory" });
  const devResolution = resolveRateLimitStore(readRateLimitConfig());
  check("store resolution succeeds", devResolution.ok === true);
  check("a memory store is used", devResolution.ok && devResolution.store.kind === "memory");
  check("it is labelled development only", devResolution.ok && devResolution.developmentOnly === true);
  check("requests still work in development", reachedGemini(await send()));

  section("4e. Production requires and accepts Upstash Redis");
  resetEnv({
    NODE_ENV: "production",
    ANALYSIS_RATE_LIMIT_STORE: "auto",
    UPSTASH_REDIS_REST_URL: "https://example.upstash.io",
    UPSTASH_REDIS_REST_TOKEN: "test-token",
  });
  const redisResolution = resolveRateLimitStore(readRateLimitConfig());
  check(
    "auto mode selects Redis when credentials exist",
    redisResolution.ok === true && redisResolution.store.kind === "redis",
    redisResolution.ok ? redisResolution.store.kind : redisResolution.reason,
  );
  check(
    "the Redis store is not labelled development only",
    redisResolution.ok && redisResolution.developmentOnly === false,
  );

  resetEnv({ NODE_ENV: "production", ANALYSIS_RATE_LIMIT_STORE: "redis" });
  const missingCredentials = resolveRateLimitStore(readRateLimitConfig());
  check(
    "explicit redis without credentials fails closed",
    missingCredentials.ok === false && missingCredentials.reason === "not-configured",
    missingCredentials.ok ? "resolved anyway" : missingCredentials.reason,
  );

  resetEnv({ NODE_ENV: "production", ANALYSIS_RATE_LIMIT_STORE: null });
  const autoNoCredentials = resolveRateLimitStore(readRateLimitConfig());
  check(
    "auto mode without credentials fails closed in production",
    autoNoCredentials.ok === false && autoNoCredentials.reason === "not-configured",
    autoNoCredentials.ok ? "resolved anyway" : autoNoCredentials.reason,
  );
}

async function slotConcurrencyTests() {
  section("13. Concurrency slots are capped and use unique tokens");
  resetEnv({
    ...WIDE_LIMITS,
    ANALYSIS_GLOBAL_MAX_CONCURRENT: "2",
    ANALYSIS_RATE_LIMIT_MAX_CONCURRENT: "1",
    ANALYSIS_RATE_LIMIT_COOLDOWN_SECONDS: "0",
  });
  const config = readRateLimitConfig();
  const store = new MemoryRateLimitStore();

  const first = await enforceAnalysisRateLimit({ clientId: "slot-a", config, store, now: fakeNow });
  const second = await enforceAnalysisRateLimit({ clientId: "slot-b", config, store, now: fakeNow });
  check("two clients fit in two global slots", first.allowed === true && second.allowed === true);

  const third = await enforceAnalysisRateLimit({ clientId: "slot-c", config, store, now: fakeNow });
  check(
    "the third client is denied by global concurrency",
    third.allowed === false && third.reason === "global-concurrency",
    third.allowed ? "allowed" : third.reason,
  );

  const slotZero = await store.get("lock:global:0");
  const slotOne = await store.get("lock:global:1");
  check(
    "each global slot holds a distinct request token",
    Boolean(slotZero) && Boolean(slotOne) && slotZero !== slotOne,
    JSON.stringify([slotZero, slotOne]),
  );
  check(
    "the denial did not disturb the held slots",
    (await store.get("lock:client:slot-c:0")) === null,
  );

  if (first.allowed) await first.release();
  if (second.allowed) await second.release();
  check(
    "released slots are free again",
    (await store.get("lock:global:0")) === null && (await store.get("lock:global:1")) === null,
  );

  section("13b. Per-client concurrency cap");
  const multiClientConfig = { ...config, maxConcurrent: 2, globalMaxConcurrent: 10 };
  const multiStore = new MemoryRateLimitStore();
  const clientFirst = await enforceAnalysisRateLimit({
    clientId: "multi",
    config: multiClientConfig,
    store: multiStore,
    now: fakeNow,
  });
  const clientSecond = await enforceAnalysisRateLimit({
    clientId: "multi",
    config: multiClientConfig,
    store: multiStore,
    now: fakeNow,
  });
  check("both slots for one client are usable", clientFirst.allowed === true && clientSecond.allowed === true);
  const clientThird = await enforceAnalysisRateLimit({
    clientId: "multi",
    config: multiClientConfig,
    store: multiStore,
    now: fakeNow,
  });
  check(
    "the third concurrent request for that client is denied",
    clientThird.allowed === false && clientThird.reason === "concurrent-request",
    clientThird.allowed ? "allowed" : clientThird.reason,
  );
  if (clientFirst.allowed) await clientFirst.release();
  if (clientSecond.allowed) await clientSecond.release();
  check(
    "per-client slots are released",
    (await multiStore.get("lock:client:multi:0")) === null &&
      (await multiStore.get("lock:client:multi:1")) === null,
  );

  section("13c. In-flight locks are refreshed while the request runs");
  const heartbeatConfig = {
    ...config,
    maxConcurrent: 1,
    globalMaxConcurrent: 1,
    cooldownSeconds: 0,
    perMinute: 100,
    perHour: 1000,
    globalPerMinute: 100,
    globalPerHour: 1000,
    lockSeconds: 5,
  };
  const heartbeatStore = new MemoryRateLimitStore();
  const refreshCalls = [];
  const spyStore = {
    kind: heartbeatStore.kind,
    incrementWindow: (key, seconds) => heartbeatStore.incrementWindow(key, seconds),
    setIfAbsent: (key, value, ttlMs) => heartbeatStore.setIfAbsent(key, value, ttlMs),
    get: (key) => heartbeatStore.get(key),
    ttlMs: (key) => heartbeatStore.ttlMs(key),
    refreshIfValue: (key, value, ttlMs) => {
      refreshCalls.push([key, value]);
      return heartbeatStore.refreshIfValue(key, value, ttlMs);
    },
    releaseIfValue: (key, value) => heartbeatStore.releaseIfValue(key, value),
    delete: (key) => heartbeatStore.delete(key),
  };

  const heartbeatDecision = await enforceAnalysisRateLimit({
    clientId: "hb",
    config: heartbeatConfig,
    store: spyStore,
    now: fakeNow,
    lockHeartbeatMs: 15,
  });
  check("the heartbeat request is allowed", heartbeatDecision.allowed === true);
  await sleep(70);
  const refreshedKeys = new Set(refreshCalls.map(([key]) => key));
  check(
    "the per-client lock is refreshed",
    refreshedKeys.has("lock:client:hb:0"),
    [...refreshedKeys].join(","),
  );
  check("the global lock is refreshed", refreshedKeys.has("lock:global:0"), [...refreshedKeys].join(","));

  if (heartbeatDecision.allowed) await heartbeatDecision.release();
  const callsAtRelease = refreshCalls.length;
  await sleep(70);
  check(
    "the heartbeat stops when the locks are released",
    refreshCalls.length === callsAtRelease,
    `${callsAtRelease} → ${refreshCalls.length}`,
  );
}

async function upstashStoreTests() {
  section("14. Redis store: atomic locks, compare-and-delete, bounded timeout");
  const redis = new FakeRedis();
  const makeStore = (overrides = {}) =>
    new UpstashRateLimitStore({
      url: "https://redis.example",
      token: "secret-token",
      prefix: `up-${++scenarioCounter}`,
      fetchImpl: redis.fetch,
      ...overrides,
    });

  const storeA = makeStore({ prefix: "up-atomic" });
  const storeB = makeStore({ prefix: "up-atomic" });
  const race = await Promise.all([
    storeA.setIfAbsent("lock:global:0", "token-a", 5_000),
    storeB.setIfAbsent("lock:global:0", "token-b", 5_000),
  ]);
  check(
    "exactly one instance wins a contested slot",
    race.filter(Boolean).length === 1,
    JSON.stringify(race),
  );
  const setCommand = redis.commands.find((command) => command[0] === "SET");
  check(
    "the lock is one atomic SET NX PX command",
    setCommand?.includes("NX") && setCommand?.includes("PX"),
    JSON.stringify(setCommand),
  );

  check(
    "a non-owner cannot refresh the lock",
    (await storeB.refreshIfValue("lock:global:0", "token-b", 5_000)) === false,
  );
  await storeB.releaseIfValue("lock:global:0", "token-b");
  check(
    "a mismatched release leaves the lock intact",
    (await storeA.get("lock:global:0")) === "token-a",
  );

  advance(6_000);
  check("the new holder acquires the expired slot", (await storeB.setIfAbsent("lock:global:0", "token-b", 5_000)) === true);
  await storeA.releaseIfValue("lock:global:0", "token-a");
  check(
    "a stale owner cannot delete another request's lock",
    (await storeA.get("lock:global:0")) === "token-b",
  );
  check(
    "a stale owner cannot refresh another request's lock",
    (await storeA.refreshIfValue("lock:global:0", "token-a", 5_000)) === false,
  );
  check(
    "the current owner can refresh its lock",
    (await storeB.refreshIfValue("lock:global:0", "token-b", 5_000)) === true,
  );
  check(
    "release is a single compare-and-delete script",
    redis.commands.some((command) => command[0] === "EVAL" && command[1].includes("DEL")),
  );

  section("14b. Redis counters are incremented atomically with a TTL");
  const counterStore = makeStore();
  check("the first increment returns 1", (await counterStore.incrementWindow("count:min:x", 60)) === 1);
  check("the second increment returns 2", (await counterStore.incrementWindow("count:min:x", 60)) === 2);
  const counterTtl = await counterStore.ttlMs("count:min:x");
  check(
    "the window TTL is set and bounded",
    counterTtl > 0 && counterTtl <= 60_000,
    String(counterTtl),
  );
  check(
    "increment and expiry run in one Lua script",
    redis.commands.some(
      (command) => command[0] === "EVAL" && command[1].includes("INCR") && command[1].includes("EXPIRE"),
    ),
  );

  section("14c. Redis commands have a hard deadline");
  const hangingFetch = (_url, init) =>
    new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => {
        reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      });
    });
  const slowStore = makeStore({ timeoutMs: 25, fetchImpl: hangingFetch });
  const startedAt = performance.now();
  let timeoutError = null;
  try {
    await slowStore.get("anything");
  } catch (error) {
    timeoutError = error;
  }
  const elapsed = performance.now() - startedAt;
  check(
    "a hanging Redis request is aborted",
    timeoutError instanceof RateLimitStoreError,
    String(timeoutError),
  );
  check("the abort happens inside the configured deadline", elapsed < 1_500, `${Math.round(elapsed)}ms`);
  check(
    "store errors never leak the token",
    !String(timeoutError?.message ?? "").includes("secret-token"),
  );

  const rejectingStore = makeStore({
    fetchImpl: async () => Response.json({ error: "invalid token" }, { status: 401 }),
  });
  let rejection = null;
  try {
    await rejectingStore.get("anything");
  } catch (error) {
    rejection = error;
  }
  check("an HTTP error becomes a store error", rejection instanceof RateLimitStoreError);

  section("14d. Request-level Redis failure fails closed");
  resetEnv({
    NODE_ENV: "production",
    ANALYSIS_RATE_LIMIT_STORE: "redis",
    UPSTASH_REDIS_REST_URL: "https://redis.example",
    UPSTASH_REDIS_REST_TOKEN: "secret-token",
    ANALYSIS_RATE_LIMIT_REDIS_TIMEOUT_MS: "250",
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = hangingFetch;
  try {
    const result = await send();
    check("the request returns HTTP 503", result.status === 503, `got ${result.status}`);
    check("code is rate_limit_unavailable", result.json?.code === "rate_limit_unavailable");
    check("the token is never echoed", !JSON.stringify(result.json).includes("secret-token"));
  } finally {
    globalThis.fetch = originalFetch;
  }
}

async function main() {
  try {
    await accessCodeTests();
    await productionStoreTests();
    await accessCodeLockoutTests();
    await rateLimitTests();
    await concurrencyTests();
    await slotConcurrencyTests();
    await globalBudgetTests();
    await upstashStoreTests();
    await configEndpointTests();
    await validationTests();
    await mockModeTests();
  } catch (error) {
    console.error("\nUnexpected test failure:", error);
    failures += 1;
  }

  if (failures > 0) {
    console.error(`\n${failures} check(s) failed.`);
    process.exitCode = 1;
  } else {
    console.log("\nAll security checks passed.");
  }
}

main();
