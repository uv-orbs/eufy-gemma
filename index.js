require("dotenv").config();
const { EufySecurity } = require("eufy-security-client");
const TelegramBot = require("node-telegram-bot-api");
const { spawn, exec } = require("child_process");
const fs = require("fs");
const path = require("path");
const https = require("https");
const http = require("http");

// --- Config ---
const SESSION_TIMEOUT_SEC = parseInt(process.env.SESSION_TIMEOUT_SEC || "10", 10);
const CAPTURE_INTERVAL_SEC = parseInt(process.env.CAPTURE_INTERVAL_SEC || "1", 10);
const INFERENCE_INTERVAL_SEC = parseInt(process.env.INFERENCE_INTERVAL_SEC || "4", 10);
const OLLAMA_URL = process.env.OLLAMA_URL || "http://localhost:11434";
const OLLAMA_MODEL = process.env.OLLAMA_MODEL || "gemma4:e4b";
const DECISION_ENGINE_URL = process.env.DECISION_ENGINE_URL || "";

// --- Logging setup ---
const LOGS_DIR = path.join(__dirname, "logs");
fs.mkdirSync(LOGS_DIR, { recursive: true });
const sessionTs = new Date().toISOString().replace(/[:.]/g, "-");
const logFile = path.join(LOGS_DIR, `${sessionTs}.log`);
const logStream = fs.createWriteStream(logFile, { flags: "a" });

const origLog = console.log;
const origErr = console.error;
console.log = (...args) => {
  const line = `${new Date().toISOString()} ${args.join(" ")}`;
  origLog(line);
  logStream.write(line + "\n");
};
console.error = (...args) => {
  const line = `${new Date().toISOString()} [ERROR] ${args.join(" ")}`;
  origErr(line);
  logStream.write(line + "\n");
  // Forward errors to Telegram (async, fire-and-forget)
  if (telegram && CHAT_ID) {
    telegram.sendMessage(CHAT_ID, `⚠️ ${args.join(" ").substring(0, 500)}`).catch(() => {});
  }
};

console.log(`Session log: ${logFile}`);
console.log(`Config: SESSION_TIMEOUT_SEC=${SESSION_TIMEOUT_SEC} CAPTURE_INTERVAL_SEC=${CAPTURE_INTERVAL_SEC} INFERENCE_INTERVAL_SEC=${INFERENCE_INTERVAL_SEC} OLLAMA_MODEL=${OLLAMA_MODEL}`);
if (DECISION_ENGINE_URL) {
  console.log(`[OK] Decision engine: ${DECISION_ENGINE_URL}`);
} else {
  console.log("[WARN] DECISION_ENGINE_URL not set — updates will only be logged locally");
}

// --- Persistent data ---
const DATA_DIR = path.join(__dirname, "data");
fs.mkdirSync(DATA_DIR, { recursive: true });

const STORAGE = process.env.STORAGE_PATH || "./captures";
fs.mkdirSync(STORAGE, { recursive: true });

// Telegram setup
let telegram = null;
const CHAT_ID = process.env.TELEGRAM_CHAT_ID;
if (process.env.TELEGRAM_BOT_TOKEN && CHAT_ID) {
  telegram = new TelegramBot(process.env.TELEGRAM_BOT_TOKEN);
  console.log("[OK] Telegram bot configured");
} else {
  console.log("[WARN] Telegram not configured — skipping notifications");
}

async function notify(text) {
  console.log(`[TG] ${text}`);
  if (!telegram) return;
  try {
    await telegram.sendMessage(CHAT_ID, text);
  } catch (err) {
    console.error(`[TG ERR] ${err.message}`);
  }
}

async function notifyPhoto(imagePath, caption) {
  console.log(`[TG] Photo: ${imagePath}`);
  if (!telegram) return;
  try {
    await telegram.sendPhoto(CHAT_ID, imagePath, { caption });
  } catch (err) {
    console.error(`[TG ERR] sendPhoto: ${err.message}`);
  }
}

// --- Sessions and RTSP ---
const activeSessions = new Map(); // serial -> session
const rtspUrls = new Map();       // serial -> rtsp URL
const deviceNames = new Map();     // serial -> friendly name
let eufyClient = null;            // stored for RTSP re-requests

function makeSessionId() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

function getSessionDir(serial, sessionId) {
  const date = sessionId.slice(0, 10);
  const dir = path.join(STORAGE, serial, date, sessionId);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function saveImage(dir, data, label) {
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const filename = path.join(dir, `${ts}_${label}.jpg`);
  fs.writeFileSync(filename, data);
  console.log(`[SAVED] ${filename} (${data.length} bytes)`);
  return filename;
}

function downloadUrl(url) {
  return new Promise((resolve, reject) => {
    const client = url.startsWith("https") ? https : http;
    client.get(url, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve(Buffer.concat(chunks)));
      res.on("error", reject);
    }).on("error", reject);
  });
}

// --- Ollama / Gemma4 vision inference ---

const INFERENCE_PROMPT = [
  "You are a security camera analyst. These are consecutive frames (1 per second) from a security camera.",
  "Describe what is happening concisely: who is there, what they are doing, any animals, vehicles, or unusual activity.",
  "Be specific and factual. Focus on actions and movement. Keep it short — 2-3 sentences max.",
].join(" ");

function ollamaChat(model, messages) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({ model, messages, stream: false });
    const url = new URL("/api/chat", OLLAMA_URL);

    const req = http.request(url, { method: "POST", headers: { "Content-Type": "application/json" } }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString());
          resolve(body.message?.content || "");
        } catch (e) {
          reject(new Error(`Ollama parse error: ${e.message}`));
        }
      });
      res.on("error", reject);
    });

    req.on("error", reject);
    req.setTimeout(60000, () => { req.destroy(); reject(new Error("Ollama timeout (60s)")); });
    req.write(payload);
    req.end();
  });
}

function getFrameFiles(eventDir) {
  try {
    return fs.readdirSync(eventDir)
      .filter((f) => f.startsWith("frame_") && f.endsWith(".jpg"))
      .sort();
  } catch (_) {
    return [];
  }
}

async function inferFrames(session, frameFiles) {
  const images = frameFiles.map((f) =>
    fs.readFileSync(path.join(session.eventDir, f)).toString("base64")
  );

  const inferenceNum = session.inferenceCount + 1;
  session.inferenceCount = inferenceNum;

  const messages = [{ role: "user", content: INFERENCE_PROMPT, images }];
  const description = await ollamaChat(OLLAMA_MODEL, messages);
  const trimmed = description.trim();

  const inference = {
    num: inferenceNum,
    frames: frameFiles.map((f) => f.replace(".jpg", "")),
    description: trimmed,
    timestamp: new Date().toISOString(),
  };

  return inference;
}

// --- Decision engine API ---

function buildUpdate(session, inference, isSessionEnd) {
  return {
    sessionId: session.id,
    camera: session.name,
    serial: session.serial,
    startedAt: session.startedAt.toISOString(),
    isSessionEnd,
    currentFrameCount: session.frameCount || getFrameFiles(session.eventDir).length,
    currentPushCount: session.pushCount,
    persons: session.persons,
    stranger: session.stranger,
    currentInference: inference,
  };
}

async function sendUpdate(update) {
  console.log(`[UPDATE] session=${update.sessionId} inference=#${update.currentInference?.num || "end"} stranger=${update.stranger} isEnd=${update.isSessionEnd}`);

  // Save locally
  const session = activeSessions.get(update.serial) || { eventDir: null };
  const eventDir = session.eventDir || getSessionDir(update.serial, update.sessionId);
  const updatePath = path.join(eventDir, `update_${update.currentInference?.num || "end"}.json`);
  fs.writeFileSync(updatePath, JSON.stringify(update, null, 2));

  if (!DECISION_ENGINE_URL) return;

  try {
    const payload = JSON.stringify(update);
    const url = new URL(DECISION_ENGINE_URL);
    const client = url.protocol === "https:" ? https : http;

    await new Promise((resolve, reject) => {
      const req = client.request(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) },
      }, (res) => {
        res.resume();
        res.on("end", resolve);
        res.on("error", reject);
      });

      req.on("error", reject);
      req.setTimeout(10000, () => { req.destroy(); reject(new Error("Decision engine timeout")); });
      req.write(payload);
      req.end();
    });

    console.log(`[UPDATE] Sent to decision engine`);
  } catch (err) {
    console.log(`[UPDATE] Decision engine error: ${err.message}`);
  }
}

// --- Inference loop ---

function startInferenceLoop(session) {
  session._inferState = { lastProcessedFrame: 0, inferring: false };

  session.inferenceInterval = setInterval(() => {
    tryInfer(session);
  }, 1000);
}

async function tryInfer(session) {
  const state = session._inferState;
  if (!state || state.inferring) return;

  const allFrames = getFrameFiles(session.eventDir);
  const newFrames = allFrames.slice(state.lastProcessedFrame);
  if (newFrames.length < INFERENCE_INTERVAL_SEC) return;

  const batch = newFrames.slice(0, INFERENCE_INTERVAL_SEC);
  state.lastProcessedFrame += batch.length;
  state.inferring = true;

  try {
    const inference = await inferFrames(session, batch);
    console.log(`[GEMMA] ${session.id} ${session.name} inference #${inference.num}: ${inference.description}`);
    await sendUpdate(buildUpdate(session, inference, false));

    // First inference: send 4th frame (last in batch) to Telegram
    if (inference.num === 1 && DECISION_ENGINE_URL) {
      const lastFrame = batch[batch.length - 1];
      const framePath = path.join(session.eventDir, lastFrame);
      if (fs.existsSync(framePath)) {
        await notifyPhoto(framePath, `🚨 ${session.name}\nSession: ${session.id}\n\n${inference.description.substring(0, 200)}`);
      }
    }

    // Track last batch's first frame for session end photo
    session.lastBatchFirstFrame = path.join(session.eventDir, batch[0]);
  } catch (err) {
    console.log(`[GEMMA] ${session.id} ${session.name} inference failed: ${err.message}`);
  } finally {
    state.inferring = false;
  }
}

async function finalInference(session) {
  const state = session._inferState;
  if (!state) return;

  for (let i = 0; i < 30 && state.inferring; i++) {
    await new Promise((r) => setTimeout(r, 1000));
  }

  const allFrames = getFrameFiles(session.eventDir);
  const remaining = allFrames.slice(state.lastProcessedFrame);
  if (remaining.length === 0) return;

  try {
    const inference = await inferFrames(session, remaining);
    console.log(`[GEMMA] ${session.id} ${session.name} final inference #${inference.num}: ${inference.description}`);
    await sendUpdate(buildUpdate(session, inference, false));

    // Track last batch's first frame for session end photo
    session.lastBatchFirstFrame = path.join(session.eventDir, remaining[0]);
  } catch (err) {
    console.log(`[GEMMA] ${session.id} ${session.name} final inference failed: ${err.message}`);
  }
}

// --- RTSP capture ---

function startRtspCapture(rtspUrl, eventDir, intervalSec) {
  const outputPattern = path.resolve(eventDir, "frame_%04d.jpg");
  const ffmpeg = spawn("ffmpeg", [
    "-hide_banner", "-loglevel", "warning",
    "-rtsp_transport", "tcp",
    "-i", rtspUrl,
    "-vf", `fps=1/${intervalSec}`,
    "-q:v", "2",
    outputPattern,
  ]);

  ffmpeg.stderr.on("data", (data) => {
    const msg = data.toString().trim();
    if (msg) console.log(`[RTSP FFMPEG] ${msg}`);
  });

  return ffmpeg;
}

// --- Session lifecycle ---

function onPush(serial, content, person) {
  const name = deviceNames.get(serial) || serial;
  const existing = activeSessions.get(serial);

  if (existing) {
    existing.pushCount++;
    if (person && person !== "Unknown" && !existing.persons.includes(person)) {
      existing.persons.push(person);
    }
    clearTimeout(existing.timeoutTimer);
    existing.timeoutTimer = setTimeout(() => endSession(serial), SESSION_TIMEOUT_SEC * 1000);
    console.log(`[SESSION] ${existing.id} ${name} — push #${existing.pushCount}, timer reset (${content})`);
    return;
  }

  // New session
  const sessionId = makeSessionId();
  const eventDir = getSessionDir(serial, sessionId);
  const persons = person && person !== "Unknown" ? [person] : [];

  const session = {
    id: sessionId,
    serial,
    name,
    eventDir,
    ffmpeg: null,
    inferenceInterval: null,
    timeoutTimer: null,
    frameCount: 0,
    inferenceCount: 0,
    pushCount: 1,
    persons,
    stranger: false,
    startedAt: new Date(),
  };

  activeSessions.set(serial, session);
  console.log(`[SESSION] ${sessionId} ${name} — started (${content})`);

  // When decision engine is active, first inference photo replaces the start notification
  if (!DECISION_ENGINE_URL) {
    const ts = new Date().toLocaleString("en-IL", { timeZone: "Asia/Jerusalem" });
    const personInfo = person ? ` (${person})` : "";
    notify(`🚨 ${name}${personInfo}\n${ts}\nSession: ${sessionId}`);
  }

  startSessionCapture(session);
  startInferenceLoop(session);

  session.timeoutTimer = setTimeout(() => endSession(serial), SESSION_TIMEOUT_SEC * 1000);
}

async function startSessionCapture(session) {
  const rtspUrl = rtspUrls.get(session.serial);
  if (!rtspUrl) {
    console.log(`[SESSION] ${session.id} ${session.name} — no RTSP URL, skipping capture`);
    return;
  }

  // Re-request RTSP stream to wake up camera
  try {
    if (eufyClient) {
      const device = await eufyClient.getDevice(session.serial);
      if (device) {
        const station = await eufyClient.getStation(device.getStationSerial());
        station.startRTSPStream(device);
        console.log(`[RTSP] ${session.name} — re-requested RTSP stream`);
        // Brief wait for stream to become available
        await new Promise((r) => setTimeout(r, 1500));
      }
    }
  } catch (err) {
    console.log(`[RTSP] ${session.name} — re-request failed: ${err.message}`);
  }

  console.log(`[CAPTURE] ${session.id} ${session.name} — starting RTSP capture (1 frame/${CAPTURE_INTERVAL_SEC}s)`);
  session.ffmpeg = startRtspCapture(rtspUrl, session.eventDir, CAPTURE_INTERVAL_SEC);

  session.ffmpeg.on("close", (code) => {
    try {
      const files = fs.readdirSync(session.eventDir).filter((f) => f.startsWith("frame_") && f.endsWith(".jpg"));
      session.frameCount = files.length;
    } catch (_) {}
    console.log(`[CAPTURE] ${session.id} ${session.name} — ffmpeg exited (code ${code}, ${session.frameCount} frames saved)`);
    session.ffmpeg = null;
  });
}

async function endSession(serial) {
  const session = activeSessions.get(serial);
  if (!session) return;

  if (session.timeoutTimer) clearTimeout(session.timeoutTimer);
  if (session.inferenceInterval) clearInterval(session.inferenceInterval);
  if (session.ffmpeg) {
    session.ffmpeg.kill("SIGTERM");
    session.ffmpeg = null;
  }

  activeSessions.delete(serial);

  try {
    const files = fs.readdirSync(session.eventDir).filter((f) => f.startsWith("frame_") && f.endsWith(".jpg"));
    session.frameCount = files.length;
  } catch (_) {}

  // Final inference on remaining frames
  await finalInference(session);

  // Send session-end update
  await sendUpdate(buildUpdate(session, null, true));

  const duration = Math.round((Date.now() - session.startedAt.getTime()) / 1000);
  const personInfo = session.persons.length > 0 ? ` — ${session.persons.join(", ")}` : "";
  const strangerInfo = session.stranger ? " (stranger)" : "";
  const endCaption = `✅ ${session.name} session ended\n${session.frameCount} frames, ${duration}s, ${session.inferenceCount} inferences${personInfo}${strangerInfo}\nSession: ${session.id}`;
  console.log(`[SESSION] ${session.id} ${session.name} — ended (${duration}s, ${session.frameCount} frames, ${session.pushCount} pushes, ${session.inferenceCount} inferences${personInfo}${strangerInfo})`);

  // Send end photo if decision engine is active and we have a frame, otherwise text
  if (DECISION_ENGINE_URL && session.lastBatchFirstFrame && fs.existsSync(session.lastBatchFirstFrame)) {
    await notifyPhoto(session.lastBatchFirstFrame, endCaption);
  } else {
    await notify(endCaption);
  }
}

// --- Main ---

async function main() {
  console.log("Initializing eufy client...");

  const client = await EufySecurity.initialize({
    username: process.env.EUFY_USERNAME,
    password: process.env.EUFY_PASSWORD,
    country: "IL",
    persistentDir: DATA_DIR,
    p2pConnectionSetup: 0,
    pollingIntervalMinutes: 10,
    eventDurationSeconds: 30,
  });
  eufyClient = client;

  // --- Connection status ---
  client.on("push connect", () => console.log("[OK] Push notifications connected"));
  client.on("push close", () => console.log("[WARN] Push notifications disconnected"));

  // --- Push message drives sessions ---
  client.on("push message", (message) => {
    const serial = message.device_sn;
    if (!serial) return;

    const content = message.content || "";
    console.log(`[PUSH] type=${message.type} event_type=${message.event_type} device=${serial} content="${content}"`);

    onPush(serial, content, null);

    if (message.pic_url) {
      const session = activeSessions.get(serial);
      if (session) {
        downloadUrl(message.pic_url)
          .then((buf) => saveImage(session.eventDir, buf, "push"))
          .catch((err) => console.error(`[PUSH IMG ERR] ${err.message}`));
      }
    }
  });

  // --- Person detected enriches session ---
  client.on("device person detected", (device, state, person) => {
    if (!state) return;
    const serial = device.getSerial();
    const session = activeSessions.get(serial);
    if (!session) return;
    if (person && person !== "Unknown" && !session.persons.includes(person)) {
      session.persons.push(person);
      console.log(`[SESSION] ${session.id} ${session.name} — person identified: ${person}`);
    }
  });

  // --- Stranger detected ---
  client.on("device stranger person detected", (device, state) => {
    if (!state) return;
    const serial = device.getSerial();
    const session = activeSessions.get(serial);
    if (session) {
      session.stranger = true;
      console.log(`[SESSION] ${session.id} ${session.name} — stranger detected`);
    }
  });

  client.on("station connect", (station) => {
    console.log(`[OK] Station P2P connected: ${station.getName()} (${station.getSerial()})`);
  });
  client.on("station close", (station) => {
    console.log(`[WARN] Station P2P closed: ${station.getName()}`);
  });
  client.on("station connection error", (station, error) => {
    console.log(`[ERR] Station P2P error: ${station.getName()} - ${error.message}`);
  });

  client.on("device added", (device) => {
    const serial = device.getSerial();
    const name = device.getName();
    deviceNames.set(serial, name);
    console.log(`[OK] Device: ${name} (${serial}) model=${device.getModel()} station=${device.getStationSerial()}`);
  });

  // --- Save picture property updates (only during active sessions) ---
  client.on("device property changed", (device, name, value) => {
    if (name === "picture" && value && value.data) {
      const serial = device.getSerial();
      const session = activeSessions.get(serial);
      if (!session) return;
      saveImage(session.eventDir, value.data, "prop");
      return;
    }
    if (name === "hidden-pictureUrl" && value && typeof value === "string" && value.startsWith("http")) {
      const serial = device.getSerial();
      const session = activeSessions.get(serial);
      if (!session) return;
      downloadUrl(value)
        .then((buf) => { if (buf.length > 0) saveImage(session.eventDir, buf, "url"); })
        .catch((err) => console.error(`[PROP IMG ERR] ${device.getName()}: ${err.message}`));
      return;
    }
    console.log(`[PROP] ${device.getName()} ${name} = ${JSON.stringify(value)}`);
  });

  // --- RTSP URL received ---
  client.on("station rtsp url", (station, device, value) => {
    const serial = device.getSerial();
    console.log(`[RTSP] ${device.getName()} URL received: ${value}`);
    rtspUrls.set(serial, value);
  });

  // --- Detection events (logging only) ---
  const DETECTION_EVENTS = [
    "device motion detected",
    "device person detected",
    "device pet detected",
    "device sound detected",
    "device crying detected",
    "device vehicle detected",
    "device radar motion detected",
    "device dog detected",
    "device stranger person detected",
  ];
  for (const evt of DETECTION_EVENTS) {
    client.on(evt, (device, state, ...rest) => {
      const tag = evt.replace("device ", "").replace(" detected", "").toUpperCase();
      console.log(`[${tag}] ${device.getName()} state=${state}${rest.length ? " " + JSON.stringify(rest) : ""}`);
    });
  }

  // --- 2FA / Captcha ---
  client.on("tfa request", () => {
    console.log("\n*** 2FA REQUIRED — enter code from email/phone: ***");
    process.stdin.resume();
    process.stdin.once("data", (data) => {
      client.connect({ verifyCode: data.toString().trim() });
    });
  });

  client.on("captcha request", (id, captcha) => {
    const captchaFile = path.join(__dirname, "captcha.png");
    const base64Data = captcha.replace(/^data:image\/\w+;base64,/, "");
    fs.writeFileSync(captchaFile, Buffer.from(base64Data, "base64"));
    console.log(`\n*** CAPTCHA REQUIRED ***`);
    console.log(`Captcha image saved to: ${captchaFile}`);
    console.log(`Enter the captcha code:`);
    process.stdin.resume();
    process.stdin.once("data", (data) => {
      client.connect({ captcha: { captchaId: id, captchaCode: data.toString().trim() } });
    });
  });

  // --- Connect ---
  console.log("Connecting to Eufy cloud...");
  await client.connect();
  console.log("Connected. Listening for events...\n");

  const devices = await client.getDevices();
  for (const d of devices) {
    const p = d.getProperties();
    deviceNames.set(d.getSerial(), d.getName());
    console.log(`  ${d.getName()} (${d.getSerial()})`);
    console.log(`    enabled=${p.enabled} motionDetection=${p.motionDetection} sensitivity=${p.motionDetectionSensitivity}`);
    console.log(`    rtspStream=${p.rtspStream} rtspStreamUrl=${p.rtspStreamUrl || "(none)"}`);
  }

  const stations = await client.getStations();
  for (const s of stations) {
    console.log(`  ${s.getName()} (${s.getSerial()}) mode=${s.getGuardMode?.()}`);
  }

  // --- Set max quality and enable RTSP ---
  for (const device of devices) {
    const serial = device.getSerial();
    const name = device.getName();
    try {
      const station = await client.getStation(device.getStationSerial());

      const streamQ = device.getPropertyValue("videoStreamingQuality");
      const recordQ = device.getPropertyValue("videoRecordingQuality");
      console.log(`[QUALITY] ${name} — streaming=${streamQ} recording=${recordQ}`);

      try {
        if (recordQ !== undefined && recordQ < 3) {
          console.log(`[QUALITY] ${name} — setting recording quality to 3 (2K HD)...`);
          station.setVideoRecordingQuality(device, 3);
        }
        if (streamQ !== undefined && streamQ !== 8) {
          console.log(`[QUALITY] ${name} — setting streaming quality to 8 (High/High Encoding)...`);
          station.setVideoStreamingQuality(device, 8);
        }
      } catch (err) {
        console.log(`[QUALITY] ${name} — quality change failed: ${err.message}`);
      }

      const existingUrl = device.getPropertyValue("rtspStreamUrl");
      if (existingUrl && typeof existingUrl === "string" && existingUrl.startsWith("rtsp")) {
        console.log(`[RTSP] ${name} — already has URL: ${existingUrl}`);
        rtspUrls.set(serial, existingUrl);
        continue;
      }

      const rtspEnabled = device.getPropertyValue("rtspStream");
      if (!rtspEnabled) {
        console.log(`[RTSP] ${name} — enabling RTSP...`);
        station.setRTSPStream(device, true);
        await new Promise((r) => setTimeout(r, 2000));
      }

      console.log(`[RTSP] ${name} — starting RTSP stream...`);
      station.startRTSPStream(device);
    } catch (err) {
      console.log(`[RTSP] ${name} — setup failed: ${err.message}`);
    }
  }

  // Wait for RTSP URLs
  await new Promise((r) => setTimeout(r, 5000));
  console.log(`[RTSP] URLs collected: ${rtspUrls.size} cameras`);
  for (const [serial, url] of rtspUrls) {
    console.log(`  ${serial} -> ${url}`);
  }

  await notify("✅ Eufy monitor started");
  console.log("\nWaiting for events... (Ctrl+C to stop)\n");

  process.on("SIGINT", () => {
    console.log("\nShutting down...");
    for (const serial of activeSessions.keys()) endSession(serial);
    try { client.close(); } catch (_) {}
    notify("⛔ Eufy monitor stopped")
      .catch(() => {})
      .finally(() => {
        logStream.end();
        process.exit(0);
      });
    setTimeout(() => { logStream.end(); process.exit(0); }, 3000);
  });
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
