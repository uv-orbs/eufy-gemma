const ort = require("onnxruntime-node");
const sharp = require("sharp");
const fs = require("fs");
const path = require("path");
const config = require("./config");

// COCO classes we care about for security
const RELEVANT_CLASSES = {
  0: "person",
  15: "cat",
  16: "dog",
};

const MODEL_SIZE = 640;
const CONFIDENCE_THRESHOLD = parseFloat(process.env.DETECTION_CONFIDENCE || "0.35");

class Detector {
  constructor() {
    this.session = null;
    this.modelPath = path.join(__dirname, "..", "models", "yolo26n.onnx");
    this._previousDetections = new Map(); // serial -> Set of class names
  }

  async load() {
    if (!fs.existsSync(this.modelPath)) {
      console.log(`[DETECTOR] Model not found at ${this.modelPath} — detection disabled`);
      return false;
    }
    try {
      this.session = await ort.InferenceSession.create(this.modelPath);
      console.log(`[DETECTOR] YOLO26-Nano loaded (confidence >= ${CONFIDENCE_THRESHOLD})`);
      return true;
    } catch (err) {
      console.error(`[DETECTOR] Failed to load model: ${err.message}`);
      return false;
    }
  }

  async detect(imagePath) {
    if (!this.session) return [];

    try {
      // Preprocess: resize to 640x640, normalize to [0,1], convert to NCHW
      const { data, info } = await sharp(imagePath)
        .resize(MODEL_SIZE, MODEL_SIZE, { fit: "fill" })
        .removeAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });

      const float32 = new Float32Array(1 * 3 * MODEL_SIZE * MODEL_SIZE);
      const pixelCount = MODEL_SIZE * MODEL_SIZE;

      // HWC RGB -> NCHW normalized
      for (let i = 0; i < pixelCount; i++) {
        float32[i] = data[i * 3] / 255.0;                    // R channel
        float32[pixelCount + i] = data[i * 3 + 1] / 255.0;   // G channel
        float32[2 * pixelCount + i] = data[i * 3 + 2] / 255.0; // B channel
      }

      const tensor = new ort.Tensor("float32", float32, [1, 3, MODEL_SIZE, MODEL_SIZE]);
      const results = await this.session.run({ images: tensor });
      const output = results.output0;

      // Parse detections: [1, 300, 6] -> array of {class, className, confidence, bbox}
      const detections = [];
      const numDetections = output.dims[1];

      for (let i = 0; i < numDetections; i++) {
        const offset = i * 6;
        const x1 = output.data[offset];
        const y1 = output.data[offset + 1];
        const x2 = output.data[offset + 2];
        const y2 = output.data[offset + 3];
        const confidence = output.data[offset + 4];
        const classId = Math.round(output.data[offset + 5]);

        if (confidence < CONFIDENCE_THRESHOLD) continue;
        if (!(classId in RELEVANT_CLASSES)) continue;

        detections.push({
          classId,
          className: RELEVANT_CLASSES[classId],
          confidence: Math.round(confidence * 100) / 100,
          bbox: [Math.round(x1), Math.round(y1), Math.round(x2), Math.round(y2)],
        });
      }

      return detections;
    } catch (err) {
      console.error(`[DETECTOR] Inference error: ${err.message}`);
      return [];
    }
  }

  // Compare current detections with previous for a camera
  // Returns { isNew, appeared, disappeared, current }
  checkForChange(serial, currentDetections) {
    const currentClasses = new Set(currentDetections.map((d) => d.className));
    const previousClasses = this._previousDetections.get(serial) || new Set();

    const appeared = [...currentClasses].filter((c) => !previousClasses.has(c));
    const disappeared = [...previousClasses].filter((c) => !currentClasses.has(c));

    this._previousDetections.set(serial, currentClasses);

    return {
      isNew: appeared.length > 0 && previousClasses.size === 0, // nothing before, something now
      appeared,
      disappeared,
      current: [...currentClasses],
      detections: currentDetections,
    };
  }

  // Check if there's anything relevant detected (for session extension)
  hasRelevantObjects(detections) {
    return detections.length > 0;
  }
}

module.exports = Detector;
