require("dotenv").config();
const fs = require("fs");
const path = require("path");
const config = require("./lib/config");
const Notifier = require("./lib/Notifier");
const Inference = require("./lib/Inference");
const DecisionEngine = require("./lib/DecisionEngine");
const EufyMonitor = require("./lib/EufyMonitor");
const Detector = require("./lib/Detector");

// --- Ensure directories ---
fs.mkdirSync(config.storage.logsDir, { recursive: true });
fs.mkdirSync(config.storage.dataDir, { recursive: true });
fs.mkdirSync(config.storage.capturesDir, { recursive: true });
fs.mkdirSync(config.storage.rollingDir, { recursive: true });

// --- Logging setup ---
const sessionTs = new Date().toISOString().replace(/[:.]/g, "-");
const logFile = path.join(config.storage.logsDir, `${sessionTs}.log`);
const logStream = fs.createWriteStream(logFile, { flags: "a" });

const notifier = new Notifier();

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
  notifier.sendError(args.join(" "));
};

console.log(`Session log: ${logFile}`);
console.log(`Config: SESSION_TIMEOUT_SEC=${config.session.timeoutSec} CAPTURE_INTERVAL_SEC=${config.session.captureIntervalSec} INFERENCE_INTERVAL_SEC=${config.session.inferenceIntervalSec} OLLAMA_MODEL=${config.inference.model}`);

// --- Eviction ---

function evictOldFiles() {
  const cutoff = Date.now() - config.retention.hours * 60 * 60 * 1000;
  let deleted = 0;

  // Evict old log files
  try {
    for (const file of fs.readdirSync(config.storage.logsDir)) {
      const filePath = path.join(config.storage.logsDir, file);
      if (fs.statSync(filePath).mtimeMs < cutoff) {
        fs.unlinkSync(filePath);
        deleted++;
      }
    }
  } catch (_) {}

  // Evict old capture session dirs
  try {
    const serials = fs.readdirSync(config.storage.capturesDir);
    for (const serial of serials) {
      const serialDir = path.join(config.storage.capturesDir, serial);
      if (!fs.statSync(serialDir).isDirectory()) continue;
      const dates = fs.readdirSync(serialDir);
      for (const date of dates) {
        const dateDir = path.join(serialDir, date);
        if (!fs.statSync(dateDir).isDirectory()) continue;
        const sessions = fs.readdirSync(dateDir);
        for (const session of sessions) {
          const sessionDir = path.join(dateDir, session);
          if (!fs.statSync(sessionDir).isDirectory()) continue;
          if (fs.statSync(sessionDir).mtimeMs < cutoff) {
            fs.rmSync(sessionDir, { recursive: true, force: true });
            deleted++;
          }
        }
        if (fs.readdirSync(dateDir).length === 0) fs.rmdirSync(dateDir);
      }
      if (fs.readdirSync(serialDir).length === 0) fs.rmdirSync(serialDir);
    }
  } catch (_) {}

  if (deleted > 0) console.log(`[EVICT] Deleted ${deleted} items older than ${config.retention.hours}h`);
}

// --- Main ---

async function main() {
  const inference = new Inference();
  const decisionEngine = new DecisionEngine();
  const detector = new Detector();
  const detectorLoaded = await detector.load();
  const monitor = new EufyMonitor(notifier, inference, decisionEngine, detectorLoaded ? detector : null);

  await monitor.connect();

  // Eviction
  evictOldFiles();
  setInterval(evictOldFiles, 60 * 60 * 1000);

  await notifier.send("✅ Eufy monitor started");
  console.log("\nWaiting for events... (Ctrl+C to stop)\n");

  process.on("SIGINT", () => {
    console.log("\nShutting down...");
    monitor.shutdown();
    notifier.send("⛔ Eufy monitor stopped")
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
