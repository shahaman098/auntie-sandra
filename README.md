# Mybro

Mybro is a Mac menu-bar cursor companion featuring Auntie Sandra and her family. Ask a question while looking at an app and a relative answers aloud and points at the detail that set them off. Say **Family Christmas** for commentary, **Boxing Day mode** for practical help, or **Back to Mybro** to return to ordinary companion chat.

## Try the demo

In Mybro’s menu bar or notch Chat tab, choose **Explain my screen** for a spoken explanation with a highlighted excerpt and a clickable diagram. Select a node to read its explanation. The panel stays open until you close it or ask another question. **Try sample CV** uses a bundled fictional CV and the same hosted model without capturing the desktop.

Open **demo/Jamie-CV.rtf** in TextEdit. Hold Control + Option, say “Family Christmas”, then release. Sandra picks out Jamie’s job title. Say “Boxing Day mode” on the same page and she points at the vague CV bullet with a revision suggestion. You can also type both cues in the companion. A new request takes a fresh screenshot.

The family includes Sandra on professional profiles, Gary on property listings, Mum on takeaway orders, Nan on dating prompts, Grandad on video players and cousin Ollie on developer pages. Their prompts are in `family/personas.mjs`.

## Run on macOS

Use macOS 14.2 or later, Xcode, Node 20 or later, and an OpenAI project API key with vision and audio access. From the repo root, start the loopback service:

```sh
python3 scripts/set-openai-key.py
CLICKY_AGENT=off node local-proxy/server.mjs
```

Open `leanring-buddy.xcodeproj` in Xcode and run the `leanring-buddy` scheme. The scheme builds **Mybro.app**. Family Christmas and Boxing Day mode are available from its menu-bar panel. Complete macOS screen recording, microphone and speech permissions during onboarding. Mybro’s service listens on `localhost:8793` so it can run alongside Dude.

Family mode sends each requested screenshot to OpenAI for a reaction and cursor coordinates. Microphone input uses OpenAI transcription, and spoken replies use an AI-generated OpenAI voice. The server reads the key from a private file outside the repository. Typed questions use the same vision and speech pipeline.

## Hackathon computer

The same cursor companion can commentate on the machine created by the existing `computer/conductor` app. For a local rehearsal, run `npm ci` in that directory, then `FAKE_EXE=1 NO_LLM=1 PORT=8123 node server.mjs`. The browser is the computer being observed. All family input, voice and pointing stay in the Mac companion. The hosted provisioning path uses exe.dev and Trigger.dev and needs separate credentials.

## Credits

The native cursor, capture and voice client is based on [Farza’s open-source Clicky](https://github.com/farzaa/clicky) and the local Dude fork. The family modes, screen reactions and demo fixture are additions. See LICENSE.
