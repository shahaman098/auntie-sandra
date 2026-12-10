// Dude local proxy — replaces the Cloudflare Worker so Clicky runs without
// Anthropic / AssemblyAI / ElevenLabs keys.
//
// The app keeps speaking the Anthropic Messages format to POST /chat. This server
// translates each request to a pluggable backend and streams the answer back as
// Anthropic-style SSE, which is the only format ClaudeAPI.swift parses.
//
//   CLICKY_BACKEND=opencode  (default) any model opencode can reach (`opencode models`), via `opencode run`
//   CLICKY_BACKEND=ollama    local Ollama vision model, screenshots never leave the Mac (slower, less accurate)
//
//   CLICKY_MODEL   backend model. Defaults: ollama → qwen3.5:9b, opencode → openai/gpt-6.2-sol-fast
//   CLICKY_TTS     "kokoro" (default) natural local neural voice, falling back to `say`; "say" uses macOS `say` only
//   CLICKY_KOKORO_VOICE  Kokoro voice when the app sends none or an unknown one (default af_heart)
//   CLICKY_VOICE   fallback macOS `say` voice for POST /tts when the app sends none (default: system voice)
//   CLICKY_MEMORY  "off" disables memory across days (default on)
//   CLICKY_AGENT   "off" disables Clicky's hands: tasks the user asks it to DO (default on, see clicky-agent.mjs)
//   CLICKY_AGENT_MODEL  opencode model for those tasks (default openai/gpt-6.2-sol)
//   CLICKY_MEMORY_FILE  where memory is kept (default below)
//   CLICKY_PORT    default 8793 (Mybro's loopback port)
//   OLLAMA_URL     default http://127.0.0.1:11434
//
// Memory: each question and answer (text only, never screenshots) is appended to
// ~/Library/Application Support/Clicky/memory.jsonl, and recent entries from earlier
// conversations are added to the system prompt. Delete that file to forget everything.
//
// No dependencies: run with `node local-proxy/server.mjs`.

import http from "node:http";
import { speakFamily } from "../family/openai.mjs";
import { createFamilyChat, sendFamilyReply } from "../family/chat.mjs";
const familyChat = createFamilyChat();
import { execFile, spawn } from "node:child_process";
import { mkdtemp, writeFile, readFile, rm, mkdir, appendFile } from "node:fs/promises";
import { tmpdir, homedir } from "node:os";
import path from "node:path";
import {
  configureAgentRunner, addAgentInstructionsToSystemPrompt, removeAgentTagsFromStream,
  parseAgentTag, handleAgentAction, stopAgentTask, isClickyAgentExecutionEnabled,
  readAgentStatusForPanel,
} from "./clicky-agent.mjs";
import { writeAgentWorkspaceConfig, listConnectors, connectConnector, disconnectConnector } from "./clicky-connectors.mjs";

const backendName = process.env.CLICKY_BACKEND || "opencode";
const defaultModelForBackend = { ollama: "qwen3.5:9b", opencode: "openai/gpt-6.2-sol-fast" };
const backendModel = process.env.CLICKY_MODEL || defaultModelForBackend[backendName];
const sayVoice = process.env.CLICKY_VOICE || "";
const listenPort = Number(process.env.CLICKY_PORT || 8793);
const ollamaBaseURL = process.env.OLLAMA_URL || "http://127.0.0.1:11434";
const cliTimeoutMilliseconds = 120_000;
const isMemoryEnabled = (process.env.CLICKY_MEMORY || "on").toLowerCase() !== "off";
const memoryFilePath = process.env.CLICKY_MEMORY_FILE || path.join(homedir(), "Library", "Application Support", "Clicky", "memory.jsonl");
const rememberedExchangesInPrompt = 20;
const defaultSayWordsPerMinute = 185;
const textToSpeechEngineName = (process.env.CLICKY_TTS || "kokoro").toLowerCase();
const kokoroHelperPort = Number(process.env.CLICKY_KOKORO_PORT || 8789);
const kokoroDirectory = path.join(path.dirname(new URL(import.meta.url).pathname), "kokoro");

// ---------- Memory across days ----------

// Memory is for what was said, not for drawing programs or tags. A drawing
// program must not be replayed as speech context. A normal code block is real
// content, though, so it stays (flattened to one line by the whitespace pass).
function stripNonSpeechArtifacts(text) {
  return String(text || "")
    .replace(/```[\s\S]*?```/g, (block) =>
      /\b(?:paper|figure|scene3d)\s*\(/.test(block) ? " " : block
    )
    .replace(/```[\s\S]*$/g, " ")
    .replace(/\[(?:POINT|CIRCLE|HIGHLIGHT|ARROW|LINE|CARD|NEXT|TARGET|HOVER|SHAPE|TYPE|SKETCH|AGENT(?:_[A-Z]+)?):[^\]]*\]/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

async function readRememberedExchanges() {
  try {
    const memoryFileText = await readFile(memoryFilePath, "utf8");
    return memoryFileText.split("\n").filter(Boolean).flatMap((line) => {
      try {
        const exchange = JSON.parse(line);
        return [{
          ...exchange,
          question: stripNonSpeechArtifacts(exchange.question).slice(0, 400),
          answer: stripNonSpeechArtifacts(exchange.answer).slice(0, 400),
        }];
      } catch { return []; }
    });
  } catch {
    return [];
  }
}

// Adds recent exchanges from earlier conversations to the system prompt. Exchanges
// already in this request's history (the app sends the current session's last ten)
// are skipped so nothing appears twice.
async function addMemoryToSystemPrompt(systemPrompt, conversationTurns) {
  if (!isMemoryEnabled) return systemPrompt;
  const questionsAlreadyInHistory = new Set(
    conversationTurns.filter((turn) => turn.role === "user").map((turn) => turn.text.trim())
  );
  const earlierExchanges = (await readRememberedExchanges())
    .filter((exchange) => !questionsAlreadyInHistory.has(exchange.question.trim()))
    .slice(-rememberedExchangesInPrompt);
  if (earlierExchanges.length === 0) return systemPrompt;

  const rememberedLines = earlierExchanges.map((exchange) =>
    `- ${exchange.time.slice(0, 16).replace("T", " ")}: they asked "${exchange.question}" and you said "${exchange.answer}"`
  );
  return `${systemPrompt}

memory from earlier conversations with this user (oldest first). use it when it helps, for example their preferences, how they like answers, or what they were working on. don't recite it or mention that you have a memory file:
${rememberedLines.join("\n")}`;
}

// Saves one exchange as text. Drawing and pointing tags are stripped: they only
// make sense against the screenshot they came from.
async function rememberExchange(question, answerText) {
  if (!isMemoryEnabled || !question.trim()) return;
  const answerWithoutTags = stripNonSpeechArtifacts(answerText);
  const questionWithoutTags = stripNonSpeechArtifacts(question);
  const exchange = {
    time: new Date().toISOString(),
    question: questionWithoutTags.slice(0, 400),
    answer: answerWithoutTags.slice(0, 400),
  };
  await mkdir(path.dirname(memoryFilePath), { recursive: true });
  await appendFile(memoryFilePath, JSON.stringify(exchange) + "\n", { mode: 0o600 });
}

// ---------- Anthropic request → plain pieces ----------

// Splits an Anthropic Messages body into the parts every backend needs:
// system prompt, earlier turns as plain text, and the latest user turn's text + images.
function readAnthropicRequest(anthropicBody) {
  const systemPrompt = typeof anthropicBody.system === "string"
    ? anthropicBody.system
    : (anthropicBody.system || []).map((block) => block.text || "").join("\n");

  const conversationTurns = (anthropicBody.messages || []).map((message) => {
    const contentBlocks = typeof message.content === "string"
      ? [{ type: "text", text: message.content }]
      : message.content || [];
    const text = contentBlocks.filter((block) => block.type === "text").map((block) => block.text).join("\n");
    const base64Images = contentBlocks
      .filter((block) => block.type === "image" && block.source?.type === "base64")
      .map((block) => ({ data: block.source.data, mediaType: block.source.media_type || "image/jpeg" }));
    return { role: message.role, text, base64Images, lastTextBlock: contentBlocks.filter((block) => block.type === "text").at(-1)?.text || "" };
  });

  // The app puts the user's actual question in the last text block, after the
  // per-screen image labels. That is what memory stores.
  const latestUserQuestion = conversationTurns.at(-1)?.lastTextBlock || "";

  return { systemPrompt, conversationTurns, latestUserQuestion, maxTokens: anthropicBody.max_tokens || 1024 };
}

// Thinking models sometimes leak reasoning. Anything spoken aloud or parsed for the
// [POINT:...] tag (which must sit at the very end) has to be free of it.
function removeThinkingText(text) {
  return text.replace(/<think>[\s\S]*?<\/think>/g, "").replace(/^[\s\S]*<\/think>/, "").trim();
}

// ---------- Backends: each yields text chunks ----------

async function* streamFromOllama({ systemPrompt, conversationTurns, maxTokens }) {
  const ollamaMessages = [{ role: "system", content: systemPrompt }];
  for (const turn of conversationTurns) {
    const ollamaMessage = { role: turn.role, content: turn.text };
    if (turn.base64Images.length > 0) ollamaMessage.images = turn.base64Images.map((image) => image.data);
    ollamaMessages.push(ollamaMessage);
  }

  const ollamaResponse = await fetch(`${ollamaBaseURL}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: backendModel,
      messages: ollamaMessages,
      stream: true,
      think: false,
      // Every request resets Ollama's unload timer; keep the model warm between questions
      // so a push-to-talk after a pause doesn't hit a cold load.
      keep_alive: "30m",
      options: { num_predict: maxTokens },
    }),
  });
  if (!ollamaResponse.ok) throw new Error(`Ollama ${ollamaResponse.status}: ${await ollamaResponse.text()}`);

  // Ollama streams NDJSON: one {"message":{"content":"..."}} object per line.
  const textDecoder = new TextDecoder();
  let pendingLineBuffer = "";
  let insideThinkBlock = false;
  for await (const byteChunk of ollamaResponse.body) {
    pendingLineBuffer += textDecoder.decode(byteChunk, { stream: true });
    const completeLines = pendingLineBuffer.split("\n");
    pendingLineBuffer = completeLines.pop();
    for (const line of completeLines) {
      if (!line.trim()) continue;
      const ollamaEvent = JSON.parse(line);
      if (ollamaEvent.error) throw new Error(`Ollama: ${ollamaEvent.error}`);
      let contentChunk = ollamaEvent.message?.content || "";
      // Belt and braces in case a model ignores think:false and inlines <think> tags.
      if (contentChunk.includes("<think>")) insideThinkBlock = true;
      if (insideThinkBlock) {
        if (!contentChunk.includes("</think>")) continue;
        contentChunk = contentChunk.split("</think>").pop();
        insideThinkBlock = false;
      }
      if (contentChunk) yield contentChunk;
    }
  }
}

// Runs an executable with an argument array (never a shell string) and a hard timeout.
function runCommand(executable, argumentList, { workingDirectory }) {
  return new Promise((resolve, reject) => {
    // opencode takes its working folder from $PWD, not the real cwd, so set both.
    // Otherwise it would work inside whatever folder the proxy was started from.
    const childProcess = spawn(executable, argumentList, {
      cwd: workingDirectory,
      env: { ...process.env, PWD: workingDirectory },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let standardOutput = "";
    let standardError = "";
    childProcess.stdout.on("data", (chunk) => (standardOutput += chunk));
    childProcess.stderr.on("data", (chunk) => (standardError += chunk));
    const timeoutHandle = setTimeout(() => {
      childProcess.kill("SIGKILL");
      reject(new Error(`${executable} timed out after ${cliTimeoutMilliseconds / 1000}s`));
    }, cliTimeoutMilliseconds);
    childProcess.on("error", (error) => { clearTimeout(timeoutHandle); reject(error); });
    childProcess.on("close", (exitCode) => {
      clearTimeout(timeoutHandle);
      if (exitCode === 0) resolve(standardOutput);
      else reject(new Error(`${executable} exited ${exitCode}: ${standardError.slice(-800)}`));
    });
  });
}

// opencode is an agent harness, so it gets an empty scratch directory to work in,
// no --auto (tool permission requests are refused), and --archived so these turns
// stay out of the user's opencode session list.
async function* streamFromOpencode({ systemPrompt, conversationTurns }) {
  const scratchDirectory = await mkdtemp(path.join(tmpdir(), "clicky-opencode-"));
  let opencodeSessionID = "";
  try {
    const latestUserTurn = conversationTurns.at(-1);
    const earlierTurns = conversationTurns.slice(0, -1);
    const attachedImagePaths = [];
    for (const [imageIndex, image] of latestUserTurn.base64Images.entries()) {
      const fileExtension = image.mediaType === "image/png" ? "png" : "jpg";
      const imagePath = path.join(scratchDirectory, `screen${imageIndex + 1}.${fileExtension}`);
      await writeFile(imagePath, Buffer.from(image.data, "base64"));
      attachedImagePaths.push(imagePath);
    }

    const historyText = earlierTurns.map((turn) => `${turn.role}: ${turn.text}`).join("\n");
    const promptText = [
      "Follow these instructions exactly. Do not use any tools; answer directly in plain text.",
      systemPrompt,
      historyText ? `Conversation so far:\n${historyText}` : "",
      `The attached images are the user's screens, in order:\n${latestUserTurn.text}`,
    ].filter(Boolean).join("\n\n");

    const opencodeArguments = ["run", "--archived", "--format", "json", "-m", backendModel];
    for (const imagePath of attachedImagePaths) opencodeArguments.push("-f", imagePath);
    opencodeArguments.push("--", promptText);

    const jsonLinesOutput = await runCommand("opencode", opencodeArguments, { workingDirectory: scratchDirectory });
    let answerText = "";
    for (const line of jsonLinesOutput.split("\n")) {
      if (!line.trim()) continue;
      const opencodeEvent = JSON.parse(line);
      if (opencodeEvent.sessionID) opencodeSessionID = opencodeEvent.sessionID;
      if (opencodeEvent.type === "text" && opencodeEvent.part?.text) answerText += opencodeEvent.part.text;
      if (opencodeEvent.type === "error") throw new Error(`opencode: ${JSON.stringify(opencodeEvent.error || opencodeEvent)}`);
    }
    yield removeThinkingText(answerText);
  } finally {
    await rm(scratchDirectory, { recursive: true, force: true });
    // opencode saves every session, attached screenshots included (as base64), in
    // its own database. Delete the session so screenshots are never kept.
    if (opencodeSessionID) {
      console.log(`[chat] deleting session ${opencodeSessionID}`);
      await runCommand("opencode", ["session", "delete", opencodeSessionID], { workingDirectory: tmpdir() })
        .catch((error) => console.error(`Could not delete opencode session ${opencodeSessionID}: ${error.message}`));
    }
  }
}

const backendStreamFunctions = { ollama: streamFromOllama, opencode: streamFromOpencode };

// ---------- Routes ----------

async function handleChat(anthropicBody, response) {
  const parsedRequest = readAnthropicRequest(anthropicBody);
  const familyReply = await familyChat(anthropicBody);
  if (familyReply !== null) return sendFamilyReply(anthropicBody, response, familyReply);
  parsedRequest.systemPrompt = await addMemoryToSystemPrompt(parsedRequest.systemPrompt, parsedRequest.conversationTurns);
  parsedRequest.systemPrompt = addAgentInstructionsToSystemPrompt(parsedRequest.systemPrompt);
  // [AGENT:...] tags are for the proxy, not the app: strip them so they are never
  // spoken, and hand them to the agent runner once the reply is complete.
  const rawAgentTags = [];
  const textChunkStream = removeAgentTagsFromStream(
    backendStreamFunctions[backendName](parsedRequest),
    (rawAgentTag) => rawAgentTags.push(rawAgentTag),
  );
  const dispatchAgentTags = () => {
    // CLICKY_AGENT=off must mean "do not run anything", not just "do not tell
    // the model it can". Otherwise a stale tag in a conversation could still
    // start a shell-backed task with execution supposedly disabled.
    if (!isClickyAgentExecutionEnabled()) {
      if (rawAgentTags.length > 0) {
        console.log(`[/chat] ignoring ${rawAgentTags.length} agent tag(s): CLICKY_AGENT=off`);
      }
      return;
    }
    for (const rawAgentTag of rawAgentTags) {
      handleAgentAction(parseAgentTag(rawAgentTag), parsedRequest.conversationTurns.at(-1)?.base64Images || []);
    }
  };
  let fullAnswerText = "";

  if (anthropicBody.stream === false) {
    for await (const textChunk of textChunkStream) fullAnswerText += textChunk;
    const cleanedAnswerText = removeThinkingText(fullAnswerText);
    dispatchAgentTags();
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ type: "message", role: "assistant", content: [{ type: "text", text: cleanedAnswerText }] }));
    if (!isUnfulfilledActionPromise(cleanedAnswerText, rawAgentTags.length)) {
      await rememberExchange(parsedRequest.latestUserQuestion, cleanedAnswerText);
    }
    return;
  }

  // Pull the first chunk before sending headers, so a backend failure still reaches
  // the app as an HTTP error instead of an empty 200 stream.
  const firstResult = await textChunkStream.next();
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  const sendTextDelta = (text) => response.write(
    `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } })}\n\n`
  );
  if (!firstResult.done && firstResult.value) {
    sendTextDelta(firstResult.value);
    fullAnswerText += firstResult.value;
  }
  for await (const textChunk of textChunkStream) {
    sendTextDelta(textChunk);
    fullAnswerText += textChunk;
  }
  response.write(`data: ${JSON.stringify({ type: "message_stop" })}\n\n`);
  response.write("data: [DONE]\n\n");
  // Diagnostic: whether the answer carried a drawing program, and how long it
  // was. Without it, a missing card is indistinguishable from a missing block.
  console.log(`[/chat] chars=${fullAnswerText.length} fences=${(fullAnswerText.match(/```/g) || []).length} drawing=${/(?:^|\s)(?:paper|figure|scene3d)\s*\(/.test(fullAnswerText)} targets=${(fullAnswerText.match(/\[(?:TARGET|HOVER):/g) || []).length} systemChars=${parsedRequest.systemPrompt.length}`);
  // Enqueue before the client sees the end of the answer: a restart in the gap
  // between the response ending and the dispatch used to lose the whole task.
  dispatchAgentTags();
  response.end();
  const finalAnswerText = removeThinkingText(fullAnswerText);
  if (!isUnfulfilledActionPromise(finalAnswerText, rawAgentTags.length)) {
    await rememberExchange(parsedRequest.latestUserQuestion, finalAnswerText);
  }
}

// "on it, opening the folder" with no agent tag means the dispatch never
// happened. Remembering that reply teaches the model that announcing work is
// the same as doing it, which makes later dispatches fail too.
function isUnfulfilledActionPromise(answerText, agentTagCount) {
  if (agentTagCount > 0) return false;
  return /^(on it|opening|creating|working on|sure,? (?:opening|creating)|okay,? (?:opening|creating))/i.test(answerText.trim());
}

// The voice names `say` accepts, read once from `say -v ?`. Lines look like
// "Eddy (English (US))  en_US    # Hello! My name is Eddy."
let installedSayVoiceNamesPromise;
function readInstalledSayVoiceNames() {
  installedSayVoiceNamesPromise ??= runCommand("say", ["-v", "?"], { workingDirectory: tmpdir() })
    .then((voiceListText) => voiceListText.split("\n").flatMap((line) => {
      const voiceLineMatch = line.match(/^(.+?)\s+[a-z]{2,3}[_-][A-Za-z0-9]+\s+#/);
      return voiceLineMatch ? [voiceLineMatch[1].trim()] : [];
    }))
    .catch(() => []);
  return installedSayVoiceNamesPromise;
}

// Matches the app's voice name (from AVSpeechSynthesisVoice, e.g. "Eddy") to a
// name `say` accepts (e.g. "Eddy (English (US))"). Unknown names fall back to
// CLICKY_VOICE or the system voice, so a bad name never breaks speech.
async function resolveSayVoiceName(requestedVoiceName) {
  const trimmedRequestedVoiceName = String(requestedVoiceName || "").trim();
  if (!trimmedRequestedVoiceName) return sayVoice;
  const installedSayVoiceNames = await readInstalledSayVoiceNames();
  if (installedSayVoiceNames.includes(trimmedRequestedVoiceName)) return trimmedRequestedVoiceName;
  const englishVariantName = installedSayVoiceNames.find((installedName) =>
    installedName.startsWith(`${trimmedRequestedVoiceName} (English`));
  const anyVariantName = installedSayVoiceNames.find((installedName) =>
    installedName.startsWith(`${trimmedRequestedVoiceName} (`));
  return englishVariantName || anyVariantName || sayVoice;
}

// ---------- Kokoro voice ----------
// Kokoro is a small neural text-to-speech model that sounds far less robotic than
// `say`. It runs in a Python helper (kokoro/tts_server.py) that keeps the model
// loaded, so each answer only pays for synthesis. Setup: see kokoro/README.md.

let kokoroHelperProcess;
let agentVoiceName = "";
function startKokoroHelper() {
  const kokoroPythonPath = path.join(kokoroDirectory, ".venv", "bin", "python");
  kokoroHelperProcess = spawn(kokoroPythonPath, [path.join(kokoroDirectory, "tts_server.py")], {
    cwd: kokoroDirectory,
    env: { ...process.env, CLICKY_KOKORO_PORT: String(kokoroHelperPort) },
    stdio: ["ignore", "inherit", "inherit"],
  });
  kokoroHelperProcess.on("error", (error) => console.error(`Kokoro helper did not start, using \`say\`: ${error.message}`));
  kokoroHelperProcess.on("exit", (exitCode) => {
    if (exitCode !== null && exitCode !== 0) console.error(`Kokoro helper exited (${exitCode}), using \`say\``);
  });
}
// Stop the helper with the proxy so it never lingers holding its port.
for (const signalName of ["SIGINT", "SIGTERM"]) {
  process.on(signalName, () => {
    kokoroHelperProcess?.kill();
    process.exit(0);
  });
}

// Returns WAV audio from Kokoro, or throws so the caller can fall back to `say`.
async function speakWithKokoro(ttsBody) {
  const speechRateMultiplier = Math.min(1.5, Math.max(0.5, Number(ttsBody.speech_rate_multiplier) || 1));
  const kokoroResponse = await fetch(`http://127.0.0.1:${kokoroHelperPort}/speak`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    // An unknown voice name (for example an old macOS voice choice) gets Kokoro's default voice.
    body: JSON.stringify({ text: String(ttsBody.text || ""), voice: String(ttsBody.voice_name || ""), speed: speechRateMultiplier }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!kokoroResponse.ok) throw new Error(`Kokoro ${kokoroResponse.status}: ${await kokoroResponse.text()}`);
  return Buffer.from(await kokoroResponse.arrayBuffer());
}

// Speaks a task result through the Mac's speakers from the proxy itself: by the time
// a task finishes, the app's request is long over. Same voice as Clicky's replies.
async function speakAgentResultAloud(resultText) {
  const scratchDirectory = await mkdtemp(path.join(tmpdir(), "clicky-agent-voice-"));
  try {
    const ttsBody = { text: resultText, voice_name: agentVoiceName };
    let audioFilePath = path.join(scratchDirectory, "result.wav");
    try {
      await writeFile(audioFilePath, await speakWithKokoro(ttsBody));
    } catch {
      audioFilePath = path.join(scratchDirectory, "result.aiff");
      const resultTextPath = path.join(scratchDirectory, "result.txt");
      await writeFile(resultTextPath, resultText);
      await runCommand("say", ["-o", audioFilePath, "-f", resultTextPath], { workingDirectory: scratchDirectory });
    }
    await runCommand("afplay", [audioFilePath], { workingDirectory: scratchDirectory });
  } finally {
    await rm(scratchDirectory, { recursive: true, force: true });
  }
}

async function handleTextToSpeech(ttsBody, response) {
  return speakFamily(String(ttsBody.text || ""), response);
}

// Speaks with macOS `say` and returns AIFF audio, which the app's AVAudioPlayer plays as-is.
async function speakWithSay(ttsBody, response) {
  const scratchDirectory = await mkdtemp(path.join(tmpdir(), "clicky-say-"));
  try {
    const inputTextPath = path.join(scratchDirectory, "speech.txt");
    const outputAudioPath = path.join(scratchDirectory, "speech.aiff");
    // Text goes through a file so model output can never be read as a `say` flag.
    await writeFile(inputTextPath, String(ttsBody.text || ""));
    const sayArguments = ["-o", outputAudioPath, "-f", inputTextPath];
    const speechRateMultiplier = Math.min(1.5, Math.max(0.5, Number(ttsBody.speech_rate_multiplier) || 1));
    sayArguments.push("-r", String(Math.round(defaultSayWordsPerMinute * speechRateMultiplier)));
    const resolvedVoiceName = await resolveSayVoiceName(ttsBody.voice_name);
    if (resolvedVoiceName) sayArguments.unshift("-v", resolvedVoiceName);
    await runCommand("say", sayArguments, { workingDirectory: scratchDirectory });
    const audioBytes = await readFile(outputAudioPath);
    response.writeHead(200, { "content-type": "audio/aiff" });
    response.end(audioBytes);
  } finally {
    await rm(scratchDirectory, { recursive: true, force: true });
  }
}

function sendJson(response, responseObject) {
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify(responseObject));
}

function readRequestBody(request) {
  return new Promise((resolve, reject) => {
    const bodyChunks = [];
    request.on("data", (chunk) => bodyChunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(bodyChunks).toString("utf8")));
    request.on("error", reject);
  });
}

const server = http.createServer(async (request, response) => {
  const requestPath = new URL(request.url, "http://localhost").pathname;
  // DNS rebinding: a web page whose domain points at 127.0.0.1 would send its own Host.
  // Only the loopback names this server is reached by are accepted.
  const allowedHostHeaders = new Set([`localhost:${listenPort}`, `127.0.0.1:${listenPort}`, `[::1]:${listenPort}`]);
  if (!allowedHostHeaders.has(String(request.headers.host || "").toLowerCase())) {
    response.writeHead(403).end("Forbidden");
    return;
  }
  const startTime = Date.now();
  // Read-only routes for the notch panel.
  if (request.method === "GET") {
    try {
      let routeResult;
      if (requestPath === "/agent/status") routeResult = readAgentStatusForPanel();
      else if (requestPath === "/history") routeResult = { exchanges: (await readRememberedExchanges()).slice(-30).reverse() };
      else if (requestPath === "/connectors") routeResult = await listConnectors();
      else { response.writeHead(404).end("Not found"); return; }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(routeResult));
    } catch (error) {
      response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: error.message }));
    }
    return;
  }
  if (request.method !== "POST") {
    response.writeHead(405).end("Method not allowed");
    return;
  }
  // Browsers send a cross-site POST without a preflight when it is text/plain, so a web
  // page could otherwise start agent tasks or connect services. Only the app calls this.
  if (request.headers.origin) {
    response.writeHead(403).end("Forbidden");
    return;
  }
  try {
    const requestBody = JSON.parse((await readRequestBody(request)) || "{}");
    if (requestPath === "/chat") await handleChat(requestBody, response);
    else if (requestPath === "/tts") await handleTextToSpeech(requestBody, response);
    else if (requestPath === "/agent/stop") { stopAgentTask(); sendJson(response, { status: "stopping" }); }
    else if (requestPath === "/connectors/connect") sendJson(response, await connectConnector(String(requestBody.id || "")));
    else if (requestPath === "/connectors/disconnect") sendJson(response, await disconnectConnector(String(requestBody.id || "")));
    else if (requestPath === "/transcribe-token") {
      // Speech-to-text now runs on-device (Apple Speech), so there is no AssemblyAI token.
      response.writeHead(501, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "AssemblyAI disabled; app uses Apple Speech" }));
    } else response.writeHead(404).end("Not found");
    console.log(`[${requestPath}] ${response.statusCode} in ${Date.now() - startTime}ms`);
  } catch (error) {
    console.error(`[${requestPath}] error:`, error.message);
    if (!response.headersSent) {
      response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: error.message }));
    } else response.end();
  }
});

// Localhost only: this server receives full-screen screenshots and runs local CLIs.
// The app calls localhost, which macOS tries over IPv6 (::1) first, so
// listen on the IPv6 loopback too. Still loopback only on both.
const ipv6LoopbackServer = http.createServer((request, response) => server.emit("request", request, response));
ipv6LoopbackServer.on("error", (error) => console.error(`IPv6 loopback listen failed (IPv4 still works): ${error.message}`));
ipv6LoopbackServer.listen(listenPort, "::1");

server.listen(listenPort, "127.0.0.1", () => {
  console.log(`Mybro local proxy on http://127.0.0.1:${listenPort} — backend=${backendName} model=${backendModel} tts=${textToSpeechEngineName}`);

  configureAgentRunner({ speakText: speakAgentResultAloud, rememberExchange });
  if (isClickyAgentExecutionEnabled()) {
    writeAgentWorkspaceConfig().catch((error) => console.error(`[agent] could not write workspace config: ${error.message}`));
  }
  // Load the Ollama model up front: the first request after a cold load was seen to
  // crash the runner mid-stream, which leaves Clicky saying half a word.
  if (backendName === "ollama") {
    fetch(`${ollamaBaseURL}/api/generate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: backendModel, keep_alive: "30m" }),
    })
      .then((warmupResponse) => console.log(`Ollama model ${backendModel} preloaded (${warmupResponse.status})`))
      .catch((error) => console.error(`Ollama preload failed — is Ollama running? ${error.message}`));
  }
});
