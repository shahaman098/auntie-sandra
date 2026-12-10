// Presets (no free text from phones), nicknames, and each new computer's homepage.

export const PURPOSES = [
  { key: "cat", emoji: "🐈", label: "a fan page for my cat" },
  { key: "snack", emoji: "🥟", label: "a shrine to my favourite snack" },
  { key: "villain", emoji: "🦹", label: "my villain origin story" },
  { key: "startup", emoji: "🚀", label: "a startup that will definitely fail" },
  { key: "museum", emoji: "🏛️", label: "a museum of my worst code" },
  { key: "cocoa", emoji: "☕", label: "a tribute to tonight's hot chocolate" },
  { key: "laptop", emoji: "💘", label: "a dating profile for my laptop" },
  { key: "weather", emoji: "🌨️", label: "a weather station for my mood" },
];

const ADJ = ["cozy", "frosty", "snowy", "toasty", "sleepy", "sparkly", "fuzzy", "jolly", "crispy", "misty", "woolly", "zesty"];
const NOUN = ["fox", "otter", "penguin", "yeti", "robin", "moose", "badger", "owl", "seal", "elk", "hare", "puffin"];
const pick = (a) => a[Math.floor(Math.random() * a.length)];
export const nickname = () => `${pick(ADJ)}-${pick(NOUN)}-${Math.floor(Math.random() * 90 + 10)}`;

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const LINES = {
  cat: ["Rules the house. Pays no rent.", "Favourite hobby: sitting on the exact key you need.", "Has never once said thank you, and is right not to."],
  snack: ["Crispy outside. Emotional support inside.", "Ranked #1 by a panel of one (me).", "Do not ask me to share. I have a computer now."],
  villain: ["It started with a merge conflict.", "Then someone said 'it works on my machine'.", "Now I have my own machine. Tremble."],
  startup: ["Uber for houseplants, but the plants drive.", "Pre-revenue, pre-product, post-vibes.", "Raising a pre-seed round of one hot chocolate."],
  museum: ["Exhibit A: a 400-line function called doStuff().", "Exhibit B: // TODO: fix before demo (2019).", "Exhibit C: tonight's code. Admission free, refunds unavailable."],
  cocoa: ["Warm. Sweet. Never threw a 500 error.", "Better uptime than most of my side projects.", "This computer exists to honour it."],
  laptop: ["Loves long walks to the charger.", "Looking for someone who won't close all 214 tabs.", "Dealbreaker: Bluetooth that won't connect."],
  weather: ["Today: 80% chance of vibes.", "Light drizzle of imposter syndrome, clearing by demo time.", "Outlook: cozy, with scattered empanadas."],
};

export function templatePage(person) {
  const p = PURPOSES.find((x) => x.key === person.purpose) || PURPOSES[0];
  const lines = LINES[p.key] || LINES.cat;
  return {
    title: `${p.emoji} ${person.nick}'s ${p.label.replace(/^(an?|my) /, "")}`,
    html: `<h1>${p.emoji} ${esc(person.nick)}'s ${esc(p.label.replace(/^(an?|my) /, ""))}</h1>` +
      lines.map((l) => `<p>${esc(l)}</p>`).join("") +
      `<p class="small">Written while your computer was being born.</p>`,
    final: false,
  };
}

// Keep LLM output to plain formatting: no scripts, styles, frames, handlers or links out.
function sanitize(html) {
  return String(html)
    .replace(/```html|```/g, "")
    .replace(/<\s*(script|style|iframe|object|embed|link|meta|form|input|img|svg)[\s\S]*?(<\/\s*\1\s*>|\/?>)/gi, "")
    .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/(href|src)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .slice(0, 6000);
}

let modelCache = null;
async function pickModel(base) {
  if (process.env.LLM_MODEL) return process.env.LLM_MODEL;
  if (modelCache) return modelCache;
  const r = await fetch(`${base}/v1/models`, { signal: AbortSignal.timeout(4000) });
  const j = await r.json();
  const ids = (j.data || []).map((m) => m.id);
  modelCache = ids.find((i) => /haiku|mini|flash|sonnet/i.test(i)) || ids[0];
  return modelCache;
}

// Ask exe.dev's LLM gateway (only reachable from an exe.dev VM) for a funnier page. Falls back silently.
export async function llmPage(person) {
  const base = process.env.LLM_BASE || "https://llm.int.exe.xyz";
  if (process.env.NO_LLM === "1") return null;
  const p = PURPOSES.find((x) => x.key === person.purpose) || PURPOSES[0];
  try {
    const model = await pickModel(base);
    if (!model) return null;
    const r = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer exe" },
      signal: AbortSignal.timeout(Number(process.env.LLM_TIMEOUT_MS || 20000)),
      body: JSON.stringify({
        model,
        max_tokens: 500,
        messages: [
          { role: "system", content: "You write tiny, very funny, family-friendly homepages. Output only an HTML fragment using h1, h2, p, ul, li, strong, em. No scripts, styles, images or links. Under 150 words. British spelling." },
          { role: "user", content: `Homepage for a brand-new computer owned by "${person.nick}" at a cozy winter hack night in London. Its purpose: ${p.label} ${p.emoji}. Make the h1 the page title.` },
        ],
      }),
    });
    if (!r.ok) return null;
    const j = await r.json();
    const text = j.choices?.[0]?.message?.content || "";
    const html = sanitize(text);
    if (!/<h1/i.test(html)) return null;
    const title = (html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1] || "").replace(/<[^>]+>/g, "").slice(0, 80);
    return { title: title || templatePage(person).title, html, final: true, ai: true };
  } catch {
    return null;
  }
}
