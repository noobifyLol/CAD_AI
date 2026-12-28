/**
 * localBuild.js: test-build a FeatureScript custom feature on this computer, with no
 * Onshape API calls, using the FS-Lite interpreter + OpenCascade builder from onshape-fsgen
 * (MIT) via scripts/local_build.py. Calibrated against real Onshape: it agreed on 17/17
 * parts with known Onshape results (CANNOT_RESOLVE_ENTITIES, REVOLVE_FAILED, syntax errors
 * and missing functions included).
 *
 * Optional: available only where .fsgen/venv exists (see README "Local test build");
 * set LOCAL_BUILD_CHECK=0 to turn it off. Never throws; ok:null means "not checked".
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { checkerHeaders, checkerUrl } from "./checkerService.js";

const ROOT = fileURLToPath(new URL(".", import.meta.url));
const PYTHON = process.platform === "win32"
  ? path.join(ROOT, ".fsgen", "venv", "Scripts", "python.exe")
  : path.join(ROOT, ".fsgen", "venv", "bin", "python");
const SCRIPT = path.join(ROOT, "scripts", "local_build.py");
const TIMEOUT_MS = Number(process.env.LOCAL_BUILD_TIMEOUT_MS || 60000);

let stdNames = null;
// Names a feature that imports geometry.fs can use (data/onshape_std_names.json, written by
// scripts/build_std_names.mjs). Shipped with the app because the public site has no copy of
// the library: reading fs_sim/std there gave an empty list, so every FS-Lite gap counted as a
// broken part.
function stdLibraryNames() {
  if (stdNames) return stdNames;
  try {
    stdNames = new Set(JSON.parse(readFileSync(path.join(ROOT, "data", "onshape_std_names.json"), "utf8")).names);
  } catch {
    stdNames = new Set(); // no list: nothing is treated as a gap
  }
  return stdNames;
}

export function isLocalBuildAvailable() {
  return process.env.LOCAL_BUILD_CHECK !== "0" && existsSync(PYTHON) && existsSync(SCRIPT)
    && existsSync(path.join(ROOT, ".fsgen", "onshape-fsgen", "fsgen"));
}

// Where FS-Lite is not installed (the public site on Render), the same build runs on the
// simulator service (fs_sim/modal_app.py, POST /build) when FS_SIM_URL is set.
const REMOTE_URL = checkerUrl;

// FS-Lite implements most, not all, of Onshape's standard library. "Variable X not found" for
// a name the real std library defines is a gap in FS-Lite, not in the part: report it as
// unchecked so the fs_sim simulator (which runs the real std library) decides.
// ok === null: the engine itself broke (not the part), also unchecked.
export function interpret(result) {
  const missing = result.ok === false && String(result.error || "").match(/Variable (\w+) not found/);
  if (missing && stdLibraryNames().has(missing[1])) {
    return { attempted: true, ok: null, unsupported: missing[1], error: null, line: 0, metrics: null, skippedReason: `Local test build does not support ${missing[1]} yet.` };
  }
  return { attempted: true, ok: result.ok, error: result.error || null, line: result.line || 0, metrics: result.metrics || null, notes: Array.isArray(result.notes) ? result.notes : [], skippedReason: result.ok === null ? result.error : null };
}

async function remoteBuild(code) {
  try {
    const response = await fetch(`${REMOTE_URL}/build`, {
      method: "POST",
      headers: checkerHeaders(),
      body: JSON.stringify({ code }),
      signal: AbortSignal.timeout(TIMEOUT_MS + 30000),
    });
    if (!response.ok) return { attempted: false, ok: null, skippedReason: `Remote test build answered HTTP ${response.status}.` };
    return interpret(await response.json());
  } catch (err) {
    return { attempted: false, ok: null, skippedReason: `Remote test build unreachable: ${err.message}` };
  }
}

// The same code is built several times per request (validation, design checks, the exact-size
// pass, fallbacks). On the public site each build is a call to the simulator service, so one
// flange ran the same check six times. Identical code gives an identical result: keep the last
// results by code. Builds that did not run (service unreachable, timeout) are not kept.
const BUILD_CACHE_SIZE = 64;
const buildCache = new Map();

/** { attempted, ok, error, line, metrics: { bodies, volume_mm3, bbox_mm }, skippedReason } */
export function localBuildFeatureScript(code) {
  const key = String(code || "");
  if (buildCache.has(key)) {
    const hit = buildCache.get(key);
    buildCache.delete(key);
    buildCache.set(key, hit);
    return hit.then(result => structuredClone(result));
  }
  const pending = buildFeatureScriptUncached(key).then(result => {
    if (!result?.attempted || (result.ok === null && !result.unsupported)) buildCache.delete(key);
    return result;
  });
  buildCache.set(key, pending);
  while (buildCache.size > BUILD_CACHE_SIZE) buildCache.delete(buildCache.keys().next().value);
  return pending.then(result => structuredClone(result));
}

function buildFeatureScriptUncached(code) {
  // LOCAL_BUILD_REMOTE=1 uses the service even where FS-Lite is installed (to test the Render setup).
  if (!isLocalBuildAvailable() || process.env.LOCAL_BUILD_REMOTE === "1") {
    if (REMOTE_URL && process.env.LOCAL_BUILD_CHECK !== "0") return remoteBuild(code);
    return Promise.resolve({ attempted: false, ok: null, skippedReason: "Local test build not installed." });
  }
  return new Promise(resolve => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const done = result => {
      if (!settled) {
        settled = true;
        resolve(result);
      }
    };
    const child = spawn(PYTHON, [SCRIPT, "--stdin"], { cwd: ROOT, env: { ...process.env, PYTHONIOENCODING: "utf-8" } });
    const timer = setTimeout(() => {
      child.kill();
      done({ attempted: true, ok: null, skippedReason: `Local test build timed out after ${TIMEOUT_MS / 1000}s.` });
    }, TIMEOUT_MS);
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("error", err => {
      clearTimeout(timer);
      done({ attempted: false, ok: null, skippedReason: `Local test build could not start: ${err.message}` });
    });
    child.on("close", () => {
      clearTimeout(timer);
      const line = stdout.trim().split(/\r?\n/).pop() || "";
      try {
        done(interpret(JSON.parse(line)));
      } catch {
        done({ attempted: true, ok: null, skippedReason: `Local test build gave no result: ${(stderr || stdout).slice(-300)}` });
      }
    });
    child.stdin.end(code);
  });
}
