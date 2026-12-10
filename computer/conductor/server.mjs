// You Get a Computer! — the conductor. Phones ask for a computer, the TV watches them being born.
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import QRCode from "qrcode";
import { birth } from "./spawn.mjs";
import { PURPOSES, nickname, templatePage, llmPage } from "./content.mjs";

const DIR = path.dirname(fileURLToPath(import.meta.url));
loadEnv(path.join(DIR, ".env"));
const env = process.env;
const PORT = Number(env.PORT || 8000);
const PREFIX = env.PREFIX || "ygac";
const TEMPLATE = env.TEMPLATE_VM || `${PREFIX}-tpl`;
const CHILD_PORT = Number(env.CHILD_PORT || 8000);
const MAX = Number(env.MAX_COMPUTERS || 12);
const CONCURRENCY = Number(env.CONCURRENCY || 3);
const FAKE = env.FAKE_EXE === "1";
const SECRET = env.APP_SECRET || "dev-secret";
const readToken = (f) => (f && fs.existsSync(f) ? fs.readFileSync(f, "utf8").split(/\s+/).filter(Boolean).sort((a, b) => b.length - a.length)[0] || "" : "");
const TOKEN = env.EXE_TOKEN || readToken(env.EXE_TOKEN_FILE);
const STATE_FILE = path.join(DIR, "state.json");
const STAGES = ["queued", "copying", "public", "booting", "live"];

function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}

// ---------- state ----------
let S = { people: [], startedAt: Date.now() };
try { S = JSON.parse(fs.readFileSync(STATE_FILE, "utf8")); } catch {}
const save = () => fs.writeFile(STATE_FILE, JSON.stringify(S), () => {});
const pages = new Map(); // vm -> {title, html, final, ai}
for (const p of S.people) pages.set(p.vm, p.page || templatePage(p));

const publicUrl = (req) => env.PUBLIC_URL || `${req.headers["x-forwarded-proto"] || (/^(localhost|127\.)/.test(req.headers.host || "") ? "http" : "https")}://${req.headers.host}`;
const childUrl = (vm, base) => (FAKE ? `${base}/s/${vm}` : `https://${vm}.exe.xyz`);

function view() {
  const live = S.people.filter((p) => p.status === "live");
  const times = live.filter((p) => p.liveAt && p.wantAt).map((p) => (p.liveAt - p.wantAt) / 1000);
  const avg = times.length ? times.reduce((a, b) => a + b, 0) / times.length : null;
  const fastest = times.length ? Math.min(...times) : null;
  return {
    people: S.people.map(({ cid, page, ...p }) => ({ ...p, title: pages.get(p.vm)?.title || null, ai: !!pages.get(p.vm)?.ai })),
    born: live.length,
    working: S.people.filter((p) => ["copying", "public", "booting"].includes(p.status)).length,
    waiting: S.people.filter((p) => p.status === "queued").length,
    avg, fastest, max: MAX, mode: triggerReady ? "trigger" : FAKE ? "fake" : "local",
    hunters: clients.size,
    vitals: vitals(),
  };
}

// ---------- vitals ----------
let lastCpu = os.cpus().map((c) => c.times);
let cpuPct = 0;
setInterval(() => {
  const now = os.cpus().map((c) => c.times);
  let idle = 0, total = 0;
  now.forEach((t, i) => {
    const p = lastCpu[i] || t;
    const d = (k) => t[k] - p[k];
    const tot = d("user") + d("nice") + d("sys") + d("idle") + d("irq");
    idle += d("idle"); total += tot;
  });
  lastCpu = now;
  cpuPct = total ? Math.round(100 * (1 - idle / total)) : 0;
}, 1000);
const vitals = () => ({ host: os.hostname(), cpu: cpuPct, load: Math.round(os.loadavg()[0] * 100) / 100, mem: Math.round(100 * (1 - os.freemem() / os.totalmem())), uptime: Math.round(os.uptime()), cpus: os.cpus().length });

// ---------- SSE ----------
const clients = new Set();
function broadcast() {
  const data = `event: state\ndata: ${JSON.stringify(view())}\n\n`;
  for (const res of clients) {
    try { res.write(data); } catch { clients.delete(res); }
  }
}
setInterval(broadcast, 1000);
setInterval(() => { for (const res of clients) { try { res.write(": ping\n\n"); } catch { clients.delete(res); } } }, 15000);

// ---------- births ----------
let triggerReady = false;
let triggerTasks = null;
if (env.TRIGGER_SECRET_KEY && !FAKE) {
  import("@trigger.dev/sdk").then((m) => { triggerTasks = m.tasks; triggerReady = true; console.log("Trigger.dev mode on"); })
    .catch((e) => console.log("Trigger.dev SDK unavailable, running births in-process:", e.message));
}

function setStatus(p, status, detail) {
  p.status = status;
  if (detail) p.detail = detail;
  p.steps = p.steps || {};
  p.steps[status] = Date.now();
  if (status === "live") p.liveAt = Date.now();
  save(); broadcast();
}

const queue = [];
let running = 0;
function pump(base) {
  while (running < CONCURRENCY && queue.length) {
    const p = queue.shift();
    running++;
    runBirth(p, base).finally(() => { running--; pump(base); });
  }
}

async function runBirth(p, base) {
  if (triggerReady) {
    try {
      const handle = await triggerTasks.trigger("spawn-computer", {
        id: p.id, vm: p.vm, template: TEMPLATE, port: CHILD_PORT,
        conductorUrl: base,
      }, { idempotencyKey: `birth-${p.vm}` });
      p.runId = handle.id; save();
      return; // the task reports progress to POST /status
    } catch (e) {
      console.log("Trigger.dev trigger failed, running in-process:", e.message);
    }
  }
  try {
    await birth({ vm: p.vm, template: TEMPLATE, port: CHILD_PORT, token: TOKEN, fake: FAKE }, async (status, detail) => setStatus(p, status, detail));
    if (FAKE) { p.url = childUrl(p.vm, base); save(); }
  } catch (e) {
    console.log("birth failed", p.vm, e.message);
    setStatus(p, "failed", e.message.slice(0, 160));
  }
}

async function want(cid, purpose, base, nickOverride) {
  let p = cid && S.people.find((x) => x.cid === cid);
  if (p) return p;
  const nick = nickOverride || nickname();
  p = {
    id: crypto.randomUUID().slice(0, 8), cid, nick, purpose,
    vm: `${PREFIX}-${nick}`.slice(0, 40), wantAt: Date.now(), status: "queued",
  };
  p.url = childUrl(p.vm, base);
  S.people.unshift(p);
  pages.set(p.vm, templatePage(p));
  const n = S.people.filter((x) => x.status !== "waitlist" && x.status !== "failed").length;
  if (n > MAX) { p.status = "waitlist"; p.url = `${base}/s/${p.vm}`; save(); broadcast(); return p; }
  setStatus(p, "queued");
  llmPage(p).then((pg) => { if (pg) { pages.set(p.vm, pg); p.page = pg; save(); broadcast(); } });
  queue.push(p); pump(base);
  return p;
}

// ---------- http ----------
const send = (res, code, body, type = "application/json", extra = {}) => {
  res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store", ...extra });
  res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
};
const readBody = (req) => new Promise((resolve) => {
  let b = ""; req.on("data", (c) => { b += c; if (b.length > 1e5) req.destroy(); });
  req.on("end", () => { try { resolve(JSON.parse(b || "{}")); } catch { resolve({}); } });
});
const cookie = (req, name) => (req.headers.cookie || "").split(";").map((s) => s.trim().split("=")).find(([k]) => k === name)?.[1];
const file = (name) => fs.readFileSync(path.join(DIR, "public", name));
const CORS = { "Access-Control-Allow-Origin": "*" };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const base = publicUrl(req);
  const authed = req.headers["x-app-secret"] === SECRET;
  try {
    if ((req.method === "GET" || req.method === "HEAD") && url.pathname === "/") {
      let cid = cookie(req, "cid");
      const extra = {};
      if (!cid) { cid = crypto.randomUUID(); extra["Set-Cookie"] = `cid=${cid}; Path=/; Max-Age=86400; SameSite=Lax${base.startsWith("https://") ? "; Secure" : ""}`; }
      return send(res, 200, file("index.html"), "text/html; charset=utf-8", extra);
    }
    if (req.method === "GET" && url.pathname === "/wall") return send(res, 200, file("wall.html"), "text/html; charset=utf-8");
    if (req.method === "GET" && url.pathname === "/purposes") return send(res, 200, PURPOSES);
    if (req.method === "GET" && url.pathname === "/state") return send(res, 200, view());
    if (req.method === "GET" && url.pathname === "/vitals") return send(res, 200, { ...vitals(), role: "conductor" }, "application/json", CORS);
    if (req.method === "GET" && url.pathname === "/me") {
      const p = S.people.find((x) => x.cid === cookie(req, "cid"));
      return send(res, 200, p ? { ...p, cid: undefined, page: undefined, title: pages.get(p.vm)?.title } : null);
    }
    if (req.method === "GET" && url.pathname === "/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive", "X-Accel-Buffering": "no" });
      res.write(`event: state\ndata: ${JSON.stringify(view())}\n\n`);
      clients.add(res);
      req.on("close", () => clients.delete(res));
      res.on("error", () => clients.delete(res));
      return;
    }
    if (req.method === "GET" && url.pathname === "/qr.svg") {
      const svg = await QRCode.toString(url.searchParams.get("u") || base, { type: "svg", margin: 1, color: { dark: "#1b1020", light: "#ffffff" } });
      return send(res, 200, svg, "image/svg+xml");
    }
    if (req.method === "GET" && url.pathname.startsWith("/site/")) {
      const vm = decodeURIComponent(url.pathname.slice(6));
      const p = S.people.find((x) => x.vm === vm);
      if (!p) return send(res, 404, { error: "unknown computer" }, "application/json", CORS);
      const pg = pages.get(vm) || templatePage(p);
      return send(res, 200, { ...pg, nick: p.nick, purpose: p.purpose, wantAt: p.wantAt, liveAt: p.liveAt, conductor: base }, "application/json", CORS);
    }
    if (req.method === "GET" && url.pathname.startsWith("/s/")) {
      const html = fs.readFileSync(path.join(DIR, "..", "template", "child.html"), "utf8").replace("__CONDUCTOR__", "");
      return send(res, 200, html, "text/html; charset=utf-8");
    }
    if (req.method === "POST" && url.pathname === "/want") {
      const body = await readBody(req);
      const cid = cookie(req, "cid");
      if (!cid) return send(res, 400, { error: "Reload the page first" });
      if (!PURPOSES.some((x) => x.key === body.purpose)) return send(res, 400, { error: "Pick one of the options" });
      const p = await want(cid, body.purpose, base);
      return send(res, 200, { ...p, cid: undefined, page: undefined });
    }
    if (req.method === "POST" && url.pathname === "/status") {
      if (!authed) return send(res, 401, { error: "no" });
      const b = await readBody(req);
      const p = S.people.find((x) => x.id === b.id || x.vm === b.vm);
      if (!p) return send(res, 404, { error: "unknown" });
      if (STAGES.includes(b.status) || b.status === "failed") setStatus(p, b.status, b.detail);
      return send(res, 200, { ok: true });
    }
    if (req.method === "POST" && url.pathname === "/admin/spawn") {
      if (!authed) return send(res, 401, { error: "no" });
      const b = await readBody(req);
      const p = await want(`admin-${crypto.randomUUID()}`, b.purpose || "cocoa", base, b.nick);
      return send(res, 200, p);
    }
    if (req.method === "POST" && url.pathname === "/admin/retry") {
      if (!authed) return send(res, 401, { error: "no" });
      const b = await readBody(req);
      const p = S.people.find((x) => x.vm === b.vm);
      if (!p) return send(res, 404, { error: "unknown" });
      setStatus(p, "queued"); queue.push(p); pump(base);
      return send(res, 200, { ok: true });
    }
    if (req.method === "POST" && url.pathname === "/admin/reset") {
      if (!authed) return send(res, 401, { error: "no" });
      S.people = []; pages.clear(); save(); broadcast();
      return send(res, 200, { ok: true });
    }
    return send(res, 404, { error: "not found" });
  } catch (e) {
    console.error(e);
    return send(res, 500, { error: "server error" });
  }
});

process.on("uncaughtException", (e) => console.error("uncaught", e));
process.on("unhandledRejection", (e) => console.error("unhandled", e));
server.listen(PORT, () => console.log(`conductor on :${PORT} template=${TEMPLATE} max=${MAX} conc=${CONCURRENCY} fake=${FAKE} token=${TOKEN ? "yes" : "no"}`));
