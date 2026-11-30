// Local integration test for POST /api/analyze.
// Requires the dev server on http://localhost:3000 and demo-desk.jpg in the project root.
// Run with: node test-api.mjs

import fs from "node:fs";

const API_URL = process.env.API_URL ?? "http://localhost:3000/api/analyze";
const IMAGE_PATH = "demo-desk.jpg";

const failures = [];

function logSection(name) {
  console.log(`\n=== ${name} ===`);
}

function check(name, passed, details) {
  if (passed) {
    console.log(`PASS ${name}`);
  } else {
    console.log(`FAIL ${name}${details ? ` — ${details}` : ""}`);
    failures.push(name);
  }
}

async function post(body, headers = { "content-type": "application/json" }) {
  const response = await fetch(API_URL, {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

  const text = await response.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: response.status, json };
}

async function happyPath() {
  logSection("Successful workspace analysis");

  if (!fs.existsSync(IMAGE_PATH)) {
    throw new Error(`${IMAGE_PATH} not found in the project root.`);
  }

  const image = fs.readFileSync(IMAGE_PATH).toString("base64");

  const { status, json } = await post({
    image,
    mimeType: "image/jpeg",
    constraints: ["Laptop only", "Zero budget", "No external keyboard or mouse"],
    postureSummary: "The user frequently leans forward towards the screen.",
  });

  console.log(`HTTP status: ${status}`);
  console.log(JSON.stringify(json, null, 2));

  if (status === 429 || status === 503) {
    console.log(
      `NOTE Gemini is temporarily unavailable (HTTP ${status}: quota or capacity), not an implementation failure. Re-run the test later.`,
    );
  }

  check("happy path returns 200", status === 200, `got ${status}`);
  check(
    "response has a supported status",
    json?.status === "success" || json?.status === "need_wider_photo",
    JSON.stringify(json?.status),
  );
  check("response has priorityIssue", typeof json?.priorityIssue === "string" && json.priorityIssue.length > 0);
  check("response has suggestion", typeof json?.suggestion === "string" && json.suggestion.length > 0);
  check("response has petMessage", typeof json?.petMessage === "string" && json.petMessage.length > 0);
  check("response has box_2d array", Array.isArray(json?.box_2d));
  if (json?.status === "need_wider_photo") {
    check("need_wider_photo returns an empty box", Array.isArray(json.box_2d) && json.box_2d.length === 0);
  }
}

function tinyJpegBase64() {
  // Minimal bytes with a valid JPEG signature, enough to exercise validation.
  return Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]).toString("base64");
}

async function validationCases() {
  const cases = [
    {
      name: "malformed JSON returns 400",
      run: () => post('{"image":'),
      expect: 400,
    },
    {
      name: "missing Content-Type returns 400",
      run: () => post(JSON.stringify({ image: tinyJpegBase64(), mimeType: "image/jpeg" }), {}),
      expect: 400,
    },
    {
      name: "unsupported image type returns 400",
      run: () => post({ image: tinyJpegBase64(), mimeType: "image/gif" }),
      expect: 400,
    },
    {
      name: "invalid base64 returns 400",
      run: () => post({ image: "not valid base64!", mimeType: "image/jpeg" }),
      expect: 400,
    },
    {
      name: "mismatched image signature returns 400",
      run: () =>
        post({
          image: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]).toString("base64"),
          mimeType: "image/jpeg",
        }),
      expect: 400,
    },
    {
      name: "too many constraints returns 400",
      run: () =>
        post({
          image: tinyJpegBase64(),
          mimeType: "image/jpeg",
          constraints: Array.from({ length: 11 }, (_, i) => `constraint ${i}`),
        }),
      expect: 400,
    },
    {
      name: "oversized posture summary returns 400",
      run: () =>
        post({
          image: tinyJpegBase64(),
          mimeType: "image/jpeg",
          postureSummary: "x".repeat(1001),
        }),
      expect: 400,
    },
    {
      name: "oversized request returns 413",
      run: () => post({ image: "A".repeat(4 * 1024 * 1024), mimeType: "image/jpeg" }),
      expect: 413,
    },
    {
      name: "oversized decoded image returns 413",
      run: () => {
        const buffer = Buffer.concat([
          Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
          Buffer.alloc(2 * 1024 * 1024),
        ]);
        return post({ image: buffer.toString("base64"), mimeType: "image/jpeg" });
      },
      expect: 413,
    },
  ];

  for (const testCase of cases) {
    logSection(testCase.name);
    try {
      const { status, json } = await testCase.run();
      console.log(`HTTP status: ${status}`);
      console.log(JSON.stringify(json, null, 2));
      check(`${testCase.name} (expected ${testCase.expect})`, status === testCase.expect, `got ${status}`);
      check(`${testCase.name} has a JSON error message`, json?.status === "error" && typeof json?.error === "string");
    } catch (error) {
      console.log(`ERROR ${testCase.name}: ${error.message}`);
      failures.push(testCase.name);
    }
  }
}

async function main() {
  try {
    await happyPath();
  } catch (error) {
    console.error(`\nHappy path failed: ${error.message}`);
    failures.push("happy path");
  }

  try {
    await validationCases();
  } catch (error) {
    console.error(`\nValidation checks failed: ${error.message}`);
    failures.push("validation checks");
  }

  if (failures.length > 0) {
    console.error(`\n${failures.length} check(s) failed: ${failures.join(", ")}`);
    process.exitCode = 1;
  } else {
    console.log("\nAll API checks passed.");
  }
}

main();
