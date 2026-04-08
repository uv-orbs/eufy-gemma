const http = require("http");
const fs = require("fs");
const path = require("path");
const config = require("./config");

const SYSTEM_PROMPT = [
  "You are a home security camera motion event analyst. The camera is mounted on the user's house facing the street.",
  "IGNORE all static elements: road, pavement, sidewalk, trees, houses, fences, parked cars, furniture, sky, weather, lighting. Never mention them.",
  "ONLY describe moving subjects and their actions: people (appearance, direction, behavior), animals (type, what they're doing), active vehicles.",
  "When describing location: the camera side of the road is 'my side', the far side is 'opposite side'. Never say 'paved road' or 'pavement'.",
  "If a person has a dog, say so. If someone stops, lingers, bends down, picks something up — note it.",
  "Be extremely concise. 1-2 sentences. No preamble, no headers, no bullet points.",
].join(" ");

const USER_PROMPT = "Describe only the moving subjects and their actions in these consecutive frames (1 per second).";

class Inference {
  constructor() {
    this.ollamaUrl = config.inference.ollamaUrl;
    this.model = config.inference.model;
    this.intervalSec = config.session.inferenceIntervalSec;
  }

  _ollamaChat(messages) {
    return new Promise((resolve, reject) => {
      const payload = JSON.stringify({ model: this.model, messages, stream: false });
      const url = new URL("/api/chat", this.ollamaUrl);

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

  async infer(eventDir, frameFiles) {
    const images = frameFiles.map((f) =>
      fs.readFileSync(path.join(eventDir, f)).toString("base64")
    );

    const messages = [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: USER_PROMPT, images },
    ];

    const description = await this._ollamaChat(messages);
    return description.trim();
  }

  getFrameFiles(eventDir) {
    try {
      return fs.readdirSync(eventDir)
        .filter((f) => f.startsWith("frame_") && f.endsWith(".jpg"))
        .sort();
    } catch (_) {
      return [];
    }
  }
}

module.exports = Inference;
