// How much CAD AI is used: visits, parts made (signed in or not), failed attempts, copies and
// "Add to this Part Studio" clicks, on the website and in the Onshape panel.
//
// Stored in Supabase (usage_events, see supabase/migrations/20261231120000_usage_events.sql).
// No prompt, IP address or account is stored: a visitor is a one-way hash that changes every day.
// Until that table exists, counts are kept in memory since the server started, and the parts
// made are also counted from the generations table when it can be read.
import { createHash } from "node:crypto";

const KINDS = new Set(["visit", "generate", "generate_failed", "copy", "add_to_onshape"]);
const PAGES = new Set(["site", "onshape"]);
const SALT = process.env.STATS_SALT || process.env.STATS_KEY || process.env.SUPABASE_URL || "cad-ai";

const memory = []; // { day, page, kind, signed_in, visitor } since the server started
let tableMissing = false;
let warned = false;

const today = () => new Date().toISOString().slice(0, 10);

function visitorOf(req) {
  const ip = String(req.ip || "");
  const agent = String(req.get?.("user-agent") || "");
  return createHash("sha256").update(`${SALT}|${today()}|${ip}|${agent}`).digest("hex").slice(0, 16);
}

/** Records one event. Never throws: usage counting must not break the site. */
export async function recordUsage(supabase, req, { kind, page, signedIn }) {
  if (!KINDS.has(kind)) return;
  const row = { kind, page: PAGES.has(page) ? page : "site", signed_in: Boolean(signedIn), visitor: visitorOf(req) };
  memory.push({ ...row, day: today() });
  if (memory.length > 50000) memory.splice(0, memory.length - 50000);
  // Only the hosted site saves counts (Render sets RENDER); test runs on a computer would
  // otherwise show up as users. USAGE_SAVE=true saves them anyway.
  if (!supabase || tableMissing || !(process.env.RENDER || process.env.USAGE_SAVE === "true")) return;
  try {
    const { error } = await supabase.from("usage_events").insert([row]);
    if (error) {
      if (/usage_events|relation|does not exist|schema cache/i.test(error.message || "")) tableMissing = true;
      if (!warned) { warned = true; console.warn(`[usage] Not saved to Supabase (${error.message}). Run supabase/migrations/20261231120000_usage_events.sql once.`); }
    }
  } catch (err) {
    if (!warned) { warned = true; console.warn(`[usage] Not saved: ${err.message}`); }
  }
}

// Rows of { day, page, kind, signed_in, events, visitors } from whatever source is available.
async function summaryRows(supabase, days) {
  if (supabase) {
    try {
      const { data, error } = await supabase.rpc("usage_summary", { days });
      if (!error && Array.isArray(data)) {
        const { data: visitorDays } = await supabase.rpc("usage_visitor_days", { days });
        return { source: "supabase", rows: data, visitorDays: Number(visitorDays) || 0 };
      }
    } catch { /* fall back */ }
  }
  const since = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
  const groups = new Map();
  for (const e of memory) {
    if (e.day < since) continue;
    const key = [e.day, e.page, e.kind, e.signed_in].join("|");
    const g = groups.get(key) || { day: e.day, page: e.page, kind: e.kind, signed_in: e.signed_in, events: 0, set: new Set() };
    g.events += 1;
    g.set.add(e.visitor);
    groups.set(key, g);
  }
  const rows = [...groups.values()].map(({ set, ...g }) => ({ ...g, visitors: set.size }));
  const visitorDays = new Set(memory.filter(e => e.day >= since).map(e => `${e.day}|${e.visitor}`)).size;
  return { source: "memory", rows, visitorDays };
}

// Parts made by day from the generations table (every part made is saved there, user_id empty
// when not signed in). Works before usage_events exists, when the key is allowed to read it.
async function generationsByDay(supabase, days) {
  if (!supabase) return null;
  try {
    const since = new Date(Date.now() - days * 86400000).toISOString();
    const { data, error } = await supabase.from("generations").select("created_at,user_id").gte("created_at", since).limit(20000);
    if (error || !Array.isArray(data)) return null;
    const byDay = new Map();
    for (const g of data) {
      const day = String(g.created_at).slice(0, 10);
      const d = byDay.get(day) || { day, signedIn: 0, notSignedIn: 0 };
      if (g.user_id) d.signedIn += 1; else d.notSignedIn += 1;
      byDay.set(day, d);
    }
    return [...byDay.values()].sort((a, b) => (a.day < b.day ? 1 : -1));
  } catch { return null; }
}

/** Totals and a day-by-day table for the stats page. */
export async function usageStats(supabase, days = 30) {
  const { source, rows, visitorDays } = await summaryRows(supabase, days);
  const sum = (filter, field = "events") => rows.filter(filter).reduce((n, r) => n + Number(r[field] || 0), 0);
  const dayMap = new Map();
  for (const r of rows) {
    const d = dayMap.get(r.day) || { day: r.day, visitors: 0, visits: 0, partsSignedIn: 0, partsNotSignedIn: 0, failed: 0, fromPanel: 0, copies: 0, addedToOnshape: 0 };
    const n = Number(r.events || 0);
    if (r.kind === "visit") { d.visits += n; d.visitors += Number(r.visitors || 0); }
    if (r.kind === "generate") { if (r.signed_in) d.partsSignedIn += n; else d.partsNotSignedIn += n; if (r.page === "onshape") d.fromPanel += n; }
    if (r.kind === "generate_failed") d.failed += n;
    if (r.kind === "copy") d.copies += n;
    if (r.kind === "add_to_onshape") d.addedToOnshape += n;
    dayMap.set(r.day, d);
  }
  return {
    days,
    source,
    note: source === "memory"
      ? "Counting since the server last started, because the usage_events table is not in Supabase yet. Run supabase/migrations/20261231120000_usage_events.sql once in Supabase's SQL editor to keep counts across restarts."
      : "From Supabase.",
    totals: {
      visitorDays,
      visits: sum(r => r.kind === "visit"),
      partsMade: sum(r => r.kind === "generate"),
      partsSignedIn: sum(r => r.kind === "generate" && r.signed_in),
      partsNotSignedIn: sum(r => r.kind === "generate" && !r.signed_in),
      partsFromOnshapePanel: sum(r => r.kind === "generate" && r.page === "onshape"),
      failedAttempts: sum(r => r.kind === "generate_failed"),
      copies: sum(r => r.kind === "copy"),
      addedToOnshape: sum(r => r.kind === "add_to_onshape"),
    },
    byDay: [...dayMap.values()].sort((a, b) => (a.day < b.day ? 1 : -1)),
    savedPartsByDay: await generationsByDay(supabase, days),
  };
}

const esc = value => String(value).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

/** A plain page for people: totals on top, one row per day. */
export function usageStatsHtml(stats) {
  const t = stats.totals;
  const card = (label, value) => `<div class="card"><div class="n">${esc(value)}</div><div class="l">${esc(label)}</div></div>`;
  const rows = stats.byDay.map(d => `<tr><td>${esc(d.day)}</td><td>${d.visitors}</td><td>${d.visits}</td><td>${d.partsSignedIn}</td><td>${d.partsNotSignedIn}</td><td>${d.fromPanel}</td><td>${d.failed}</td><td>${d.copies}</td><td>${d.addedToOnshape}</td></tr>`).join("");
  const saved = (stats.savedPartsByDay || []).map(d => `<tr><td>${esc(d.day)}</td><td>${d.signedIn}</td><td>${d.notSignedIn}</td></tr>`).join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>CAD AI usage</title>
<style>body{font:14px/1.5 system-ui,sans-serif;color:#1d2733;margin:24px;max-width:1000px}h1{font-size:20px;margin:0 0 4px}.sub{color:#5d6b7a;margin:0 0 16px}
.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:10px;margin-bottom:20px}.card{border:1px solid #dde3ea;border-radius:10px;padding:12px}
.n{font-size:24px;font-weight:700;color:#1f6feb}.l{color:#5d6b7a;font-size:12px}table{border-collapse:collapse;width:100%;margin-bottom:24px}th,td{border-bottom:1px solid #dde3ea;padding:6px 8px;text-align:right}
th:first-child,td:first-child{text-align:left}th{font-size:12px;color:#5d6b7a}h2{font-size:15px}</style></head><body>
<h1>CAD AI usage, last ${stats.days} days</h1><p class="sub">${esc(stats.note)} Visitors are counted per day from a one-way hash; no prompts, IP addresses or accounts are stored here.</p>
<div class="cards">${card("visitors (per day, added up)", t.visitorDays)}${card("page visits", t.visits)}${card("parts made", t.partsMade)}${card("by signed-in users", t.partsSignedIn)}${card("by people not signed in", t.partsNotSignedIn)}${card("made in the Onshape panel", t.partsFromOnshapePanel)}${card("failed attempts", t.failedAttempts)}${card("code copied", t.copies)}${card("added to Onshape", t.addedToOnshape)}</div>
<h2>By day</h2><table><tr><th>Day (UTC)</th><th>Visitors</th><th>Visits</th><th>Parts, signed in</th><th>Parts, not signed in</th><th>From panel</th><th>Failed</th><th>Copied</th><th>Added to Onshape</th></tr>${rows || '<tr><td colspan="9">Nothing yet.</td></tr>'}</table>
${stats.savedPartsByDay ? `<h2>Parts saved in the generations table (before this counter existed too)</h2><table><tr><th>Day (UTC)</th><th>Signed in</th><th>Not signed in</th></tr>${saved || '<tr><td colspan="3">None.</td></tr>'}</table>` : ""}
</body></html>`;
}
