# Mybro

Mybro is a Mac menu-bar cursor companion featuring Auntie Sandra and her family. Ask a question while looking at an app and a relative answers aloud and points at the detail that set them off. Say **Family Christmas** for commentary, **Boxing Day mode** for practical help, or **Back to Mybro** to return to ordinary companion chat.

## How exe.dev and Trigger.dev fit into the demo

A guest picks “a museum of my worst code” on their phone. In the hosted demo, they get a link to their own running computer. The room can watch it boot on the TV wall. Open the guest’s page on the Mac and ask Mybro to explain it. For example, Auntie Sandra can point to the memory reading while she talks.

| Component | What it does |
| --- | --- |
| Node.js conductor | Serves the phone page and the TV wall. It accepts the guest’s choice at `POST /want`, assigns a machine name, and streams progress to the wall at `/wall`. [Conductor](computer/conductor/server.mjs) |
| Trigger.dev | Runs one background task called `spawn-computer` per machine. The `births` queue allows four tasks at once by default. A key based on the machine name deduplicates submissions, and a failed task can run up to three times in total. [Task](computer/trigger/src/trigger/spawn.ts) · [Retry settings](computer/trigger/trigger.config.ts) |
| exe.dev | Hosts the template VM and its guest copies. The task copies the template, shares its web port, and makes the guest VM available at `https://<vm>.exe.xyz`. The guest page reads CPU, memory and uptime from that VM’s own `/vitals` endpoint. [Guest server](computer/template/child.mjs) |
| Mybro and OpenAI | When someone asks about the page on their Mac, Mybro captures the screen. OpenAI supplies the family reply or visual explanation. The Mac app draws the highlight, and OpenAI text-to-speech voices the answer. The same interaction works on a CV or another app. [Family replies](family/chat.mjs) · [Visual explanations](family/visual.mjs) |

The guest can see a themed homepage as soon as the computer is ready. The conductor starts with a built-in page and can ask the exe.dev LLM gateway to write a more personal version using the guest’s nickname and chosen purpose. [Homepage generation](computer/conductor/content.mjs)

**When is the guest’s computer ready?** The Trigger.dev task reports its progress to the conductor at `POST /status`. After publishing the VM, it polls the guest’s public `/vitals` URL for up to three minutes per attempt. A successful response moves the wall from **booting** to **live** and the guest can open the machine.

## Try the demo

In Mybro’s menu bar or notch Chat tab, choose **Explain my screen** for a spoken explanation with a highlighted excerpt and a clickable diagram. Select a node to read its explanation. The panel stays open until you close it or ask another question. **Try sample CV** highlights a bullet in a bundled fictional CV and opens a prepared **Before → Edit → Example Rewrite** diagram. It works without capturing the desktop.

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

## Run the hackathon computer demo

### Local rehearsal

From the repository root, start the conductor, open the guest page, and choose a purpose. The TV wall shows **queued → copying → public → booting → live**. In this mode the conductor simulates the VM lifecycle, serves the guest page locally and supplies its own machine readings. `NO_LLM=1` uses the built-in homepage for the chosen purpose. This rehearsal requires only Node and npm.

```sh
cd computer/conductor
npm ci
FAKE_EXE=1 NO_LLM=1 PORT=8123 node server.mjs
```

[Guest page](http://localhost:8123/) · [TV wall](http://localhost:8123/wall)

### Hosted provisioning

The deployment script has separate `template` and `conductor` commands for setting up the two exe.dev VMs. The template runs the guest web server. The conductor needs a reachable `PUBLIC_URL` so the worker can send progress updates. [Deployment script](computer/deploy/deploy.sh)

| Where | Configuration |
| --- | --- |
| Conductor | Set `TEMPLATE_VM` to the prepared exe.dev VM and `CHILD_PORT` to its web port (the script uses `8000`). Set `TRIGGER_SECRET_KEY` for the Trigger.dev environment that runs the task. |
| Trigger.dev worker | Select the project with `TRIGGER_PROJECT_REF`. For a development run, use `npm ci` and `npm run dev` in `computer/trigger` and use the matching development key on the conductor. Give it an exe.dev token via `EXE_TOKEN` or a readable `EXE_TOKEN_FILE` so it can copy and share VMs. |
| Status callbacks | Set the same private `APP_SECRET` on the worker and conductor. The conductor checks it before accepting status updates. |

With Trigger.dev disabled, or if task submission fails, the conductor can provision a real guest directly using its own exe.dev token. With `FAKE_EXE=1`, it simulates provisioning locally. To check a hosted Trigger.dev run, match the guest’s `runId` in the conductor’s `/state` response to the task in the Trigger.dev dashboard, then open the guest’s `/vitals` URL to see the VM’s readings. [Direct provisioning](computer/conductor/spawn.mjs)

## Credits

The native cursor, capture and voice client is based on [Farza’s open-source Clicky](https://github.com/farzaa/clicky) and the local Dude fork. The family modes, screen reactions and demo fixture are additions. See LICENSE.
