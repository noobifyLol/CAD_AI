import "dotenv/config";
import express from "express";
import { createClient } from "@supabase/supabase-js";
import { recordUsage, usageStats, usageStatsHtml, publicUsageHtml } from "./usage.js";
import {
  analyzeImage,
  analyzeImages,
  analyzeLearningOutcome,
  debugFeatureScript,
  generateFeatureScript,
  validateFeatureScriptStrict,
  getModelConfig,
  progressContext,
} from "./ai.js";
import { authMiddleware, createAuthRouter, requireAuth } from "./Auth.js";
import { createLearningService } from "./learning.js";
import { DeepcadError, assessDeepcadFit, generateDeepcadFeature, generateFromLibrary, getDeepcadConfig, getVerificationConfig, verifyFeatureScript } from "./deepcadService.js";
import { probeSimulator } from "./simulatorClient.js";
import { authorizeUrl, checkAppCredentials, checkState, exchangeCode, insertFeature, leaveForPickup, onshapeAppConfigured, onshapeClient, openGrant, sealGrant, takePickup } from "./onshapeApp.js";

const app = express();

// One stray rejected promise (a background database write, a dropped network call) would
// otherwise end the whole process on Node 22, cutting off every part being made at that
// moment; the host then answers with an HTML error page. Log it and keep serving.
process.on("unhandledRejection", (reason) => {
  console.error("[server] unhandled rejection (kept running):", reason?.stack || reason);
});
process.on("uncaughtException", (err) => {
  console.error("[server] uncaught exception (kept running):", err?.stack || err);
});
const PORT = Number(process.env.PORT || 10000);

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey =
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  process.env.SUPABASE_SERVICE_KEY ||
  process.env.SUPABASE_ANON_KEY;
const supabaseKeyMode = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_KEY
  ? "service_role"
  : (process.env.SUPABASE_ANON_KEY ? "anon" : "missing");
// Database calls must never slow generation down: each call times out after 4 s, and after
// a network failure (project paused or deleted, DNS gone) the database is skipped for 5
// minutes instead of being retried on every request.
let databaseDownUntil = 0;
async function guardedFetch(input, init = {}) {
  if (Date.now() < databaseDownUntil) throw new TypeError("fetch failed (database unreachable; retrying in a few minutes)");
  try {
    return await fetch(input, { ...init, signal: init.signal || AbortSignal.timeout(4000) });
  } catch (err) {
    databaseDownUntil = Date.now() + 5 * 60 * 1000;
    console.warn(`[DB] Supabase unreachable (${err.cause?.code || err.name}); skipping database calls for 5 minutes.`);
    throw err;
  }
}
const supabase = supabaseUrl && supabaseKey
  ? createClient(supabaseUrl, supabaseKey, {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { fetch: guardedFetch },
    })
  : null;

const learning = createLearningService({
  supabase,
  cadKnowledgePath: new URL("./data/cadKnowledge.json", import.meta.url),
  cadKnowledgeCsvPath: new URL("./data/cadKnowledge.csv", import.meta.url),
  cadPruningPath: new URL("./data/cadPruningTable.csv", import.meta.url),
  fsDocsPath: new URL("./docs/fs_reference/", import.meta.url),
});
const authRoutes = createAuthRouter(supabase);

app.use(express.json({ limit: "20mb" }));

// Public site: per-visitor limit on the routes that spend free AI/compute quota, so one
// visitor or bot cannot use up every Groq key. In memory (one Render instance).
app.set("trust proxy", 1);
const RATE_LIMIT_MAX = Number(process.env.RATE_LIMIT_MAX || 12);
const RATE_LIMIT_WINDOW_MS = Number(process.env.RATE_LIMIT_WINDOW_MS || 10 * 60 * 1000);
const requestLog = new Map();
function limitExpensive(req, res, next) {
  const now = Date.now();
  const key = req.ip || "unknown";
  const recent = (requestLog.get(key) || []).filter(at => now - at < RATE_LIMIT_WINDOW_MS);
  if (recent.length >= RATE_LIMIT_MAX) {
    const retrySec = Math.ceil((RATE_LIMIT_WINDOW_MS - (now - recent[0])) / 1000);
    res.set("Retry-After", String(retrySec));
    return res.status(429).json({ error: `Too many requests. Please wait ${Math.ceil(retrySec / 60)} minute(s) and try again.` });
  }
  recent.push(now);
  requestLog.set(key, recent);
  if (requestLog.size > 5000) for (const [k, times] of requestLog) if (!times.some(at => now - at < RATE_LIMIT_WINDOW_MS)) requestLog.delete(k);
  next();
}
for (const route of ["/generate", "/generate-deepcad", "/verify", "/debug", "/analyze", "/analyze-multi"]) app.post(route, limitExpensive);
app.use(authMiddleware);
app.use(express.static("public"));

if (!supabase) {
  console.warn("[DB] Supabase is disabled. Set SUPABASE_URL and SUPABASE_ANON_KEY to enable adaptive memory.");
}

function truncateForLog(text, max = 2000) {
  const normalized = typeof text === "string" ? text : JSON.stringify(text);
  return normalized.length > max ? `${normalized.slice(0, max)}...<truncated>` : normalized;
}

function normalizeDbLog(log) {
  if (typeof log === "string") {
    return { id: log, ok: true, createdAt: new Date().toISOString() };
  }
  return log || { id: null, ok: false, skipped: true, createdAt: new Date().toISOString() };
}

function generationResponse(result, generationLog, learningContext, diagnostics = null) {
  const dbLog = normalizeDbLog(generationLog);
  return {
    code: result.code,
    featureName: result.featureName,
    featureLabel: result.featureLabel,
    description: result.description,
    visionUnavailable: Boolean(result.visionUnavailable),
    thinking: result.thinking,
    generationMode: result.generationMode,
    completionLevel: result.completionLevel,
    warnings: result.warnings || [],
    omissions: result.omissions || [],
    orchestration: result.orchestration || null,
    generationId: dbLog.id || null,
    createdAt: dbLog.createdAt,
    database: {
      ok: Boolean(dbLog.ok),
      skipped: Boolean(dbLog.skipped),
      table: dbLog.table || "generations",
      action: dbLog.action || "insert",
      error: dbLog.error || null,
      code: dbLog.code || null,
      schemaReady: diagnostics?.schemaReady ?? null,
      missingAdaptiveTables: diagnostics?.missingAdaptiveTables || [],
    },
    learning: {
      examples: learningContext.examples.length,
      memories: learningContext.memoryMatches.length,
      docs: learningContext.featureScriptDocs?.length || 0,
      schemaReady: diagnostics?.schemaReady ?? null,
      adaptiveNetwork: learningContext.adaptiveNetwork || null,
      shapeHint: learningContext.shapeHint,
    },
  };
}

// Pinged every 10 minutes by .github/workflows/keepalive.yml: keeps Render's free web service
// awake and touches Supabase so the free project is not paused for inactivity.
app.get("/keepalive", async (_req, res) => {
  let database = "disabled";
  if (supabase) {
    try {
      const { error } = await supabase.from("generations").select("id", { head: true, count: "exact" }).limit(1);
      database = error ? `error: ${error.message}` : "ok";
    } catch (err) {
      database = `error: ${err.message}`;
    }
  }
  res.json({ ok: true, database, at: new Date().toISOString() });
});

app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    supabaseEnabled: Boolean(supabase),
    supabaseKeyMode,
    models: getModelConfig(),
    deepcad: getDeepcadConfig(),
    verification: getVerificationConfig(),
  });
});

// ── Onshape app (see onshapeApp.js): connect an Onshape account, then send a part straight
// into a Part Studio. /onshape is the panel Onshape shows inside a Part Studio.
app.get("/onshape", (_req, res) => res.sendFile("onshape.html", { root: "public" }));
// configured: keys are set; credentials: whether Onshape accepts them ("ok", "bad_client", "unknown").
app.get("/onshape/status", async (_req, res) => {
  const credentials = await checkAppCredentials();
  res.json({ configured: onshapeAppConfigured() && credentials !== "bad_client", credentials });
});
if (onshapeAppConfigured()) {
  checkAppCredentials().then(result => console.log(`[Onshape app] ${{ ok: "keys accepted by Onshape", bad_client: "Onshape REJECTED the client ID and secret: they are not from the same OAuth app", unknown: "could not reach Onshape to check the keys" }[result] || result}`));
} else {
  console.log("[Onshape app] not set up (no ONSHAPE_OAUTH_CLIENT_ID / ONSHAPE_OAUTH_CLIENT_SECRET)");
}
app.get("/onshape/oauth/start", (req, res) => {
  if (!onshapeAppConfigured()) return res.status(503).send("The Onshape app is not set up on this server yet (ONSHAPE_OAUTH_CLIENT_ID / ONSHAPE_OAUTH_CLIENT_SECRET).");
  res.redirect(authorizeUrl(req));
});
app.get("/onshape/oauth/callback", async (req, res) => {
  // A small page that hands the sealed grant to the window that opened the sign-in, then closes.
  const page = (payload) => `<!doctype html><meta charset="utf-8"><title>CAD AI + Onshape</title>
<body style="font-family:system-ui;padding:24px">${payload.ok ? "Connected. You can close this window." : `Could not connect: ${String(payload.error).replace(/[<>&]/g, "")}`}
<script>
  const payload = ${JSON.stringify(payload).replace(/</g, "\\u003c")};
  try { if (window.opener) window.opener.postMessage({ type: "cad-ai-onshape-grant", ...payload }, location.origin); } catch (e) {}
  if (payload.ok) { try { localStorage.setItem("cadAiOnshapeGrant", payload.grant); } catch (e) {} setTimeout(() => window.close(), 800); }
</script></body>`;
  try {
    if (!onshapeAppConfigured()) throw new Error("the Onshape app is not set up on this server");
    if (req.query.error) throw new Error(String(req.query.error));
    const pickup = checkState(req.query.state);
    if (pickup === null) throw new Error("the sign-in link expired; try again");
    const grant = sealGrant(await exchangeCode(req, req.query.code));
    leaveForPickup(pickup, grant);
    res.send(page({ ok: true, grant }));
  } catch (err) {
    console.warn("[onshape] connect failed:", err.message);
    res.status(400).send(page({ ok: false, error: err.message }));
  }
});
app.get("/onshape/oauth/pickup", (req, res) => {
  const grant = takePickup(req.query.code);
  res.json(grant ? { ok: true, grant } : { ok: false });
});
app.post("/onshape/insert", async (req, res) => {
  const grant = openGrant(req.get("x-onshape-grant"));
  if (!onshapeAppConfigured()) return res.status(503).json({ error: "The Onshape app is not set up on this server yet." });
  if (!grant) return res.status(401).json({ error: "Connect your Onshape account first.", needsConnect: true });
  const code = String(req.body.code || "");
  if (!/defineFeature\s*\(/.test(code) || code.length > 400_000) return res.status(400).json({ error: "No FeatureScript feature to send." });
  const client = onshapeClient(grant, req.body.server);
  try {
    const result = await insertFeature(client, {
      documentId: req.body.documentId,
      workspaceId: req.body.workspaceId,
      elementId: req.body.elementId,
      code,
      name: req.body.name,
    });
    console.log(`[onshape] insert status=${result.status}`);
    res.json({ ...result, grant: sealGrant(client.grant) });
  } catch (err) {
    console.warn("[onshape] insert failed:", err.message);
    const status = err.status === 401 ? 401 : err.status === 400 ? 400 : 502;
    res.status(status).json({ error: err.message, needsConnect: status === 401 });
  }
});

app.post("/auth/signup", authRoutes.signup);
app.post("/auth/login", authRoutes.login);
app.get("/auth/me", authRoutes.me);

app.get("/history", requireAuth, async (req, res) => {
  if (!supabase) {
    return res.status(503).json({ error: "Database not configured." });
  }

  const requestedLimit = Number(req.query.limit || 30);
  const limit = Number.isFinite(requestedLimit)
    ? Math.max(1, Math.min(100, Math.round(requestedLimit)))
    : 30;

  try {
    const rpc = await supabase.rpc("get_user_history", {
      p_user_id: req.user.id,
      p_limit: limit,
    });

    if (!rpc.error) {
      return res.json({ history: rpc.data || [] });
    }

    const fallback = await supabase
      .from("generations")
      .select("id,prompt,shape_type,confidence,featurescript,user_rating,created_at")
      .eq("user_id", req.user.id)
      .order("created_at", { ascending: false })
      .limit(limit);

    if (fallback.error) {
      throw fallback.error;
    }

    res.json({ history: fallback.data || [] });
  } catch (err) {
    console.error("[/history]", err.message);
    res.status(500).json({ error: err.message });
  }
});

app.get("/learning/diagnostics", async (_req, res) => {
  try {
    res.json(await learning.diagnostics());
  } catch (err) {
    console.error("[/learning/diagnostics]", err.message);
    res.status(500).json({ error: err.message });
  }
});

// Live progress of a running /generate (the page polls this while it waits).
const progressStore = new Map();
app.get("/progress/:id", (req, res) => {
  const now = Date.now();
  for (const [key, entry] of progressStore) if (now - entry.at > 15 * 60 * 1000) progressStore.delete(key);
  const entry = progressStore.get(String(req.params.id).slice(0, 64));
  // A finished request keeps its answer here for a while, so a page whose connection dropped
  // (proxy timeout, network change) can still collect the part.
  res.json({ steps: entry?.steps || [], known: Boolean(entry), done: Boolean(entry?.done), result: entry?.result || null });
});

function rememberResult(progressId, status, body) {
  if (!progressId) return;
  const entry = progressStore.get(progressId) || { steps: [], at: Date.now() };
  entry.done = true;
  entry.result = { status, body };
  entry.at = Date.now();
  progressStore.set(progressId, entry);
}

// Usage counts (usage.js): page visits, copies and "Add to this Part Studio" clicks sent by the
// pages; parts made and failed attempts are counted in /generate. A visitor sends at most a
// few dozen of these in 10 minutes; more are ignored.
const usagePings = new Map();
app.post("/usage", (req, res) => {
  const now = Date.now();
  const key = req.ip || "unknown";
  const recent = (usagePings.get(key) || []).filter(at => now - at < 10 * 60 * 1000);
  if (recent.length < 40) {
    recent.push(now);
    usagePings.set(key, recent);
    const kind = String(req.body?.kind || "");
    if (["visit", "copy", "add_to_onshape"].includes(kind)) {
      recordUsage(supabase, req, { kind, page: req.body?.page === "onshape" ? "onshape" : "site", signedIn: Boolean(req.user) });
    }
  }
  if (usagePings.size > 5000) for (const [k, times] of usagePings) if (!times.some(at => now - at < 10 * 60 * 1000)) usagePings.delete(k);
  res.status(204).end();
});

// The usage page: /stats?key=<STATS_KEY>. Set STATS_KEY on the server (Render: Environment)
// to any long random text; without it the page stays off.
app.get(["/stats", "/stats.json"], async (req, res) => {
  const key = process.env.STATS_KEY;
  if (!key) return res.status(404).type("text").send("Usage stats are off. Set STATS_KEY on the server to turn them on, then open /stats?key=<that value>.");
  if (String(req.query.key || req.get("x-stats-key") || "") !== key) return res.status(403).type("text").send("Wrong or missing key.");
  const days = Math.max(1, Math.min(366, Number(req.query.days) || 30));
  // Opening this page is the owner: this network is left out of the counts from now on.
  await recordUsage(supabase, req, { kind: "visit", page: "site", signedIn: false, owner: true });
  const stats = await usageStats(supabase, days);
  res.set("Cache-Control", "no-store");
  if (req.path.endsWith(".json")) return res.json(stats);
  res.type("html").send(usageStatsHtml(stats, { publicOn: process.env.STATS_PUBLIC === "true" }));
});

// The public usage report (/usage-report), for anyone checking the numbers: only the counts and
// how they are made, no key needed. Off unless STATS_PUBLIC=true. Cached for 5 minutes.
let publicReport = null;
app.get(["/usage-report", "/usage-report.json"], async (req, res) => {
  if (process.env.STATS_PUBLIC !== "true") return res.status(404).type("text").send("The usage report is not public.");
  if (!publicReport || Date.now() - publicReport.at > 5 * 60 * 1000) {
    publicReport = { at: Date.now(), stats: await usageStats(supabase, 30, { withSavedParts: false }) };
  }
  const { savedPartsByDay, note, ...stats } = publicReport.stats;
  res.set("Cache-Control", "public, max-age=300");
  if (req.path.endsWith(".json")) return res.json(stats);
  res.type("html").send(publicUsageHtml(stats));
});

app.post("/generate", async (req, res) => {
  const prompt = String(req.body.prompt || "").trim();
  const history = Array.isArray(req.body.history) ? req.body.history : [];
  if (!prompt) return res.status(400).json({ error: "No prompt provided." });

  const progressId = typeof req.body.progressId === "string" ? req.body.progressId.slice(0, 64) : null;
  try {
    console.log(`[/generate] body=${truncateForLog(req.body, 2000)}`);
    const report = message => {
      if (!progressId) return;
      const entry = progressStore.get(progressId) || { steps: [], at: Date.now() };
      if (entry.steps[entry.steps.length - 1] !== message) entry.steps.push(message);
      entry.at = Date.now();
      progressStore.set(progressId, entry);
    };
    report(history.length ? "Reading your change request" : "Reading your request");

    // A DB hiccup fetching learning context must not block generation — FeatureScript
    // generation doesn't fundamentally need it, so degrade to an empty context instead
    // of failing the whole request before generateFeatureScript ever runs.
    let learningContext = { examples: [], memoryMatches: [], featureScriptDocs: [] };
    try {
      learningContext = await learning.fetchLearningContext(prompt, history);
    } catch (contextErr) {
      console.error("[/generate] fetchLearningContext failed, continuing without it:", contextErr.message);
    }

    const result = await progressContext.run(report, () => generateFeatureScript(prompt, { learningContext, history }));
    report("Done");
    const usagePage = req.body.source === "onshape" ? "onshape" : "site";
    if (!result.code) {
      // Nothing that builds: say so plainly instead of returning a stand-in shape.
      recordUsage(supabase, req, { kind: "generate_failed", page: usagePage, signedIn: Boolean(req.user) });
      const failure = { error: result.warnings?.[0] || "Could not make a part that builds. Please try again." };
      rememberResult(progressId, 503, failure);
      return res.status(503).json(failure);
    }

    // generateFeatureScript is guaranteed to return usable code at this point (it has
    // its own layered fallbacks). A failure logging/reading DB state afterward must not
    // discard that result and hand the caller a bare error instead of their FeatureScript.
    let generationLog = null;
    let diagnostics = null;
    try {
      generationLog = await learning.logGeneration(prompt, result, {
        learningContext,
        userId: req.user?.id || null,
      });
      diagnostics = await learning.diagnostics();
    } catch (postErr) {
      console.error("[/generate] post-generation logging/diagnostics failed, returning result anyway:", postErr.message);
    }

    console.log(`[/generate] resultMeta=${truncateForLog({
      featureName: result.featureName,
      featureLabel: result.featureLabel,
      generationMode: result.generationMode,
      database: generationLog,
    }, 1500)}`);
    const answer = generationResponse(result, generationLog, learningContext, diagnostics);
    recordUsage(supabase, req, { kind: "generate", page: usagePage, signedIn: Boolean(req.user) });
    rememberResult(progressId, 200, answer);
    res.json(answer);
  } catch (err) {
    console.error("[/generate]", err.message);
    recordUsage(supabase, req, { kind: "generate_failed", page: req.body?.source === "onshape" ? "onshape" : "site", signedIn: Boolean(req.user) });
    rememberResult(progressId, 500, { error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// Alternative generation backend: the CADFS-2B model, served either locally
// (`npm run model:serve`) or from a scale-to-zero cloud GPU (see
// model_service/modal_app.py — set CADFS_MODEL_URL to the deployed URL).
// Kept SEPARATE from /generate because the model emits older-version,
// non-parametric reconstruction FeatureScript — impressive shape fidelity, but
// not the editable-dialog 2931 features /generate produces.
const CADFS_MODEL_URL = (process.env.CADFS_MODEL_URL || "http://127.0.0.1:8765").replace(/\/+$/, "");
const CADFS_IS_REMOTE = /^https?:\/\/(?!127\.0\.0\.1|localhost)/i.test(CADFS_MODEL_URL);

app.post("/generate-model", async (req, res) => {
  const prompt = String(req.body.prompt || "").trim();
  if (!prompt) return res.status(400).json({ error: "No prompt provided." });
  try {
    // A scale-to-zero cloud GPU may be asleep: the first request pays a cold
    // start (container boot + model load), so allow a much longer timeout and
    // retry once on a cold-start-shaped failure before giving up.
    const timeoutMs = Number(process.env.CADFS_MODEL_TIMEOUT_MS || (CADFS_IS_REMOTE ? 300000 : 120000));
    const attempts = CADFS_IS_REMOTE ? 2 : 1;
    let upstream = null;
    let lastErr = null;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), timeoutMs);
        upstream = await fetch(`${CADFS_MODEL_URL}/generate`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ description: prompt }),
          signal: controller.signal,
        }).finally(() => clearTimeout(timeout));
        break;
      } catch (attemptErr) {
        lastErr = attemptErr;
        if (attempt === attempts - 1) throw attemptErr;
        console.warn(`[/generate-model] attempt ${attempt + 1} failed (${attemptErr.message}); retrying — remote GPU may be cold-starting.`);
      }
    }
    if (!upstream) throw lastErr || new Error("Model request failed.");
    if (!upstream.ok) {
      const body = await upstream.text();
      return res.status(502).json({ error: `Model service returned ${upstream.status}: ${body.slice(0, 300)}` });
    }
    const data = await upstream.json();
    res.json({
      code: data.featurescript || "",
      featureName: "cadfsModelFeature",
      featureLabel: "CADFS-2B Model Output",
      generationMode: "cadfs_2b_local_model",
      elapsedSec: data.elapsedSec,
      warnings: [
        "Generated by the local CADFS-2B model. This is reconstruction-style FeatureScript (older version, no editable dialog parameters) — paste into an Onshape Feature Studio to import.",
      ],
    });
  } catch (err) {
    const connectionish = /fetch failed|ECONNREFUSED|aborted|timeout/i.test(String(err.message));
    const hint = !connectionish
      ? ""
      : CADFS_IS_REMOTE
        ? ` (cloud model at ${CADFS_MODEL_URL} did not respond — it may be cold-starting; try again in ~30s, or check the deployment)`
        : " (is the model server running? start it with: npm run model:serve — or set CADFS_MODEL_URL to a deployed cloud URL)";
    console.error("[/generate-model]", err.message);
    res.status(503).json({ error: `${err.message}${hint}` });
  }
});

// DeepCAD path: prompt → Text2CAD model (Hugging Face Space, see hf_space/) →
// sketch/extrude sequence → deterministic FeatureScript compiler → verification.
// Also accepts { sequence } (cad-sequence/v1, DeepCAD JSON or Text2CAD minimal JSON)
// to compile a sequence directly without calling the model.
app.post("/generate-deepcad", async (req, res) => {
  const prompt = String(req.body.prompt || "").trim();
  const sequence = req.body.sequence && typeof req.body.sequence === "object" ? req.body.sequence : null;
  if (!prompt && !sequence) return res.status(400).json({ error: "Provide a prompt or a CAD sequence." });
  // Auto mode: only send prompts the model can actually build; the page runs the
  // parametric generator for everything else (and whenever the model is unavailable).
  if (req.body.auto && !sequence) {
    // 1) Closest real DeepCAD part (free, instant, real curved sketches), when it fits well.
    try {
      const fromLibrary = await generateFromLibrary(prompt, { sizeInches: req.body.sizeInches, featureLabel: req.body.featureLabel });
      if (fromLibrary) {
        console.log(`[/generate-deepcad] auto -> library part ${fromLibrary.model.uid}: ${fromLibrary.model.match.slice(0, 100)}`);
        return res.json(fromLibrary);
      }
    } catch (err) {
      console.warn("[/generate-deepcad] library lookup failed:", err.message);
    }
    // 2) The DeepCAD model for flat parts it handles; 3) otherwise Parametric AI.
    const fit = assessDeepcadFit(prompt);
    if (!getDeepcadConfig().configured) {
      return res.json({ route: "parametric", reason: "the DeepCAD model is not connected on this server" });
    }
    if (!fit.fits) return res.json({ route: "parametric", reason: fit.reason });
  }
  try {
    console.log(`[/generate-deepcad] prompt=${truncateForLog(prompt, 300)} sequence=${Boolean(sequence)}`);
    const result = await generateDeepcadFeature({
      prompt,
      sequence,
      sizeInches: req.body.sizeInches,
      featureLabel: req.body.featureLabel,
      autoFallback: Boolean(req.body.auto),
    });
    if (req.body.auto && result.missingFeatures?.length) {
      console.log(`[/generate-deepcad] auto -> parametric: ${result.missingFeatures.join("; ")}`);
      return res.json({ route: "parametric", reason: `the DeepCAD result left something out (${result.missingFeatures.join("; ")})` });
    }
    console.log(`[/generate-deepcad] mode=${result.generationMode} verdict=${result.verification.verdict} steps=${result.stats.steps}`);
    res.json(result);
  } catch (err) {
    const status = err instanceof DeepcadError ? err.status : 500;
    console.error("[/generate-deepcad]", err.message);
    res.status(status).json({ error: err.message, details: err.details || null });
  }
});

// Verify any FeatureScript: strict static validation plus, when Onshape API keys
// are configured, a real execution in an Onshape Part Studio.
app.post("/verify", async (req, res) => {
  const code = String(req.body.code || "").trim();
  if (!code) return res.status(400).json({ error: "No FeatureScript provided." });
  try {
    res.json(await verifyFeatureScript(code));
  } catch (err) {
    console.error("[/verify]", err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post("/debug", async (req, res) => {
  const code = String(req.body.code || "").trim();
  const errors = String(req.body.errors || "").trim();
  const generationId = String(req.body.generationId || "").trim() || null;
  if (!code) return res.status(400).json({ error: "No FeatureScript provided." });

  try {
    console.log(`[/debug] body=${truncateForLog({ ...req.body, code: code.slice(0, 1200) }, 2000)}`);

    let learningContext = { examples: [], memoryMatches: [], featureScriptDocs: [] };
    try {
      learningContext = await learning.fetchLearningContext(`${errors}\n${code.slice(0, 400)}`);
    } catch (contextErr) {
      console.error("[/debug] fetchLearningContext failed, continuing without it:", contextErr.message);
    }

    // debugFeatureScript always returns a usable { fixed, explanation } — it has its
    // own internal fallback to the sanitized original code. A DB logging failure below
    // must not discard that and hand the caller a bare error instead of their fix.
    const { fixed, explanation, assistantUnavailable = false } = await debugFeatureScript(code, errors, { learningContext });
    // Tell the page what actually happened: was the code changed, and does the
    // result pass the strict validator (with its problems listed if not)?
    const strict = validateFeatureScriptStrict(fixed);
    const validation = {
      ok: strict.ok,
      issues: [...strict.fatalIssues, ...strict.blockingIssues].slice(0, 10).map(issue => ({ line: issue.line ?? null, message: issue.message })),
    };
    const changed = String(fixed).trim() !== code.trim();

    let debugLog = null;
    try {
      debugLog = await learning.logDebugSession({
        originalCode: code,
        errorMessages: errors,
        fixedCode: fixed,
        explanation,
      });

      if (generationId) {
        await learning.recordFeedback({
          generationId,
          signal: errors ? "compile_error" : "debug_requested",
          feedback: errors || "Sent to debug for review.",
        });
      }
    } catch (logErr) {
      console.error("[/debug] logging/feedback failed, returning fix anyway:", logErr.message);
    }

    res.json({
      fixed,
      explanation,
      assistantUnavailable,
      changed,
      validation,
      createdAt: debugLog?.createdAt || new Date().toISOString(),
      database: debugLog,
    });
  } catch (err) {
    console.error("[/debug]", err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post("/analyze", async (req, res) => {
  const imageBase64 = req.body.imageBase64;
  const mimeType = req.body.mimeType || "image/jpeg";
  const prompt = String(req.body.prompt || "").trim();
  if (!imageBase64) return res.status(400).json({ error: "No image provided." });

  try {
    let learningContext = { examples: [], memoryMatches: [], featureScriptDocs: [] };
    try {
      learningContext = await learning.fetchLearningContext(prompt);
    } catch (contextErr) {
      console.error("[/analyze] fetchLearningContext failed, continuing without it:", contextErr.message);
    }

    const result = await analyzeImage(imageBase64, mimeType, prompt, { learningContext });

    // A DB logging failure after a successful analysis must not discard the result.
    let generationLog = null;
    let diagnostics = null;
    try {
      generationLog = await learning.logGeneration(prompt || "Image analysis", result, {
        learningContext,
        userId: req.user?.id || null,
      });
      const generationId = normalizeDbLog(generationLog).id;
      await learning.logImageAnalysis({
        imageCount: 1,
        imageContexts: ["Reference"],
        globalPrompt: prompt,
        aiDescription: result.description,
        generationId,
      });
      diagnostics = await learning.diagnostics();
    } catch (logErr) {
      console.error("[/analyze] post-analysis logging failed, returning result anyway:", logErr.message);
    }

    res.json(generationResponse(result, generationLog, learningContext, diagnostics));
  } catch (err) {
    console.error("[/analyze]", err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post("/analyze-multi", async (req, res) => {
  const images = Array.isArray(req.body.images) ? req.body.images : [];
  const globalPrompt = String(req.body.globalPrompt || "").trim();

  if (images.length === 0) {
    return res.status(400).json({ error: "No images provided." });
  }
  if (images.some(img => !img?.imageBase64)) {
    return res.status(400).json({ error: "One or more images are missing base64 data." });
  }

  try {
    const imageContexts = images.map(img => String(img.context || "").trim()).filter(Boolean);
    const contextualPrompt = [globalPrompt, ...imageContexts].filter(Boolean).join(" | ");

    let learningContext = { examples: [], memoryMatches: [], featureScriptDocs: [] };
    try {
      learningContext = await learning.fetchLearningContext(contextualPrompt);
    } catch (contextErr) {
      console.error("[/analyze-multi] fetchLearningContext failed, continuing without it:", contextErr.message);
    }

    const result = await analyzeImages(images, globalPrompt, { learningContext });

    // A DB logging failure after a successful analysis must not discard the result.
    let generationLog = null;
    let diagnostics = null;
    try {
      generationLog = await learning.logGeneration(contextualPrompt || "Multi-image analysis", result, {
        learningContext,
        userId: req.user?.id || null,
      });
      const generationId = normalizeDbLog(generationLog).id;
      await learning.logImageAnalysis({
        imageCount: images.length,
        imageContexts,
        globalPrompt,
        aiDescription: result.description,
        generationId,
      });
      diagnostics = await learning.diagnostics();
    } catch (logErr) {
      console.error("[/analyze-multi] post-analysis logging failed, returning result anyway:", logErr.message);
    }

    res.json(generationResponse(result, generationLog, learningContext, diagnostics));
  } catch (err) {
    console.error("[/analyze-multi]", err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post("/feedback", async (req, res) => {
  const generationId = String(req.body.generationId || "").trim();
  if (!generationId) return res.status(400).json({ error: "No generationId provided." });

  try {
    const result = await learning.recordFeedback({
      generationId,
      signal: String(req.body.signal || "feedback"),
      rating: req.body.rating,
      feedback: req.body.feedback,
      weight: req.body.weight,
    });
    res.json(result);
  } catch (err) {
    console.error("[/feedback]", err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post("/learning/analyze", async (req, res) => {
  const prompt = String(req.body.prompt || "").trim();
  const generationId = String(req.body.generationId || "").trim() || null;
  const signal = String(req.body.signal || "feedback").trim();
  const feedback = String(req.body.feedback || "").trim();
  const errorMessages = String(req.body.errorMessages || "").trim();
  const rating = req.body.rating;

  if (!generationId && !prompt) {
    return res.status(400).json({ error: "Provide generationId or prompt." });
  }

  try {
    console.log(`[/learning/analyze] body=${truncateForLog(req.body, 2000)}`);
    let feedbackResult = null;
    if (generationId) {
      feedbackResult = await learning.recordFeedback({
        generationId,
        signal,
        rating,
        feedback: feedback || errorMessages || undefined,
      });
    }

    const snapshot = await learning.fetchGenerationSnapshot({ generationId, prompt });
    const analysis = await analyzeLearningOutcome({
      prompt: prompt || snapshot.generation?.prompt || "",
      signal,
      rating,
      feedback,
      errorMessages,
      snapshot,
    });
    const memory = await learning.saveLearningAnalysis({
      analysis,
      prompt: prompt || snapshot.generation?.prompt || "",
      generationId,
      signal,
      rating,
      feedback: feedback || errorMessages,
    });

    res.json({
      ok: true,
      analyzedAt: new Date().toISOString(),
      feedback: feedbackResult,
      analysis,
      memory,
      database: {
        supabaseEnabled: snapshot.supabaseEnabled,
        generationFound: Boolean(snapshot.generation),
      },
    });
  } catch (err) {
    console.error("[/learning/analyze]", err.message);
    res.status(500).json({ error: err.message });
  }
});

probeSimulator().then((state) => {
  console.log(state.available ? "[Simulator] FeatureScript simulator ready (Onshape std + OpenCascade)" : `[Simulator] ${state.reason}`);
});

app.listen(PORT, () => {
  console.log(`[Server] Listening on http://localhost:${PORT}`);
  console.log(`[Server] Render=${Boolean(process.env.RENDER)} SupabaseKeyMode=${supabaseKeyMode}`);
  console.log(`[Server] GroqModel=${process.env.GROQ_MODEL || "meta-llama/llama-4-scout-17b-16e-instruct"} VisionModel=${process.env.GROQ_VISION_MODEL || "meta-llama/llama-4-scout-17b-16e-instruct"}`);
});
