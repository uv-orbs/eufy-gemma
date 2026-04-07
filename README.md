# eufy-gemma

Eufy security camera monitor with RTSP frame capture and local vision inference via Google Gemma 4 (Ollama).

## What it does

- Connects to Eufy cameras via the cloud API and listens for push notifications
- Groups events into **logical sessions** with a configurable sliding-window timeout
- Captures high-res frames via **RTSP** (1 frame/sec) directly from the camera
- Runs **Gemma 4 vision inference** locally on batches of frames to describe what's happening
- Sends session start/end notifications (with photos) to **Telegram**
- Optionally forwards each inference update to an external **decision engine** via webhook

## Requirements

- Node.js 20+
- [Ollama](https://ollama.com) with a Gemma 4 vision model (`ollama pull gemma4:e2b`)
- ffmpeg
- Eufy security cameras with a HomeBase

## Setup

```bash
npm install
cp .env.example .env
# Edit .env with your credentials
```

Make sure Ollama is running:
```bash
ollama serve
```

## Run

```bash
node index.js
```

On first run you may need to solve a captcha (saved to `captcha.png` in the project root) or enter a 2FA code.

## Configuration

See `.env.example` for all options. Key settings:

| Variable | Default | Description |
|---|---|---|
| `SESSION_TIMEOUT_SEC` | 10 | Seconds of no push activity before session ends |
| `CAPTURE_INTERVAL_SEC` | 1 | RTSP frame capture rate (seconds) |
| `INFERENCE_INTERVAL_SEC` | 4 | Frames per inference batch |
| `OLLAMA_MODEL` | gemma4:e4b | Ollama vision model to use |
| `DECISION_ENGINE_URL` | _(empty)_ | Webhook URL for inference updates (optional) |

## Session output

Each session creates a directory under `captures/<serial>/<date>/<session-id>/` containing:
- `frame_NNNN.jpg` — RTSP captured frames
- `update_N.json` — per-inference updates sent to the decision engine

## License

MIT
