"""Kokoro text-to-speech helper for the Clicky local proxy.

Keeps the Kokoro model loaded and serves speech on 127.0.0.1 only.
  POST /speak   {"text": "...", "voice": "af_heart", "speed": 1.0}  ->  audio/wav
  GET  /voices  ->  ["af_heart", ...]
The proxy (server.mjs) starts this process and falls back to macOS `say` if it fails.
"""

import io
import json
import os
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import soundfile
from kokoro_onnx import Kokoro

modelsDirectory = Path(__file__).resolve().parent / "models"
listenPort = int(os.environ.get("CLICKY_KOKORO_PORT", "8789"))
defaultVoiceName = os.environ.get("CLICKY_KOKORO_VOICE", "af_heart")

kokoroModel = Kokoro(
    str(modelsDirectory / "kokoro-v1.0.int8.onnx"),
    str(modelsDirectory / "voices-v1.0.bin"),
)
availableVoiceNames = sorted(kokoroModel.get_voices())
# Kokoro's ONNX session is not safe to call from two threads at once.
synthesisLock = threading.Lock()


def languageForVoice(voiceName: str) -> str:
    # Voice ids start with a language letter: a = American English, b = British English.
    return "en-gb" if voiceName.startswith("b") else "en-us"


def synthesizeWavBytes(text: str, voiceName: str, speed: float) -> bytes:
    if voiceName not in availableVoiceNames:
        voiceName = defaultVoiceName
    speed = min(1.5, max(0.5, speed))
    with synthesisLock:
        audioSamples, sampleRate = kokoroModel.create(
            text, voice=voiceName, speed=speed, lang=languageForVoice(voiceName)
        )
    wavBuffer = io.BytesIO()
    soundfile.write(wavBuffer, audioSamples, sampleRate, format="WAV", subtype="PCM_16")
    return wavBuffer.getvalue()


class KokoroRequestHandler(BaseHTTPRequestHandler):
    def sendBody(self, statusCode: int, contentType: str, body: bytes) -> None:
        self.send_response(statusCode)
        self.send_header("content-type", contentType)
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        if self.path == "/voices":
            self.sendBody(200, "application/json", json.dumps(availableVoiceNames).encode())
        else:
            self.sendBody(404, "text/plain", b"Not found")

    def do_POST(self) -> None:
        if self.path != "/speak":
            self.sendBody(404, "text/plain", b"Not found")
            return
        try:
            requestLength = int(self.headers.get("content-length") or 0)
            requestBody = json.loads(self.rfile.read(requestLength) or b"{}")
            text = str(requestBody.get("text") or "").strip()
            if not text:
                self.sendBody(400, "text/plain", b"No text")
                return
            wavBytes = synthesizeWavBytes(
                text,
                str(requestBody.get("voice") or defaultVoiceName),
                float(requestBody.get("speed") or 1.0),
            )
            self.sendBody(200, "audio/wav", wavBytes)
        except Exception as error:  # report to the proxy, which falls back to `say`
            self.sendBody(500, "text/plain", str(error).encode())

    def log_message(self, format: str, *args) -> None:
        pass


if __name__ == "__main__":
    # Warm up once so the first real answer doesn't pay the start-up cost.
    synthesizeWavBytes("Ready.", defaultVoiceName, 1.0)
    server = ThreadingHTTPServer(("127.0.0.1", listenPort), KokoroRequestHandler)
    print(f"Kokoro TTS on http://127.0.0.1:{listenPort} (default voice {defaultVoiceName})", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        sys.exit(0)
