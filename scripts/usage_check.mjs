// Usage counts that cannot be pumped up: reloads, the owner's own use, bots and scripts.
//   npm run test:usage
process.env.STATS_SALT = "test-salt";
const { describeVisitor, peopleStatsFrom, networkPrefix } = await import("../usage.js");

let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : ` ${detail}`}`);
  if (!ok) failures += 1;
};

const CHROME = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
const request = ({ ip = "203.0.113.7", agent = CHROME, visitor = "aaaaaaaaaaaaaaaaaaaa", owner = false, user = null } = {}) => {
  const headers = { "user-agent": agent };
  if (visitor) headers["x-cadai-visitor"] = visitor;
  if (owner) headers["x-cadai-owner"] = "1";
  return { ip, headers, user, get: name => headers[name.toLowerCase()] };
};
const rows = [];
const add = (day, kind, req, page = "site", opts) => rows.push({ day, kind, page, ...describeVisitor(req, opts) });

const day1 = "2027-01-01", day2 = "2027-01-02";
const now = Date.parse("2027-01-02T12:00:00Z");

// One person reloads 50 times and makes 2 parts: still one person.
for (let i = 0; i < 50; i++) add(day1, "visit", request({ visitor: "personAAAAAAAAAAAAAAA" }));
add(day1, "generate", request({ visitor: "personAAAAAAAAAAAAAAA" }));
add(day1, "generate", request({ visitor: "personAAAAAAAAAAAAAAA" }));
// The same person comes back the next day from another network: one returning person.
add(day2, "visit", request({ visitor: "personAAAAAAAAAAAAAAA", ip: "198.51.100.20" }));
// A second person, signed in, in the Onshape panel.
add(day2, "visit", request({ visitor: "personBBBBBBBBBBBBBBB", ip: "192.0.2.50", user: { id: "user-1" } }), "onshape");
add(day2, "generate", request({ visitor: "personBBBBBBBBBBBBBBB", ip: "192.0.2.50", user: { id: "user-1" } }), "onshape");
// The owner: their browser, and another browser of theirs on the same network, are left out.
add(day1, "visit", request({ visitor: "ownerOOOOOOOOOOOOOOOO", ip: "100.64.5.9", owner: true }));
add(day1, "generate", request({ visitor: "ownerOOOOOOOOOOOOOOOO", ip: "100.64.5.9", owner: true }));
add(day2, "generate", request({ visitor: "ownerPhoneOOOOOOOOOOO", ip: "100.64.5.10" }), "onshape");
// The stats page itself, opened with no visitor id, marks the network too.
add(day2, "visit", request({ visitor: null, ip: "100.64.9.1" }), "site", { owner: true });
add(day2, "visit", request({ visitor: "ownerLaptopOOOOOOOOOO", ip: "100.64.9.200" }));
// Bots and scripts.
add(day1, "visit", request({ agent: "Googlebot/2.1 (+http://www.google.com/bot.html)", visitor: "botBBBBBBBBBBBBBBBBB" }));
add(day1, "generate", request({ agent: "curl/8.4.0", visitor: "curlCCCCCCCCCCCCCCCC" }));
add(day1, "generate", request({ agent: "", visitor: "emptyEEEEEEEEEEEEEEE" }));
// A call with no visitor id (not from the site or the panel).
add(day1, "generate", request({ visitor: null }));
// A made-up visitor id that is not a valid shape is treated like no id.
add(day1, "generate", request({ visitor: "x" }));

const s = peopleStatsFrom(rows, 30, now);
check("50 reloads and a return visit are one person (two people in all)", s.people === 2, JSON.stringify(s));
check("people who made a part", s.people_made_part === 2);
check("one returning person", s.returning_people === 1);
check("parts made: only real ones (2 + 1)", s.parts_made === 3, `got ${s.parts_made}`);
check("parts from the panel", s.parts_from_panel === 1);
check("one signed-in account", s.accounts === 1 && s.accounts_made_part === 1);
check("the owner's browsers and networks are left out", s.excluded_owner === 5, `got ${s.excluded_owner}`);
check("bots, scripts and calls without an id are left out", s.excluded_bots === 5, `got ${s.excluded_bots}`);
check("by day: day 2 has two people", s.by_day.find(d => d.day === day2)?.people === 2);
check("by day: day 1 has one person and two parts", s.by_day.find(d => d.day === day1)?.people === 1 && s.by_day.find(d => d.day === day1)?.parts === 2);

// Nothing readable is stored.
const stored = describeVisitor(request({ visitor: "personAAAAAAAAAAAAAAA", user: { id: "user-1" } }));
check("no raw id, IP address or account in a row", !JSON.stringify(stored).match(/personA|203\.0|user-1/));
check("network drops the host part", networkPrefix("203.0.113.7") === "203.0.113" && networkPrefix("::ffff:10.1.2.3") === "10.1.2" && networkPrefix("2001:db8:abcd:12::1") === "2001:db8:abcd");
delete process.env.STATS_SALT;
const noSecret = describeVisitor(request({ user: { id: "user-1" } }));
check("without a secret, network and account are not stored", noSecret.network === null && noSecret.account === null && Boolean(noSecret.person));

if (failures) { console.log(`\n${failures} USAGE CHECK(S) FAILED`); process.exit(1); }
console.log("\nALL USAGE CHECKS PASSED");
