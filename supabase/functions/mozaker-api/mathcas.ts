// Independent math verification engine. Pure TypeScript, no Deno or network APIs, so it runs in the Edge Function and in Node tests.
//
// What it can do, and how sure it is:
//  - Polynomial and rational-function identities are decided EXACTLY (BigInt rational arithmetic), not by sampling.
//  - Identities with sin/cos/ln/exp/sqrt are checked at many sample points. A counterexample is a definite refutation;
//    agreement everywhere is reported as "verified (numeric)", never as a proof.
//  - Derivatives are computed symbolically here and compared with the claimed result. Antiderivatives are checked by differentiating.
//  - Definite integrals, limits and function analysis are numeric and say so. If the engine cannot decide, it returns
//    "unverified" with a reason. It never guesses.
//
// Input expressions are ASCII (see mathtext.ts, which converts Arabic digits, ², √, س/ص, جا/جتا ... into this grammar).

/* ======================= exact rationals ======================= */

export type Q = { n: bigint; d: bigint };
const gcdB = (a: bigint, b: bigint): bigint => { a = a < 0n ? -a : a; b = b < 0n ? -b : b; while (b) { const t = a % b; a = b; b = t; } return a; };
export const q = (n: bigint, d: bigint = 1n): Q => {
  if (d === 0n) throw new Error("division_by_zero");
  if (d < 0n) { n = -n; d = -d; }
  const g = gcdB(n, d) || 1n;
  return { n: n / g, d: d / g };
};
const qAdd = (a: Q, b: Q) => q(a.n * b.d + b.n * a.d, a.d * b.d);
const qMul = (a: Q, b: Q) => q(a.n * b.n, a.d * b.d);
const qNeg = (a: Q) => ({ n: -a.n, d: a.d });
const qInv = (a: Q) => q(a.d, a.n);
const qZero = (a: Q) => a.n === 0n;
const qNum = (a: Q) => Number(a.n) / Number(a.d);
const qFromLiteral = (s: string): Q => {
  const [i, f = ""] = s.split(".");
  return q(BigInt((i || "0") + f), 10n ** BigInt(f.length));
};

/* ======================= AST ======================= */

export type Node =
  | { t: "num"; q: Q }
  | { t: "var"; name: string }
  | { t: "const"; name: "pi" | "e" | "inf" }
  | { t: "neg"; x: Node }
  | { t: "bin"; op: "+" | "-" | "*" | "/" | "^"; l: Node; r: Node }
  | { t: "fn"; name: string; x: Node };

const numQ = (v: Q): Node => ({ t: "num", q: v });
const num = (v: number | bigint): Node => numQ(q(BigInt(v)));
const ZERO = num(0), ONE = num(1);
const isNum = (n: Node): n is { t: "num"; q: Q } => n.t === "num";
const isZeroN = (n: Node) => isNum(n) && qZero(n.q);
const isOneN = (n: Node) => isNum(n) && n.q.n === 1n && n.q.d === 1n;

// Preserve expressions whose domain can exclude otherwise convenient cancellation points.
// In particular, simplifying 0/0 to 0 or x/x to 1 would incorrectly certify undefined inputs.
function hasRestrictedDomain(n: Node): boolean {
  switch (n.t) {
    case "num": case "var": case "const": return false;
    case "neg": return hasRestrictedDomain(n.x);
    case "fn": return ["tan", "cot", "sec", "csc", "asin", "acos", "ln", "sqrt"].includes(n.name) || hasRestrictedDomain(n.x);
    case "bin": {
      if (n.op === "/" && !(isNum(n.r) && !isZeroN(n.r))) return true;
      if (n.op === "^" && isNum(n.r) && n.r.q.d === 1n && n.r.q.n <= 0n && !(isNum(n.l) && !isZeroN(n.l))) return true;
      return hasRestrictedDomain(n.l) || hasRestrictedDomain(n.r);
    }
  }
}

const add = (a: Node, b: Node): Node => isZeroN(a) ? b : isZeroN(b) ? a : isNum(a) && isNum(b) ? numQ(qAdd(a.q, b.q)) : { t: "bin", op: "+", l: a, r: b };
const neg = (a: Node): Node => isNum(a) ? numQ(qNeg(a.q)) : a.t === "neg" ? a.x : { t: "neg", x: a };
const sub = (a: Node, b: Node): Node => isZeroN(b) ? a : isZeroN(a) ? neg(b) : isNum(a) && isNum(b) ? numQ(qAdd(a.q, qNeg(b.q))) : { t: "bin", op: "-", l: a, r: b };
const mul = (a: Node, b: Node): Node => {
  if (isZeroN(a) && !hasRestrictedDomain(b) || isZeroN(b) && !hasRestrictedDomain(a)) return ZERO;
  if (isOneN(a)) return b;
  if (isOneN(b)) return a;
  if (isNum(a) && isNum(b)) return numQ(qMul(a.q, b.q));
  // keep numeric coefficients folded and in front: 3 * (2 * x) -> 6 * x, x * 3 -> 3 * x
  if (isNum(b)) return mul(b, a);
  if (isNum(a) && b.t === "bin" && b.op === "*" && isNum(b.l)) return mul(numQ(qMul(a.q, b.l.q)), b.r);
  if (a.t === "bin" && a.op === "*" && isNum(a.l) && !isNum(b)) return mul(a.l, mul(a.r, b));
  return { t: "bin", op: "*", l: a, r: b };
};
const div = (a: Node, b: Node): Node => isOneN(b) ? a : isZeroN(a) && isNum(b) && !isZeroN(b) ? ZERO : { t: "bin", op: "/", l: a, r: b };
const pw = (a: Node, b: Node): Node => isZeroN(b) && isNum(a) && !isZeroN(a) ? ONE : isOneN(b) ? a : { t: "bin", op: "^", l: a, r: b };
const fn = (name: string, x: Node): Node => ({ t: "fn", name, x });

export function freeVars(n: Node, out: Set<string> = new Set()): Set<string> {
  switch (n.t) {
    case "var": out.add(n.name); break;
    case "neg": freeVars(n.x, out); break;
    case "bin": freeVars(n.l, out); freeVars(n.r, out); break;
    case "fn": freeVars(n.x, out); break;
  }
  return out;
}
const hasConst = (n: Node, name: string): boolean => n.t === "const" ? n.name === name : n.t === "neg" ? hasConst(n.x, name) : n.t === "bin" ? hasConst(n.l, name) || hasConst(n.r, name) : n.t === "fn" ? hasConst(n.x, name) : false;
const hasFn = (n: Node): boolean => n.t === "fn" ? true : n.t === "neg" ? hasFn(n.x) : n.t === "bin" ? hasFn(n.l) || hasFn(n.r) : false;

/* ======================= printing ======================= */

const fmtQ = (v: Q) => v.d === 1n ? v.n.toString() : "(" + v.n.toString() + "/" + v.d.toString() + ")";
export function toStr(n: Node, parent = 0): string {
  // parent precedence: 1 = + -, 2 = * /, 3 = unary minus, 4 = ^
  switch (n.t) {
    case "num": { const s = fmtQ(n.q); return n.q.n < 0n && parent > 1 && n.q.d === 1n ? "(" + s + ")" : s; }
    case "var": return n.name;
    case "const": return n.name;
    case "neg": { const s = "-" + toStr(n.x, 3); return parent > 1 ? "(" + s + ")" : s; }
    case "fn": return n.name + "(" + toStr(n.x, 0) + ")";
    case "bin": {
      const prec = n.op === "+" || n.op === "-" ? 1 : n.op === "*" || n.op === "/" ? 2 : 4;
      const l = toStr(n.l, n.op === "^" ? 5 : prec);
      const r = toStr(n.r, n.op === "^" ? 4 : n.op === "-" || n.op === "/" ? prec + 1 : prec);
      const s = n.op === "^" ? l + "^" + r : l + " " + n.op + " " + r;
      return prec < parent ? "(" + s + ")" : s;
    }
  }
}

/* ======================= parser ======================= */

type Tok = { k: "num" | "id" | "op" | "(" | ")" | ","; v: string; sp: boolean; glued?: boolean };
const FUNCS = ["arcsin", "arccos", "arctan", "sinh", "cosh", "tanh", "sqrt", "sin", "cos", "tan", "cot", "sec", "csc", "asin", "acos", "atan", "exp", "abs", "ln", "log"];
const FN_ALIAS: Record<string, string> = { arcsin: "asin", arccos: "acos", arctan: "atan" };
const PREFIXES = [...FUNCS, "pi", "inf"].sort((a, b) => b.length - a.length);

function tokenize(src: string): Tok[] | null {
  const toks: Tok[] = [];
  let i = 0, sp = false;
  while (i < src.length) {
    const c = src[i];
    if (c === " " || c === "\t") { sp = true; i++; continue; }
    if (/[0-9.]/.test(c)) {
      const m = /^(?:\d+\.?\d*|\.\d+)/.exec(src.slice(i));
      if (!m) return null;
      toks.push({ k: "num", v: m[0].endsWith(".") ? m[0].slice(0, -1) : m[0], sp }); i += m[0].length; sp = false; continue;
    }
    if (/[A-Za-z]/.test(c)) {
      const m = /^[A-Za-z]+/.exec(src.slice(i))![0];
      let j = 0, first = true;
      const unknownWord = m.length >= 3 && !PREFIXES.some(p => m.toLowerCase().includes(p));
      while (j < m.length) {
        const low = m.slice(j).toLowerCase();
        const hit = PREFIXES.find(p => low.startsWith(p));
        if (hit) { toks.push({ k: "id", v: hit, sp: first ? sp : false }); j += hit.length; }
        else { toks.push({ k: "id", v: m[j], sp: first ? sp : false, glued: unknownWord }); j += 1; }
        first = false;
      }
      i += m.length; sp = false; continue;
    }
    if ("+-*/^".includes(c)) { toks.push({ k: "op", v: c, sp }); i++; sp = false; continue; }
    if (c === "(") { toks.push({ k: "(", v: c, sp }); i++; sp = false; continue; }
    if (c === ")") { toks.push({ k: ")", v: c, sp }); i++; sp = false; continue; }
    if (c === ",") { toks.push({ k: ",", v: c, sp }); i++; sp = false; continue; }
    return null; // any other character: not a clean expression
  }
  return toks;
}

export type Parsed = { ast: Node; ambiguous: boolean; reason: string };

export function parseExpr(src: string): Parsed | null {
  const toks = tokenize(String(src || "").trim());
  if (!toks || !toks.length || toks.length > 400) return null;
  let p = 0, ambiguous = false, reason = "";
  const flag = (why: string) => { ambiguous = true; if (!reason) reason = why; };
  if (toks.some(t => t.glued)) flag("كلمة أو اسم دالة غير معروف");
  const peek = () => toks[p];
  const startsAtom = (t?: Tok) => !!t && (t.k === "num" || t.k === "id" || t.k === "(");
  const isFuncTok = (t?: Tok) => !!t && t.k === "id" && FUNCS.includes(t.v);

  function expr(): Node {
    let v = term();
    while (peek() && peek().k === "op" && (peek().v === "+" || peek().v === "-")) {
      const op = toks[p++].v;
      const r = term();
      v = op === "+" ? add(v, r) : sub(v, r);
    }
    return v;
  }
  function term(): Node {
    let v = unary();
    let lastDiv = false;
    for (;;) {
      const t = peek();
      if (!t) break;
      if (t.k === "op" && (t.v === "*" || t.v === "/")) {
        p++;
        const r = unary();
        v = t.v === "*" ? mul(v, r) : div(v, r);
        lastDiv = t.v === "/";
        continue;
      }
      if (startsAtom(t)) {
        if (lastDiv) flag("قسمة متبوعة بضرب ضمني مثل a/bc");
        const r = unary();
        v = mul(v, r);
        continue;
      }
      break;
    }
    return v;
  }
  function unary(): Node {
    const t = peek();
    if (t && t.k === "op" && t.v === "-") { p++; return neg(unary()); }
    if (t && t.k === "op" && t.v === "+") { p++; return unary(); }
    return power();
  }
  function power(): Node {
    const base = atom();
    const t = peek();
    if (t && t.k === "op" && t.v === "^") {
      p++;
      const e = unary();
      const nxt = peek();
      if (base.t === "const" && base.name === "e" && nxt && startsAtom(nxt) && !nxt.sp && (nxt.k === "id" || nxt.k === "num")) flag("أس e متبوع بحد ملاصق مثل e^2x");
      return pw(base, e);
    }
    return base;
  }
  function tightArg(): Node {
    // argument of a function written without parentheses: sin x, cos 2x, ln x. Stops at whitespace.
    let v = argAtom();
    for (;;) {
      const t = peek();
      if (t && startsAtom(t) && !t.sp && !isFuncTok(t)) { v = mul(v, argAtom()); continue; }
      break;
    }
    const t = peek();
    if (t && t.k === "op" && t.v === "^") flag("دالة بلا أقواس متبوعة بأس مثل sin x^2");
    return v;
  }
  function argAtom(): Node {
    const t = peek();
    if (t && t.k === "op" && t.v === "-") { p++; return neg(argAtom()); }
    const a = atom();
    const n = peek();
    if (n && n.k === "op" && n.v === "^" && !n.sp) { p++; flag("دالة بلا أقواس متبوعة بأس مثل sin x^2"); return pw(a, unary()); }
    return a;
  }
  function atom(): Node {
    const t = toks[p];
    if (!t) throw new Error("eof");
    if (t.k === "num") { p++; return numQ(qFromLiteral(t.v)); }
    if (t.k === "(") {
      p++;
      const v = expr();
      if (!peek() || peek().k !== ")") throw new Error("paren");
      p++;
      return v;
    }
    if (t.k === "id") {
      p++;
      if (t.v === "pi") return { t: "const", name: "pi" };
      if (t.v === "e") return { t: "const", name: "e" };
      if (t.v === "inf") return { t: "const", name: "inf" };
      if (FUNCS.includes(t.v)) {
        let name = FN_ALIAS[t.v] || t.v;
        if (name === "log") flag("log بدون أساس (10 أم e؟)");
        let exponent: Node | null = null;
        const n = peek();
        if (n && n.k === "op" && n.v === "^") {
          p++;
          exponent = unary();
          if (isNum(exponent) && exponent.q.n === -1n && exponent.q.d === 1n && ["sin", "cos", "tan"].includes(name)) { name = "a" + name; exponent = null; }
        }
        let arg: Node;
        if (peek() && peek().k === "(") {
          p++;
          arg = expr();
          if (peek() && peek().k === ",") throw new Error("multi_arg");
          if (!peek() || peek().k !== ")") throw new Error("paren");
          p++;
        } else arg = tightArg();
        const call = fn(name, arg);
        return exponent ? pw(call, exponent) : call;
      }
      if (/^[fghFGH]$/.test(t.v) && peek() && peek().k === "(" && !peek().sp) flag("دالة غير معرّفة مثل f(x)");
      return { t: "var", name: t.v };
    }
    throw new Error("unexpected");
  }

  try {
    const ast = expr();
    if (p !== toks.length) return null;
    return { ast, ambiguous, reason };
  } catch { return null; }
}

/* ======================= numeric evaluation ======================= */

export type Env = Record<string, number>;
const NaNs = Number.NaN;

export function evalNode(n: Node, env: Env): number {
  switch (n.t) {
    case "num": return qNum(n.q);
    case "var": { const v = env[n.name]; return v === undefined ? NaNs : v; }
    case "const": return n.name === "pi" ? Math.PI : n.name === "e" ? Math.E : Infinity;
    case "neg": return -evalNode(n.x, env);
    case "bin": {
      const a = evalNode(n.l, env), b = evalNode(n.r, env);
      switch (n.op) {
        case "+": return a + b;
        case "-": return a - b;
        case "*": return a * b;
        case "/": return b === 0 ? NaNs : a / b;
        case "^": {
          if (a < 0 && !Number.isInteger(b)) return NaNs;
          if (a === 0 && b <= 0) return NaNs;
          return Math.pow(a, b);
        }
      }
      return NaNs;
    }
    case "fn": {
      const x = evalNode(n.x, env);
      switch (n.name) {
        case "sin": return Math.sin(x);
        case "cos": return Math.cos(x);
        case "tan": return Math.abs(Math.cos(x)) < 1e-12 ? NaNs : Math.tan(x);
        case "cot": return Math.abs(Math.sin(x)) < 1e-12 ? NaNs : 1 / Math.tan(x);
        case "sec": return Math.abs(Math.cos(x)) < 1e-12 ? NaNs : 1 / Math.cos(x);
        case "csc": return Math.abs(Math.sin(x)) < 1e-12 ? NaNs : 1 / Math.sin(x);
        case "asin": return x < -1 || x > 1 ? NaNs : Math.asin(x);
        case "acos": return x < -1 || x > 1 ? NaNs : Math.acos(x);
        case "atan": return Math.atan(x);
        case "sinh": return Math.sinh(x);
        case "cosh": return Math.cosh(x);
        case "tanh": return Math.tanh(x);
        case "exp": return Math.exp(x);
        case "ln": return x <= 0 ? NaNs : Math.log(x);
        case "sqrt": return x < 0 ? NaNs : Math.sqrt(x);
        case "abs": return Math.abs(x);
        default: return NaNs; // "log" (ambiguous base) and anything unknown
      }
    }
  }
}

/* ======================= symbolic differentiation ======================= */

export function diff(n: Node, v: string): Node {
  switch (n.t) {
    case "num": case "const": return ZERO;
    case "var": return n.name === v ? ONE : ZERO;
    case "neg": return neg(diff(n.x, v));
    case "bin": {
      const { l, r } = n;
      const dl = diff(l, v), dr = diff(r, v);
      switch (n.op) {
        case "+": return add(dl, dr);
        case "-": return sub(dl, dr);
        case "*": return add(mul(dl, r), mul(l, dr));
        case "/": return div(sub(mul(dl, r), mul(l, dr)), pw(r, num(2)));
        case "^": {
          const rHas = freeVars(r).has(v), lHas = freeVars(l).has(v);
          if (!rHas) return mul(mul(r, pw(l, sub(r, ONE))), dl);
          if (!lHas) return mul(l.t === "const" && l.name === "e" ? n : mul(n, fn("ln", l)), dr);
          return mul(n, add(mul(dr, fn("ln", l)), div(mul(r, dl), l)));
        }
      }
      return ZERO;
    }
    case "fn": {
      const u = n.x, du = diff(u, v);
      if (isZeroN(du)) return ZERO;
      let outer: Node;
      switch (n.name) {
        case "sin": outer = fn("cos", u); break;
        case "cos": outer = neg(fn("sin", u)); break;
        case "tan": outer = div(ONE, pw(fn("cos", u), num(2))); break;
        case "cot": outer = neg(div(ONE, pw(fn("sin", u), num(2)))); break;
        case "sec": outer = mul(fn("sec", u), fn("tan", u)); break;
        case "csc": outer = neg(mul(fn("csc", u), fn("cot", u))); break;
        case "asin": outer = div(ONE, fn("sqrt", sub(ONE, pw(u, num(2))))); break;
        case "acos": outer = neg(div(ONE, fn("sqrt", sub(ONE, pw(u, num(2)))))); break;
        case "atan": outer = div(ONE, add(ONE, pw(u, num(2)))); break;
        case "sinh": outer = fn("cosh", u); break;
        case "cosh": outer = fn("sinh", u); break;
        case "tanh": outer = div(ONE, pw(fn("cosh", u), num(2))); break;
        case "exp": outer = n; break;
        case "ln": outer = div(ONE, u); break;
        case "sqrt": outer = div(ONE, mul(num(2), n)); break;
        case "abs": outer = div(u, n); break;
        default: throw new Error("cannot_differentiate_" + n.name);
      }
      return mul(outer, du);
    }
  }
}

/* ======================= exact polynomial / rational arithmetic ======================= */

type Mono = [string, number][]; // sorted by variable name
type Poly = Map<string, { c: Q; m: Mono }>;
const monoKey = (m: Mono) => m.map(([v, e]) => v + ":" + e).join("|");
const polyConst = (c: Q): Poly => { const p: Poly = new Map(); if (!qZero(c)) p.set("", { c, m: [] }); return p; };
const polyVar = (v: string): Poly => new Map([[v + ":1", { c: q(1n), m: [[v, 1]] as Mono }]]);
const MAX_TERMS = 4000;

function pAdd(a: Poly, b: Poly): Poly {
  const out: Poly = new Map(a);
  for (const [k, t] of b) {
    const cur = out.get(k);
    if (!cur) out.set(k, t);
    else { const c = qAdd(cur.c, t.c); if (qZero(c)) out.delete(k); else out.set(k, { c, m: cur.m }); }
  }
  return out;
}
const pNeg = (a: Poly): Poly => new Map([...a].map(([k, t]) => [k, { c: qNeg(t.c), m: t.m }] as [string, { c: Q; m: Mono }]));
function pMul(a: Poly, b: Poly): Poly {
  if (a.size * b.size > 250000) throw new Error("too_big");
  const out: Poly = new Map();
  for (const ta of a.values()) for (const tb of b.values()) {
    const e = new Map<string, number>();
    for (const [v, x] of ta.m) e.set(v, (e.get(v) || 0) + x);
    for (const [v, x] of tb.m) e.set(v, (e.get(v) || 0) + x);
    const m = [...e].sort((x, y) => x[0] < y[0] ? -1 : 1) as Mono;
    const k = monoKey(m), c = qMul(ta.c, tb.c), cur = out.get(k);
    if (!cur) out.set(k, { c, m });
    else { const s = qAdd(cur.c, c); if (qZero(s)) out.delete(k); else out.set(k, { c: s, m }); }
  }
  if (out.size > MAX_TERMS) throw new Error("too_big");
  return out;
}
function pPow(a: Poly, e: number): Poly {
  let out = polyConst(q(1n));
  for (let i = 0; i < e; i++) out = pMul(out, a);
  return out;
}
type Rat = { num: Poly; den: Poly };

/** Convert to an exact rational function, or null when the expression has transcendental functions or symbolic exponents. */
export function toRational(n: Node): Rat | null {
  const one = polyConst(q(1n));
  switch (n.t) {
    case "num": return { num: polyConst(n.q), den: one };
    case "var": return { num: polyVar(n.name), den: one };
    case "const": return n.name === "inf" ? null : { num: polyVar(n.name), den: one }; // pi and e behave as independent symbols
    case "neg": { const r = toRational(n.x); return r && { num: pNeg(r.num), den: r.den }; }
    case "fn": return null;
    case "bin": {
      if (n.op === "^") {
        if (!isNum(n.r) || n.r.q.d !== 1n || n.r.q.n > 12n || n.r.q.n < -12n) return null;
        const a = toRational(n.l);
        if (!a) return null;
        const e = Number(n.r.q.n);
        if (e >= 0) return { num: pPow(a.num, e), den: pPow(a.den, e) };
        return a.num.size === 0 ? null : { num: pPow(a.den, -e), den: pPow(a.num, -e) };
      }
      const a = toRational(n.l), b = toRational(n.r);
      if (!a || !b) return null;
      switch (n.op) {
        case "+": return { num: pAdd(pMul(a.num, b.den), pMul(b.num, a.den)), den: pMul(a.den, b.den) };
        case "-": return { num: pAdd(pMul(a.num, b.den), pNeg(pMul(b.num, a.den))), den: pMul(a.den, b.den) };
        case "*": return { num: pMul(a.num, b.num), den: pMul(a.den, b.den) };
        case "/": return b.num.size === 0 ? null : { num: pMul(a.num, b.den), den: pMul(a.den, b.num) };
      }
    }
  }
  return null;
}
export function polyToStr(p: Poly): string {
  if (!p.size) return "0";
  const terms = [...p.values()].sort((a, b) => b.m.reduce((s, x) => s + x[1], 0) - a.m.reduce((s, x) => s + x[1], 0));
  return terms.map((t, i) => {
    const mono = t.m.map(([v, e]) => e === 1 ? v : v + "^" + e).join("*");
    const mag = t.c.n < 0n ? qNeg(t.c) : t.c;
    const coef = mono && mag.n === 1n && mag.d === 1n ? "" : fmtQ(mag) + (mono ? "*" : "");
    const body = coef + mono;
    return (t.c.n < 0n ? (i ? " - " : "-") : (i ? " + " : "")) + body;
  }).join("");
}
const nonZeroConstant = (p: Poly) => p.size === 1 && p.has("");

/** Coefficients (index = degree) when `p` involves only variable v. */
function uni(p: Poly, v: string): Q[] | null {
  let deg = 0;
  for (const t of p.values()) {
    if (t.m.length > 1 || (t.m.length === 1 && t.m[0][0] !== v)) return null;
    if (t.m.length === 1) deg = Math.max(deg, t.m[0][1]);
  }
  const out: Q[] = Array.from({ length: deg + 1 }, () => q(0n));
  for (const t of p.values()) out[t.m.length ? t.m[0][1] : 0] = t.c;
  return out;
}

/* ======================= results ======================= */

export type Verdict = "verified" | "refuted" | "unverified";
export type CheckResult = {
  verdict: Verdict;
  method: "exact" | "numeric" | "none";
  detail: string;          // Arabic, safe to show to a student
  expected?: string;       // what the engine computed instead (when refuted)
  counterexample?: Record<string, number>;
  reason?: string;         // machine-readable reason for "unverified"
};
const unverified = (reason: string, detail = ""): CheckResult => ({ verdict: "unverified", method: "none", reason, detail: detail || reason });
const R = (x: number) => { const a = Math.abs(x); return a !== 0 && (a >= 1e9 || a < 1e-6) ? x.toExponential(4) : String(Number(x.toFixed(6))); };
const closeNum = (a: number, b: number, rel = 1e-9) => Math.abs(a - b) <= rel * (1 + Math.abs(a) + Math.abs(b));

function rng(seed: number) { let s = seed >>> 0; return () => { s = (s + 0x6D2B79F5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const POOL = [0.37, -1.21, 2.13, 0.91, -0.53, 1.77, 3.1, -2.4, 0.15, 1.3, 4.2, 0.73, -3.3, 2.9, 0.58, 1.02, -0.87, 2.51, 0.29, 1.61, -1.9, 3.7, 0.44, 5.3];

function samplePoints(vars: string[], count: number, seed = 7): Env[] {
  const r = rng(seed), pts: Env[] = [];
  for (let i = 0; i < count; i++) {
    const env: Env = {};
    vars.forEach((v, j) => { env[v] = i < POOL.length ? POOL[(i * 3 + j * 5) % POOL.length] + (j ? 0.013 * j : 0) : (r() * 8 - 3) ; });
    pts.push(env);
  }
  return pts;
}

/* ======================= identity ======================= */

function domainSignature(n: Node, out: Set<string> = new Set()): Set<string> {
  switch (n.t) {
    case "num": case "var": case "const": break;
    case "neg": domainSignature(n.x, out); break;
    case "fn": {
      if (n.name === "ln") out.add("positive:" + toStr(n.x));
      else if (n.name === "sqrt") out.add("nonnegative:" + toStr(n.x));
      else if (n.name === "asin" || n.name === "acos") out.add("unit_interval:" + toStr(n.x));
      else if (["tan", "cot", "sec", "csc"].includes(n.name)) out.add("trig_domain:" + n.name + ":" + toStr(n.x));
      domainSignature(n.x, out);
      break;
    }
    case "bin": {
      if (n.op === "/") {
        if (isZeroN(n.r)) out.add("empty_denominator:0");
        else if (!(isNum(n.r) && !isZeroN(n.r))) out.add("nonzero:" + toStr(n.r));
      }
      if (n.op === "^" && isNum(n.r) && n.r.q.d === 1n && n.r.q.n <= 0n && !(isNum(n.l) && !isZeroN(n.l))) {
        out.add("nonzero:" + toStr(n.l));
      }
      domainSignature(n.l, out); domainSignature(n.r, out); break;
    }
  }
  return out;
}

function comparableDomainSignature(n: Node): string {
  const entries = domainSignature(n);
  // ln(x) already restricts x to positive values, so an added x != 0 condition is redundant.
  for (const item of [...entries]) if (item.startsWith("positive:")) entries.delete("nonzero:" + item.slice("positive:".length));
  return [...entries].sort().join("|");
}

export function checkIdentityAst(A: Node, B: Node): CheckResult {
  const domainA = comparableDomainSignature(A), domainB = comparableDomainSignature(B);
  const domainMismatch = domainA !== domainB;
  const vars = [...new Set([...freeVars(A), ...freeVars(B)])].sort();
  // A domain mismatch must never be used to certify equality. It also must not hide a
  // genuine counterexample on the intersection of the two domains: refute only when
  // both sides are finite at the same deterministic sample point and differ there.
  if (domainMismatch) {
    const points = vars.length ? samplePoints(vars, 120) : [{}];
    for (const env of points) {
      const a = evalNode(A, env), b = evalNode(B, env);
      if (Number.isFinite(a) && Number.isFinite(b) && !closeNum(a, b, vars.length ? 1e-8 : 1e-9)) {
        return { verdict: "refuted", method: "numeric", detail: "وجد المحرك نقطة صالحة للطرفين تعطي قيمتين مختلفتين؛ اختلاف مجال التعريف يمنع التصديق ولا يمنع إثبات التناقض.", counterexample: env, expected: "الطرف الأيسر = " + R(a) + " والأيمن = " + R(b) };
      }
    }
    return unverified("domain_mismatch", "لم يثبت تطابق مجال تعريف الطرفين؛ لا يمكن اعتماد المتطابقة دون دليل، ولم تُوجد نقطة مشتركة كافية لإثبات التناقض.");
  }
  const symbolic = hasConst(A, "pi") || hasConst(B, "pi") || hasConst(A, "e") || hasConst(B, "e");
  let exactDifferent: Poly | null = null;
  try {
    const ra = toRational(A), rb = toRational(B);
    if (ra && rb) {
      const d = pAdd(pMul(ra.num, rb.den), pNeg(pMul(rb.num, ra.den)));
      if (!d.size) return { verdict: "verified", method: "exact", detail: "المتطابقة صحيحة (تحقق جبري دقيق)." };
      if (vars.length || !symbolic) exactDifferent = d;
    }
  } catch { /* too big: fall back to numeric */ }
  if (exactDifferent && vars.length) {
    // Exact algebra says the two sides differ as rational functions. Produce a concrete counterexample for the message.
    const pts = samplePoints(vars, 30);
    for (const env of pts) {
      const a = evalNode(A, env), b = evalNode(B, env);
      if (Number.isFinite(a) && Number.isFinite(b) && !closeNum(a, b, 1e-9)) {
        return { verdict: "refuted", method: "exact", detail: "الطرفان غير متساويين جبريًا.", counterexample: env, expected: "الفرق (الطرف الأيسر − الأيمن) = " + polyToStr(exactDifferent) };
      }
    }
    return { verdict: "refuted", method: "exact", detail: "الطرفان غير متساويان جبريًا.", expected: "الفرق (الطرف الأيسر − الأيمن) = " + polyToStr(exactDifferent) };
  }
  // Numeric path (functions, or constants such as pi).
  const pts = vars.length ? samplePoints(vars, 60) : [{}];
  let valid = 0, domainMismatchCount = 0;
  for (const env of pts) {
    const a = evalNode(A, env), b = evalNode(B, env);
    const fa = Number.isFinite(a), fb = Number.isFinite(b);
    if (fa !== fb) { domainMismatchCount++; continue; }
    if (!fa) continue;
    valid++;
    if (!closeNum(a, b, vars.length ? 1e-8 : 1e-9)) {
      return { verdict: "refuted", method: "numeric", detail: "الطرفان يعطيان قيمتين مختلفتين.", counterexample: env, expected: "الطرف الأيسر = " + R(a) + " والأيمن = " + R(b) };
    }
    if (valid >= 25) break;
  }
  const need = vars.length ? 8 : 1;
  if (valid < need) return unverified(domainMismatchCount ? "domain_mismatch" : "insufficient_domain", "تعذر اختيار نقاط اختبار صالحة.");
  if (domainMismatchCount > valid) return unverified("domain_mismatch", "مجال الطرفين مختلف؛ لا يمكن الحكم.");
  return { verdict: "verified", method: "numeric", detail: vars.length ? "المتطابقة متسقة عددياً عند " + valid + " نقطة (ليست برهاناً رمزياً)." : "القيمتان متطابقتان عددياً." };
}

export function checkIdentity(lhs: string, rhs: string): CheckResult {
  const A = parseExpr(lhs), B = parseExpr(rhs);
  if (!A || !B) return unverified("parse_failed", "تعذر قراءة الصيغة.");
  if (A.ambiguous || B.ambiguous) return unverified("ambiguous_notation", A.reason || B.reason);
  return checkIdentityAst(A.ast, B.ast);
}

/** Numeric equality with the rounding tolerance a student would use ("√2 = 1.414"). `claimed` is the literal as written. */
export function checkNumeric(expr: string, claimed: string): CheckResult {
  const A = parseExpr(expr), B = parseExpr(claimed);
  if (!A || !B) return unverified("parse_failed");
  if (A.ambiguous || B.ambiguous) return unverified("ambiguous_notation", A.reason || B.reason);
  if (freeVars(A.ast).size || freeVars(B.ast).size) return unverified("has_variables");
  const exact = checkIdentityAst(A.ast, B.ast);
  if (exact.verdict === "verified") return exact;
  const a = evalNode(A.ast, {}), b = evalNode(B.ast, {});
  if (!Number.isFinite(a) || !Number.isFinite(b)) return unverified("not_finite");
  const dec = /\.(\d+)\s*$/.exec(claimed.trim());
  if (dec) {
    const k = dec[1].length;
    const unit = Math.pow(10, -k);
    const scalePow = Math.pow(10, k);
    const exactAtPrecision = Math.abs(a * scalePow - Math.round(a * scalePow)) <= 1e-9 * Math.max(1, Math.abs(a * scalePow));
    if (exactAtPrecision) {
      if (Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a))) return { verdict: "verified", method: "numeric", detail: "القيمتان متطابقتان." };
    } else if (Math.abs(a - b) <= 0.500001 * unit || (Math.abs(a) > Math.abs(b) && Math.abs(a - b) < unit * 0.999999)) {
      return { verdict: "verified", method: "numeric", detail: "القيمة صحيحة بالتقريب المكتوب." };
    }
  }
  if (closeNum(a, b, 1e-9)) return { verdict: "verified", method: "numeric", detail: "القيمتان متطابقتان." };
  return { verdict: "refuted", method: "numeric", detail: "الناتج غير صحيح.", expected: "القيمة الصحيحة = " + R(a) };
}

/* ======================= derivative / antiderivative ======================= */

export function checkDerivative(expr: string, wrt: string, result: string, order = 1): CheckResult {
  const F = parseExpr(expr), G = parseExpr(result);
  if (!F || !G) return unverified("parse_failed", "تعذر قراءة الدالة أو النتيجة.");
  if (F.ambiguous || G.ambiguous) return unverified("ambiguous_notation", F.reason || G.reason);
  let d: Node;
  try { d = F.ast; for (let i = 0; i < order; i++) d = diff(d, wrt); } catch (e) { return unverified("cannot_differentiate", "دالة غير مدعومة في الاشتقاق الآلي."); }
  const cmp = checkIdentityAst(d, G.ast);
  if (cmp.verdict === "refuted") {
    return { ...cmp, detail: "المشتقة المكتوبة غير صحيحة.", expected: "المشتقة الصحيحة = " + toStr(d) };
  }
  return cmp.verdict === "verified" ? { ...cmp, detail: "المشتقة صحيحة." } : cmp;
}

export function checkAntiderivative(integrand: string, wrt: string, result: string): CheckResult {
  const f = parseExpr(integrand), F = parseExpr(result);
  if (!f || !F) return unverified("parse_failed");
  if (f.ambiguous || F.ambiguous) return unverified("ambiguous_notation", f.reason || F.reason);
  let dF: Node;
  try { dF = diff(F.ast, wrt); } catch { return unverified("cannot_differentiate"); }
  const cmp = checkIdentityAst(dF, f.ast);
  if (cmp.verdict === "refuted") return { ...cmp, detail: "مشتقة الناتج لا تساوي الدالة المراد تكاملها، فالتكامل غير صحيح." , expected: "اشتقاق الناتج المكتوب يعطي " + toStr(dF) };
  return cmp.verdict === "verified" ? { ...cmp, detail: "التكامل صحيح (اشتقاق الناتج يعيد الدالة الأصلية)." } : cmp;
}

/* ======================= numeric calculus ======================= */

// 20-point Gauss–Legendre nodes/weights are computed once.
const GL = (() => {
  const n = 20, x: number[] = [], w: number[] = [];
  for (let i = 0; i < n; i++) {
    let z = Math.cos(Math.PI * (i + 0.75) / (n + 0.5)), pp = 1;
    for (let it = 0; it < 100; it++) {
      let p1 = 1, p2 = 0;
      for (let j = 0; j < n; j++) { const p3 = p2; p2 = p1; p1 = ((2 * j + 1) * z * p2 - j * p3) / (j + 1); }
      pp = n * (z * p1 - p2) / (z * z - 1);
      const z1 = z; z = z1 - p1 / pp;
      if (Math.abs(z - z1) < 1e-15) break;
    }
    x.push(z); w.push(2 / ((1 - z * z) * pp * pp));
  }
  return { x, w };
})();

function gauss(f: (x: number) => number, a: number, b: number, panels: number): number {
  const h = (b - a) / panels;
  let s = 0;
  for (let p = 0; p < panels; p++) {
    const lo = a + p * h, mid = lo + h / 2, half = h / 2;
    for (let i = 0; i < GL.x.length; i++) s += GL.w[i] * half * f(mid + half * GL.x[i]);
  }
  return s;
}

export function integrateNumeric(f: (x: number) => number, a: number, b: number): { value: number; stable: boolean } {
  if (a === b) return { value: 0, stable: true };
  let sign = 1;
  if (a > b) { [a, b] = [b, a]; sign = -1; }
  let g = f, lo = a, hi = b;
  if (!Number.isFinite(a) || !Number.isFinite(b)) {
    // x = t/(1-t^2) maps (-1,1) onto the real line; half-infinite ranges use x = t/(1-t) on (0,1).
    if (!Number.isFinite(a) && !Number.isFinite(b)) { g = t => { const x = t / (1 - t * t), dx = (1 + t * t) / Math.pow(1 - t * t, 2); return f(x) * dx; }; lo = -1; hi = 1; }
    else if (!Number.isFinite(b)) { const a0 = a; g = t => { const x = a0 + t / (1 - t), dx = 1 / Math.pow(1 - t, 2); return f(x) * dx; }; lo = 0; hi = 1; }
    else { const b0 = b; g = t => { const x = b0 - t / (1 - t), dx = 1 / Math.pow(1 - t, 2); return f(x) * dx; }; lo = 0; hi = 1; }
  }
  const v1 = gauss(g, lo, hi, 16), v2 = gauss(g, lo, hi, 64);
  const stable = Number.isFinite(v1) && Number.isFinite(v2) && Math.abs(v1 - v2) <= 1e-7 * (1 + Math.abs(v2));
  return { value: sign * v2, stable };
}

export function checkDefiniteIntegral(integrand: string, wrt: string, lower: string, upper: string, result: string): CheckResult {
  const f = parseExpr(integrand), lo = parseExpr(lower), hi = parseExpr(upper), res = parseExpr(result);
  if (!f || !lo || !hi || !res) return unverified("parse_failed");
  if ([f, lo, hi, res].some(x => x.ambiguous)) return unverified("ambiguous_notation");
  if (freeVars(f.ast).size > 1 || [lo, hi, res].some(x => freeVars(x.ast).size)) return unverified("has_free_parameters");
  const a = evalNode(lo.ast, {}), b = evalNode(hi.ast, {}), claimed = evalNode(res.ast, {});
  if (Number.isNaN(a) || Number.isNaN(b) || !Number.isFinite(claimed)) return unverified("not_numeric");
  const v = [...freeVars(f.ast)][0] || wrt;
  const { value, stable } = integrateNumeric(x => evalNode(f.ast, { [v]: x }), a, b);
  if (!stable || !Number.isFinite(value)) return unverified("integral_not_converged", "التكامل العددي لم يستقر (ربما توجد نقطة شاذة).");
  const dec = /\.(\d+)\s*$/.exec(result.trim());
  const tol = dec ? Math.pow(10, -dec[1].length) * 1.0000001 : 1e-6 * (1 + Math.abs(value));
  if (Math.abs(value - claimed) <= tol) return { verdict: "verified", method: "numeric", detail: "قيمة التكامل المحدد صحيحة (تحقق عددي)." };
  return { verdict: "refuted", method: "numeric", detail: "قيمة التكامل المحدد غير صحيحة.", expected: "القيمة العددية الصحيحة ≈ " + R(value) };
}

/** Numeric limit estimate. Returns null when the sequence does not settle. */
export function estimateLimit(f: (x: number) => number, point: number, dir: "both" | "+" | "-"): { value: number; kind: "finite" | "inf" | "-inf" } | null {
  const side = (s: number): { value: number; kind: "finite" | "inf" | "-inf" } | null => {
    if (!Number.isFinite(point)) {
      const seq = [1e2, 1e3, 1e4, 1e5, 1e6].map(m => f(point > 0 ? m : -m));
      return settle(seq);
    }
    const seq = [1e-2, 1e-3, 1e-4, 1e-5, 1e-6].map(h => f(point + s * h));
    return settle(seq);
  };
  const settle = (seq: number[]): { value: number; kind: "finite" | "inf" | "-inf" } | null => {
    if (seq.some(x => Number.isNaN(x))) return null;
    const tail = seq.slice(-3);
    if (tail[2] > 1e5 && tail[2] > tail[1] && tail[1] > tail[0]) return { value: Infinity, kind: "inf" };
    if (tail[2] < -1e5 && tail[2] < tail[1] && tail[1] < tail[0]) return { value: -Infinity, kind: "-inf" };
    // choose the most stable consecutive pair (cancellation hurts the smallest steps)
    let best = Infinity, val = NaN;
    for (let i = 1; i < seq.length; i++) {
      const d = Math.abs(seq[i] - seq[i - 1]);
      if (d < best) { best = d; val = seq[i]; }
    }
    if (!Number.isFinite(val) || best > 1e-4 * (1 + Math.abs(val))) return null;
    return { value: val, kind: "finite" };
  };
  if (!Number.isFinite(point)) return side(1);
  if (dir === "+") return side(1);
  if (dir === "-") return side(-1);
  const l = side(-1), r = side(1);
  if (!l || !r) return null;
  if (l.kind !== r.kind) return null;
  if (l.kind === "finite" && Math.abs(l.value - r.value) > 1e-3 * (1 + Math.abs(l.value))) return null; // one-sided limits differ
  return l.kind === "finite" ? { value: (l.value + r.value) / 2, kind: "finite" } : l;
}

export function checkLimit(expr: string, wrt: string, point: string, dir: "both" | "+" | "-", result: string): CheckResult {
  const f = parseExpr(expr), p = parseExpr(point), res = parseExpr(result);
  if (!f || !p || !res) return unverified("parse_failed");
  if ([f, p, res].some(x => x.ambiguous)) return unverified("ambiguous_notation");
  if (freeVars(f.ast).size > 1 || freeVars(p.ast).size || freeVars(res.ast).size) return unverified("has_free_parameters");
  const pt = evalNode(p.ast, {}), claimed = evalNode(res.ast, {});
  if (Number.isNaN(pt) || Number.isNaN(claimed)) return unverified("not_numeric");
  const v = [...freeVars(f.ast)][0] || wrt;
  const est = estimateLimit(x => evalNode(f.ast, { [v]: x }), pt, dir);
  if (!est) return unverified("limit_not_settled", "تعذر تقدير النهاية عددياً (قد لا تكون موجودة).");
  if (est.kind === "finite") {
    const dec = /\.(\d+)\s*$/.exec(result.trim());
    const tol = dec ? Math.pow(10, -dec[1].length) * 1.0000001 : 1e-4 * (1 + Math.abs(est.value));
    if (Number.isFinite(claimed) && Math.abs(est.value - claimed) <= tol) return { verdict: "verified", method: "numeric", detail: "النهاية صحيحة (تقدير عددي)." };
    return { verdict: "refuted", method: "numeric", detail: "النهاية غير صحيحة.", expected: "التقدير العددي للنهاية ≈ " + R(est.value) };
  }
  const want = est.kind === "inf" ? Infinity : -Infinity;
  if (claimed === want) return { verdict: "verified", method: "numeric", detail: "النهاية صحيحة (تباعد إلى " + (est.kind === "inf" ? "∞" : "−∞") + ")." };
  return { verdict: "refuted", method: "numeric", detail: "النهاية غير صحيحة.", expected: "الدالة تتباعد إلى " + (est.kind === "inf" ? "+∞" : "−∞") };
}

/* ======================= equations and function analysis ======================= */

function polyGcd(a: Q[], b: Q[]): Q[] {
  const trim = (p: Q[]) => { while (p.length && qZero(p[p.length - 1])) p.pop(); return p; };
  a = trim([...a]); b = trim([...b]);
  while (b.length) {
    // a mod b
    let r = [...a];
    while (r.length >= b.length) {
      const f = qMul(r[r.length - 1], qInv(b[b.length - 1]));
      const shift = r.length - b.length;
      for (let i = 0; i < b.length; i++) r[i + shift] = qAdd(r[i + shift], qNeg(qMul(f, b[i])));
      r = trim(r.slice(0, r.length - 1).concat([]));
      if (!r.length) break;
    }
    a = b; b = trim(r);
  }
  return a;
}
function polyDivExact(a: Q[], b: Q[]): Q[] {
  const r = [...a], out: Q[] = Array.from({ length: Math.max(1, a.length - b.length + 1) }, () => q(0n));
  for (let k = a.length - b.length; k >= 0; k--) {
    const f = qMul(r[k + b.length - 1], qInv(b[b.length - 1]));
    out[k] = f;
    for (let i = 0; i < b.length; i++) r[i + k] = qAdd(r[i + k], qNeg(qMul(f, b[i])));
  }
  return out;
}
const evalPoly = (c: number[], x: number) => { let s = 0; for (let i = c.length - 1; i >= 0; i--) s = s * x + c[i]; return s; };

/** All real roots of a univariate rational-coefficient polynomial (each distinct root once). */
export function realRootsOfPoly(coef: Q[]): number[] {
  const c = [...coef];
  while (c.length && qZero(c[c.length - 1])) c.pop();
  if (c.length <= 1) return [];
  // square-free part so repeated roots are found accurately
  const dc = c.slice(1).map((v, i) => qMul(v, q(BigInt(i + 1))));
  let sf = c;
  if (dc.length) { const g = polyGcd(c, dc); if (g.length > 1) sf = polyDivExact(c, g); }
  const f = sf.map(qNum);
  const deg = f.length - 1;
  if (deg === 0) return [];
  if (deg === 1) return [-f[0] / f[1]];
  if (deg === 2) {
    const [cc, b, a] = f, disc = b * b - 4 * a * cc;
    if (disc < 0) { return []; }
    const s = Math.sqrt(disc);
    const roots = [(-b - s) / (2 * a), (-b + s) / (2 * a)];
    return disc === 0 ? [roots[0]] : roots.sort((x, y) => x - y);
  }
  // Durand–Kerner on the monic polynomial
  const mon = f.map(v => v / f[deg]);
  const radius = 1 + Math.max(...mon.slice(0, deg).map(Math.abs));
  let re = Array.from({ length: deg }, (_, k) => radius * Math.cos(2 * Math.PI * k / deg + 0.4));
  let im = Array.from({ length: deg }, (_, k) => radius * Math.sin(2 * Math.PI * k / deg + 0.4));
  for (let it = 0; it < 800; it++) {
    let moved = 0;
    for (let i = 0; i < deg; i++) {
      // evaluate polynomial at z_i
      let pr = 1, pi_ = 0;
      for (let k = deg - 1; k >= 0; k--) { const nr = pr * re[i] - pi_ * im[i] + mon[k]; pi_ = pr * im[i] + pi_ * re[i]; pr = nr; }
      let dr = 1, di = 0;
      for (let j = 0; j < deg; j++) {
        if (j === i) continue;
        const ar = re[i] - re[j], ai = im[i] - im[j];
        const nr = dr * ar - di * ai; di = dr * ai + di * ar; dr = nr;
      }
      const den = dr * dr + di * di || 1e-300;
      const qr = (pr * dr + pi_ * di) / den, qi = (pi_ * dr - pr * di) / den;
      re[i] -= qr; im[i] -= qi; moved = Math.max(moved, Math.abs(qr) + Math.abs(qi));
    }
    if (moved < 1e-15) break;
  }
  const out: number[] = [];
  for (let i = 0; i < deg; i++) {
    if (Math.abs(im[i]) > 1e-7 * (1 + Math.abs(re[i]))) continue;
    let x = re[i];
    for (let it = 0; it < 6; it++) { // Newton polish on the real polynomial
      const dv = evalPoly(f.slice(1).map((v, k) => v * (k + 1)), x);
      if (!dv) break;
      x -= evalPoly(f, x) / dv;
    }
    if (!out.some(o => Math.abs(o - x) < 1e-8 * (1 + Math.abs(x)))) out.push(x);
  }
  return out.sort((a, b) => a - b);
}

/** Real roots of an arbitrary function on [-range, range] by sign scanning. Reported as incomplete evidence. */
export function scanRoots(f: (x: number) => number, range = 60, steps = 24000): number[] {
  const out: number[] = [];
  let px = -range, py = f(px);
  for (let i = 1; i <= steps; i++) {
    const x = -range + (2 * range * i) / steps, y = f(x);
    if (Number.isFinite(py) && Number.isFinite(y)) {
      if (py === 0) out.push(px);
      else if (py * y < 0) {
        let a = px, b = x, fa = py;
        for (let k = 0; k < 80; k++) { const m = (a + b) / 2, fm = f(m); if (!Number.isFinite(fm)) break; if (fa * fm <= 0) b = m; else { a = m; fa = fm; } }
        const r = (a + b) / 2;
        if (Math.abs(f(r)) < 1e-6 * (1 + Math.abs(r)) || Math.abs(f(r)) < 1e-4) out.push(r); // discard poles (sign change through infinity)
      }
    }
    px = x; py = y;
  }
  return out.filter((r, i) => !i || Math.abs(r - out[i - 1]) > 1e-7);
}

export type SolveResult = { roots: number[]; complete: boolean; method: "exact" | "numeric" } | null;

/** Real solutions of lhs = rhs in variable v. `complete` is true when they were obtained from an exact polynomial. */
export function solveEquationAst(L: Node, R: Node, v: string): SolveResult {
  const D = sub(L, R);
  try {
    const rat = toRational(D);
    if (rat) {
      const coef = uni(rat.num, v);
      const denCoef = uni(rat.den, v);
      if (coef && denCoef) {
        let roots = coef.every(qZero) ? null : realRootsOfPoly(coef);
        if (roots) {
          roots = roots.filter(r => Math.abs(evalPoly(denCoef.map(qNum), r)) > 1e-9);
          return { roots, complete: coef.length <= 13, method: "exact" };
        }
      }
    }
  } catch { /* fall through */ }
  const vars = freeVars(D);
  if (vars.size > 1 || (vars.size === 1 && !vars.has(v))) return null;
  return { roots: scanRoots(x => evalNode(D, { [v]: x })), complete: false, method: "numeric" };
}

export function checkRoots(lhs: string, rhs: string, v: string, claimed: string[], claimsAll: boolean): CheckResult {
  const L = parseExpr(lhs), Rr = parseExpr(rhs);
  if (!L || !Rr) return unverified("parse_failed");
  if (L.ambiguous || Rr.ambiguous) return unverified("ambiguous_notation");
  const cl = claimed.map(parseExpr);
  if (cl.some(x => !x || x.ambiguous || freeVars(x.ast).size)) return unverified("claimed_values_not_numeric");
  const vals = cl.map(x => evalNode(x!.ast, {}));
  if (vals.some(x => !Number.isFinite(x))) return unverified("claimed_values_not_numeric");
  const D = sub(L.ast, Rr.ast);
  const bad: number[] = [];
  for (const r of vals) {
    const y = evalNode(D, { [v]: r });
    const scale = Math.max(1, Math.abs(evalNode(L.ast, { [v]: r })) || 0, Math.abs(evalNode(Rr.ast, { [v]: r })) || 0);
    if (!Number.isFinite(y) || Math.abs(y) > 1e-7 * scale) bad.push(r);
  }
  const truth = solveEquationAst(L.ast, Rr.ast, v);
  if (bad.length) {
    return { verdict: "refuted", method: "numeric", detail: "القيمة " + bad.map(R).join("، ") + " لا تحقق المعادلة عند التعويض.", counterexample: { [v]: bad[0] }, expected: truth ? "الحلول الحقيقية الصحيحة: " + (truth.roots.length ? truth.roots.map(R).join("، ") : "لا يوجد حل حقيقي") + (truth.complete ? "" : " (تقدير عددي)") : undefined };
  }
  if (claimsAll && truth && truth.complete) {
    const missing = truth.roots.filter(t => !vals.some(c => closeNum(c, t, 1e-7)));
    if (missing.length) return { verdict: "refuted", method: "exact", detail: "الحلول المذكورة صحيحة لكنها ناقصة: يوجد حل آخر.", expected: "الحلول الحقيقية الكاملة: " + truth.roots.map(R).join("، ") };
  }
  return { verdict: "verified", method: truth?.method === "exact" ? "exact" : "numeric", detail: "الحلول المذكورة تحقق المعادلة بالتعويض" + (claimsAll && truth?.complete ? " وهي كاملة." : ".") };
}

export type FunctionAnalysis = {
  derivative: string; second: string;
  critical: { x: number; y: number; type: "max" | "min" | "flat" }[];
  inflection: { x: number; y: number }[];
  exact: boolean;
} | null;

export function analyzeFunction(expr: string, v = "x"): FunctionAnalysis {
  const F = parseExpr(expr);
  if (!F || F.ambiguous) return null;
  let d1: Node, d2: Node;
  try { d1 = diff(F.ast, v); d2 = diff(d1, v); } catch { return null; }
  const f = (x: number) => evalNode(F.ast, { [v]: x });
  const g1 = (x: number) => evalNode(d1, { [v]: x });
  const g2 = (x: number) => evalNode(d2, { [v]: x });
  const s1 = solveEquationAst(d1, ZERO, v), s2 = solveEquationAst(d2, ZERO, v);
  if (!s1 || !s2) return null;
  const critical = s1.roots.map(x => {
    const c = g2(x);
    const type: "max" | "min" | "flat" = c < -1e-9 ? "max" : c > 1e-9 ? "min" : (() => { const e = 1e-3 * (1 + Math.abs(x)); return g1(x - e) > 0 && g1(x + e) < 0 ? "max" : g1(x - e) < 0 && g1(x + e) > 0 ? "min" : "flat"; })();
    return { x, y: f(x), type };
  });
  const inflection = s2.roots.filter(x => { const e = 1e-3 * (1 + Math.abs(x)); return g2(x - e) * g2(x + e) < 0; }).map(x => ({ x, y: f(x) }));
  return { derivative: toStr(d1), second: toStr(d2), critical, inflection, exact: s1.complete && s2.complete };
}

export function checkExtremum(expr: string, v: string, at: string, type: "max" | "min" | "inflection", value?: string): CheckResult {
  const a = parseExpr(at);
  if (!a || a.ambiguous || freeVars(a.ast).size) return unverified("parse_failed");
  const x0 = evalNode(a.ast, {});
  const an = analyzeFunction(expr, v);
  if (!an) return unverified("cannot_analyze", "تعذر تحليل الدالة آلياً.");
  const F = parseExpr(expr)!;
  if (type === "inflection") {
    const hit = an.inflection.find(p => closeNum(p.x, x0, 1e-6));
    if (!hit) return { verdict: "refuted", method: an.exact ? "exact" : "numeric", detail: "x = " + R(x0) + " ليست نقطة انعطاف.", expected: an.inflection.length ? "نقاط الانعطاف: x = " + an.inflection.map(p => R(p.x)).join("، ") : "لا توجد نقطة انعطاف حقيقية" };
    if (value !== undefined) { const claimed = parseExpr(value); if (claimed && !claimed.ambiguous && !freeVars(claimed.ast).size && !closeNum(hit.y, evalNode(claimed.ast, {}), 1e-6)) return { verdict: "refuted", method: "numeric", detail: "قيمة الدالة عند نقطة الانعطاف غير صحيحة.", expected: "f(" + R(x0) + ") = " + R(hit.y) }; }
    return { verdict: "verified", method: an.exact ? "exact" : "numeric", detail: "نقطة الانعطاف صحيحة." };
  }
  const hit = an.critical.find(p => closeNum(p.x, x0, 1e-6));
  if (!hit) return { verdict: "refuted", method: an.exact ? "exact" : "numeric", detail: "x = " + R(x0) + " ليست نقطة حرجة (المشتقة لا تنعدم عندها).", expected: an.critical.length ? "النقاط الحرجة: x = " + an.critical.map(p => R(p.x)).join("، ") : "لا توجد نقاط حرجة حقيقية" };
  if (hit.type !== type) return { verdict: "refuted", method: an.exact ? "exact" : "numeric", detail: "نوع النقطة الحرجة غير صحيح: عند x = " + R(x0) + " توجد نهاية " + (hit.type === "max" ? "عظمى" : hit.type === "min" ? "صغرى" : "غير محددة بالاختبار الثاني") + ".", expected: "f''(" + R(x0) + ") = " + R(evalNode(diff(diff(F.ast, v), v), { [v]: x0 })) };
  if (value !== undefined) { const claimed = parseExpr(value); if (claimed && !claimed.ambiguous && !freeVars(claimed.ast).size && !closeNum(hit.y, evalNode(claimed.ast, {}), 1e-6)) return { verdict: "refuted", method: "numeric", detail: "قيمة الدالة عند هذه النقطة غير صحيحة.", expected: "f(" + R(x0) + ") = " + R(hit.y) }; }
  return { verdict: "verified", method: an.exact ? "exact" : "numeric", detail: "النقطة الحرجة ونوعها صحيحان." };
}

/* ======================= inequalities ======================= */

export type Rel = "<" | "<=" | ">" | ">=";
const relHolds = (a: number, rel: Rel, b: number) => rel === "<" ? a < b : rel === "<=" ? a <= b : rel === ">" ? a > b : a >= b;

/**
 * Compare an inequality `lhs rel rhs` with a claimed solution set given as a list of intervals
 * ([lo, hi] with open/closed flags; infinities allowed). Sampling is dense but finite, so only a counterexample is conclusive.
 */
export function checkInequality(lhs: string, rel: Rel, rhs: string, v: string, intervals: { lo: string; hi: string; loOpen: boolean; hiOpen: boolean }[]): CheckResult {
  const L = parseExpr(lhs), Rr = parseExpr(rhs);
  if (!L || !Rr) return unverified("parse_failed");
  if (L.ambiguous || Rr.ambiguous) return unverified("ambiguous_notation");
  const iv = intervals.map(i => ({ lo: parseExpr(i.lo), hi: parseExpr(i.hi), loOpen: i.loOpen, hiOpen: i.hiOpen }));
  if (iv.some(i => !i.lo || !i.hi || freeVars(i.lo.ast).size || freeVars(i.hi.ast).size)) return unverified("claimed_values_not_numeric");
  const bounds = iv.map(i => ({ lo: evalNode(i.lo!.ast, {}), hi: evalNode(i.hi!.ast, {}), loOpen: i.loOpen, hiOpen: i.hiOpen }));
  if (bounds.some(b => Number.isNaN(b.lo) || Number.isNaN(b.hi))) return unverified("claimed_values_not_numeric");
  const inSet = (x: number) => bounds.some(b => (b.loOpen ? x > b.lo : x >= b.lo) && (b.hiOpen ? x < b.hi : x <= b.hi));
  const pts: number[] = [];
  for (let i = -400; i <= 400; i++) pts.push(i * 0.25 + 0.0137);
  for (const b of bounds) for (const e of [-1e-3, 1e-3, -1e-2, 1e-2]) { if (Number.isFinite(b.lo)) pts.push(b.lo + e); if (Number.isFinite(b.hi)) pts.push(b.hi + e); }
  const D = (x: number) => ({ a: evalNode(L.ast, { [v]: x }), b: evalNode(Rr.ast, { [v]: x }) });
  const truthRoots = solveEquationAst(L.ast, Rr.ast, v);
  if (truthRoots) for (const r of truthRoots.roots) for (const e of [-1e-3, 1e-3]) pts.push(r + e);
  let tested = 0;
  for (const x of pts) {
    const { a, b } = D(x);
    if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
    tested++;
    const truth = relHolds(a, rel, b), claim = inSet(x);
    if (truth !== claim) return { verdict: "refuted", method: "numeric", detail: "مجموعة الحل المذكورة غير صحيحة: عند " + v + " = " + R(x) + " المتباينة " + (truth ? "تتحقق" : "لا تتحقق") + " لكن المجموعة " + (claim ? "تشمل" : "لا تشمل") + " هذه القيمة.", counterexample: { [v]: x } };
  }
  if (tested < 50) return unverified("insufficient_domain");
  return { verdict: "verified", method: "numeric", detail: "مجموعة الحل متسقة مع المتباينة عند " + tested + " نقطة اختبار (فحص عددي لا برهان)." };
}

/* ======================= helpers used by the claim extractor ======================= */

/** True when lhs - rhs is a single non-zero constant (a near-identity typo such as 3x²-6x+2 = 3(x-1)²). */
export function differsByNonzeroConstant(lhs: string, rhs: string): boolean {
  const A = parseExpr(lhs), B = parseExpr(rhs);
  if (!A || !B || A.ambiguous || B.ambiguous) return false;
  try {
    const ra = toRational(A.ast), rb = toRational(B.ast);
    if (!ra || !rb) return false;
    const d = pAdd(pMul(ra.num, rb.den), pNeg(pMul(rb.num, ra.den)));
    const den = pMul(ra.den, rb.den);
    return nonZeroConstant(d) && den.size > 0 && (nonZeroConstant(den) || den.size >= 1) && freeVars(A.ast).size + freeVars(B.ast).size > 0;
  } catch { return false; }
}
export const variablesOf = (src: string): string[] | null => { const p = parseExpr(src); return p ? [...freeVars(p.ast)].sort() : null; };
export const isConstantExpr = (src: string): boolean => { const p = parseExpr(src); return !!p && !p.ambiguous && freeVars(p.ast).size === 0; };
export const numericValue = (src: string): number => { const p = parseExpr(src); return p && !p.ambiguous && freeVars(p.ast).size === 0 ? evalNode(p.ast, {}) : NaN; };
export function derivativeString(expr: string, v: string, order = 1): string | null {
  const F = parseExpr(expr);
  if (!F || F.ambiguous) return null;
  try { let d = F.ast; for (let i = 0; i < order; i++) d = diff(d, v); return toStr(d); } catch { return null; }
}

function substAst(n: Node, v: string, val: Node): Node {
  switch (n.t) {
    case "num": case "const": return n;
    case "var": return n.name === v ? val : n;
    case "neg": return neg(substAst(n.x, v, val));
    case "bin": {
      const l = substAst(n.l, v, val), r = substAst(n.r, v, val);
      return n.op === "+" ? add(l, r) : n.op === "-" ? sub(l, r) : n.op === "*" ? mul(l, r) : n.op === "/" ? div(l, r) : pw(l, r);
    }
    case "fn": return fn(n.name, substAst(n.x, v, val));
  }
}

/** Substitute `v -> argExpr` inside `expr`, returning canonical ASCII string or null. */
export function substituteVar(expr: string, v: string, argExpr: string): string | null {
  const F = parseExpr(expr), A = parseExpr(argExpr);
  if (!F || !A || F.ambiguous || A.ambiguous) return null;
  return toStr(substAst(F.ast, v, A.ast));
}

export type LinearSystemSolution =
  | { status: "unique"; values: Record<string, Q> }
  | { status: "none" }
  | { status: "infinite" };

/** Solve an exact rational linear system `lhs_i = rhs_i` over `vars` via Gaussian elimination. Returns null if nonlinear. */
export function solveLinearSystem(equations: Array<{ lhs: string; rhs: string }>, vars: string[]): LinearSystemSolution | null {
  if (!equations.length || !vars.length || vars.length > 6 || equations.length > 8) return null;
  const nVars = vars.length;
  const rows: Q[][] = [];

  for (const eq of equations) {
    const L = parseExpr(eq.lhs), Rr = parseExpr(eq.rhs);
    if (!L || !Rr || L.ambiguous || Rr.ambiguous) return null;
    let rat: Rat | null = null;
    try { rat = toRational(sub(L.ast, Rr.ast)); } catch { return null; }
    if (!rat || !nonZeroConstant(rat.den)) return null;
    const denQ = rat.den.get("")!.c;
    const row: Q[] = Array.from({ length: nVars + 1 }, () => q(0n));
    for (const term of rat.num.values()) {
      const coef = qMul(term.c, qInv(denQ));
      if (term.m.length === 0) {
        row[nVars] = qAdd(row[nVars], qNeg(coef));
      } else if (term.m.length === 1 && term.m[0][1] === 1) {
        const idx = vars.indexOf(term.m[0][0]);
        if (idx < 0) return null;
        row[idx] = qAdd(row[idx], coef);
      } else {
        return null; // nonlinear term
      }
    }
    rows.push(row);
  }

  const m = rows.length;
  const pivotCols: number[] = [];
  let r = 0;
  for (let c = 0; c < nVars && r < m; c++) {
    let piv = -1;
    for (let i = r; i < m; i++) if (!qZero(rows[i][c])) { piv = i; break; }
    if (piv < 0) continue;
    [rows[r], rows[piv]] = [rows[piv], rows[r]];
    const inv = qInv(rows[r][c]);
    for (let j = c; j <= nVars; j++) rows[r][j] = qMul(rows[r][j], inv);
    for (let i = 0; i < m; i++) {
      if (i === r || qZero(rows[i][c])) continue;
      const factor = rows[i][c];
      for (let j = c; j <= nVars; j++) rows[i][j] = qAdd(rows[i][j], qNeg(qMul(factor, rows[r][j])));
    }
    pivotCols.push(c);
    r++;
  }

  for (let i = r; i < m; i++) {
    if (!qZero(rows[i][nVars])) return { status: "none" };
  }
  if (pivotCols.length < nVars) return { status: "infinite" };
  const values: Record<string, Q> = {};
  for (let i = 0; i < nVars; i++) values[vars[i]] = rows[i][nVars];
  return { status: "unique", values };
}

export function fmtRational(v: Q): string {
  return v.d === 1n ? v.n.toString() : `${v.n.toString()}/${v.d.toString()}`;
}

export function checkLinearSystem(equations: Array<{ lhs: string; rhs: string }>, vars: string[], claimed: Record<string, string>): CheckResult {
  const sol = solveLinearSystem(equations, vars);
  if (!sol) return unverified("nonlinear_or_unparseable_system");
  const env: Env = {};
  for (const v of vars) {
    if (claimed[v] === undefined) return unverified("incomplete_system_claim");
    const p = parseExpr(claimed[v]);
    if (!p || p.ambiguous || freeVars(p.ast).size) return unverified("claimed_values_not_numeric");
    const val = evalNode(p.ast, {});
    if (!Number.isFinite(val)) return unverified("claimed_values_not_numeric");
    env[v] = val;
  }
  if (sol.status === "none") {
    return { verdict: "refuted", method: "exact", detail: "النظام المتسق لا يوجد له حل.", expected: "لا يوجد حل للنظام" };
  }
  for (const eq of equations) {
    const L = parseExpr(eq.lhs)!, Rr = parseExpr(eq.rhs)!;
    const lv = evalNode(L.ast, env), rv = evalNode(Rr.ast, env);
    if (!Number.isFinite(lv) || !Number.isFinite(rv) || !closeNum(lv, rv, 1e-8)) {
      const expected = sol.status === "unique"
        ? "الحل الصحيح: " + vars.map(v => `${v} = ${fmtRational(sol.values[v])}`).join("، ")
        : "القيم المذكورة لا تحقق جميع معادلات النظام";
      return { verdict: "refuted", method: sol.status === "unique" ? "exact" : "numeric", detail: "القيم المذكورة لا تحقق معادلات النظام.", counterexample: env, expected };
    }
  }
  return { verdict: "verified", method: sol.status === "unique" ? "exact" : "numeric", detail: "حل نظام المعادلات صحيح ومطابق للتحقق الجبري." };
}
