const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const config = require("./config");

class Camera {
  constructor(serial, name, stationSerial) {
    this.serial = serial;
    this.name = name;
    this.stationSerial = stationSerial;
    this.rtspUrl = null;
    this._rollingFfmpeg = null;
    this._rollingDir = path.join(config.storage.rollingDir, serial);
    this._stopping = false;
    this._lastRollingFrameCount = 0;
    this._detectionInterval = null;
    this.detector = null;       // set externally
    this.onMotion = null;       // callback: (camera, detections) => void
    this.onMotionEnd = null;    // callback: (camera) => void
    this._motionActive = false;
    this._noObjectFrames = 0;
    this._restartAttempts = 0;
    this._waitingForRtsp = false;
    this.battery = null;          // percentage 0-100
    this.batteryTemp = null;      // celsius
    this.charging = false;
  }

  updateBattery(level, temp, charging) {
    if (level !== undefined) this.battery = level;
    if (temp !== undefined) this.batteryTemp = temp;
    if (charging !== undefined) this.charging = charging;
  }

  isBatteryLow() {
    const threshold = parseInt(process.env.BATTERY_LOW_THRESHOLD || "20", 10);
    return this.battery !== null && this.battery <= threshold && !this.charging;
  }

  setRtspUrl(url) {
    this.rtspUrl = url;
    console.log(`[RTSP] ${this.name} URL set: ${url}`);
  }

  // --- Rolling buffer ---

  _isDay() {
    const hour = new Date().getHours();
    return hour >= config.rolling.dayStartHour && hour < config.rolling.dayEndHour;
  }

  _getRollingFps() {
    const interval = this._isDay() ? config.rolling.dayFpsInterval : config.rolling.nightFpsInterval;
    return `fps=1/${interval}`;
  }

  startRolling() {
    if (this._rollingFfmpeg || !this.rtspUrl || this._stopping) return;

    if (this.isBatteryLow()) {
      console.log(`[ROLLING] ${this.serial} skipping — battery low (${this.battery}%, charging=${this.charging})`);
      return;
    }

    fs.mkdirSync(this._rollingDir, { recursive: true });

    const fpsFilter = this._getRollingFps();
    const mode = this._isDay() ? "day" : "night";
    const outputPattern = path.resolve(this._rollingDir, "roll_%Y-%m-%dT%H-%M-%S.jpg");
    this._rollingFfmpeg = spawn("ffmpeg", [
      "-hide_banner", "-loglevel", "warning",
      "-rtsp_transport", "tcp",
      "-i", this.rtspUrl,
      "-vf", fpsFilter,
      "-q:v", "2",
      "-strftime", "1",
      outputPattern,
    ]);

    this._rollingFfmpeg.stderr.on("data", (data) => {
      const msg = data.toString().trim();
      if (msg) console.log(`[ROLLING] ${this.serial}: ${msg}`);
    });

    this._rollingFfmpeg.on("close", (code) => {
      this._rollingFfmpeg = null;

      if (this._stopping) return;

      if (code === 0) {
        // Clean exit — stream expired after ~5min. Re-request and wait for it to come back.
        console.log(`[ROLLING] ${this.serial} stream expired, re-requesting (wait 8s)...`);
        this._restartAttempts = 0;
        setTimeout(() => this._restartRolling(), 8000);
      } else {
        // Error (404 etc.)
        this._restartAttempts++;
        if (this._restartAttempts > 5) {
          // Stream isn't coming back — longer cooldown, then fresh re-request
          const cooldownSec = 45;
          console.log(`[ROLLING] ${this.serial} attempt #${this._restartAttempts}, cooling down ${cooldownSec}s`);
          this._restartAttempts = 0;
          setTimeout(() => this._restartRolling(), cooldownSec * 1000);
        } else {
          // Quick retries with increasing delay
          const delaySec = 5 * this._restartAttempts;
          console.log(`[ROLLING] ${this.serial} 404, retry #${this._restartAttempts} in ${delaySec}s`);
          setTimeout(() => this._restartRolling(), delaySec * 1000);
        }
      }
    });

    console.log(`[ROLLING] ${this.serial} started (${mode}, ${fpsFilter})`);
  }

  async _restartRolling() {
    if (this._stopping || this._rollingFfmpeg) return;

    // Re-request RTSP stream to wake it up
    if (this.onRtspRestart) {
      try {
        await this.onRtspRestart(this);
        // Wait for stream to become available — camera needs time after re-request
        console.log(`[ROLLING] ${this.serial} waiting for stream to initialize...`);
        await new Promise((r) => setTimeout(r, 5000));
      } catch (err) {
        console.log(`[ROLLING] ${this.serial} RTSP re-request failed: ${err.message}`);
        await new Promise((r) => setTimeout(r, 10000));
      }
    }

    if (!this._stopping && !this._rollingFfmpeg && this.rtspUrl) {
      this.startRolling();
    }
  }

  // Called externally when station rtsp url event fires
  onRtspUrlRefreshed() {
    this._restartAttempts = 0;
    if (!this._rollingFfmpeg && !this._stopping) {
      console.log(`[ROLLING] ${this.serial} RTSP URL refreshed, restarting ffmpeg...`);
      this.startRolling();
    }
  }

  stopRolling() {
    this._stopping = true;
    this.stopDetectionLoop();
    if (this._rollingFfmpeg) {
      this._rollingFfmpeg.kill("SIGTERM");
      this._rollingFfmpeg = null;
    }
  }

  evictRollingFrames() {
    try {
      const files = fs.readdirSync(this._rollingDir)
        .filter((f) => f.startsWith("roll_") && f.endsWith(".jpg"))
        .sort();

      const toDelete = files.slice(0, Math.max(0, files.length - config.rolling.bufferSize));
      for (const f of toDelete) {
        fs.unlinkSync(path.join(this._rollingDir, f));
      }
    } catch (_) {}
  }

  dumpPrePushFrames(eventDir) {
    try {
      const files = fs.readdirSync(this._rollingDir)
        .filter((f) => f.startsWith("roll_") && f.endsWith(".jpg"))
        .sort();

      const toCopy = files.slice(Math.max(0, files.length - config.rolling.prePushFrames));
      for (let i = 0; i < toCopy.length; i++) {
        const src = path.join(this._rollingDir, toCopy[i]);
        const dst = path.join(eventDir, `prebuf_${String(i + 1).padStart(4, "0")}.jpg`);
        fs.copyFileSync(src, dst);
      }

      if (toCopy.length > 0) {
        console.log(`[ROLLING] Dumped ${toCopy.length} pre-push frames to ${eventDir}`);
      }
      return toCopy.length;
    } catch (err) {
      console.log(`[ROLLING] Dump failed for ${this.serial}: ${err.message}`);
      return 0;
    }
  }

  // --- Detection loop on rolling frames ---

  startDetectionLoop() {
    if (!this.detector || this._detectionInterval) return;

    const intervalMs = (this._isDay() ? config.rolling.dayFpsInterval : config.rolling.nightFpsInterval) * 1000;
    this._detectionInterval = setInterval(() => {
      this._detectOnLatestFrame();
    }, intervalMs);

    console.log(`[DETECTOR] ${this.name} detection loop started`);
  }

  stopDetectionLoop() {
    if (this._detectionInterval) {
      clearInterval(this._detectionInterval);
      this._detectionInterval = null;
    }
  }

  async _detectOnLatestFrame() {
    try {
      const files = fs.readdirSync(this._rollingDir)
        .filter((f) => f.startsWith("roll_") && f.endsWith(".jpg"))
        .sort();

      if (files.length === 0) return;

      // Only detect if there's a new frame since last check
      if (files.length === this._lastRollingFrameCount) return;
      this._lastRollingFrameCount = files.length;

      const latestFrame = path.join(this._rollingDir, files[files.length - 1]);
      const detections = await this.detector.detect(latestFrame);
      const change = this.detector.checkForChange(this.serial, detections);

      if (change.current.length > 0) {
        this._noObjectFrames = 0;

        if (!this._motionActive) {
          // New motion — objects appeared where there were none
          this._motionActive = true;
          console.log(`[DETECTOR] ${this.name} motion started: ${change.current.join(", ")}`);
          if (this.onMotion) this.onMotion(this, detections);
        }
      } else if (this._motionActive) {
        // No objects detected — count down
        this._noObjectFrames++;
        if (this._noObjectFrames >= config.session.timeoutSec) {
          this._motionActive = false;
          this._noObjectFrames = 0;
          console.log(`[DETECTOR] ${this.name} motion ended (no objects for ${config.session.timeoutSec}s)`);
          if (this.onMotionEnd) this.onMotionEnd(this);
        }
      }
    } catch (err) {
      // Silently skip detection errors (frame might be mid-write)
    }
  }

  // --- Per-session RTSP capture ---

  startCapture(eventDir) {
    if (!this.rtspUrl) {
      console.log(`[CAPTURE] ${this.name} — no RTSP URL, skipping`);
      return null;
    }

    const outputPattern = path.resolve(eventDir, "frame_%04d.jpg");
    const ffmpeg = spawn("ffmpeg", [
      "-hide_banner", "-loglevel", "warning",
      "-rtsp_transport", "tcp",
      "-i", this.rtspUrl,
      "-vf", `fps=1/${config.session.captureIntervalSec}`,
      "-q:v", "2",
      outputPattern,
    ]);

    ffmpeg.stderr.on("data", (data) => {
      const msg = data.toString().trim();
      if (msg) console.log(`[RTSP FFMPEG] ${msg}`);
    });

    return ffmpeg;
  }

  // --- Quality setup ---

  async setupQuality(eufyClient) {
    try {
      const device = await eufyClient.getDevice(this.serial);
      if (!device) return;
      const station = await eufyClient.getStation(this.stationSerial);

      const streamQ = device.getPropertyValue("videoStreamingQuality");
      const recordQ = device.getPropertyValue("videoRecordingQuality");
      console.log(`[QUALITY] ${this.name} — streaming=${streamQ} recording=${recordQ}`);

      try {
        if (recordQ !== undefined && recordQ < 3) {
          console.log(`[QUALITY] ${this.name} — setting recording quality to 3 (2K HD)...`);
          station.setVideoRecordingQuality(device, 3);
        }
        if (streamQ !== undefined && streamQ !== 8) {
          console.log(`[QUALITY] ${this.name} — setting streaming quality to 8 (High/High Encoding)...`);
          station.setVideoStreamingQuality(device, 8);
        }
      } catch (err) {
        console.log(`[QUALITY] ${this.name} — quality change failed: ${err.message}`);
      }
    } catch (err) {
      console.log(`[QUALITY] ${this.name} — setup failed: ${err.message}`);
    }
  }

  async setupRtsp(eufyClient) {
    try {
      const device = await eufyClient.getDevice(this.serial);
      if (!device) return;
      const station = await eufyClient.getStation(this.stationSerial);

      const existingUrl = device.getPropertyValue("rtspStreamUrl");
      if (existingUrl && typeof existingUrl === "string" && existingUrl.startsWith("rtsp")) {
        console.log(`[RTSP] ${this.name} — already has URL: ${existingUrl}`);
        this.setRtspUrl(existingUrl);
        return;
      }

      const rtspEnabled = device.getPropertyValue("rtspStream");
      if (!rtspEnabled) {
        console.log(`[RTSP] ${this.name} — enabling RTSP...`);
        station.setRTSPStream(device, true);
        await new Promise((r) => setTimeout(r, 2000));
      }

      console.log(`[RTSP] ${this.name} — starting RTSP stream...`);
      station.startRTSPStream(device);
    } catch (err) {
      console.log(`[RTSP] ${this.name} — setup failed: ${err.message}`);
    }
  }

  async requestRtspStream(eufyClient) {
    try {
      const device = await eufyClient.getDevice(this.serial);
      if (device) {
        const station = await eufyClient.getStation(this.stationSerial);
        station.startRTSPStream(device);
        console.log(`[RTSP] ${this.name} — re-requested RTSP stream`);
        await new Promise((r) => setTimeout(r, 3000));
      }
    } catch (err) {
      console.log(`[RTSP] ${this.name} — re-request failed: ${err.message}`);
    }
  }
}

module.exports = Camera;
