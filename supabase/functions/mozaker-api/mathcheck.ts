// Deterministic arithmetic verifier. It never uses eval: a small recursive-descent parser evaluates
// purely numeric expressions found next to "=" in a model answer and compares the result with the claim.
// It is intentionally conservative: anything it cannot parse with certainty is skipped, never flagged.

const FENCE = "```";
const AR_DIGITS = "٠١٢٣٤٥٦٧٨٩";
const SUPERS = { "²": 2, "³": 3 };
const ALLOWED = /[0-9.+\-×÷*\/^()²³√%\s]/;

export function normalizeNumeric(text) {
  // No NFKC here: it would turn the superscripts ² and ³ into plain digits.
  return String(text || "")
    .replace(/[٠-٩]/g, d => String(AR_DIGITS.indexOf(d)))
    .replace(/٫/g, ".")
    .replace(/[٬،]/g, ",")
    .replace(/[−–—]/g, "-")
    .replace(/[·⋅∙]/g, "×")
    .replace(/\b(\d{1,3}(?:,\d{3})+)\b/g, m => m.replace(/,/g, ""));
}

/** Parse and evaluate a numeric expression. Returns null when the text is not a clean expression. */
export function evaluate(source) {
  const s = String(source).replace(/\s+/g, "");
  if (!s || s.length > 120) return null;
  let i = 0;
  const peek = () => s[i];
  const number = () => {
    const m = /^\d+(?:\.\d+)?|^\.\d+/.exec(s.slice(i));
    if (!m) return null;
    i += m[0].length;
    return parseFloat(m[0]);
  };
  function primary() {
    if (peek() === "(") {
      i++;
      const v = expr();
      if (v === null || peek() !== ")") return null;
      i++;
      return v;
    }
    if (peek() === "√") {
      i++;
      const v = peek() === "(" ? primary() : number();
      return v === null || v < 0 ? null : Math.sqrt(v);
    }
    return number();
  }
  function postfix() {
    let v = primary();
    while (v !== null && (peek() in SUPERS || peek() === "%")) {
      v = peek() === "%" ? v / 100 : Math.pow(v, SUPERS[peek()]);
      i++;
    }
    return v;
  }
  function power() {
    const base = postfix();
    if (base === null) return null;
    if (peek() === "^") {
      i++;
      const exp = unary();
      return exp === null ? null : Math.pow(base, exp);
    }
    return base;
  }
  function unary() {
    if (peek() === "-") { i++; const v = unary(); return v === null ? null : -v; }
    if (peek() === "+") { i++; return unary(); }
    return power();
  }
  function term() {
    let v = unary();
    while (v !== null && (peek() === "×" || peek() === "*" || peek() === "÷" || peek() === "/")) {
      const op = s[i++];
      const r = unary();
      if (r === null) return null;
      if ((op === "÷" || op === "/") && r === 0) return null;
      v = op === "×" || op === "*" ? v * r : v / r;
    }
    return v;
  }
  function expr() {
    let v = term();
    while (v !== null && (peek() === "+" || peek() === "-")) {
      const op = s[i++];
      const r = term();
      if (r === null) return null;
      v = op === "+" ? v + r : v - r;
    }
    return v;
  }
  const result = expr();
  if (result === null || i !== s.length || !Number.isFinite(result)) return null;
  return result;
}

function decimals(text) {
  const m = /\.(\d+)/.exec(text);
  return m ? m[1].length : 0;
}

/** True when `claimed` is a faithful statement of `actual` (exact for integers, rounding-tolerant otherwise). */
export function matches(actual, claimedText) {
  const claimed = parseFloat(claimedText);
  if (!Number.isFinite(claimed)) return true;
  const scale = Math.max(1, Math.abs(actual), Math.abs(claimed));
  if (Math.abs(actual - Math.round(actual)) < 1e-9 * scale) {
    return Math.abs(actual - claimed) <= 1e-9 * scale; // exact integer result: the claim must be exact
  }
  const unit = Math.pow(10, -decimals(claimedText));
  return Math.abs(actual - claimed) <= unit + 1e-9 * scale; // rounded or truncated to the claimed precision
}

function stripNonMath(text) {
  const out = [];
  let inFence = false;
  for (const line of String(text || "").split("\n")) {
    if (line.trim().startsWith(FENCE)) { inFence = !inFence; continue; }
    if (inFence) continue;
    out.push(line.replace(/^\s*(?:[-*•>]+|\d+[.)])\s+/, ""));
  }
  return out.join("\n");
}

/** Take the run of arithmetic characters ending (dir=-1) or starting (dir=1) next to index `from`. */
function run(line, from, dir) {
  let j = from;
  while (j >= 0 && j < line.length && ALLOWED.test(line[j])) j += dir;
  return dir < 0 ? { text: line.slice(j + 1, from + 1), edge: line[j] } : { text: line.slice(from, j), edge: line[j] };
}

/**
 * Find "<numeric expression> = <number>" claims and recompute them.
 * Returns { checked, errors:[{expression, claimed, actual}] }.
 */
export function verifyArithmetic(answer) {
  const errors = [];
  let checked = 0;
  const seen = new Set();
  for (const raw of stripNonMath(answer).split("\n")) {
    const line = normalizeNumeric(raw);
    for (let k = 0; k < line.length; k++) {
      if (line[k] !== "=") continue;
      const left = run(line, k - 1, -1);
      const right = run(line, k + 1, 1);
      const lhsText = left.text.trim();
      const rhsText = right.text.trim();
      // The left side must stand alone: not glued to letters or a variable (e.g. "2x + 3 = 7"), not a bare number.
      if (left.edge && /[\p{L}_\]]/u.test(left.edge)) continue;
      if (!/[+\-×÷*\/^²³√%]/.test(lhsText.replace(/^-/, "")) || !/\d/.test(lhsText)) continue;
      if (/^[+×÷*\/^%]/.test(lhsText)) continue;
      // The claim must be a single number (so "= 5 + 1 = 6" chains are checked pair by pair on the next "=").
      const claim = /^-?\d+(?:\.\d+)?%?/.exec(rhsText.replace(/^\s+/, ""));
      if (!claim) continue;
      const rhsNumber = claim[0];
      if (rhsText.length > rhsNumber.length && /[+\-×÷*\/^²³√]/.test(rhsText.slice(rhsNumber.length).trim()[0] || "")) {
        // The right side continues as an expression ("= 5 + 1"): evaluate it fully instead.
        const full = evaluate(rhsText);
        const lhsValue = evaluate(lhsText);
        if (full === null || lhsValue === null) continue;
        checked++;
        if (Math.abs(full - lhsValue) > 1e-9 * Math.max(1, Math.abs(full))) {
          const key = lhsText + "=" + rhsText;
          if (!seen.has(key)) { seen.add(key); errors.push({ expression: lhsText, claimed: rhsText, actual: format(lhsValue) }); }
        }
        continue;
      }
      const lhsValue = evaluate(lhsText);
      if (lhsValue === null) continue;
      checked++;
      const percentClaim = rhsNumber.endsWith("%");
      const claimedText = percentClaim ? rhsNumber.slice(0, -1) : rhsNumber;
      const actual = percentClaim ? lhsValue * 100 : lhsValue;
      if (!matches(actual, claimedText)) {
        const key = lhsText + "=" + rhsNumber;
        if (!seen.has(key)) { seen.add(key); errors.push({ expression: lhsText, claimed: rhsNumber, actual: format(actual) }); }
      }
    }
  }
  return { checked, errors: errors.slice(0, 8) };
}

export function format(value) {
  if (Math.abs(value - Math.round(value)) < 1e-9) return String(Math.round(value));
  return String(Number(value.toFixed(6)));
}

/** Instruction block used when asking the model to repair its own wrong arithmetic. */
export function correctionNote(errors, previousAnswer) {
  const lines = errors.map(e => "- " + e.expression + " = " + e.claimed + "  (الناتج الصحيح: " + e.actual + ")");
  return [
    "[مراجعة حسابية آلية — تعليمات داخلية ولا تذكرها للطالب]",
    "اكتشف فاحص آلي أخطاء في هذه العمليات داخل إجابتك السابقة:",
    ...lines,
    "أعد كتابة الإجابة كاملة بنفس الأسلوب والتنسيق مع تصحيح هذه النتائج وكل ما يترتب عليها من خطوات لاحقة، وأعد التحقق من باقي العمليات. لا تشر إلى أنك صححت شيئاً.",
    "",
    "إجابتك السابقة:",
    String(previousAnswer || "").slice(0, 6000)
  ].join("\n");
}

/** Visible note appended when a mistake survives the repair attempt, so the student is never silently misled. */
export function warningNote(errors) {
  if (!errors.length) return "";
  return "\n\n> ⚠️ **راجع هذه العمليات بنفسك:** " + errors.slice(0, 3).map(e => e.expression + " = " + e.actual + " (وليس " + e.claimed + ")").join(" ، ");
}
