// The birth pipeline for one computer: copy the template VM, make it public, wait for it to boot.
// Used in-process by the conductor, and mirrored by the Trigger.dev task in ../trigger.

const EXEC_URL = "https://exe.dev/exec";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function exe(cmd, token) {
  const res = await fetch(EXEC_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "text/plain" },
    body: cmd,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if (!res.ok || (json && (json.error || json.Error))) {
    const msg = (json && (json.error || json.Error)) || text.slice(0, 300);
    const err = new Error(`exe.dev "${cmd.split(" ")[0]}" failed (${res.status}): ${msg}`);
    err.body = text;
    throw err;
  }
  return json ?? text;
}

// report(status, detail) is called at every step so the TV can show progress.
export async function birth({ vm, template, port, token, fake = false }, report) {
  const url = `https://${vm}.exe.xyz`;
  if (fake) {
    await report("copying", `cp ${template} ${vm}`); await sleep(1500 + Math.random() * 1500);
    await report("public", `share set-public ${vm}`); await sleep(800);
    await report("booting", "waiting for first heartbeat"); await sleep(1500 + Math.random() * 2500);
    await report("live", url);
    return url;
  }
  await report("copying", `cp ${template} ${vm}`);
  try {
    await exe(`cp ${template} ${vm}`, token);
  } catch (e) {
    if (!/exist/i.test(e.message)) throw e; // a retry after a successful copy is fine
  }
  await report("public", `share set-public ${vm}`);
  await exe(`share port ${vm} ${port}`, token);
  await exe(`share set-public ${vm}`, token);
  await report("booting", "waiting for first heartbeat");
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${url}/vitals`, { signal: AbortSignal.timeout(4000) });
      if (r.ok) { await report("live", url); return url; }
    } catch {}
    await sleep(2000);
  }
  throw new Error(`${vm} did not answer within 180 s`);
}
