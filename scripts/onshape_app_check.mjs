// Offline checks for onshapeApp.js (the Onshape app): grants, sign-in state, default
// parameters and the insert sequence against a fake Onshape server. No network, no keys.
// Run with: npm run test:onshape-app
process.env.ONSHAPE_OAUTH_CLIENT_ID = "test-client";
process.env.ONSHAPE_OAUTH_CLIENT_SECRET = "test-secret";
const app = await import("../onshapeApp.js");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (ok) console.log(`PASS ${name}`);
  else { failures += 1; console.log(`FAIL ${name}${detail ? `: ${detail}` : ""}`); }
};

// Grants: only this server can read them, and a changed byte is refused.
const tokens = { access: "test-access-token-a1", refresh: "test-refresh-token-r1", expires: Date.now() + 3600_000 };
const sealed = app.sealGrant(tokens);
check("a sealed grant opens to the same tokens", JSON.stringify(app.openGrant(sealed)) === JSON.stringify(tokens));
check("the grant does not show the tokens", !sealed.includes("test-refresh-token-r1") && !Buffer.from(sealed, "base64url").toString("latin1").includes('"refresh"'));
const tampered = sealed.slice(0, -2) + (sealed.endsWith("A") ? "BB" : "AA");
check("a changed grant is refused", app.openGrant(tampered) === null);
check("garbage is refused", app.openGrant("not-a-grant") === null && app.openGrant("") === null);

// Sign-in state: signed, carries the pickup code, expires.
const pickup = "abcdefghijklmnopqrstuvwx";
const state = app.makeState(pickup);
check("a fresh state gives back its pickup code", app.checkState(state) === pickup);
check("a state without a code is valid with an empty code", app.checkState(app.makeState()) === "");
check("a forged state is refused", app.checkState(state.replace(pickup, "zzzzzzzzzzzzzzzzzzzzzzzz")) === null);
const [, stateCode, mac] = state.split(".");
check("an old state is refused", app.checkState(`${Date.now() - 16 * 60 * 1000}.${stateCode}.${mac}`) === null);
app.leaveForPickup(pickup, sealed);
check("a pickup is handed out once", app.takePickup(pickup) === sealed && app.takePickup(pickup) === null);

// Addresses and servers.
check("a Part Studio address gives its ids", JSON.stringify(app.parseOnshapeUrl("https://cad.onshape.com/documents/0123456789abcdef01234567/w/89abcdef0123456789abcdef/e/fedcba9876543210fedcba98"))
  === JSON.stringify({ documentId: "0123456789abcdef01234567", workspaceId: "89abcdef0123456789abcdef", elementId: "fedcba9876543210fedcba98" }));
check("only onshape.com servers are used", app.onshapeServer("https://acme.onshape.com/") === "https://acme.onshape.com" && app.onshapeServer("https://evil.example.com") === "https://cad.onshape.com");

// Default parameters from a feature spec.
const spec = {
  featureType: "pillowBlock",
  namespace: "e1234::m5678",
  parameters: [
    { btType: "BTParameterSpecQuantity-173", parameterId: "width", quantityType: "LENGTH", ranges: [{ btType: "BTQuantityRange-181", defaultValue: 4.5, units: "inch" }] },
    { btType: "BTParameterSpecQuantity-173", parameterId: "holes", quantityType: "INTEGER", ranges: [{ defaultValue: 4 }] },
    { btType: "BTParameterSpecBoolean-170", parameterId: "chamfer", defaultValue: true },
    { btType: "BTParameterSpecQuery-174", parameterId: "location" },
    { btType: "BTParameterSpecEnum-171", parameterId: "style", defaultValue: "A" },
  ],
};
const parameters = app.defaultParameters(spec);
check("lengths go in with their unit", parameters.some(p => p.parameterId === "width" && p.expression === "4.5 in" && p.isInteger === false));
check("integers go in as whole numbers", parameters.some(p => p.parameterId === "holes" && p.expression === "4" && p.isInteger === true));
check("booleans and empty selections are sent; enums are left to Onshape", parameters.some(p => p.parameterId === "chamfer" && p.value === true)
  && parameters.some(p => p.parameterId === "location" && Array.isArray(p.queries)) && !parameters.some(p => p.parameterId === "style"));

// The insert sequence against a fake Onshape: create the studio, set its code, read the spec,
// add the feature; an expired access token is refreshed once.
const did = "0123456789abcdef01234567", wid = "89abcdef0123456789abcdef", eid = "fedcba9876543210fedcba98";
const code = 'FeatureScript 2931;\nannotation { "Feature Type Name" : "Pillow block" }\nexport const pillowBlock = defineFeature(function(context is Context, id is Id, definition is map) precondition {} { });';
const calls = [];
let firstCall = true;
const realFetch = globalThis.fetch;
const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
globalThis.fetch = async (url, init = {}) => {
  const path = String(url).replace(/^https:\/\/cad\.onshape\.com\/api\/v10/, "");
  calls.push(`${init.method || "GET"} ${path}`);
  if (String(url).startsWith("https://oauth.onshape.com/oauth/token")) {
    const form = new URLSearchParams(init.body);
    return form.get("grant_type") === "refresh_token" && form.get("refresh_token") === "r1"
      ? reply(200, { access_token: "a2", refresh_token: "r2", expires_in: 3600 })
      : reply(400, { error: "invalid_grant" });
  }
  if (firstCall) { firstCall = false; return reply(401, { message: "expired" }); }
  if (init.headers?.Authorization !== "Bearer a2") return reply(401, { message: "bad token" });
  if (path === `/featurestudios/d/${did}/w/${wid}` && init.method === "POST") return reply(200, { id: "aaaaaaaaaaaaaaaaaaaaaaaa", name: JSON.parse(init.body).name });
  if (path === `/featurestudios/d/${did}/w/${wid}/e/aaaaaaaaaaaaaaaaaaaaaaaa` && init.method === "POST") {
    const body = JSON.parse(init.body);
    return body.btType === "BTFeatureStudioContents-2239" && body.contents === code ? reply(200, { ...body, sourceMicroversion: "m1" }) : reply(400, { message: "bad contents" });
  }
  if (path.endsWith("/featurespecs")) return reply(200, { featureSpecs: [spec] });
  if (path === `/partstudios/d/${did}/w/${wid}/e/${eid}/features`) {
    const body = JSON.parse(init.body);
    const f = body.feature;
    const good = body.btType === "BTFeatureDefinitionCall-1406" && f.btType === "BTMFeature-134" && f.featureType === "pillowBlock" && f.namespace === "e1234::m5678" && f.parameters.length === 4;
    return reply(200, { feature: { ...f, featureId: "FxYz" }, featureState: { featureStatus: good ? "OK" : "ERROR" } });
  }
  return reply(404, { message: `unexpected ${path}` });
};
try {
  const client = app.onshapeClient({ access: "a1", refresh: "r1", expires: Date.now() + 3600_000 }, "https://cad.onshape.com");
  const result = await app.insertFeature(client, { documentId: did, workspaceId: wid, elementId: eid, code, name: "Pillow block" });
  check("the feature is added and Onshape's OK is reported", result.ok === true && result.status === "OK" && result.featureId === "FxYz", JSON.stringify(result));
  check("an expired token was refreshed and the new one kept", client.grant.access === "a2" && client.grant.refresh === "r2");
  check("the calls went in order", calls.filter(c => !c.includes("oauth")).map(c => c.split(" ")[0]).join(",") === "POST,POST,POST,GET,POST", calls.join(" | "));
  let refused = false;
  try { await app.insertFeature(client, { documentId: "nope", workspaceId: wid, elementId: eid, code }); } catch (err) { refused = err.status === 400; }
  check("a bad document id is refused before calling Onshape", refused);
} finally {
  globalThis.fetch = realFetch;
}

console.log(failures === 0 ? "\nALL ONSHAPE APP CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
