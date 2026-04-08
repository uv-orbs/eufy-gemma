const { EufySecurity } = require("eufy-security-client");
const fs = require("fs");
const path = require("path");
const config = require("./config");
const Camera = require("./Camera");
const Session = require("./Session");

class EufyMonitor {
  constructor(notifier, inference, decisionEngine, detector) {
    this.notifier = notifier;
    this.inference = inference;
    this.decisionEngine = decisionEngine;
    this.detector = detector;
    this.client = null;
    this.cameras = new Map();         // serial -> Camera
    this.activeSessions = new Map();  // serial -> Session
    this.endingSessions = new Set();
  }

  async connect() {
    console.log("Initializing eufy client...");

    this.client = await EufySecurity.initialize({
      username: config.eufy.username,
      password: config.eufy.password,
      country: config.eufy.country,
      persistentDir: config.eufy.persistentDir,
      p2pConnectionSetup: 0,
      pollingIntervalMinutes: 10,
      eventDurationSeconds: 30,
    });

    this._registerEvents();

    console.log("Connecting to Eufy cloud...");
    await this.client.connect();
    console.log("Connected. Listening for events...\n");

    await this._discoverDevices();
    await this._setupCameras();
    await this._waitForRtspUrls();
    this._startRollingBuffers();
  }

  _registerEvents() {
    const client = this.client;

    client.on("push connect", () => console.log("[OK] Push notifications connected"));
    client.on("push close", () => console.log("[WARN] Push notifications disconnected"));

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
      if (!this.cameras.has(serial)) {
        this.cameras.set(serial, new Camera(serial, name, device.getStationSerial()));
      }
      console.log(`[OK] Device: ${name} (${serial}) model=${device.getModel()} station=${device.getStationSerial()}`);
    });

    // --- Push messages (debug — detection now handled by YOLO) ---
    client.on("push message", (message) => {
      const serial = message.device_sn;
      if (!serial) return;
      const content = message.content || "";
      const session = this.activeSessions.get(serial);
      const sessionInfo = session ? `(session ${session.id} active)` : "(no active session)";
      console.log(`[PUSH DEBUG] type=${message.type} event_type=${message.event_type} device=${serial} content="${content}" ${sessionInfo}`);

      // Enrich active session with push data if available
      if (session && message.pic_url) {
        const https = require("https");
        const http = require("http");
        const httpClient = message.pic_url.startsWith("https") ? https : http;
        httpClient.get(message.pic_url, (res) => {
          const chunks = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("end", () => {
            const buf = Buffer.concat(chunks);
            const ts = new Date().toISOString().replace(/[:.]/g, "-");
            const filename = path.join(session.eventDir, `${ts}_push.jpg`);
            fs.writeFileSync(filename, buf);
            console.log(`[SAVED] ${filename} (${buf.length} bytes)`);
          });
        }).on("error", (err) => console.error(`[PUSH IMG ERR] ${err.message}`));
      }
    });

    // --- Person detection ---
    client.on("device person detected", (device, state, person) => {
      if (!state) return;
      const session = this.activeSessions.get(device.getSerial());
      if (session) session.addPerson(person);
    });

    // --- Stranger detection ---
    client.on("device stranger person detected", (device, state) => {
      if (!state) return;
      const session = this.activeSessions.get(device.getSerial());
      if (session) session.setStranger();
    });

    // --- Device property updates ---
    client.on("device property changed", (device, name, value) => {
      if (name === "picture" && value && value.data) {
        const session = this.activeSessions.get(device.getSerial());
        if (!session) return;
        const ts = new Date().toISOString().replace(/[:.]/g, "-");
        const filename = path.join(session.eventDir, `${ts}_prop.jpg`);
        fs.writeFileSync(filename, value.data);
        console.log(`[SAVED] ${filename} (${value.data.length} bytes)`);
        return;
      }

      // Track battery state per camera
      const camera = this.cameras.get(device.getSerial());
      if (camera) {
        if (name === "battery") camera.updateBattery(value);
        if (name === "batteryTemperature") camera.updateBattery(undefined, value);
        if (name === "chargingStatus") camera.updateBattery(undefined, undefined, value === 1);
      }

      console.log(`[PROP] ${device.getName()} ${name} = ${JSON.stringify(value)}`);
    });

    // --- RTSP URL received ---
    client.on("station rtsp url", (station, device, value) => {
      const serial = device.getSerial();
      console.log(`[RTSP] ${device.getName()} URL received: ${value}`);
      const camera = this.cameras.get(serial);
      if (camera) {
        camera.setRtspUrl(value);
        camera.onRtspUrlRefreshed();
      }
    });

    // --- Detection events (logging) ---
    const DETECTION_EVENTS = [
      "device motion detected", "device person detected", "device pet detected",
      "device sound detected", "device crying detected", "device vehicle detected",
      "device radar motion detected", "device dog detected", "device stranger person detected",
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
        this.client.connect({ verifyCode: data.toString().trim() });
      });
    });

    client.on("captcha request", (id, captcha) => {
      const captchaFile = path.join(__dirname, "..", "captcha.png");
      const base64Data = captcha.replace(/^data:image\/\w+;base64,/, "");
      fs.writeFileSync(captchaFile, Buffer.from(base64Data, "base64"));
      console.log(`\n*** CAPTCHA REQUIRED ***`);
      console.log(`Captcha image saved to: ${captchaFile}`);
      console.log(`Enter the captcha code:`);
      process.stdin.resume();
      process.stdin.once("data", (data) => {
        this.client.connect({ captcha: { captchaId: id, captchaCode: data.toString().trim() } });
      });
    });
  }

  // --- Session management ---

  _onPush(serial, content, person) {
    const camera = this.cameras.get(serial);
    if (!camera) return;

    if (this.endingSessions.has(serial)) {
      console.log(`[SESSION] ${camera.name} — push ignored, previous session still ending`);
      return;
    }

    const existing = this.activeSessions.get(serial);

    if (existing) {
      existing.extendTimeout(content, person);
      existing.timeoutTimer = setTimeout(() => this._endSession(serial), config.session.timeoutSec * 1000);
      return;
    }

    // New session
    const sessionId = new Date().toISOString().replace(/[:.]/g, "-");
    const session = new Session(sessionId, camera, this.notifier, this.inference, this.decisionEngine);
    session.setEufyClient(this.client);

    this.activeSessions.set(serial, session);
    session.start(content, person);

    session.timeoutTimer = setTimeout(() => this._endSession(serial), config.session.timeoutSec * 1000);
  }

  async _endSession(serial) {
    const session = this.activeSessions.get(serial);
    if (!session) return;

    this.endingSessions.add(serial);
    this.activeSessions.delete(serial);

    await session.end();

    this.endingSessions.delete(serial);
  }

  // --- Detector-driven session triggers ---

  _onDetectorMotion(serial, content) {
    const camera = this.cameras.get(serial);
    if (!camera) return;

    if (this.endingSessions.has(serial)) return;

    const existing = this.activeSessions.get(serial);
    if (existing) {
      // Extend — detector sees objects, reset timeout
      existing.extendTimeout(content, null);
      existing.timeoutTimer = setTimeout(() => this._endSession(serial), config.session.timeoutSec * 1000);
      return;
    }

    // New session from detector
    const sessionId = new Date().toISOString().replace(/[:.]/g, "-");
    const session = new Session(sessionId, camera, this.notifier, this.inference, this.decisionEngine);
    session.setEufyClient(this.client);

    this.activeSessions.set(serial, session);
    session.start(content, null);

    session.timeoutTimer = setTimeout(() => this._endSession(serial), config.session.timeoutSec * 1000);
  }

  _onDetectorMotionEnd(serial) {
    // Detector says no objects for timeout period — end session
    // The session timeout timer should handle this, but as a safety net:
    const session = this.activeSessions.get(serial);
    if (session) {
      this._endSession(serial);
    }
  }

  // --- Device discovery and setup ---

  async _discoverDevices() {
    const devices = await this.client.getDevices();
    for (const d of devices) {
      const serial = d.getSerial();
      const name = d.getName();
      if (!this.cameras.has(serial)) {
        this.cameras.set(serial, new Camera(serial, name, d.getStationSerial()));
      }
      const p = d.getProperties();
      console.log(`  ${name} (${serial})`);
      console.log(`    enabled=${p.enabled} motionDetection=${p.motionDetection} sensitivity=${p.motionDetectionSensitivity}`);
      console.log(`    rtspStream=${p.rtspStream} rtspStreamUrl=${p.rtspStreamUrl || "(none)"}`);
    }

    const stations = await this.client.getStations();
    for (const s of stations) {
      console.log(`  ${s.getName()} (${s.getSerial()}) mode=${s.getGuardMode?.()}`);
    }
  }

  async _setupCameras() {
    for (const camera of this.cameras.values()) {
      await camera.setupQuality(this.client);
      await camera.setupRtsp(this.client);

      // Set up rolling restart callback
      camera.onRtspRestart = async (cam) => {
        await cam.requestRtspStream(this.client);
      };

      // Wire up YOLO detector
      if (this.detector) {
        camera.detector = this.detector;
        camera.onMotion = (cam, detections) => {
          const classes = detections.map((d) => d.className).join(", ");
          this._onDetectorMotion(cam.serial, `YOLO detected: ${classes}`);
        };
        camera.onMotionEnd = (cam) => {
          this._onDetectorMotionEnd(cam.serial);
        };
      }
    }
  }

  async _waitForRtspUrls() {
    await new Promise((r) => setTimeout(r, 5000));
    let count = 0;
    for (const camera of this.cameras.values()) {
      if (camera.rtspUrl) {
        count++;
        console.log(`  ${camera.serial} -> ${camera.rtspUrl}`);
      }
    }
    console.log(`[RTSP] URLs collected: ${count} cameras`);
  }

  _startRollingBuffers() {
    for (const camera of this.cameras.values()) {
      if (camera.rtspUrl) {
        camera.startRolling();
        camera.startDetectionLoop();
      }
    }

    // Evict rolling frames every second
    setInterval(() => {
      for (const camera of this.cameras.values()) {
        camera.evictRollingFrames();
      }
    }, 1000);
  }

  // --- Shutdown ---

  shutdown() {
    for (const camera of this.cameras.values()) {
      camera.stopRolling();
    }
    for (const serial of this.activeSessions.keys()) {
      this._endSession(serial);
    }
    try { this.client.close(); } catch (_) {}
  }
}

module.exports = EufyMonitor;
