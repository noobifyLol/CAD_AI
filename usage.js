// How much CAD AI is used, counted so the numbers can be believed: unique people (a reload or a
// visit the next day is the same person), people who actually made a part, returning people and
// signed-in accounts, on the website and in the Onshape panel.
//
// Left out: the site owner (a browser that opened /stats with the key, and every network that
// browser used in the period), bots and scripts, and calls that did not come from the site or
// the panel. Test runs on a computer are never saved (only the hosted site saves).
//
// Stored in Supabase (usage_events; supabase/migrations/20261231120000_usage_events.sql and
// 20270101120000_usage_people.sql). No prompt, IP address or account id is stored: person,
// network and account are one-way hashes made with a server secret (STATS_SALT, else STATS_KEY).
// Until the table exists, counts are kept in memory since the server started.
import { createHash, createHmac } from "node:crypto";

const KINDS = new Set(["visit", "generate", "generate_failed", "copy", "add_to_onshape"]);
const PAGES = new Set(["site", "onshape"]);
const BOT_AGENT = /bot\b|bot\/|crawl|spider|slurp|headless|phantom|puppeteer|playwright|selenium|lighthouse|curl|wget|python|node-fetch|undici|axios|go-http|java\/|okhttp|postman|insomnia|httpclient|uptime|monitor|pingdom|render/i;

const memory = []; // rows as saved, plus day, since the server started
const ownerNetworks = new Set(); // networks the owner's browser used since the server started
let tableMissing = false;
let newColumnsMissing = false;
let warned = false;

const today = () => new Date().toISOString().slice(0, 10);
const secret = () => process.env.STATS_SALT || process.env.STATS_KEY || "";

function hash(kind, value) {
  if (!value) return null;
  const key = secret();
  // The person id is random already, so it is hashed even without a secret; a network or an
  // account is only stored when a secret keeps the hash from being reversed.
  if (!key && kind !== "person") return null;
  return createHmac("sha256", key || "cad-ai").update(`${kind}|${value}`).digest("hex").slice(0, 20);
}

/** The IP address with its host part dropped (IPv4 /24, IPv6 /48). */
export function networkPrefix(ip) {
  const raw = String(ip || "").replace(/^::ffff:/i, "");
  if (/^\d+\.\d+\.\d+\.\d+$/.test(raw)) return raw.split(".").slice(0, 3).join(".");
  if (raw.includes(":")) return raw.toLowerCase().split(":").slice(0, 3).join(":");
  return "";
}

/** Who sent the request, as stored: person, network and account hashes, and why it is left out. */
export function describeVisitor(req, { owner = false } = {}) {
  const header = name => String(req.get?.(name) || req.headers?.[name] || "");
  const visitorId = header("x-cadai-visitor");
  const person = /^[A-Za-z0-9_-]{16,64}$/.test(visitorId) ? hash("person", visitorId) : null;
  const network = hash("network", networkPrefix(req.ip));
  const account = req.user?.id ? hash("account", String(req.user.id)) : null;
  const agent = header("user-agent");
  let excluded = null;
  if (owner || header("x-cadai-owner") === "1") excluded = "owner";
  else if (!agent || BOT_AGENT.test(agent)) excluded = "bot";
  else if (!person) excluded = "no_browser";
  else if (network && ownerNetworks.has(network)) excluded = "owner";
  if (excluded === "owner" && network) ownerNetworks.add(network);
  return { person, network, account, excluded };
}

/** Records one event. Never throws: usage counting must not break the site. */
export async function recordUsage(supabase, req, { kind, page, signedIn, owner = false }) {
  if (!KINDS.has(kind)) return;
  const who = describeVisitor(req, { owner });
  // The old per-day visitor hash stays filled so rows still work with the first migration alone.
  const visitor = createHash("sha256").update(`${secret()}|${today()}|${req.ip || ""}|${req.get?.("user-agent") || ""}`).digest("hex").slice(0, 16);
  const row = { kind, page: PAGES.has(page) ? page : "site", signed_in: Boolean(signedIn), visitor, ...who };
  memory.push({ ...row, day: today() });
  if (memory.length > 50000) memory.splice(0, memory.length - 50000);
  // Only the hosted site saves counts (Render sets RENDER); test runs on a computer would
  // otherwise show up as users. USAGE_SAVE=true saves them anyway.
  if (!supabase || tableMissing || !(process.env.RENDER || process.env.USAGE_SAVE === "true")) return;
  try {
    const { person, network, account, excluded, ...oldRow } = row;
    let { error } = await supabase.from("usage_events").insert([newColumnsMissing ? oldRow : row]);
    if (error && !newColumnsMissing && /person|network|account|excluded|column/i.test(error.message || "")) {
      newColumnsMissing = true;
      ({ error } = await supabase.from("usage_events").insert([oldRow]));
    }
    if (error) {
      if (/usage_events|relation|does not exist|schema cache/i.test(error.message || "")) tableMissing = true;
      if (!warned) { warned = true; console.warn(`[usage] Not saved to Supabase (${error.message}). Run the usage migrations in supabase/migrations once.`); }
    } else if (newColumnsMissing && !warned) {
      warned = true;
      console.warn("[usage] Saved without person counts. Run supabase/migrations/20270101120000_usage_people.sql once.");
    }
  } catch (err) {
    if (!warned) { warned = true; console.warn(`[usage] Not saved: ${err.message}`); }
  }
}

/** The same numbers as the usage_people SQL function, from rows kept in memory. */
export function peopleStatsFrom(rows, days, now = Date.now()) {
  const since = new Date(now - days * 86400000).toISOString().slice(0, 10);
  const recent = rows.filter(r => r.day >= since && (r.person || r.excluded));
  const ownerNets = new Set(recent.filter(r => r.excluded === "owner" && r.network).map(r => r.network));
  const counted = recent.filter(r => !r.excluded && r.person && !(r.network && ownerNets.has(r.network)));
  const distinct = (list, key) => new Set(list.map(key).filter(Boolean)).size;
  const parts = counted.filter(r => r.kind === "generate");
  const daysByPerson = new Map();
  for (const r of counted) daysByPerson.set(r.person, (daysByPerson.get(r.person) || new Set()).add(r.day));
  const byDay = new Map();
  for (const r of counted) {
    const d = byDay.get(r.day) || { day: r.day, people: new Set(), makers: new Set(), parts: 0, parts_from_panel: 0, failed: 0, copies: 0, added: 0 };
    d.people.add(r.person);
    if (r.kind === "generate") { d.makers.add(r.person); d.parts += 1; if (r.page === "onshape") d.parts_from_panel += 1; }
    if (r.kind === "generate_failed") d.failed += 1;
    if (r.kind === "copy") d.copies += 1;
    if (r.kind === "add_to_onshape") d.added += 1;
    byDay.set(r.day, d);
  }
  return {
    first_day: recent.map(r => r.day).sort()[0] || null,
    people: distinct(counted, r => r.person),
    networks: distinct(counted, r => r.network),
    people_made_part: distinct(parts, r => r.person),
    returning_people: [...daysByPerson.values()].filter(set => set.size >= 2).length,
    people_days: distinct(counted, r => `${r.person}|${r.day}`),
    accounts: distinct(counted, r => r.account),
    accounts_made_part: distinct(parts, r => r.account),
    parts_made: parts.length,
    parts_from_panel: parts.filter(r => r.page === "onshape").length,
    failed: counted.filter(r => r.kind === "generate_failed").length,
    copies: counted.filter(r => r.kind === "copy").length,
    added_to_onshape: counted.filter(r => r.kind === "add_to_onshape").length,
    excluded_owner: recent.filter(r => r.excluded === "owner" || (!r.excluded && r.network && ownerNets.has(r.network))).length,
    excluded_bots: recent.filter(r => r.excluded === "bot" || r.excluded === "no_browser").length,
    by_day: [...byDay.values()]
      .map(({ people, makers, ...d }) => ({ ...d, people: people.size, people_made_part: makers.size }))
      .sort((a, b) => (a.day < b.day ? 1 : -1)),
  };
}

async function peopleStats(supabase, days) {
  if (supabase) {
    try {
      const { data, error } = await supabase.rpc("usage_people", { days });
      if (!error && data && typeof data === "object") return { source: "supabase", ...data };
    } catch { /* fall back */ }
  }
  return { source: "memory", ...peopleStatsFrom(memory, days) };
}

// Parts saved in the generations table by day. It also holds my own test runs and parts made
// before the counter existed, so it is shown separately and never added to the numbers above.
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

/** Everything the stats pages show. */
export async function usageStats(supabase, days = 30, { withSavedParts = true } = {}) {
  const stats = await peopleStats(supabase, days);
  const num = value => Number(value) || 0;
  const totals = {
    people: num(stats.people),
    networks: num(stats.networks),
    peopleMadePart: num(stats.people_made_part),
    returningPeople: num(stats.returning_people),
    peopleDays: num(stats.people_days),
    accounts: num(stats.accounts),
    accountsMadePart: num(stats.accounts_made_part),
    partsMade: num(stats.parts_made),
    partsFromOnshapePanel: num(stats.parts_from_panel),
    failedAttempts: num(stats.failed),
    copies: num(stats.copies),
    addedToOnshape: num(stats.added_to_onshape),
    excludedOwner: num(stats.excluded_owner),
    excludedBots: num(stats.excluded_bots),
  };
  const byDay = (Array.isArray(stats.by_day) ? stats.by_day : []).map(d => ({
    day: String(d.day).slice(0, 10),
    people: num(d.people),
    peopleMadePart: num(d.people_made_part),
    parts: num(d.parts),
    partsFromPanel: num(d.parts_from_panel),
    failed: num(d.failed),
    copies: num(d.copies),
    addedToOnshape: num(d.added),
  }));
  return {
    days,
    source: stats.source,
    countingSince: stats.first_day ? String(stats.first_day).slice(0, 10) : null,
    note: stats.source === "memory"
      ? "Counting since the server last started, because the usage_people function is not in Supabase yet. Run supabase/migrations/20270101120000_usage_people.sql once in Supabase's SQL editor to keep counts across restarts."
      : "From Supabase.",
    totals,
    byDay,
    savedPartsByDay: withSavedParts ? await generationsByDay(supabase, days) : null,
  };
}

const esc = value => String(value).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

export const METHOD = [
  "A person is a random id kept in the browser, so reloading the page or coming back another day is still one person. Clearing the browser's data or using another browser or device makes a new one, so someone on two devices is counted twice; the count of different networks is a check on that.",
  "A part is counted only when the AI returned a part that builds. Each part takes about half a minute of AI work, and one address can ask for at most 12 in 10 minutes.",
  "Left out: my own use (any browser that has opened the private stats page, and every network that browser used in the period, so anyone else on those networks is left out too), bots and scripts (by their user agent), and calls that did not come from the site or the Onshape panel.",
  "Test runs on my computer are never saved: only the hosted site saves counts.",
  "Nothing that identifies a person is stored: the person, network and account are one-way hashes made with a secret key, and no prompt or IP address is kept.",
];

function page(title, body, extraHead = "") {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title>${extraHead}
<style>body{font:14px/1.5 system-ui,sans-serif;color:#1d2733;margin:24px;max-width:1000px}h1{font-size:20px;margin:0 0 4px}.sub{color:#5d6b7a;margin:0 0 16px}
.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:10px;margin-bottom:20px}.card{border:1px solid #dde3ea;border-radius:10px;padding:12px}
.card.main{border-color:#1f6feb}.n{font-size:24px;font-weight:700;color:#1f6feb}.l{color:#5d6b7a;font-size:12px}table{border-collapse:collapse;width:100%;margin-bottom:24px}th,td{border-bottom:1px solid #dde3ea;padding:6px 8px;text-align:right}
th:first-child,td:first-child{text-align:left}th{font-size:12px;color:#5d6b7a}h2{font-size:15px}ul{padding-left:20px;color:#3a4756}li{margin:4px 0}.ok{color:#1a7f37}</style></head><body>${body}</body></html>`;
}

const card = (label, value, main = false) => `<div class="card${main ? " main" : ""}"><div class="n">${esc(value)}</div><div class="l">${esc(label)}</div></div>`;

function headline(stats) {
  const t = stats.totals;
  return `<div class="cards">${card("unique people", t.people, true)}${card("people who made a part", t.peopleMadePart, true)}${card("people who came back on another day", t.returningPeople, true)}${card("signed-in accounts", t.accounts)}${card("parts made", t.partsMade)}${card("parts made in the Onshape panel", t.partsFromOnshapePanel)}${card("parts added to Onshape", t.addedToOnshape)}${card("code copied", t.copies)}${card("different networks", t.networks)}</div>`;
}

function since(stats) {
  return stats.countingSince ? `Counted since ${esc(stats.countingSince)}, last ${stats.days} days.` : `Last ${stats.days} days.`;
}

const methodList = () => `<h2>How these are counted</h2><ul>${METHOD.map(m => `<li>${esc(m)}</li>`).join("")}</ul>`;

/** The private page (/stats?key=...): everything, and it marks this browser as the owner's. */
export function usageStatsHtml(stats, { publicOn = false } = {}) {
  const t = stats.totals;
  const rows = stats.byDay.map(d => `<tr><td>${esc(d.day)}</td><td>${d.people}</td><td>${d.peopleMadePart}</td><td>${d.parts}</td><td>${d.partsFromPanel}</td><td>${d.failed}</td><td>${d.copies}</td><td>${d.addedToOnshape}</td></tr>`).join("");
  const saved = (stats.savedPartsByDay || []).map(d => `<tr><td>${esc(d.day)}</td><td>${d.signedIn}</td><td>${d.notSignedIn}</td></tr>`).join("");
  // Opening this page marks the browser as mine, so my own visits and parts are not counted.
  const markOwner = `<script>try{localStorage.setItem('cadai-owner','1')}catch(e){}</script>`;
  return page("CAD AI usage", `
<h1>CAD AI usage</h1><p class="sub">${esc(stats.note)} ${since(stats)}</p>
<p class="ok">This browser is now marked as yours: your visits and parts from it, and from every network it uses, are not counted.</p>
${headline(stats)}
<div class="cards">${card("accounts that made a part", t.accountsMadePart)}${card("person-days (a person on one day)", t.peopleDays)}${card("failed attempts", t.failedAttempts)}${card("left out: my own use", t.excludedOwner)}${card("left out: bots and scripts", t.excludedBots)}</div>
<h2>By day</h2><table><tr><th>Day (UTC)</th><th>People</th><th>Made a part</th><th>Parts</th><th>From panel</th><th>Failed</th><th>Copied</th><th>Added to Onshape</th></tr>${rows || '<tr><td colspan="8">Nothing yet.</td></tr>'}</table>
${methodList()}
<p>${publicOn ? 'The public page is on: <a href="/usage-report">/usage-report</a> shows these counts without the key.' : "A public page with these counts (no key, nothing private) turns on with STATS_PUBLIC=true on the server, at /usage-report."}</p>
${stats.savedPartsByDay ? `<h2>Parts saved in the generations table (not used above)</h2><p class="sub">Every part the AI made, including my own test runs and parts from before this counter existed, so these are not user counts.</p><table><tr><th>Day (UTC)</th><th>Signed in</th><th>Not signed in</th></tr>${saved || '<tr><td colspan="3">None.</td></tr>'}</table>` : ""}`, markOwner);
}

/** The public page (/usage-report, when STATS_PUBLIC=true): the counts and how they are made. */
export function publicUsageHtml(stats) {
  const rows = stats.byDay.map(d => `<tr><td>${esc(d.day)}</td><td>${d.people}</td><td>${d.peopleMadePart}</td><td>${d.parts}</td></tr>`).join("");
  return page("CAD AI usage report", `
<h1>CAD AI usage report</h1><p class="sub">Live numbers from the site's database. ${since(stats)} Made ${esc(new Date().toISOString().slice(0, 16).replace("T", " "))} UTC.</p>
${headline(stats)}
<h2>By day</h2><table><tr><th>Day (UTC)</th><th>People</th><th>Made a part</th><th>Parts</th></tr>${rows || '<tr><td colspan="4">Nothing yet.</td></tr>'}</table>
${methodList()}`);
}
