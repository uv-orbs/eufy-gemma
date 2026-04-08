const fs = require("fs");
const path = require("path");
const config = require("./config");

class Session {
  constructor(id, camera, notifier, inference, decisionEngine) {
    this.id = id;
    this.serial = camera.serial;
    this.name = camera.name;
    this.camera = camera;
    this.notifier = notifier;
    this.inference = inference;
    this.decisionEngine = decisionEngine;

    this.eventDir = this._makeEventDir();
    this.ffmpeg = null;
    this.inferenceInterval = null;
    this.timeoutTimer = null;
    this.frameCount = 0;
    this.inferenceCount = 0;
    this.pushCount = 1;
    this.persons = [];
    this.stranger = false;
    this.startedAt = new Date();
    this.lastFrame = null;
    this._inferState = { lastProcessedFrame: 0, inferring: false };
  }

  _makeEventDir() {
    const date = this.id.slice(0, 10);
    const dir = path.join(config.storage.capturesDir, this.serial, date, this.id);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  // --- Lifecycle ---

  async start(content, person) {
    if (person && person !== "Unknown") this.persons.push(person);

    console.log(`[SESSION] ${this.id} ${this.name} — started (${content})`);

    const ts = new Date().toLocaleString("en-IL", { timeZone: "Asia/Jerusalem" });
    const personInfo = person ? ` (${person})` : "";
    this.notifier.send(`🚨 ${this.name}${personInfo}\n${ts}\nSession: ${this.id}`);

    // Dump pre-push frames
    this.camera.dumpPrePushFrames(this.eventDir);

    // Start live capture
    this._startCapture();

    // Start inference loop
    this._startInferenceLoop();
  }

  extendTimeout(content, person) {
    this.pushCount++;
    if (person && person !== "Unknown" && !this.persons.includes(person)) {
      this.persons.push(person);
    }
    clearTimeout(this.timeoutTimer);
    console.log(`[SESSION] ${this.id} ${this.name} — push #${this.pushCount}, timer reset (${content})`);
  }

  addPerson(person) {
    if (person && person !== "Unknown" && !this.persons.includes(person)) {
      this.persons.push(person);
      console.log(`[SESSION] ${this.id} ${this.name} — person identified: ${person}`);
    }
  }

  setStranger() {
    this.stranger = true;
    console.log(`[SESSION] ${this.id} ${this.name} — stranger detected`);
  }

  async end() {
    if (this.timeoutTimer) clearTimeout(this.timeoutTimer);
    if (this.inferenceInterval) clearInterval(this.inferenceInterval);
    if (this.ffmpeg) {
      this.ffmpeg.kill("SIGTERM");
      this.ffmpeg = null;
    }

    this._countFrames();

    // Final inference
    await this._finalInference();

    // Session-end update
    const endUpdate = this.decisionEngine.buildUpdate(this, null, true);
    await this.decisionEngine.send(endUpdate, this.eventDir);

    // Telegram
    const duration = Math.round((Date.now() - this.startedAt.getTime()) / 1000);
    const personInfo = this.persons.length > 0 ? ` — ${this.persons.join(", ")}` : "";
    const strangerInfo = this.stranger ? " (stranger)" : "";
    const endCaption = `✅ ${this.name} session ended\n${this.frameCount} frames, ${duration}s, ${this.inferenceCount} inferences${personInfo}${strangerInfo}\nSession: ${this.id}`;
    console.log(`[SESSION] ${this.id} ${this.name} — ended (${duration}s, ${this.frameCount} frames, ${this.pushCount} pushes, ${this.inferenceCount} inferences${personInfo}${strangerInfo})`);

    if (this.lastFrame && fs.existsSync(this.lastFrame)) {
      await this.notifier.sendPhoto(this.lastFrame, endCaption);
    } else {
      await this.notifier.send(endCaption);
    }
  }

  // --- Capture ---

  async _startCapture() {
    // Re-request RTSP
    await this.camera.requestRtspStream(this._eufyClient);

    console.log(`[CAPTURE] ${this.id} ${this.name} — starting RTSP capture (1 frame/${config.session.captureIntervalSec}s)`);
    this.ffmpeg = this.camera.startCapture(this.eventDir);

    if (this.ffmpeg) {
      this.ffmpeg.on("close", (code) => {
        this._countFrames();
        console.log(`[CAPTURE] ${this.id} ${this.name} — ffmpeg exited (code ${code}, ${this.frameCount} frames saved)`);
        this.ffmpeg = null;
      });
    }
  }

  _countFrames() {
    try {
      const files = fs.readdirSync(this.eventDir).filter((f) => f.startsWith("frame_") && f.endsWith(".jpg"));
      this.frameCount = files.length;
    } catch (_) {}
  }

  // --- Inference loop ---

  _startInferenceLoop() {
    this.inferenceInterval = setInterval(() => {
      this._tryInfer();
    }, 1000);
  }

  async _tryInfer() {
    const state = this._inferState;
    if (state.inferring) return;

    const allFrames = this.inference.getFrameFiles(this.eventDir);
    const newFrames = allFrames.slice(state.lastProcessedFrame);
    if (newFrames.length < this.inference.intervalSec) return;

    const batch = newFrames.slice(0, this.inference.intervalSec);
    state.lastProcessedFrame += batch.length;
    state.inferring = true;

    try {
      this.inferenceCount++;
      const description = await this.inference.infer(this.eventDir, batch);
      const inferenceResult = {
        num: this.inferenceCount,
        frames: batch.map((f) => f.replace(".jpg", "")),
        description,
        timestamp: new Date().toISOString(),
      };

      console.log(`[GEMMA] ${this.id} ${this.name} inference #${inferenceResult.num}: ${description}`);

      // Send update
      const update = this.decisionEngine.buildUpdate(this, inferenceResult, false);
      await this.decisionEngine.send(update, this.eventDir);

      // Send frame + inference to Telegram
      const lastFrame = batch[batch.length - 1];
      const framePath = path.join(this.eventDir, lastFrame);
      if (fs.existsSync(framePath)) {
        await this.notifier.sendPhoto(framePath, `#${inferenceResult.num} ${this.name}\n${description.substring(0, 300)}`);
      }

      this.lastFrame = path.join(this.eventDir, batch[batch.length - 1]);
    } catch (err) {
      console.log(`[GEMMA] ${this.id} ${this.name} inference failed: ${err.message}`);
    } finally {
      state.inferring = false;
    }
  }

  async _finalInference() {
    const state = this._inferState;

    // Wait for in-progress inference
    for (let i = 0; i < 30 && state.inferring; i++) {
      await new Promise((r) => setTimeout(r, 1000));
    }

    const allFrames = this.inference.getFrameFiles(this.eventDir);
    const remaining = allFrames.slice(state.lastProcessedFrame);
    if (remaining.length === 0) return;

    try {
      this.inferenceCount++;
      const description = await this.inference.infer(this.eventDir, remaining);
      const inferenceResult = {
        num: this.inferenceCount,
        frames: remaining.map((f) => f.replace(".jpg", "")),
        description,
        timestamp: new Date().toISOString(),
      };

      console.log(`[GEMMA] ${this.id} ${this.name} final inference #${inferenceResult.num}: ${description}`);

      const update = this.decisionEngine.buildUpdate(this, inferenceResult, false);
      await this.decisionEngine.send(update, this.eventDir);

      this.lastFrame = path.join(this.eventDir, remaining[remaining.length - 1]);
    } catch (err) {
      console.log(`[GEMMA] ${this.id} ${this.name} final inference failed: ${err.message}`);
    }
  }

  // Allow injecting eufyClient for RTSP re-requests
  setEufyClient(client) {
    this._eufyClient = client;
  }
}

module.exports = Session;
