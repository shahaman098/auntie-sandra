// Runs on every born computer. No dependencies: serves its homepage and its own real vital signs.
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8000);
const CONDUCTOR = process.env.CONDUCTOR_URL || "";
const bornAt = Date.now() - Math.round(os.uptime() * 1000); // this machine's boot = its birth

let last = os.cpus().map((c) => c.times), cpu = 0;
setInterval(() => {
  const now = os.cpus().map((c) => c.times);
  let idle = 0, total = 0;
  now.forEach((t, i) => { const p = last[i] || t; for (const k of Object.keys(t)) { total += t[k] - p[k]; } idle += t.idle - p.idle; });
  last = now; cpu = total ? Math.round(100 * (1 - idle / total)) : 0;
}, 1000);

http.createServer((req, res) => {
  if (req.url.startsWith("/vitals")) {
    res.writeHead(200, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" });
    return res.end(JSON.stringify({ host: os.hostname(), bornAt, uptime: Math.round(os.uptime()), cpu, cpus: os.cpus().length, mem: Math.round(100 * (1 - os.freemem() / os.totalmem())), load: Math.round(os.loadavg()[0] * 100) / 100 }));
  }
  const html = fs.readFileSync(path.join(DIR, "child.html"), "utf8").replace("__CONDUCTOR__", CONDUCTOR);
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(html);
}).listen(PORT, () => console.log(`child on :${PORT}`));
