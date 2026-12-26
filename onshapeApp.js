/**
 * onshapeApp.js: CAD AI as an Onshape app. A user connects their Onshape account (OAuth2),
 * and a generated feature goes straight into their Part Studio: a Feature Studio is created
 * with the code, and the custom feature is added at its default sizes. Onshape's answer to
 * that last call says whether the feature built (featureState.featureStatus), so every insert
 * is also a real Onshape check.
 *
 * Nothing is stored on the server. The user's tokens travel in an encrypted "grant" that the
 * browser keeps and sends back in the X-Onshape-Grant header (Render's free server sleeps and
 * restarts, which would lose any server-side session). Only this server can read it.
 *
 * Settings (Render → Environment, and .env):
 *   ONSHAPE_OAUTH_CLIENT_ID, ONSHAPE_OAUTH_CLIENT_SECRET  from the Onshape developer portal
 *   ONSHAPE_OAUTH_REDIRECT_URL  optional; default https://<this host>/onshape/oauth/callback
 * Endpoints and fields follow Onshape's OpenAPI description (cad.onshape.com/api/openapi):
 * createFeatureStudio, updateFeatureStudioContents, getFeatureStudioSpecs, addPartStudioFeature.
 */
import crypto from "node:crypto";

const OAUTH_BASE = "https://oauth.onshape.com/oauth";
const DEFAULT_SERVER = "https://cad.onshape.com";
const API_VERSION = "v10";

// The app's ID and secret: ONSHAPE_OAUTH_CLIENT_ID/SECRET, or the older ONSHAPE_CLIENT_ID/SECRET
// names. Always taken as a pair, so a new secret is never sent with another app's ID.
function credentials() {
  const env = process.env;
  const clean = value => String(value || "").trim().replace(/^["']|["']$/g, "");
  if (clean(env.ONSHAPE_OAUTH_CLIENT_ID) && clean(env.ONSHAPE_OAUTH_CLIENT_SECRET)) return { id: clean(env.ONSHAPE_OAUTH_CLIENT_ID), secret: clean(env.ONSHAPE_OAUTH_CLIENT_SECRET) };
  if (clean(env.ONSHAPE_CLIENT_ID) && clean(env.ONSHAPE_CLIENT_SECRET)) return { id: clean(env.ONSHAPE_CLIENT_ID), secret: clean(env.ONSHAPE_CLIENT_SECRET) };
  return null;
}

export function onshapeAppConfigured() {
  return Boolean(credentials());
}

/**
 * Whether Onshape accepts the app's ID and secret, without anyone signing in: a token request
 * with a made-up refresh token fails with invalid_grant when the app is known and with
 * unauthorized_client / invalid_client when the ID and secret do not belong together.
 * Resolves "ok", "bad_client" or "unknown" (network trouble); cached per ID and secret.
 */
let clientCheck = null;
export function checkAppCredentials() {
  const pair = credentials();
  if (!pair) return Promise.resolve("not_configured");
  const key = crypto.createHash("sha256").update(`${pair.id}:${pair.secret}`).digest("hex");
  if (clientCheck?.key === key) return clientCheck.result;
  const result = fetch(`${OAUTH_BASE}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: "cad-ai-credential-check", client_id: pair.id, client_secret: pair.secret }),
    signal: AbortSignal.timeout(10_000),
  }).then(async response => {
    const data = await response.json().catch(() => ({}));
    if (data.error === "invalid_grant") return "ok";
    if (/client/.test(String(data.error || ""))) return "bad_client";
    return "unknown";
  }).catch(() => "unknown");
  clientCheck = { key, result };
  result.then(value => { if (value === "unknown" && clientCheck?.key === key) clientCheck = null; });
  return result;
}

function secretKey() {
  return crypto.createHash("sha256").update(`cad-ai-onshape-grant:${credentials()?.secret || ""}`).digest();
}

/** Encrypts the token set into an opaque string the browser keeps. */
export function sealGrant(tokens) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", secretKey(), iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(tokens), "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url");
}

export function openGrant(sealed) {
  try {
    const raw = Buffer.from(String(sealed || ""), "base64url");
    if (raw.length < 29) return null;
    const decipher = crypto.createDecipheriv("aes-256-gcm", secretKey(), raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    const text = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
    const tokens = JSON.parse(text);
    return tokens && tokens.refresh ? tokens : null;
  } catch {
    return null;
  }
}

/**
 * A signed, 15-minute OAuth state value carrying the panel's one-time pickup code, so the
 * callback knows where to leave the grant (no server memory needed until then).
 */
export function makeState(pickup = "") {
  const code = /^[A-Za-z0-9_-]{16,64}$/.test(pickup) ? pickup : "";
  const payload = `${Date.now()}.${code}`;
  const mac = crypto.createHmac("sha256", secretKey()).update(payload).digest("base64url").slice(0, 22);
  return `${payload}.${mac}`;
}

/** The pickup code ("" when none) of a valid state, or null when the state is bad or old. */
export function checkState(state) {
  const parts = String(state || "").split(".");
  if (parts.length !== 3) return null;
  const [time, code, mac] = parts;
  const expected = crypto.createHmac("sha256", secretKey()).update(`${time}.${code}`).digest("base64url").slice(0, 22);
  if (expected.length !== mac.length || !crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(mac))) return null;
  return Date.now() - Number(time) < 15 * 60 * 1000 ? code : null;
}

// Grants waiting for the panel that asked for them (a sign-in popup cannot always reach the
// panel: Onshape's frame keeps the panel's storage separate). Kept 5 minutes, handed out once.
const pickups = new Map();
export function leaveForPickup(code, grant) {
  const now = Date.now();
  for (const [key, entry] of pickups) if (now - entry.at > 5 * 60 * 1000) pickups.delete(key);
  if (code) pickups.set(code, { grant, at: now });
}
export function takePickup(code) {
  const entry = pickups.get(String(code || ""));
  if (!entry || Date.now() - entry.at > 5 * 60 * 1000) return null;
  pickups.delete(String(code));
  return entry.grant;
}

export function redirectUrl(req) {
  if (process.env.ONSHAPE_OAUTH_REDIRECT_URL) return process.env.ONSHAPE_OAUTH_REDIRECT_URL;
  const proto = String(req.headers["x-forwarded-proto"] || req.protocol || "https").split(",")[0].trim();
  return `${proto}://${req.get("host")}/onshape/oauth/callback`;
}

export function authorizeUrl(req) {
  const params = new URLSearchParams({
    response_type: "code",
    client_id: credentials()?.id,
    redirect_uri: redirectUrl(req),
    state: makeState(String(req.query.pickup || "")),
  });
  return `${OAUTH_BASE}/authorize?${params}`;
}

async function tokenRequest(fields) {
  const body = new URLSearchParams({
    ...fields,
    client_id: credentials()?.id,
    client_secret: credentials()?.secret,
  });
  const response = await fetch(`${OAUTH_BASE}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.access_token) {
    const error = new Error(`Onshape sign-in failed (${response.status}${data.error ? `: ${data.error}` : ""}).`);
    error.status = 401;
    throw error;
  }
  return {
    access: data.access_token,
    refresh: data.refresh_token,
    expires: Date.now() + (Number(data.expires_in) || 3600) * 1000 - 60_000,
  };
}

export async function exchangeCode(req, code) {
  return tokenRequest({ grant_type: "authorization_code", code: String(code || ""), redirect_uri: redirectUrl(req) });
}

/** Onshape enterprise accounts live on <company>.onshape.com; anything else is refused. */
export function onshapeServer(value) {
  const server = String(value || "").replace(/\/+$/, "");
  return /^https:\/\/[a-z0-9-]+\.onshape\.com$/i.test(server) ? server : DEFAULT_SERVER;
}

const ID = /^[0-9a-f]{24}$/i;

/** {documentId, workspaceId, elementId} from a cad.onshape.com Part Studio address, or null. */
export function parseOnshapeUrl(url) {
  const m = String(url || "").match(/\/documents\/([0-9a-f]{24})\/w\/([0-9a-f]{24})\/e\/([0-9a-f]{24})/i);
  return m ? { documentId: m[1], workspaceId: m[2], elementId: m[3] } : null;
}

/**
 * A client for one user. `grant` is the opened token set; after the calls, `client.grant`
 * holds the (maybe refreshed) tokens to seal and hand back to the browser.
 */
export function onshapeClient(grant, server) {
  const base = `${onshapeServer(server)}/api/${API_VERSION}`;
  const client = { grant: { ...grant } };
  const refresh = async () => {
    client.grant = await tokenRequest({ grant_type: "refresh_token", refresh_token: client.grant.refresh });
  };
  client.call = async (method, path, body) => {
    if (!client.grant.access || Date.now() > client.grant.expires) await refresh();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await fetch(`${base}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${client.grant.access}`,
          Accept: "application/json;charset=UTF-8; qs=0.09",
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (response.status === 401 && attempt === 0) {
        await refresh();
        continue;
      }
      const text = await response.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text.slice(0, 300) }; }
      if (!response.ok) {
        const error = new Error(`Onshape answered ${response.status} to ${method} ${path.split("?")[0]}: ${String(data?.message || data?.raw || "").slice(0, 200)}`);
        error.status = response.status;
        throw error;
      }
      return data;
    }
    throw new Error("Onshape refused the sign-in; connect your account again.");
  };
  return client;
}

const UNIT_TEXT = { inch: "in", millimeter: "mm", centimeter: "cm", meter: "m", foot: "ft", degree: "deg", radian: "rad" };

/** Parameter values for a feature at its dialog defaults, from Onshape's feature spec. */
export function defaultParameters(spec) {
  const parameters = [];
  for (const parameter of spec?.parameters || []) {
    const id = parameter.parameterId;
    if (!id) continue;
    const type = String(parameter.btType || "");
    if (type.startsWith("BTParameterSpecQuantity")) {
      const range = (parameter.ranges || [])[0] || {};
      const value = Number(range.defaultValue ?? parameter.defaultValue);
      if (!Number.isFinite(value)) continue;
      const integer = String(parameter.quantityType || "").toUpperCase() === "INTEGER";
      const unit = UNIT_TEXT[String(range.units || "").toLowerCase()] || "";
      parameters.push({
        btType: "BTMParameterQuantity-147",
        parameterId: id,
        isInteger: integer,
        expression: integer ? String(Math.round(value)) : `${value}${unit ? ` ${unit}` : ""}`,
      });
    } else if (type.startsWith("BTParameterSpecBoolean")) {
      parameters.push({ btType: "BTMParameterBoolean-144", parameterId: id, value: Boolean(parameter.defaultValue) });
    } else if (type.startsWith("BTParameterSpecQuery")) {
      parameters.push({ btType: "BTMParameterQueryList-148", parameterId: id, queries: [] });
    }
    // Other kinds (enums, strings, ...) are left for Onshape to fill with their defaults.
  }
  return parameters;
}

/** "myBracket" from `export const myBracket = defineFeature(`, or null. */
export function exportedFeatureName(code) {
  return String(code || "").match(/export\s+const\s+([A-Za-z_]\w*)\s*=\s*defineFeature\s*\(/)?.[1] || null;
}

/**
 * Puts `code` in a new Feature Studio in the document and adds its feature to the Part
 * Studio `elementId`. Returns { ok, status, featureStudioId, featureId, message }.
 */
export async function insertFeature(client, { documentId, workspaceId, elementId, code, name }) {
  if (![documentId, workspaceId, elementId].every(value => ID.test(String(value || "")))) {
    throw Object.assign(new Error("Open a Part Studio in an Onshape document first (its address has /documents/.../w/.../e/...)."), { status: 400 });
  }
  const label = String(name || exportedFeatureName(code) || "CAD AI part").replace(/[^\w .()-]/g, "").slice(0, 60) || "CAD AI part";
  const studio = await client.call("POST", `/featurestudios/d/${documentId}/w/${workspaceId}`, { name: `CAD AI: ${label}` });
  const studioId = studio?.id;
  if (!studioId) throw new Error("Onshape did not create the Feature Studio.");
  await client.call("POST", `/featurestudios/d/${documentId}/w/${workspaceId}/e/${studioId}`, {
    btType: "BTFeatureStudioContents-2239",
    contents: String(code),
  });
  const specs = await client.call("GET", `/featurestudios/d/${documentId}/w/${workspaceId}/e/${studioId}/featurespecs`);
  const wanted = exportedFeatureName(code);
  const all = specs?.featureSpecs || [];
  const spec = all.find(item => item.featureType === wanted) || all[0];
  if (!spec) {
    return {
      ok: false,
      status: "COMPILE_ERROR",
      featureStudioId: studioId,
      message: `Onshape could not compile the code in the Feature Studio "CAD AI: ${label}". Open it to see the error, or use Debug on the CAD AI site.`,
    };
  }
  const added = await client.call("POST", `/partstudios/d/${documentId}/w/${workspaceId}/e/${elementId}/features`, {
    btType: "BTFeatureDefinitionCall-1406",
    feature: {
      btType: "BTMFeature-134",
      featureType: spec.featureType,
      namespace: spec.namespace,
      name: label,
      parameters: defaultParameters(spec),
    },
  });
  const status = String(added?.featureState?.featureStatus || "UNKNOWN").toUpperCase();
  const ok = status === "OK" || status === "INFO";
  return {
    ok,
    status,
    featureStudioId: studioId,
    featureId: added?.feature?.featureId || null,
    message: ok
      ? `Added "${label}" to your Part Studio; it built in Onshape.`
      : status === "WARNING"
      ? `Added "${label}" to your Part Studio with a warning; check the feature in the list.`
      : `Added "${label}", but Onshape reports it failed (${status}). Open the feature to see why, or use Debug on the CAD AI site.`,
  };
}
