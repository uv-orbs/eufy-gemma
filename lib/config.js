const path = require("path");

const config = {
  eufy: {
    username: process.env.EUFY_USERNAME,
    password: process.env.EUFY_PASSWORD,
    country: "IL",
    persistentDir: path.join(__dirname, "..", "data"),
  },
  telegram: {
    botToken: process.env.TELEGRAM_BOT_TOKEN || "",
    chatId: process.env.TELEGRAM_CHAT_ID || "",
  },
  session: {
    timeoutSec: parseInt(process.env.SESSION_TIMEOUT_SEC || "10", 10),
    captureIntervalSec: parseInt(process.env.CAPTURE_INTERVAL_SEC || "1", 10),
    inferenceIntervalSec: parseInt(process.env.INFERENCE_INTERVAL_SEC || "4", 10),
  },
  inference: {
    ollamaUrl: process.env.OLLAMA_URL || "http://localhost:11434",
    model: process.env.OLLAMA_MODEL || "gemma4:e4b",
  },
  decisionEngine: {
    url: process.env.DECISION_ENGINE_URL || "",
  },
  storage: {
    capturesDir: path.resolve(process.env.STORAGE_PATH || "./captures"),
    rollingDir: path.join(__dirname, "..", "rolling"),
    logsDir: path.join(__dirname, "..", "logs"),
    dataDir: path.join(__dirname, "..", "data"),
  },
  rolling: {
    bufferSize: parseInt(process.env.ROLLING_BUFFER_SIZE || "10", 10),
    prePushFrames: parseInt(process.env.PRE_PUSH_FRAMES || "6", 10),
    dayFpsInterval: parseInt(process.env.ROLLING_DAY_FPS_SEC || "2", 10),
    nightFpsInterval: parseInt(process.env.ROLLING_NIGHT_FPS_SEC || "4", 10),
    dayStartHour: parseInt(process.env.DAY_START_HOUR || "6", 10),
    dayEndHour: parseInt(process.env.DAY_END_HOUR || "20", 10),
  },
  retention: {
    hours: parseInt(process.env.RETENTION_HOURS || "24", 10),
  },
};

module.exports = config;
