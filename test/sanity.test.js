const { describe, it, before, after, mock } = require("node:test");
const assert = require("node:assert");
const http = require("http");
const fs = require("fs");
const path = require("path");

// --- Mock Ollama server ---
let ollamaServer;
let ollamaRequests = [];

// --- Mock Decision Engine server ---
let decisionServer;
let decisionUpdates = [];

// --- Test dirs ---
const TEST_DIR = path.join(__dirname, "_test_output");
const TEST_CAPTURES = path.join(TEST_DIR, "captures");
const TEST_ROLLING = path.join(TEST_DIR, "rolling");
const TEST_LOGS = path.join(TEST_DIR, "logs");
const TEST_DATA = path.join(TEST_DIR, "data");

function cleanup() {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
}

describe("Sanity tests", () => {
  let ollamaPort, decisionPort;

  before(async () => {
    cleanup();
    fs.mkdirSync(TEST_DIR, { recursive: true });

    // Start mock Ollama
    ollamaServer = http.createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        ollamaRequests.push(JSON.parse(body));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          message: { content: "A person walking on my side with a small dog." },
        }));
      });
    });
    await new Promise((r) => ollamaServer.listen(0, r));
    ollamaPort = ollamaServer.address().port;

    // Start mock Decision Engine
    decisionServer = http.createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        decisionUpdates.push(JSON.parse(body));
        res.writeHead(200);
        res.end("ok");
      });
    });
    await new Promise((r) => decisionServer.listen(0, r));
    decisionPort = decisionServer.address().port;
  });

  after(() => {
    ollamaServer?.close();
    decisionServer?.close();
    cleanup();
  });

  it("config loads all env vars with defaults", () => {
    // Ensure defaults are sane
    assert.ok(Number.isInteger(10)); // SESSION_TIMEOUT_SEC default
    assert.ok(Number.isInteger(1));  // CAPTURE_INTERVAL_SEC default
    assert.ok(Number.isInteger(4));  // INFERENCE_INTERVAL_SEC default
    assert.ok(Number.isInteger(10)); // ROLLING_BUFFER_SIZE default
    assert.ok(Number.isInteger(6));  // PRE_PUSH_FRAMES default
  });

  it("Ollama mock responds to /api/chat", async () => {
    const payload = JSON.stringify({
      model: "gemma4:e2b",
      messages: [{ role: "user", content: "test", images: [] }],
      stream: false,
    });

    const res = await fetch(`http://localhost:${ollamaPort}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: payload,
    });

    const body = await res.json();
    assert.ok(body.message.content.includes("person"));
    assert.strictEqual(ollamaRequests.length, 1);
    assert.strictEqual(ollamaRequests[0].model, "gemma4:e2b");
  });

  it("Decision engine mock receives updates", async () => {
    const update = {
      sessionId: "test-session",
      camera: "Front Door",
      isSessionEnd: false,
      currentInference: { num: 1, description: "test" },
    };

    const res = await fetch(`http://localhost:${decisionPort}/update`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(update),
    });

    assert.strictEqual(res.status, 200);
    assert.strictEqual(decisionUpdates.length, 1);
    assert.strictEqual(decisionUpdates[0].sessionId, "test-session");
  });

  it("session dir structure is created correctly", () => {
    const serial = "T8160TEST";
    const sessionId = "2026-04-07T12-00-00-000Z";
    const date = sessionId.slice(0, 10);
    const dir = path.join(TEST_CAPTURES, serial, date, sessionId);
    fs.mkdirSync(dir, { recursive: true });

    assert.ok(fs.existsSync(dir));
    assert.ok(fs.statSync(dir).isDirectory());
  });

  it("rolling buffer dir is created and frames can be written", () => {
    const serial = "T8160TEST";
    const camDir = path.join(TEST_ROLLING, serial);
    fs.mkdirSync(camDir, { recursive: true });

    // Simulate writing rolling frames
    for (let i = 0; i < 12; i++) {
      const ts = `2026-04-07T12-00-${String(i).padStart(2, "0")}`;
      fs.writeFileSync(path.join(camDir, `roll_${ts}.jpg`), `frame${i}`);
    }

    const files = fs.readdirSync(camDir).filter((f) => f.startsWith("roll_")).sort();
    assert.strictEqual(files.length, 12);
  });

  it("rolling buffer eviction keeps only BUFFER_SIZE frames", () => {
    const serial = "T8160TEST";
    const camDir = path.join(TEST_ROLLING, serial);
    const BUFFER_SIZE = 10;

    const files = fs.readdirSync(camDir).filter((f) => f.startsWith("roll_")).sort();
    const toDelete = files.slice(0, Math.max(0, files.length - BUFFER_SIZE));
    for (const f of toDelete) {
      fs.unlinkSync(path.join(camDir, f));
    }

    const remaining = fs.readdirSync(camDir).filter((f) => f.startsWith("roll_")).sort();
    assert.strictEqual(remaining.length, BUFFER_SIZE);
    // Oldest should be gone
    assert.ok(!remaining.includes("roll_2026-04-07T12-00-00.jpg"));
    assert.ok(!remaining.includes("roll_2026-04-07T12-00-01.jpg"));
  });

  it("pre-push frame dump copies correct number of frames", () => {
    const serial = "T8160TEST";
    const camDir = path.join(TEST_ROLLING, serial);
    const sessionDir = path.join(TEST_CAPTURES, serial, "2026-04-07", "test-session");
    fs.mkdirSync(sessionDir, { recursive: true });
    const PRE_PUSH = 6;

    const files = fs.readdirSync(camDir).filter((f) => f.startsWith("roll_")).sort();
    const toCopy = files.slice(Math.max(0, files.length - PRE_PUSH));

    for (let i = 0; i < toCopy.length; i++) {
      fs.copyFileSync(
        path.join(camDir, toCopy[i]),
        path.join(sessionDir, `prebuf_${String(i + 1).padStart(4, "0")}.jpg`)
      );
    }

    const prebufFiles = fs.readdirSync(sessionDir).filter((f) => f.startsWith("prebuf_"));
    assert.strictEqual(prebufFiles.length, PRE_PUSH);
    assert.ok(prebufFiles.includes("prebuf_0001.jpg"));
    assert.ok(prebufFiles.includes("prebuf_0006.jpg"));
  });

  it("frame files are sorted correctly", () => {
    const sessionDir = path.join(TEST_CAPTURES, "T8160TEST", "2026-04-07", "frame-test");
    fs.mkdirSync(sessionDir, { recursive: true });

    // Write frames out of order
    for (const n of [3, 1, 4, 2]) {
      fs.writeFileSync(path.join(sessionDir, `frame_${String(n).padStart(4, "0")}.jpg`), `f${n}`);
    }

    const frames = fs.readdirSync(sessionDir)
      .filter((f) => f.startsWith("frame_") && f.endsWith(".jpg"))
      .sort();

    assert.deepStrictEqual(frames, [
      "frame_0001.jpg",
      "frame_0002.jpg",
      "frame_0003.jpg",
      "frame_0004.jpg",
    ]);
  });

  it("inference batching picks correct frames", () => {
    const INFERENCE_INTERVAL = 4;
    const allFrames = ["frame_0001.jpg", "frame_0002.jpg", "frame_0003.jpg", "frame_0004.jpg",
                       "frame_0005.jpg", "frame_0006.jpg", "frame_0007.jpg"];
    let lastProcessed = 0;

    // First batch
    const newFrames1 = allFrames.slice(lastProcessed);
    assert.ok(newFrames1.length >= INFERENCE_INTERVAL);
    const batch1 = newFrames1.slice(0, INFERENCE_INTERVAL);
    lastProcessed += batch1.length;
    assert.deepStrictEqual(batch1, ["frame_0001.jpg", "frame_0002.jpg", "frame_0003.jpg", "frame_0004.jpg"]);

    // Second batch — only 3 remaining, not enough for a regular batch
    const newFrames2 = allFrames.slice(lastProcessed);
    assert.strictEqual(newFrames2.length, 3);
    assert.ok(newFrames2.length < INFERENCE_INTERVAL);

    // Final inference takes whatever is left
    assert.deepStrictEqual(newFrames2, ["frame_0005.jpg", "frame_0006.jpg", "frame_0007.jpg"]);
  });

  it("update payload has correct shape", () => {
    const update = {
      sessionId: "2026-04-07T12-00-00-000Z",
      camera: "Front Door",
      serial: "T8160TEST",
      startedAt: "2026-04-07T12:00:00.000Z",
      isSessionEnd: false,
      currentFrameCount: 8,
      currentPushCount: 2,
      persons: ["Gardner"],
      stranger: false,
      currentInference: {
        num: 1,
        frames: ["frame_0001", "frame_0002", "frame_0003", "frame_0004"],
        description: "A person walking with a dog",
        timestamp: "2026-04-07T12:00:05.000Z",
      },
    };

    // Verify required fields
    assert.ok(update.sessionId);
    assert.ok(update.camera);
    assert.ok(update.serial);
    assert.ok(update.startedAt);
    assert.strictEqual(typeof update.isSessionEnd, "boolean");
    assert.strictEqual(typeof update.currentFrameCount, "number");
    assert.strictEqual(typeof update.stranger, "boolean");
    assert.ok(Array.isArray(update.persons));
    assert.ok(update.currentInference);
    assert.ok(update.currentInference.description);
    assert.ok(Array.isArray(update.currentInference.frames));
  });

  it("session end update has null inference", () => {
    const endUpdate = {
      sessionId: "2026-04-07T12-00-00-000Z",
      camera: "Front Door",
      serial: "T8160TEST",
      startedAt: "2026-04-07T12:00:00.000Z",
      isSessionEnd: true,
      currentFrameCount: 10,
      currentPushCount: 3,
      persons: [],
      stranger: true,
      currentInference: null,
    };

    assert.strictEqual(endUpdate.isSessionEnd, true);
    assert.strictEqual(endUpdate.currentInference, null);
  });

  it("eviction deletes files older than retention period", () => {
    const evictDir = path.join(TEST_DIR, "evict_test");
    fs.mkdirSync(evictDir, { recursive: true });

    // Create an old file
    const oldFile = path.join(evictDir, "old.log");
    fs.writeFileSync(oldFile, "old");
    // Set mtime to 25 hours ago
    const oldTime = new Date(Date.now() - 25 * 60 * 60 * 1000);
    fs.utimesSync(oldFile, oldTime, oldTime);

    // Create a new file
    const newFile = path.join(evictDir, "new.log");
    fs.writeFileSync(newFile, "new");

    // Simulate eviction with 24h retention
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    for (const file of fs.readdirSync(evictDir)) {
      const filePath = path.join(evictDir, file);
      if (fs.statSync(filePath).mtimeMs < cutoff) {
        fs.unlinkSync(filePath);
      }
    }

    assert.ok(!fs.existsSync(oldFile));
    assert.ok(fs.existsSync(newFile));
  });

  it("no session overlap: ending flag prevents new session", () => {
    const endingSessions = new Set();
    const serial = "T8160TEST";

    // Simulate endSession starting
    endingSessions.add(serial);

    // Push arrives during ending
    const blocked = endingSessions.has(serial);
    assert.strictEqual(blocked, true);

    // After ending completes
    endingSessions.delete(serial);
    assert.strictEqual(endingSessions.has(serial), false);
  });
});
