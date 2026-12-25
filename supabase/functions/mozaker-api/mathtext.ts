// Turns tutor/student text into verifiable claims. Pure functions.
//
// Design rule: PRECISION OVER RECALL. A wrongly accused correct answer is worse than a missed error, so anything that could be a
// physics formula (F = m × a), an equation to solve, a definition, or a units suffix is never treated as an identity claim.
// Anything that is not recognised is simply not checked, and the report says how much was actually checked.

import { differsByNonzeroConstant, variablesOf, isConstantExpr, parseExpr, freeVars, solveEquationAst, derivativeString, substituteVar, solveLinearSystem } from "./mathcas.ts";

/* ======================= normalisation ======================= */

const AR_DIGITS = "٠١٢٣٤٥٦٧٨٩";
const SUP: Record<string, string> = { "⁰": "0", "¹": "1", "²": "2", "³": "3", "⁴": "4", "⁵": "5", "⁶": "6", "⁷": "7", "⁸": "8", "⁹": "9", "⁺": "+", "⁻": "-" };
const FENCE = "```";

function matchParen(s: string, open: number): number {
  let depth = 0;
  for (let i = open; i < s.length; i++) { if (s[i] === "(") depth++; else if (s[i] === ")") { depth--; if (depth === 0) return i; } }
  return -1;
}
function braced(s: string, i: number): { text: string; end: number } | null {
  if (s[i] !== "{") return null;
  let depth = 0;
  for (let k = i; k < s.length; k++) { if (s[k] === "{") depth++; else if (s[k] === "}") { depth--; if (depth === 0) return { text: s.slice(i + 1, k), end: k + 1 }; } }
  return null;
}

export function delatex(input: string): string {
  let s = String(input);
  s = s.replace(/\\\(|\\\)|\\\[|\\\]|\$\$|\$/g, " ");
  s = s.replace(/\\(?:left|right|displaystyle|quad|qquad|,|;|!|:)/g, " ");
  s = s.replace(/\\(?:bigl|bigr|Bigl|Bigr|biggl|biggr|Biggl|Biggr|bigg|Bigg|big|Big)(?![A-Za-z])/g, ""); // size modifiers: \bigl( -> (
  s = s.replace(/\\(?:text|mathrm|operatorname|mathit|textbf)\s*\{([^{}]*)\}/g, "$1");
  for (let guard = 0; guard < 20; guard++) {
    const i = s.search(/\\d?frac\s*\{/);
    if (i < 0) break;
    const open = s.indexOf("{", i);
    const a = braced(s, open);
    const b = a ? braced(s, a.end) : null;
    if (!a || !b) break;
    s = s.slice(0, i) + "((" + a.text + ")/(" + b.text + "))" + s.slice(b.end);
  }
  for (let guard = 0; guard < 20; guard++) {
    const i = s.indexOf("\\sqrt");
    if (i < 0) break;
    let j = i + 5, index = "";
    if (s[j] === "[") { const e = s.indexOf("]", j); if (e < 0) break; index = s.slice(j + 1, e); j = e + 1; }
    const a = braced(s, j);
    if (!a) break;
    s = s.slice(0, i) + (index && index !== "2" ? "((" + a.text + ")^(1/" + index + "))" : "sqrt(" + a.text + ")") + s.slice(a.end);
  }
  s = s.replace(/\\cdot|\\times/g, "*").replace(/\\div/g, "/").replace(/\\pi/g, "π").replace(/\\infty/g, "∞").replace(/\\int/g, "∫").replace(/\\lim/g, "lim")
    .replace(/\\(?:to|rightarrow)/g, "→").replace(/\\(?:le|leq)\b/g, "≤").replace(/\\(?:ge|geq)\b/g, "≥").replace(/\\(?:ne|neq)\b/g, "≠").replace(/\\pm/g, "±")
    .replace(/\\(sin|cos|tan|cot|sec|csc|ln|log|exp|arcsin|arccos|arctan|sinh|cosh|tanh)\b/g, "$1");
  s = s.replace(/\^\s*\{([^{}]*)\}/g, "^($1)").replace(/_\s*\{([^{}]*)\}/g, "_($1)");
  return s;
}

function convertSqrt(s: string): string {
  for (let guard = 0; guard < 40; guard++) {
    const i = s.indexOf("√");
    if (i < 0) break;
    let j = i + 1;
    while (s[j] === " ") j++;
    if (s[j] === "(") {
      const e = matchParen(s, j);
      if (e < 0) { s = s.slice(0, i) + "sqrt" + s.slice(i + 1); continue; }
      s = s.slice(0, i) + "sqrt" + s.slice(j, e + 1) + s.slice(e + 1);
    } else {
      const m = /^(?:\d+(?:\.\d+)?|[A-Za-z]|pi)/.exec(s.slice(j));
      if (!m) { s = s.slice(0, i) + " " + s.slice(i + 1); continue; }
      s = s.slice(0, i) + "sqrt(" + m[0] + ")" + s.slice(j + m[0].length);
    }
  }
  return s.replace(/∛\s*(\d+(?:\.\d+)?|[A-Za-z])/g, "(($1)^(1/3))");
}

/** Convert display math (Arabic digits, ², √, س/ص, جا/جتا, LaTeX leftovers) to the ASCII grammar of mathcas.ts. */
export function normalizeMath(raw: string): string {
  let s = String(raw ?? "").normalize("NFC");
  s = s.replace(/(?<=[A-Za-z0-9)])\*\*(?=[A-Za-z0-9(])/g, "^").replace(/\*\*|__/g, "").replace(/`/g, "");
  s = delatex(s);
  s = s.replace(/\(\(d(\^\(?2\)?)?\)\/\(d([a-z])(\^\(?2\)?)?\)\)/g, (_m, a, v, b) => (a || b ? "d^2/d" + v + "^2" : "d/d" + v)); // \frac{d}{dx}
  s = s.replace(/[٠-٩]/g, d => String(AR_DIGITS.indexOf(d))).replace(/٫/g, ".").replace(/٬/g, "");
  s = s.replace(/[،؛]/g, ",");
  s = s.replace(/[−–—‒]/g, "-").replace(/[×·⋅∙✕]/g, "*").replace(/÷/g, "/").replace(/[′ʹ]/g, "'").replace(/\*\*/g, "^");
  s = s.replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻]+/g, run => {
    const r = [...run].map(c => SUP[c]).join("");
    return /^\d+$/.test(r) ? "^" + r : /^-\d+$/.test(r) ? "^(" + r + ")" : r === "+" || r === "-" ? "^" + r : "^(" + r + ")";
  });
  s = s.replace(/[₀-₉]+/g, run => "_" + [...run].map(c => String(c.charCodeAt(0) - 0x2080)).join(""));
  s = convertSqrt(s);
  s = s.replace(/π/g, " pi ").replace(/∞/g, " inf ");
  s = s.replace(/(\d+(?:\.\d+)?)\s*(?:°|درجة|degrees?|deg\b)/gi, "($1*pi/180)");
  s = s.replace(/(\d+(?:\.\d+)?)\s*%/g, "($1/100)");
  const notAr = "(?<![\\u0621-\\u064A])", notArAfter = "(?![\\u0621-\\u064A])";
  s = s.replace(new RegExp(notAr + "جتا" + notArAfter, "g"), " cos ").replace(new RegExp(notAr + "جا" + notArAfter, "g"), " sin ")
    .replace(new RegExp(notAr + "ظتا" + notArAfter, "g"), " cot ").replace(new RegExp(notAr + "ظا" + notArAfter, "g"), " tan ")
    .replace(new RegExp(notAr + "قتا" + notArAfter, "g"), " csc ").replace(new RegExp(notAr + "قا" + notArAfter, "g"), " sec ");
  s = s.replace(new RegExp(notAr + "س" + notArAfter, "g"), "x").replace(new RegExp(notAr + "ص" + notArAfter, "g"), "y").replace(new RegExp(notAr + "ع" + notArAfter, "g"), "z");
  s = s.replace(new RegExp(notAr + "د(?=['(])", "g"), "f");
  s = s.replace(/≤/g, "<=").replace(/≥/g, ">=").replace(/≠/g, "!=");
  // Arabic interval notation ]a, b[ -> (a, b)
  s = s.replace(/\](\s*[^\[\](),]+,[^\[\](),]+)\[/g, "($1)").replace(/\](\s*[^\[\](),]+,[^\[\](),]+)\]/g, "($1]").replace(/\[(\s*[^\[\](),]+,[^\[\](),]+)\[/g, "[$1)");
  return s;
}

/* ======================= segmentation ======================= */

const KNOWN_WORDS = new Set(["sin", "cos", "tan", "cot", "sec", "csc", "asin", "acos", "atan", "arcsin", "arccos", "arctan", "sinh", "cosh", "tanh", "exp", "ln", "log", "sqrt", "abs", "pi", "inf", "lim"]);
const STOP2 = new Set(["or", "of", "is", "if", "to", "at", "in", "on", "as", "by", "we", "so", "an", "be", "do", "no", "it", "he", "me", "my", "up", "us", "am"]);

function latinWordIsMath(w: string): boolean {
  const low = w.toLowerCase();
  if (KNOWN_WORDS.has(low)) return true;
  if (low.length <= 2) return !STOP2.has(low);
  // function name followed by variable letters (sinx, cos2x handled by digit split) or a glued product
  const m = /^(sinh|cosh|tanh|arcsin|arccos|arctan|asin|acos|atan|sqrt|sin|cos|tan|cot|sec|csc|exp|abs|ln|log)([a-z]{1,2})$/.exec(low);
  return !!m;
}

const MATH_CHARS = /[0-9A-Za-z+\-*/^().=<>!,_'∫∈∪∩{}\[\]|% ±→⟶≈]/;

/** Split one line of normalised text into runs that look like mathematics. Text (Arabic words, English words) acts as a separator. */
export function mathSegments(normalizedLine: string): string[] {
  let out = "";
  const line = normalizedLine.replace(/[A-Za-z]{2,}/g, w => latinWordIsMath(w) ? w : "\u0001");
  for (const ch of line) out += MATH_CHARS.test(ch) ? ch : "\u0001";
  const segs: string[] = [];
  for (const piece of out.split("\u0001")) {
    // split on top-level commas only
    let depth = 0, cur = "";
    for (const c of piece) {
      if (c === "(" || c === "[" || c === "{") depth++;
      if (c === ")" || c === "]" || c === "}") depth = Math.max(0, depth - 1);
      if (c === "," && depth === 0) { segs.push(cur); cur = ""; } else cur += c;
    }
    segs.push(cur);
  }
  return segs.map(x => x.replace(/\s+/g, " ").trim()).filter(x => x && /[=<>!∫∈]|lim|->|→/.test(x));
}

export function stripFences(text: string): string[] {
  const out: string[] = [];
  let inFence = false;
  for (const line of String(text || "").split("\n")) {
    if (line.trim().startsWith(FENCE)) { inFence = !inFence; continue; }
    if (!inFence) out.push(line);
  }
  return out;
}

const LIST_MARK = /^\s*(?:[-*•>]+|\d+[.)]|\(\d+\)|[A-Za-z][.)])\s+/;

/* ======================= claim types ======================= */

export type Interval = { lo: string; hi: string; loOpen: boolean; hiOpen: boolean };
export type Claim = {
  id: string;
  kind: "identity" | "numeric" | "derivative" | "antiderivative" | "definite_integral" | "limit" | "roots" | "extremum" | "inequality" | "linear_system";
  line: number;
  text: string;
  lhs?: string; rhs?: string;
  expr?: string; wrt?: string; result?: string; order?: number;
  lower?: string; upper?: string; point?: string; dir?: "both" | "+" | "-";
  claimed?: string[]; claimsAll?: boolean;
  at?: string; type?: "max" | "min" | "inflection"; value?: string;
  rel?: "<" | "<=" | ">" | ">="; intervals?: Interval[];
  equations?: Array<{ lhs: string; rhs: string }>;
  vars?: string[];
  claimedMap?: Record<string, string>;
  suspect?: boolean;
};
export type Extraction = { claims: Claim[]; skipped: number };

const IDENTITY_CUE = /(?:تبسيط|بالتبسيط|نبسط|نحلل|(?<![\u0621-\u064A])حلل(?![\u0621-\u064A])|بالتحليل|التحليل|نفك|بفك|فك |إكمال المربع|اكمال المربع|نكمل المربع|متطابقة|نختصر|نوحد المقام|نوحّد|بالتعويض في القانون|expand|factor|simplif|complete the square|identity|rewrite)/i;
const NO_SOLUTION_CUE = /(?:لا يوجد حل|لا حل|ليس لها حل|مستحيل|تناقض|no solution|contradiction|impossible|inconsistent)/i;
const DERIV_CUE = /(?:مشتق|derivative)/i;
const INTEG_CUE = /(?:تكامل|integral|integrate)/i;
const SOLVE_CUE = /(?:حل المعادلة|حل المعادله|أوجد حل|اوجد حل|جد حل|جذور|اوجد قيمة|أوجد قيمة|جد قيمة|solve|find (?:the )?(?:roots|solutions?|x)|ما قيمة|معادلة)/i;
const INEQ_CUE = /(?:متباينة|متباينه|inequality)/i;
const FINAL_CUE = /(?:الحل|حل المعادلة|إذن|اذن|ومنه|بالتالي|النتيجة|الناتج|المجموعة|therefore|solution|answer|hence|thus)/i;
const DOMAIN_CUE = /(?:على الفترة|في الفترة|حيث|بشرط|where|for\s+\w+\s*(?:in|∈)|interval|\[\s*0\s*,)/i;

const splitEq = (seg: string) => seg.split(/(?<![<>!=])=(?!=)/).map(x => x.trim());
const isBareSymbol = (p: string) => /^[A-Za-z]$/.test(p.trim());
const isFnNotation = (p: string) => /^[A-Za-z]\s*\(\s*[a-z]\s*\)$/.test(p.trim());
const isPlainLiteral = (p: string) => /^-?\d+(?:\.\d+)?$/.test(p.trim());
const dropC = (s: string) => s.replace(/\s*\+\s*[Cck]\s*$/, "").trim();
const stripUnit = (p: string) => p.replace(/^(\s*-?\d+(?:\.\d+)?)\s+[A-Za-z]{1,4}(?:\^\d)?\s*$/, "$1");

type Defs = Record<string, { v: string; expr: string }>;

function collectDefs(lines: string[], defs: Defs) {
  for (const raw of lines) {
    const norm = normalizeMath(raw.replace(LIST_MARK, ""));
    for (const seg of mathSegments(norm)) {
      const parts = splitEq(seg);
      if (parts.length < 2) continue;
      const m = /^([A-Za-z])\s*\(\s*([a-z])\s*\)$/.exec(parts[0]);
      if (m && !defs[m[1]] && variablesOf(parts[1])) defs[m[1]] = { v: m[2], expr: parts[1] };
      else if (/^y$/.test(parts[0]) && !defs.y && variablesOf(parts[1])?.length) defs.y = { v: "x", expr: parts[1] };
    }
  }
}

/* ======================= extraction ======================= */

/** Pull every checkable claim out of a model answer. `context` (the student's question) supplies definitions and the equation to solve. */
export function extractClaims(answer: string, context = ""): Extraction {
  const claims: Claim[] = [];
  let skipped = 0, nextId = 1;
  const ctxLines = stripFences(context);
  const ansLines = stripFences(answer);
  const defs: Defs = {};
  collectDefs(ctxLines, defs);
  collectDefs(ansLines, defs);
  const push = (c: Omit<Claim, "id">) => { claims.push({ id: "c" + nextId++, ...c } as Claim); };
  const answerText = ansLines.join("\n");
  const noSolutionAnswer = NO_SOLUTION_CUE.test(answerText);

  const ctxIdentityCue = IDENTITY_CUE.test(ctxLines.join("\n")) && !SOLVE_CUE.test(ctxLines.join("\n"));

  let answerEquation: { lhs: string; rhs: string; v: string; line: number } | null = null;
  const solutionStatements: { line: number; v: string; values: string[]; final: boolean }[] = [];
  const intervalStatements: { line: number; v: string; intervals: Interval[] }[] = [];

  ansLines.forEach((rawLine, lineNo) => {
    if (/^\s*\|/.test(rawLine)) return; // markdown table
    const lineText = rawLine.replace(LIST_MARK, "");
    let prevText = "";
    for (let k = lineNo - 1; k >= 0 && k >= lineNo - 2; k--) { if (ansLines[k].trim()) { prevText = ansLines[k]; break; } }
    const cueIdentity = IDENTITY_CUE.test(lineText) || (!/[=]/.test(prevText.replace(/[<>]=/g, "")) && IDENTITY_CUE.test(prevText));
    const cueDeriv = DERIV_CUE.test(lineText);
    const cueInteg = INTEG_CUE.test(lineText);
    const finalLine = FINAL_CUE.test(lineText);
    let norm = normalizeMath(lineText);
    // A LaTeX command we do not understand would cut the expression in half ("x²\bigl(...)" -> "x²") and a truncated expression
    // gives false accusations. Never check such a line.
    if (/\\[A-Za-z]/.test(norm)) { skipped++; return; }
    if (!/^\s*\|/.test(norm)) norm = norm.replace(/\|([^|]+)\|/g, "abs($1)");
    // "x = 2 or 3", "x = 2 أو 3" -> separate statements; preserve "x = 6 and y = 4"
    norm = norm.replace(/\b([a-z])\s*=\s*(-?[\d./]+)\s+(?:or|and|أو|او)\s+(?=-?[\d./]+)/gi, "$1 = $2 , $1 = ");

    const nat = /(?:مشتقة|derivative of)\s*(?:الدالة|the function)?\s*([^\u0600-\u06FF=]+?)\s*(?:هي|تساوي|is|equals)\s*([^\u0600-\u06FF=]+?)\s*[.,]?\s*$/i.exec(norm);
    if (nat && variablesOf(nat[1].trim())?.length === 1 && variablesOf(nat[2].trim())) {
      push({ kind: "derivative", expr: nat[1].trim(), wrt: variablesOf(nat[1].trim())![0], result: nat[2].trim(), order: 1, line: lineNo, text: nat[1].trim() + " ⇒ " + nat[2].trim() });
      return;
    }
    for (const seg of mathSegments(norm)) {
      /* ---- integral ---- */
      if (seg.includes("∫")) { const c = parseIntegral(seg); if (c) push({ ...c, line: lineNo, text: seg }); else skipped++; continue; }
      /* ---- limit ---- */
      if (/^lim(?![A-Za-z])/.test(seg)) { const c = parseLimit(seg); if (c) push({ ...c, line: lineNo, text: seg }); else skipped++; continue; }
      /* ---- set membership: x ∈ (a, b) ---- */
      const mem = /^([a-z])\s*∈\s*(.+)$/.exec(seg);
      if (mem) { const ivs = parseIntervals(mem[2]); if (ivs) intervalStatements.push({ line: lineNo, v: mem[1], intervals: ivs }); continue; }
      /* ---- inequality solution statements ---- */
      if (/[<>]/.test(seg) && !/=/.test(seg.replace(/[<>]=/g, ""))) { const st = parseSolutionInequality(seg); if (st) intervalStatements.push({ line: lineNo, ...st }); continue; }
      if (!/(?<![<>!=])=(?!=)/.test(seg)) continue;
      let parts = splitEq(seg).map(stripUnit);
      // "المساحة = π r² = ..." : the word label was removed as text, leaving a leading "=". The label acts as the definition.
      const labelled = parts.length > 2 && parts[0] === "";
      if (labelled) parts = parts.slice(1);
      if (parts.length < 2 || parts.some(p => !p)) { skipped++; continue; }

      /* ---- derivative notation ---- */
      const d = parseDerivative(parts, defs);
      if (d === "skip") { skipped++; continue; }
      if (d === "equation") {
        // critical-point equation: f'(x) = 0 with a known f; solutions stated afterwards are checked against the TRUE derivative
        const mm = /^([A-Za-z])('{1,2})/.exec(parts[0]);
        const def = mm ? defs[mm[1]] : null;
        const der = def ? derivativeString(def.expr, def.v, mm![2].length) : null;
        if (der) answerEquation = { lhs: der, rhs: "0", v: def!.v, line: lineNo };
        continue;
      }
      if (d) { push({ ...d, line: lineNo, text: seg }); continue; }
      /* ---- cue words: "مشتقة الدالة x^3 = 3x^2" / "تكامل ..." ---- */
      if (cueDeriv && parts.length === 2 && !isBareSymbol(parts[0]) && !isFnNotation(parts[0]) && variablesOf(parts[0])?.length === 1) {
        push({ kind: "derivative", expr: parts[0], wrt: variablesOf(parts[0])![0], result: parts[1], order: 1, line: lineNo, text: seg });
        continue;
      }
      /* ---- solution statements: x = 3, x_1 = 2 ---- */
      const rootVarMatch = /^([a-z])(?:_\d+)?$/.exec(parts[0].trim());
      if (parts.length === 2 && rootVarMatch) {
        const vals = expandPlusMinus(parts[1]);
        if (vals && vals.every(isConstantExpr)) { solutionStatements.push({ line: lineNo, v: rootVarMatch[1], values: vals, final: finalLine }); continue; }
      }
      /* ---- defined function evaluation: f(2) = 13 when f(x) = ... is known ---- */
      let fnEvalSubstituted = false;
      const fnEvalMatch = /^([A-Za-z])\s*\(\s*([^()]+)\s*\)$/.exec(parts[0].trim());
      if (fnEvalMatch && defs[fnEvalMatch[1]] && isConstantExpr(fnEvalMatch[2])) {
        const sub = substituteVar(defs[fnEvalMatch[1]].expr, defs[fnEvalMatch[1]].v, fnEvalMatch[2]);
        if (sub) { parts[0] = sub; fnEvalSubstituted = true; }
      }
      /* ---- extremum cue: "نقطة عظمى عند x = 1" handled below via text, not here ---- */
      /* ---- equality chains ---- */
      let start = 0;
      if (!fnEvalSubstituted && ((!labelled && isBareSymbol(parts[0])) || isFnNotation(parts[0]))) start = 1; // definition / assignment, e.g. F = m a, f(x) = ...
      for (let i = start; i < parts.length - 1; i++) {
        const P = parts[i], Qs = parts[i + 1];
        const vp = variablesOf(P), vq = variablesOf(Qs);
        if (!vp || !vq) { skipped++; continue; }
        const hasVarP = vp.length > 0, hasVarQ = vq.length > 0;
        if (!hasVarP && !hasVarQ) {
          if (isPlainLiteral(P) && isPlainLiteral(Qs)) continue;
          push({ kind: "numeric", lhs: P, rhs: Qs, line: lineNo, text: P + " = " + Qs });
          continue;
        }
        if (hasVarP !== hasVarQ) continue; // substitution or equation: not an identity
        const chainIdentity = parts.length >= 3;
        if (chainIdentity || cueIdentity || (parts.length === 2 && ctxIdentityCue)) {
          push({ kind: "identity", lhs: P, rhs: Qs, line: lineNo, text: P + " = " + Qs });
        } else if (parts.length === 2 && !noSolutionAnswer && Qs.trim() !== "0" && P.trim() !== "0" && differsByNonzeroConstant(P, Qs)) {
          push({ kind: "identity", lhs: P, rhs: Qs, line: lineNo, text: P + " = " + Qs, suspect: true });
        }
      }
      /* ---- extremum statement "f(1) = -2" is not checked on its own ---- */
    }

    /* ---- text cues for extrema / inflection: "نقطة عظمى عند x = 1" ---- */
    const ex = /(?:نهاية|نقطة)\s*(عظمى|صغرى|انعطاف|إنعطاف|إنعطاف)[^0-9\-x]*?(?:عند|at|when|هي)?\s*x\s*=\s*(-?\d+(?:\.\d+)?(?:\/\d+)?)/i.exec(normalizeMath(lineText).replace(/\s+/g, " "));
    if (ex) {
      const fnDef = defs.f || defs.y;
      if (fnDef) push({ kind: "extremum", expr: fnDef.expr, wrt: fnDef.v, at: ex[2], type: /عظمى/.test(ex[1]) ? "max" : /صغرى/.test(ex[1]) ? "min" : "inflection", line: lineNo, text: ex[0].trim() });
    }
  });

  /* ---- roots or linear system of the equation(s) in the question ---- */
  const questionEq = findQuestionEquation(ctxLines, defs);
  const eq = questionEq || (answerEquation ? { lhs: answerEquation.lhs, rhs: answerEquation.rhs, v: answerEquation.v } : null);
  if (eq && solutionStatements.length) {
    const after = questionEq || !answerEquation ? 0 : answerEquation.line;
    const sameVar = solutionStatements.filter(s => s.v === eq.v && s.line >= after);
    if (sameVar.length) {
      const lastLine = Math.max(...sameVar.map(s => s.line));
      const block = sameVar.filter(s => s.line >= lastLine - 1);
      const values = [...new Set(block.flatMap(s => s.values))];
      const answerHasDomain = DOMAIN_CUE.test(context) || DOMAIN_CUE.test(answerText);
      const claimsAll = block.some(s => s.final) && !answerHasDomain && !noSolutionAnswer;
      if (values.length <= 8) push({ kind: "roots", lhs: eq.lhs, rhs: eq.rhs, wrt: eq.v, claimed: values, claimsAll, line: lastLine, text: eq.lhs + " = " + eq.rhs + " ⇒ " + eq.v + " ∈ {" + values.join(", ") + "}" });
    }
  } else {
    const sys = findQuestionLinearSystem(ctxLines);
    if (sys && solutionStatements.length) {
      const claimedMap: Record<string, string> = {};
      let lastLine = 0;
      for (const v of sys.vars) {
        const hit = [...solutionStatements].reverse().find(s => s.v === v && s.values.length === 1);
        if (hit) { claimedMap[v] = hit.values[0]; lastLine = Math.max(lastLine, hit.line); }
      }
      if (Object.keys(claimedMap).length === sys.vars.length) {
        push({
          kind: "linear_system",
          equations: sys.equations,
          vars: sys.vars,
          claimedMap,
          line: lastLine,
          text: sys.vars.map(v => `${v} = ${claimedMap[v]}`).join(", "),
        });
      }
    }
  }

  /* ---- inequality in the question ---- */
  const ineq = findQuestionInequality(ctxLines);
  if (ineq && intervalStatements.length) {
    const same = intervalStatements.filter(s => s.v === ineq.v);
    if (same.length) {
      const lastLine = Math.max(...same.map(s => s.line));
      const intervals = same.filter(s => s.line >= lastLine - 1).flatMap(s => s.intervals);
      if (intervals.length <= 6) push({ kind: "inequality", lhs: ineq.lhs, rhs: ineq.rhs, rel: ineq.rel, wrt: ineq.v, intervals, line: lastLine, text: ineq.lhs + " " + ineq.rel + " " + ineq.rhs });
    }
  }

  return { claims: dedupe(claims), skipped };
}

function dedupe(claims: Claim[]): Claim[] {
  const seen = new Set<string>(), out: Claim[] = [];
  for (const c of claims) {
    const key = JSON.stringify([c.kind, c.lhs, c.rhs, c.expr, c.result, c.lower, c.upper, c.point, c.claimed, c.at, c.type, c.claimedMap]);
    if (seen.has(key)) continue;
    seen.add(key); out.push(c);
  }
  return out.slice(0, 40);
}

/* ---------- pieces ---------- */

function expandPlusMinus(valueText: string): string[] | null {
  const t = valueText.replace(/\{|\}/g, "").trim();
  if (!t) return null;
  if (!t.includes("±")) return [t];
  if (t.split("±").length > 2) return null;
  return [t.replace("±", "+"), t.replace("±", "-")].map(x => x.replace(/^\s*\+/, "").trim());
}

function parseDerivative(parts: string[], defs: Defs): Omit<Claim, "id" | "line" | "text"> | "skip" | "equation" | null {
  const first = parts[0];
  if (parts.length !== 2) return /(?:d\s*\/\s*d[a-z]|'\s*\(|^[a-z]'+$|\)\s*'$)/.test(first) ? "skip" : null;
  const result = parts[1];
  // "f'(x) = 0" (also "= 0" for any notation) is the equation used to find critical points, not a claim about the derivative.
  const isZero = /^0(?:\.0+)?$/.test(result.trim());
  let m = /^d(\^?2)?\s*([A-Za-z]?)\s*\/\s*d([a-z])(\^?2)?\s*(.*)$/.exec(first);
  if (m) {
    const order = m[1] || m[4] ? 2 : 1, wrt = m[3];
    let body = m[5].trim();
    if (isZero) return "equation";
    if (!body && m[2]) { const def = defs[m[2]]; if (!def) return "skip"; return { kind: "derivative", expr: def.expr, wrt, result, order }; }
    if (!body) return "skip";
    if (body.startsWith("(") && matchParen(body, 0) === body.length - 1) body = body.slice(1, -1);
    else if (body.startsWith("[") && body.endsWith("]")) body = body.slice(1, -1);
    return { kind: "derivative", expr: body, wrt, result, order };
  }
  m = /^([A-Za-z])('{1,2})\s*(?:\(\s*([a-z])\s*\))?$/.exec(first);
  if (m) {
    const def = defs[m[1]];
    if (!def) return "skip";
    if (isZero) return "equation";
    return { kind: "derivative", expr: def.expr, wrt: m[3] || def.v, result, order: m[2].length };
  }
  m = /^\((.+)\)('{1,2})$/.exec(first);
  if (m) {
    if (isZero) return "equation";
    const vs = variablesOf(m[1]);
    if (!vs || vs.length !== 1) return "skip";
    return { kind: "derivative", expr: m[1], wrt: vs[0], result, order: m[2].length };
  }
  return null;
}

function parseIntegral(seg: string): Omit<Claim, "id" | "line" | "text"> | null {
  const eq = seg.search(/(?<![<>!=])=(?!=)/);
  if (eq < 0) return null;
  let left = seg.slice(0, eq).trim(), right = seg.slice(eq + 1).trim();
  right = right.split(/(?<![<>!=])=(?!=)/)[0].trim();
  left = left.replace(/^∫\s*/, "");
  let lower = "", upper = "";
  const b = /^_\s*(\([^()]*\)|[^\s^]+)\s*\^\s*(\([^()]*\)|[^\s]+)\s*/.exec(left);
  if (b) { lower = b[1].replace(/^\(|\)$/g, ""); upper = b[2].replace(/^\(|\)$/g, ""); left = left.slice(b[0].length); }
  const t = /(?:^|[\s)])d([a-z])\s*$/.exec(left);
  if (!t) return null;
  const wrt = t[1];
  const integrand = left.slice(0, left.length - t[0].length + (t[0].startsWith(")") ? 1 : 0)).trim();
  if (!integrand) return null;
  if (lower && upper) return { kind: "definite_integral", expr: integrand, wrt, lower, upper, result: right };
  return { kind: "antiderivative", expr: integrand, wrt, result: dropC(right) };
}

function parseLimit(seg: string): Omit<Claim, "id" | "line" | "text"> | null {
  const eq = seg.search(/(?<![<>!=])=(?!=)/);
  if (eq < 0) return null;
  const left = seg.slice(0, eq).trim(), result = seg.slice(eq + 1).trim().split(/(?<![<>!=])=(?!=)/)[0].trim();
  const m = /^lim\s*_?\s*[({\[]?\s*([a-z])\s*(?:->|→|⟶)\s*(-?\s*[\w.+\-*/]+?(?:\([^()]*\))?)\s*(\^\s*[+-])?\s*[)}\]]?\s+(.+)$/.exec(left);
  if (!m) return null;
  const dirSym = m[3] ? m[3].replace(/[\s^]/g, "") : "";
  return { kind: "limit", wrt: m[1], point: m[2].replace(/\s+/g, ""), dir: dirSym === "+" ? "+" : dirSym === "-" ? "-" : "both", expr: m[4].trim(), result };
}

function parseIntervals(text: string): Interval[] | null {
  const parts = text.split(/\s*(?:∪|U|u|or)\s*/);
  const out: Interval[] = [];
  for (const p of parts) {
    const m = /^([(\[])\s*([^,()\[\]]+?)\s*,\s*([^,()\[\]]+?)\s*([)\]])$/.exec(p.trim());
    if (!m) return null;
    out.push({ lo: m[2], hi: m[3], loOpen: m[1] === "(", hiOpen: m[4] === ")" });
  }
  return out.length ? out : null;
}

function parseSolutionInequality(seg: string): { v: string; intervals: Interval[] } | null {
  // a < x < b
  let m = /^(.+?)\s*(<=|<)\s*([a-z])\s*(<=|<)\s*(.+)$/.exec(seg);
  if (m && isConstantExpr(m[1]) && isConstantExpr(m[5])) return { v: m[3], intervals: [{ lo: m[1], hi: m[5], loOpen: m[2] === "<", hiOpen: m[4] === "<" }] };
  // x < c, x >= c
  m = /^([a-z])\s*(<=|>=|<|>)\s*(.+)$/.exec(seg);
  if (m && isConstantExpr(m[3])) {
    const [, v, rel, c] = m;
    return { v, intervals: [rel.startsWith("<") ? { lo: "-inf", hi: c, loOpen: true, hiOpen: rel === "<" } : { lo: c, hi: "inf", loOpen: rel === ">", hiOpen: true }] };
  }
  return null;
}

function findQuestionEquation(lines: string[], defs: Defs): { lhs: string; rhs: string; v: string } | null {
  const text = lines.join("\n");
  if (!SOLVE_CUE.test(text) && !/[=]/.test(text)) return null;
  const found: { lhs: string; rhs: string; v: string }[] = [];
  for (const raw of lines) {
    for (const seg of mathSegments(normalizeMath(raw.replace(LIST_MARK, "")))) {
      if (/[<>]|!=/.test(seg)) continue;
      const parts = splitEq(seg);
      if (parts.length !== 2 || !parts[0] || !parts[1]) continue;
      if (isFnNotation(parts[0]) || (isBareSymbol(parts[0]) && !/^[a-z]$/.test(parts[0]))) continue;
      const a = variablesOf(parts[0]), b = variablesOf(parts[1]);
      if (!a || !b) continue;
      const vs = [...new Set([...a, ...b])];
      if (vs.length !== 1) continue;
      if (isBareSymbol(parts[0]) && defs[parts[0]]) continue;
      found.push({ lhs: parts[0], rhs: parts[1], v: vs[0] });
    }
  }
  if (found.length !== 1) return null; // zero or several equations: not safe to guess which one the answer solves
  if (!SOLVE_CUE.test(text) && !/(?<![\u0621-\u064A])(?:حل|حلّ)(?:ها|ه|ي|وا)?(?![\u0621-\u064A])|\bsolve\b/i.test(text)) return null;
  return found[0];
}

function findQuestionLinearSystem(lines: string[]): { equations: Array<{ lhs: string; rhs: string }>; vars: string[] } | null {
  const eqs: Array<{ lhs: string; rhs: string }> = [];
  const varSet = new Set<string>();
  for (const raw of lines) {
    const norm = normalizeMath(raw.replace(LIST_MARK, "")).replace(/\s+(?:and|و)\s+/gi, " , ");
    for (const seg of mathSegments(norm)) {
      if (/[<>]|!=/.test(seg)) continue;
      const parts = splitEq(seg);
      if (parts.length !== 2 || !parts[0] || !parts[1]) continue;
      if (isFnNotation(parts[0])) continue;
      const a = variablesOf(parts[0]), b = variablesOf(parts[1]);
      if (!a || !b) continue;
      for (const v of a) varSet.add(v);
      for (const v of b) varSet.add(v);
      eqs.push({ lhs: parts[0], rhs: parts[1] });
    }
  }
  const vars = [...varSet].sort();
  if (eqs.length < 2 || eqs.length > 6 || vars.length < 2 || vars.length > 3) return null;
  return solveLinearSystem(eqs, vars) ? { equations: eqs, vars } : null;
}

function findQuestionInequality(lines: string[]): { lhs: string; rhs: string; rel: "<" | "<=" | ">" | ">="; v: string } | null {
  const text = lines.join("\n");
  if (!INEQ_CUE.test(text) && !/(?<![\u0621-\u064A])(?:حل|حلّ)(?:ها|ه|ي|وا)?(?![\u0621-\u064A])|\bsolve\b/i.test(text)) return null;
  const found: { lhs: string; rhs: string; rel: "<" | "<=" | ">" | ">="; v: string }[] = [];
  for (const raw of lines) {
    for (const seg of mathSegments(normalizeMath(raw.replace(LIST_MARK, "")))) {
      const m = /^(.+?)\s*(<=|>=|<|>)\s*([^<>]+)$/.exec(seg);
      if (!m || /[<>]/.test(m[1]) || /=/.test(m[3].replace(/^\s*=/, ""))) continue;
      const a = variablesOf(m[1]), b = variablesOf(m[3]);
      if (!a || !b) continue;
      const vs = [...new Set([...a, ...b])];
      if (vs.length !== 1) continue;
      found.push({ lhs: m[1], rhs: m[3], rel: m[2] as "<" | "<=" | ">" | ">=", v: vs[0] });
    }
  }
  return found.length === 1 ? found[0] : null;
}

/* ======================= question-side task detection (for engine-computed references) ======================= */

export type MathTask =
  | { kind: "derivative"; expr: string; wrt: string; order: number }
  | { kind: "roots"; lhs: string; rhs: string; wrt: string }
  | { kind: "linear_system"; equations: Array<{ lhs: string; rhs: string }>; vars: string[] }
  | { kind: "critical"; expr: string; wrt: string }
  | { kind: "definite_integral"; expr: string; wrt: string; lower: string; upper: string }
  | { kind: "limit"; expr: string; wrt: string; point: string; dir: "both" | "+" | "-" }
  | { kind: "numeric"; expr: string };

/** Recognise the simple, unambiguous math request in a student's question. Returns null for anything else. */
export function detectMathTask(question: string): MathTask | null {
  const text = String(question || "");
  const norm = normalizeMath(text).replace(/\|([^|]+)\|/g, "abs($1)");
  const defs: Defs = {};
  collectDefs([text], defs);
  const segs = mathSegments(norm.replace(/\n/g, " , "));
  const wantsDeriv = /(?:اشتق|مشتق|تفاضل|derivative|differentiate|d\/dx)/i.test(text);
  const wantsCrit = /(?:حرجة|الحرجة|عظمى|صغرى|نهاية عظمى|نهاية صغرى|critical|maxima|minima|extrema|انعطاف|inflection)/i.test(text);
  const wantsRoots = SOLVE_CUE.test(text) || /(?<![\u0621-\u064A])(?:حل|حلّ)(?:ها|ه|ي|وا)?(?![\u0621-\u064A])|\bsolve\b/i.test(text);
  for (const seg of segs) {
    if (seg.includes("∫")) {
      const c = parseIntegral(seg + " = 0");
      if (c && c.kind === "definite_integral" && c.expr && c.lower && c.upper) return { kind: "definite_integral", expr: c.expr, wrt: c.wrt!, lower: c.lower, upper: c.upper };
      continue;
    }
    if (/^lim(?![A-Za-z])/.test(seg)) {
      const c = parseLimit(seg + " = 0");
      if (c && c.expr) return { kind: "limit", expr: c.expr, wrt: c.wrt!, point: c.point!, dir: c.dir || "both" };
    }
  }
  const eqs = segs.map(splitEq).filter(p => p.length === 2 && p[0] && p[1] && !/[<>!]/.test(p.join("")));
  if ((wantsDeriv || wantsCrit) && eqs.length) {
    const d = eqs.find(p => /^[A-Za-z]\s*(?:\(\s*[a-z]\s*\))?$/.test(p[0]) && variablesOf(p[1])?.length === 1);
    if (d) {
      const wrt = variablesOf(d[1])![0];
      const ord = /(?:ثاني|الثانية|second|f''|''|2nd)/i.test(text) ? 2 : 1;
      return wantsCrit ? { kind: "critical", expr: d[1], wrt } : { kind: "derivative", expr: d[1], wrt, order: ord };
    }
  }
  if (wantsDeriv && !eqs.length) {
    const cand = segs.find(s => !/=/.test(s) && variablesOf(s)?.length === 1);
    if (cand) return { kind: "derivative", expr: cand, wrt: variablesOf(cand)![0], order: 1 };
  }
  if (wantsRoots && eqs.length === 1) {
    const [l, r] = eqs[0];
    const vl = variablesOf(l), vr = variablesOf(r);
    if (!vl || !vr) return null;
    const vs = [...new Set([...vl, ...vr])];
    if (vs.length === 1 && !/^[A-Za-z]\s*\(\s*[a-z]\s*\)$/.test(l)) return { kind: "roots", lhs: l, rhs: r, wrt: vs[0] };
  }
  // Linear system of 2-3 equations
  const sys = findQuestionLinearSystem([text]);
  if (sys) return { kind: "linear_system", equations: sys.equations, vars: sys.vars };

  // Function evaluation: f(2) with defined f(x) = ...
  const fnCall = /\b([A-Za-z])\s*\(\s*(-?\d+(?:\.\d+)?(?:\/\d+)?)\s*\)/.exec(norm);
  if (fnCall && defs[fnCall[1]] && isConstantExpr(fnCall[2])) {
    const sub = substituteVar(defs[fnCall[1]].expr, defs[fnCall[1]].v, fnCall[2]);
    if (sub && isConstantExpr(sub)) return { kind: "numeric", expr: sub };
  }

  // Unambiguous triangle area: "base B and height H" / "قاعدته B وارتفاعه H"
  const triEn = /(?:triangle\s+area|area\s+of\s+(?:a\s+)?triangle)[^.\n]*?\bbase\s*(?:=|is|of)?\s*(\d+(?:\.\d+)?)\b[^.\n]*?\bheight\s*(?:=|is|of)?\s*(\d+(?:\.\d+)?)/i.exec(norm);
  const triAr = /مساحة\s*(?:ال)?مثلث[^.\n]*?(?:القاعدة|قاعدته)\s*(?:=|تساوي)?\s*(\d+(?:\.\d+)?)[^.\n]*?(?:الارتفاع|ارتفاعه)\s*(?:=|يساوي)?\s*(\d+(?:\.\d+)?)/.exec(norm);
  const tri = triEn || triAr;
  if (tri) return { kind: "numeric", expr: `0.5 * (${tri[1]}) * (${tri[2]})` };

  // Complement of probability
  const compProb = /(?:complement of (?:the )?probability|مكمل الاحتمال|احتمال (?:الحدث )?المكمل)\s*(?:هو|لـ|of|is|=|:)?\s*(0(?:\.\d+)?|1(?:\.0+)?|\d+\s*\/\s*\d+)/i.exec(norm);
  if (compProb) return { kind: "numeric", expr: `1 - (${compProb[1]})` };

  // Standalone constant arithmetic / trig expression (e.g., "3/4 + 5/8", "sin(30°) + cos(60°)")
  if (!eqs.length && !wantsDeriv && !wantsCrit) {
    const rawNumSegs = norm.replace(/[^\dA-Za-z+\-*/^().\s]/g, " ").replace(/\b(calculate|compute|evaluate|find|what|is|the|value|of)\b/gi, " ").trim();
    if (rawNumSegs && /[+\-*/^]|sin|cos|tan|sqrt|ln|exp/.test(rawNumSegs) && isConstantExpr(rawNumSegs)) {
      return { kind: "numeric", expr: rawNumSegs };
    }
  }
  return null;
}

export { parseExpr, freeVars, solveEquationAst };
