/**
 * unitFixer.js: repairs sums that mix plain numbers with lengths, the most common reason
 * generated FeatureScript compiles but fails when Onshape runs it ("cannot add -25.4 mm and
 * 0.05: units differ"). Models convert lengths to numbers (`/ inch`) and back (`* inch`) and
 * lose track of which variables are which.
 *
 * A small unit inference decides, for every term of a sum, whether it is a length (L) or a
 * number (N). Only sums that are certainly mixed (every term known, both kinds present) are
 * rewritten, so working code is never touched:
 *   (-halfW + 0.05) / inch            -> (-halfW + 0.05 * inch) / inch          (wanted: length)
 *   (capR - definition.pinR) * inch   -> (capR - definition.pinR / inch) * inch (wanted: number)
 *   var x = r + definition.offset;    -> var x = r * inch + definition.offset;  (default: length)
 */
const UNIT_NAMES = new Set(["inch", "millimeter", "centimeter", "meter", "foot", "yard"]);
const NUMBER_FUNCTIONS = new Set(["cos", "sin", "tan", "size", "floor", "ceil", "round"]);
const SAME_KIND_FUNCTIONS = new Set(["abs", "min", "max"]);

/** Index of the bracket that closes the one at `open`, or -1. Skips string literals. */
function closingIndex(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"') {
      i += 1;
      while (i < text.length && text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
    } else if ("([{".includes(ch)) depth += 1;
    else if (")]}".includes(ch)) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Splits at top-level binary operators from `ops`; returns [{ op, text }] (first op is ""). */
function splitTop(expr, ops) {
  const parts = [];
  let depth = 0;
  let start = 0;
  let op = "";
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i];
    if (ch === '"') {
      i += 1;
      while (i < expr.length && expr[i] !== '"') i += expr[i] === "\\" ? 2 : 1;
      continue;
    }
    if ("([{".includes(ch)) depth += 1;
    else if (")]}".includes(ch)) depth -= 1;
    else if (depth === 0 && ops.includes(ch)) {
      const before = expr.slice(start, i).trimEnd();
      const prev = before.slice(-1);
      const exponent = /\d[eE]$/.test(before) && (ch === "+" || ch === "-");
      const unary = !before || "(*/,+-=<>!&|?:[{%~".includes(prev);
      if (unary || exponent) continue;
      parts.push({ op, text: expr.slice(start, i) });
      op = ch;
      start = i + 1;
    }
  }
  parts.push({ op, text: expr.slice(start) });
  return parts;
}

function isWrapped(text) {
  return text.startsWith("(") && closingIndex(text, 0) === text.length - 1;
}

/** [whenTrue, whenFalse] of a top-level `cond ? a : b`, or null. */
function splitTernary(expr) {
  let depth = 0;
  let question = -1;
  let pending = 0;
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i];
    if (ch === '"') {
      i += 1;
      while (i < expr.length && expr[i] !== '"') i += expr[i] === "\\" ? 2 : 1;
    } else if ("([{".includes(ch)) depth += 1;
    else if (")]}".includes(ch)) depth -= 1;
    else if (depth === 0 && ch === "?") {
      if (question < 0) question = i;
      pending += 1;
    } else if (depth === 0 && ch === ":" && question >= 0) {
      pending -= 1;
      if (pending === 0) return [expr.slice(question + 1, i), expr.slice(i + 1)];
    }
  }
  return null;
}

function splitArgs(inner) {
  const args = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (ch === '"') {
      i += 1;
      while (i < inner.length && inner[i] !== '"') i += inner[i] === "\\" ? 2 : 1;
    } else if ("([{".includes(ch)) depth += 1;
    else if (")]}".includes(ch)) depth -= 1;
    else if (ch === "," && depth === 0) {
      args.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  args.push(inner.slice(start));
  return args;
}

function buildEnvironment(source) {
  // Comments are not code: "// about 12 for W=30" is not an assignment that makes W unknown.
  const code = String(source || "").replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, "");
  const lengths = new Set([...code.matchAll(/\bisLength\s*\(\s*definition\.(\w+)/g)].map(m => m[1]));
  const numbers = new Set([...code.matchAll(/\bis(?:Integer|Real)\s*\(\s*definition\.(\w+)/g)].map(m => m[1]));
  const defs = {};
  for (const m of code.matchAll(/\b(?:var|const)\s+(\w+)\s*=\s*/g)) {
    const start = m.index + m[0].length;
    let depth = 0;
    let end = start;
    for (; end < code.length; end += 1) {
      const ch = code[end];
      if ("([{".includes(ch)) depth += 1;
      else if (")]}".includes(ch)) depth -= 1;
      else if (ch === ";" && depth <= 0) break;
    }
    const name = m[1];
    defs[name] = name in defs ? null : code.slice(start, end); // declared twice: unknown
  }
  const counters = new Set([...code.matchAll(/\bfor\s*\(\s*var\s+(\w+)\s*=/g)].map(m => m[1]));
  // for (var sx in [-1, 1]): a loop over plain numbers.
  for (const m of code.matchAll(/\bfor\s*\(\s*var\s+(\w+)\s+in\s+\[\s*-?[\d.]+(?:\s*,\s*-?[\d.]+)*\s*\]\s*\)/g)) counters.add(m[1]);
  for (const name of Object.keys(defs)) {
    if (counters.has(name)) continue;
    const assignments = code.match(new RegExp(`\\b${name}\\s*[-+*/]?=(?!=)`, "g")) || [];
    if (assignments.length > 1) defs[name] = null; // reassigned later: unknown
  }
  const memo = {};
  const env = { lengths, numbers, defs, counters, memo };
  return env;
}

// Vectors: "P" is a point or offset (a vector of lengths), "D" a direction (plain numbers).
// `origin + normal * 1.5` is P + D: the direction term needs the unit, like N in L + N.
const VECTOR_KINDS = { L: "P", N: "D" };
const SCALAR_KINDS = { P: "L", D: "N" };
const isVector = kind => kind === "P" || kind === "D";
const DIRECTION_CONSTANTS = new Set(["X_DIRECTION", "Y_DIRECTION", "Z_DIRECTION"]);

/** "L" (length), "N" (number), "P" (point), "D" (direction) or null (unknown: angles, strings, anything unclear). */
function kindOf(expr, env, depth = 0) {
  if (depth > 8) return null;
  // cond ? a : b has the kind both branches share: var x = (i < 2) ? -w/2 + inset : w/2 - inset;
  const branches = splitTernary(expr);
  if (branches) {
    const kinds = branches.map(branch => kindOf(branch, env, depth + 1));
    return kinds[0] && kinds[0] === kinds[1] ? kinds[0] : null;
  }
  const terms = splitTop(expr, "+-");
  if (terms.length > 1) {
    const kinds = terms.map(term => kindOfTerm(term.text, env, depth + 1));
    return kinds.every(kind => kind && kind === kinds[0]) ? kinds[0] : null;
  }
  return kindOfTerm(expr, env, depth);
}

function kindOfTerm(term, env, depth) {
  let exponent = 0;
  let vectors = 0;
  for (const factor of splitTop(term, "*/")) {
    const kind = kindOfFactor(factor.text, env, depth);
    if (!kind) return null;
    if (isVector(kind)) {
      if (factor.op === "/") return null; // dividing by a vector is not a thing
      vectors += 1;
    }
    if (kind === "L" || kind === "P") exponent += factor.op === "/" ? -1 : 1;
  }
  if (vectors > 1) return null;
  const scalar = exponent === 0 ? "N" : exponent === 1 ? "L" : null;
  return scalar && vectors ? VECTOR_KINDS[scalar] : scalar;
}

function kindOfFactor(raw, env, depth) {
  const factor = raw.trim().replace(/^[-+]\s*/, "");
  if (!factor) return null;
  if (isWrapped(factor)) return kindOf(factor.slice(1, -1), env, depth + 1);
  if (/^\d+(\.\d*)?([eE][-+]?\d+)?$|^\.\d+$/.test(factor)) return "N";
  if (UNIT_NAMES.has(factor)) return "L";
  if (factor === "PI") return "N";
  if (DIRECTION_CONSTANTS.has(factor)) return "D";
  if (factor === "WORLD_ORIGIN") return "P";
  // plane.normal / evPlane(...).normal / line.direction are directions; plane.origin a point.
  if (/^[A-Za-z_][\w.]*(\([^;]*\))?\.(normal|direction)$/.test(factor)) return "D";
  // skPlane.x (a plane's x axis) is a direction too; only for names that say they are planes.
  if (/^(?:\w*[Pp]lane\w*|evPlane\([^;]*\))\.x$/.test(factor)) return "D";
  if (/^[A-Za-z_][\w.]*(\([^;]*\))?\.origin$/.test(factor)) return "P";
  const parameter = factor.match(/^definition\.(\w+)$/);
  if (parameter) return env.lengths.has(parameter[1]) ? "L" : env.numbers.has(parameter[1]) ? "N" : null;
  if (/^[A-Za-z_]\w*$/.test(factor)) {
    if (env.counters.has(factor)) return "N";
    if (factor in env.memo) return env.memo[factor];
    if (!env.defs[factor]) return null;
    env.memo[factor] = null; // cycle guard
    env.memo[factor] = kindOf(env.defs[factor], env, depth + 1);
    return env.memo[factor];
  }
  const call = factor.match(/^([A-Za-z_]\w*)\s*\(/);
  if (call && closingIndex(factor, call[0].length - 1) === factor.length - 1) {
    const args = splitArgs(factor.slice(call[0].length, -1));
    if (NUMBER_FUNCTIONS.has(call[1])) return "N";
    if (call[1] === "normalize") return "D";
    if (call[1] === "vector" && args.length >= 2) {
      const kinds = args.map(arg => kindOf(arg, env, depth + 1));
      return kinds.every(kind => kind === "N") ? "D" : kinds.every(kind => kind === "L") ? "P" : null;
    }
    if (call[1] === "cross") {
      const kinds = args.map(arg => kindOf(arg, env, depth + 1));
      return kinds.length === 2 && kinds.every(kind => kind === "D") ? "D" : null;
    }
    if (call[1] === "sqrt") return kindOf(args[0] || "", env, depth + 1) === "N" ? "N" : null;
    if (SAME_KIND_FUNCTIONS.has(call[1])) {
      const kinds = args.map(arg => kindOf(arg, env, depth + 1));
      return kinds.every(kind => kind && kind === kinds[0]) ? kinds[0] : null;
    }
  }
  return null;
}

/** Rewrites certainly-mixed sums inside `expr`; `want` is "L", "N" or null (defaults to L). */
function fixExpression(expr, env, unit, want, counter) {
  const terms = splitTop(expr, "+-");
  if (terms.length > 1) {
    const kinds = terms.map(term => kindOfTerm(term.text, env, 0));
    const scalarMix = kinds.every(Boolean) && kinds.includes("L") && kinds.includes("N");
    const vectorMix = kinds.every(Boolean) && kinds.includes("P") && kinds.includes("D") && kinds.every(isVector);
    if (scalarMix || vectorMix) {
      const target = want || "L"; // "L" = make every term carry the unit, "N" = strip it
      counter.count += 1;
      return terms.map((term, k) => {
        if ((SCALAR_KINDS[kinds[k]] || kinds[k]) === target) return term.op + term.text;
        const lead = term.text.match(/^\s*/)[0];
        const trail = term.text.match(/\s*$/)[0];
        const body = term.text.trim();
        return `${term.op}${lead}${body} ${target === "L" ? "*" : "/"} ${unit}${trail}`;
      }).join("");
    }
  }
  // Not a mixed sum at this level: look inside brackets and call arguments.
  return terms.map(term => term.op + fixTerm(term.text, env, unit, counter)).join("");
}

function fixTerm(term, env, unit, counter) {
  const factors = splitTop(term, "*/");
  return factors.map((factor, k) => {
    const lead = factor.text.match(/^\s*(?:[-+]\s*)?/)[0];
    const trail = factor.text.match(/\s*$/)[0];
    const body = factor.text.slice(lead.length, factor.text.length - trail.length);
    const next = factors[k + 1];
    const nextIsUnit = next && UNIT_NAMES.has(next.text.trim());
    // (sum) / inch means the sum should be a length; (sum) * inch means it should be a number.
    const want = nextIsUnit ? (next.op === "/" ? "L" : "N") : null;
    let fixed = body;
    if (isWrapped(body)) {
      fixed = `(${fixExpression(body.slice(1, -1), env, unit, want, counter)})`;
    } else {
      const call = body.match(/^([A-Za-z_]\w*)\s*\(/);
      if (call && !/[{"]/.test(body) && closingIndex(body, call[0].length - 1) === body.length - 1) {
        const argWant = call[1] === "vector" && nextIsUnit && next.op === "*" ? "N" : null;
        let args = splitArgs(body.slice(call[0].length, -1)).map(arg => fixExpression(arg, env, unit, argWant, counter));
        // vector(0, halfW, 1.5) with no unit after it: a point whose components mix numbers
        // and lengths ("all vector components must have the same units"). Numbers get the unit.
        if (call[1] === "vector" && !nextIsUnit) {
          const kinds = args.map(arg => kindOf(arg, env));
          if (kinds.every(Boolean) && kinds.includes("L") && kinds.includes("N")) {
            counter.count += 1;
            args = args.map((arg, i) => {
              if (kinds[i] === "L") return arg;
              const value = arg.trim();
              return `${arg.match(/^\s*/)[0]}${splitTop(value, "+-").length > 1 ? `(${value})` : value} * ${unit}`;
            });
          }
        }
        fixed = `${call[0]}${args.join(",")})`;
      }
    }
    return factor.op + lead + fixed + trail;
  }).join("");
}

// Part-kit calls take lengths or plain numbers (inches), but each argument must still be one
// kind: kitBox(..., w - 0.5, ...) -> w - 0.5 * inch. These calls are bare statements, so the
// var / map-value scan below never sees them.
function fixKitCallArguments(code, env, unit, counter) {
  const head = /\bkit(?:Box|Cylinder|Rod)\s*\(/g;
  let out = "";
  let last = 0;
  let match;
  while ((match = head.exec(code))) {
    const open = match.index + match[0].length - 1;
    const close = closingIndex(code, open);
    if (close < 0) continue;
    const args = splitArgs(code.slice(open + 1, close));
    if (args.some(arg => /\bis\s+[A-Z]/.test(arg))) { head.lastIndex = close; continue; } // the definition
    // The plane argument (k = 2) can hold a point: plane(vector(0, baseD/2, 0), Z_DIRECTION).
    const fixedArgs = args.map((arg, k) => (k < 2 ? arg : fixExpression(arg, env, unit, k === 2 ? null : "L", counter)));
    if (fixedArgs.join(",") !== args.join(",")) {
      out += code.slice(last, open + 1) + fixedArgs.join(",");
      last = close;
    }
    head.lastIndex = close;
  }
  return out + code.slice(last);
}

/** Returns { code, fixed } where fixed is the number of sums repaired. */
export function autoFixMixedUnits(source) {
  let code = String(source || "");
  const unit = (code.match(/\bmillimeter\b/g) || []).length > (code.match(/\binch\b/g) || []).length ? "millimeter" : "inch";
  const counter = { count: 0 };
  for (let pass = 0; pass < 3; pass += 1) {
    const before = counter.count;
    const env = buildEnvironment(code);
    // Every `var x = <expr>;` and every map value `"key" : <expr>`.
    const starts = /\b(?:var|const)\s+\w+\s*=\s*|"\w+"\s*:\s*/g;
    let out = "";
    let last = 0;
    let match;
    while ((match = starts.exec(code))) {
      const from = match.index + match[0].length;
      // An array of points or sizes, [vector(w/2, 0), ...]: each element on its own. An array
      // of maps has its keys visited like any other map.
      if (code[from] === "[") {
        const close = closingIndex(code, from);
        const inner = close > 0 ? code.slice(from + 1, close) : "";
        if (close > 0 && !/[{]/.test(inner) && /[-+]|\bvector\s*\(/.test(inner) && !/\b(function|if|for|while|return)\b/.test(inner)) {
          let elements = splitArgs(inner).map(element => fixExpression(element, env, unit, null, counter));
          // Sketch points are lengths: "points" : [vector(0, 0), vector(gusSize / mm, 0)] (made
          // unitless on purpose) fails "skPolyline point must be a 2D length vector". Each one gets
          // the unit it was divided by, or the file's unit.
          if (/"points"\s*:\s*$/.test(match[0])) {
            const divisorOf = element => {
              const name = element.match(/\/\s*([A-Za-z_]\w*)/)?.[1];
              return name && (UNIT_NAMES.has(name) || kindOf(name, env) === "L") ? name : null;
            };
            const divisors = elements.map(divisorOf).filter(Boolean);
            const shared = divisors.sort((a, b) => divisors.filter(d => d === b).length - divisors.filter(d => d === a).length)[0] || unit;
            elements = elements.map(element => {
              if (kindOf(element.trim(), env) !== "D") return element;
              const by = divisorOf(element) || shared;
              counter.count += 1;
              const lead = element.match(/^\s*/)[0];
              const trail = element.match(/\s*$/)[0];
              return `${lead}${element.trim()} * ${by}${trail}`;
            });
          }
          out += code.slice(last, from + 1) + elements.join(",");
          last = close;
          starts.lastIndex = close;
        }
        continue;
      }
      if (code[from] === "{") continue; // nested map: its own keys are visited
      let depth = 0;
      let to = from;
      for (; to < code.length; to += 1) {
        const ch = code[to];
        if (ch === '"') {
          to += 1;
          while (to < code.length && code[to] !== '"') to += code[to] === "\\" ? 2 : 1;
        } else if ("([{".includes(ch)) depth += 1;
        else if (")]}".includes(ch)) {
          if (depth === 0) break;
          depth -= 1;
        } else if ((ch === ";" || ch === ",") && depth === 0) break;
      }
      const expr = code.slice(from, to);
      if (!/[-+]|\bvector\s*\(/.test(expr) || /\b(function|if|for|while|return)\b/.test(expr)) continue;
      out += code.slice(last, from) + fixExpression(expr, env, unit, null, counter);
      last = to;
      starts.lastIndex = to;
    }
    code = out + code.slice(last);
    code = fixKitCallArguments(code, buildEnvironment(code), unit, counter);
    if (counter.count === before) break;
  }
  return { code, fixed: counter.count };
}
