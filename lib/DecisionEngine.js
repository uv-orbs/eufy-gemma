const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const config = require("./config");

class DecisionEngine {
  constructor() {
    this.url = config.decisionEngine.url;
    if (this.url) {
      console.log(`[OK] Decision engine: ${this.url}`);
    } else {
      console.log("[WARN] DECISION_ENGINE_URL not set — updates will only be logged locally");
    }
  }

  buildUpdate(session, inference, isSessionEnd) {
    return {
      sessionId: session.id,
      camera: session.name,
      serial: session.serial,
      startedAt: session.startedAt.toISOString(),
      isSessionEnd,
      currentFrameCount: session.frameCount,
      currentPushCount: session.pushCount,
      persons: session.persons,
      stranger: session.stranger,
      currentInference: inference,
    };
  }

  async send(update, eventDir) {
    const label = update.currentInference?.num || "end";
    console.log(`[UPDATE] session=${update.sessionId} inference=#${label} stranger=${update.stranger} isEnd=${update.isSessionEnd}`);

    // Save locally
    const updatePath = path.join(eventDir, `update_${label}.json`);
    fs.writeFileSync(updatePath, JSON.stringify(update, null, 2));

    if (!this.url) return;

    try {
      const payload = JSON.stringify(update);
      const url = new URL(this.url);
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
}

module.exports = DecisionEngine;
