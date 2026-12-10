# Kokoro voice for the Clicky local proxy

Kokoro (Apache-2.0, https://github.com/thewh1teagle/kokoro-onnx) is a small neural
text-to-speech model that runs on the Mac. The proxy starts `tts_server.py` on
127.0.0.1:8789 and uses it for `POST /tts`, falling back to macOS `say` if it fails.

One-time setup, from this folder:

```bash
mkdir -p models
curl -L -o models/kokoro-v1.0.int8.onnx https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/kokoro-v1.0.int8.onnx
curl -L -o models/voices-v1.0.bin https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/voices-v1.0.bin
uv venv --python 3.12 .venv && uv pip install --python .venv/bin/python kokoro-onnx soundfile
```

Voices: `af_*` / `am_*` are American female / male, `bf_*` / `bm_*` British.
`CLICKY_KOKORO_VOICE` sets the default (af_heart). `CLICKY_TTS=say` turns Kokoro off.
