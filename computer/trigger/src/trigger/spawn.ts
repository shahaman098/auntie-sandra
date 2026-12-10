// One computer's birth, as a durable Trigger.dev run: copy the template VM on exe.dev,
// make it public, wait for its first heartbeat, and report each step to the conductor's TV.
import { task, queue, logger, metadata } from "@trigger.dev/sdk";
import fs from "node:fs";

// The room shares one exe.dev pool, so births queue up instead of stampeding it.
export const births = queue({ name: "births", concurrencyLimit: Number(process.env.BIRTH_CONCURRENCY || 4) });

type Payload = { id: string; vm: string; template: string; port: number; conductorUrl: string };

const token = () =>
  process.env.EXE_TOKEN ||
  (process.env.EXE_TOKEN_FILE && fs.existsSync(process.env.EXE_TOKEN_FILE)
    ? fs.readFileSync(process.env.EXE_TOKEN_FILE, "utf8").split(/\s+/).filter(Boolean).sort((a, b) => b.length - a.length)[0] || ""
    : "");

async function exe(cmd: string) {
  const res = await fetch("https://exe.dev/exec", {
    method: "POST",
    headers: { Authorization: `Bearer ${token()}`, "Content-Type": "text/plain" },
    body: cmd,
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch {}
  const err = json && (json.error || json.Error);
  if (!res.ok || err) throw new Error(`exe.dev "${cmd}" failed (${res.status}): ${err || text.slice(0, 300)}`);
  return json ?? text;
}

export const spawnComputer = task({
  id: "spawn-computer",
  queue: births,
  run: async (p: Payload) => {
    const url = `https://${p.vm}.exe.xyz`;
    const report = async (status: string, detail?: string) => {
      logger.info(`${p.vm}: ${status}`, { detail });
      metadata.set("status", status);
      await fetch(`${p.conductorUrl}/status`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-app-secret": process.env.APP_SECRET || "dev-secret" },
        body: JSON.stringify({ id: p.id, vm: p.vm, status, detail }),
      }).catch((e) => logger.warn("conductor unreachable", { e: String(e) }));
    };

    await report("copying", `cp ${p.template} ${p.vm}`);
    try {
      await exe(`cp ${p.template} ${p.vm}`);
    } catch (e: any) {
      if (!/exist/i.test(e.message)) throw e; // a retry after a successful copy carries on
    }

    await report("public", `share set-public ${p.vm}`);
    await exe(`share port ${p.vm} ${p.port}`);
    await exe(`share set-public ${p.vm}`);

    await report("booting", "waiting for first heartbeat");
    const deadline = Date.now() + 180_000;
    while (Date.now() < deadline) {
      try {
        const r = await fetch(`${url}/vitals`, { signal: AbortSignal.timeout(4000) });
        if (r.ok) {
          await report("live", url);
          return { url, vitals: await r.json() };
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 2000));
    }
    throw new Error(`${p.vm} did not answer within 180 s`);
  },
  onFailure: async ({ payload }) => {
    await fetch(`${(payload as Payload).conductorUrl}/status`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-app-secret": process.env.APP_SECRET || "dev-secret" },
      body: JSON.stringify({ id: (payload as Payload).id, status: "failed", detail: "gave up after 3 tries" }),
    }).catch(() => {});
  },
});
