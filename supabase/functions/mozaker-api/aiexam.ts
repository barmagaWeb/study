// AI-generated exams with a VERIFIED answer key and deterministic grading.
//
//   generate  : model writes questions as JSON  ->  key checked by the independent math engine (derivatives, integrals, limits, roots,
//               values, identities)  ->  remaining questions cross-checked by a SECOND provider solving them blind  ->  rejected items dropped
//   present   : the exam shown to the student contains no answers, no explanations
//   key       : sealed (AES-GCM) into an opaque token bound to the user and an expiry; the student cannot read it
//   grade     : multiple choice / true-false / numeric / algebraic answers are graded by code and the engine (algebraically equivalent
//               answers are accepted); only short answers use a model, and those are labelled as estimates
//
// Pure apart from WebCrypto. The model calls are injected.

import { normalizeMath, mathSegments } from "./mathtext.ts";
import { extractJsonObject } from "./pipeline.ts";
import { checkIdentity, checkDerivative, checkAntiderivative, checkDefiniteIntegral, checkLimit, parseExpr, evalNode, freeVars, derivativeString, solveEquationAst, toStr } from "./mathcas.ts";

export type QType = "mcq" | "true_false" | "numeric" | "algebraic" | "short";
export type CheckSpec = {
  kind: "value" | "derivative" | "antiderivative" | "identity" | "roots" | "limit" | "definite_integral";
  expr?: string; wrt?: string; lhs?: string; rhs?: string; lower?: string; upper?: string; point?: string; dir?: "both" | "+" | "-";
};
export type KeyStatus = "engine" | "cross_checked" | "unverified";
export type ExamQuestion = {
  id: string; type: QType; topic: string; points: number; text: string; choices?: string[]; answer: string;
  check?: CheckSpec; explanation: string; rubric?: string[]; keyStatus?: KeyStatus;
};
export type ExamSpec = { title: string; topic: string; difficulty: "easy" | "medium" | "hard"; questions: ExamQuestion[] };

const LETTERS = ["أ", "ب", "ج", "د", "هـ"];
const LATIN = ["a", "b", "c", "d", "e"];
const TYPES: QType[] = ["mcq", "true_false", "numeric", "algebraic", "short"];

/* ======================= prompts ======================= */

export function examSystemPrompt(): string {
  return [
    "أنت مُعِدّ امتحانات دقيق. أنشئ امتحاناً مرتبطاً بالموضوع المحدد فقط، وأجب بكائن JSON واحد بلا أي نص آخر ولا علامات كود.",
    "الشكل: {\"title\":\"\",\"topic\":\"\",\"difficulty\":\"easy|medium|hard\",\"questions\":[{\"id\":\"q1\",\"type\":\"mcq|true_false|numeric|algebraic|short\",\"topic\":\"وسم قصير للجزء المختبَر\",\"points\":2,\"text\":\"نص السؤال\",\"choices\":[\"..\",\"..\",\"..\",\"..\"],\"answer\":\"..\",\"check\":{...},\"explanation\":\"شرح موجز لسبب الإجابة الصحيحة\",\"rubric\":[\"نقطة 1\",\"نقطة 2\"]}]}",
    "قواعد الإجابة: mcq → answer حرف الخيار الصحيح (A أو B أو C أو D) والخيارات 4 قيم متمايزة وواحد فقط صحيح. true_false → answer هو true أو false. numeric → answer رقم أو تعبير ثابت. algebraic → answer تعبير جبري بالمتغير x. short → rubric من 2 إلى 4 نقاط مختصرة، وanswer إجابة نموذجية قصيرة.",
    "في أسئلة الرياضيات أضف check ليتحقق منه محرك مستقل (بصيغة ASCII: ضرب *، أس ^، دوال sin(x) ln(x) sqrt(x) exp(x)):",
    "  {\"kind\":\"derivative\",\"expr\":\"x^3*sin(x)\",\"wrt\":\"x\"} | {\"kind\":\"antiderivative\",\"expr\":\"2*x\",\"wrt\":\"x\"} | {\"kind\":\"value\",\"expr\":\"12*7\"} | {\"kind\":\"identity\",\"expr\":\"(x+1)^2\"} | {\"kind\":\"roots\",\"lhs\":\"x^2-5*x+6\",\"rhs\":\"0\",\"wrt\":\"x\"} | {\"kind\":\"limit\",\"expr\":\"sin(x)/x\",\"wrt\":\"x\",\"point\":\"0\"} | {\"kind\":\"definite_integral\",\"expr\":\"x^2\",\"wrt\":\"x\",\"lower\":\"0\",\"upper\":\"1\"}",
    "ضع في answer الإجابة التي تعتقدها؛ سيُرفض السؤال إن خالفها المحرك. لا تضع أسئلة غامضة أو ذات أكثر من إجابة صحيحة. نوّع الأنواع ووزّع الصعوبة. لا تكرر أي سؤال.",
  ].join("\n");
}
export function examUserPrompt(o: { topic: string; difficulty: string; count: number; avoid?: string[] }): string {
  return "الموضوع: " + o.topic + "\nالصعوبة: " + o.difficulty + "\nعدد الأسئلة: " + o.count + (o.avoid?.length ? "\nلا تكرر هذه الأسئلة:\n- " + o.avoid.slice(0, 12).join("\n- ") : "");
}
export const BLIND_SYSTEM = "أنت طالب متمكن تحل امتحاناً. حل كل سؤال بنفسك بدقة. أجب بكائن JSON واحد فقط يربط رقم كل سؤال بإجابتك: {\"q1\":\"B\",\"q2\":\"true\",\"q3\":\"12\"}. لـ mcq اكتب حرف الخيار، ولـ true_false اكتب true أو false، ولـ numeric اكتب الرقم فقط.";
export function blindPrompt(qs: ExamQuestion[]): string {
  return qs.map(q => q.id + " (" + q.type + "): " + q.text + (q.choices ? "\n" + q.choices.map((c, i) => "  " + LATIN[i].toUpperCase() + ") " + c).join("\n") : "")).join("\n\n");
}

/* ======================= parsing and validation ======================= */

const clip = (s: unknown, n: number) => String(s ?? "").trim().slice(0, n);

export function parseExamSpec(text: string, maxQuestions = 15): ExamSpec | null {
  const o = extractJsonObject(text);
  if (!o) return null;
  if (!Array.isArray(o.questions)) return null;
  const seenText = new Set<string>();
  const questions: ExamQuestion[] = [];
  for (const raw of o.questions.slice(0, maxQuestions * 2) as Record<string, unknown>[]) {
    const type = String(raw?.type) as QType;
    if (!TYPES.includes(type)) continue;
    const text = clip(raw.text, 600);
    if (text.length < 8 || seenText.has(text)) continue;
    let answer = clip(raw.answer, 300);
    let choices: string[] | undefined;
    if (type === "mcq") {
      choices = Array.isArray(raw.choices) ? (raw.choices as unknown[]).map(c => clip(c, 200)).filter(Boolean).slice(0, 5) : [];
      if (choices.length < 3 || new Set(choices.map(c => c.toLowerCase())).size !== choices.length) continue;
      const idx = letterIndex(answer);
      if (idx < 0 || idx >= choices.length) continue;
      answer = LATIN[idx].toUpperCase();
    } else if (type === "true_false") {
      const tf = parseTF(answer);
      if (tf === null) continue;
      answer = tf ? "true" : "false";
    } else if (!answer) continue;
    const spec = sanitizeCheck(raw.check);
    const rubric = type === "short" ? (Array.isArray(raw.rubric) ? (raw.rubric as unknown[]).map(r => clip(r, 200)).filter(Boolean).slice(0, 5) : []) : undefined;
    if (type === "short" && (!rubric || rubric.length < 2)) continue;
    seenText.add(text);
    questions.push({ id: "q" + (questions.length + 1), type, topic: clip(raw.topic, 60) || "عام", points: Math.max(1, Math.min(10, Math.round(Number(raw.points) || (type === "short" ? 3 : 2)))), text, choices, answer, check: spec, explanation: clip(raw.explanation, 500), rubric });
  }
  if (!questions.length) return null;
  const diff = String(o.difficulty);
  return { title: clip(o.title, 120) || "امتحان تدريبي", topic: clip(o.topic, 120), difficulty: diff === "easy" || diff === "hard" ? diff : "medium", questions: questions.slice(0, maxQuestions) };
}

function sanitizeCheck(c: unknown): CheckSpec | undefined {
  const o = c as Record<string, unknown> | null;
  if (!o || typeof o !== "object") return undefined;
  const kind = String(o.kind);
  if (!["value", "derivative", "antiderivative", "identity", "roots", "limit", "definite_integral"].includes(kind)) return undefined;
  const f = (k: string) => (o[k] === undefined ? undefined : clip(o[k], 160));
  return { kind: kind as CheckSpec["kind"], expr: f("expr"), wrt: f("wrt") || "x", lhs: f("lhs"), rhs: f("rhs"), lower: f("lower"), upper: f("upper"), point: f("point"), dir: o.dir === "+" || o.dir === "-" ? o.dir : "both" };
}

/* ======================= answer-letter / true-false helpers ======================= */

function letterIndex(s: string): number {
  const t = String(s).trim().toLowerCase().replace(/[().:\s]/g, "").replace("ا", "أ");
  let i = LETTERS.map(l => l.replace("هـ", "ه")).indexOf(t.replace("هـ", "ه"));
  if (i >= 0) return i;
  i = LATIN.indexOf(t);
  if (i >= 0) return i;
  const n = Number(t.replace(/[٠-٩]/g, d => String("٠١٢٣٤٥٦٧٨٩".indexOf(d))));
  return Number.isInteger(n) && n >= 1 && n <= 5 ? n - 1 : -1;
}
function parseTF(s: string): boolean | null {
  const t = String(s).trim().toLowerCase().replace(/[.\s]/g, "");
  if (["true", "t", "صح", "صحيح", "صحيحة", "✓", "√", "yes", "نعم"].includes(t)) return true;
  if (["false", "f", "خطأ", "خطا", "خاطئة", "خاطئ", "غلط", "✗", "x", "no", "لا"].includes(t)) return false;
  return null;
}

/* ======================= numeric / expression helpers ======================= */

/** The first mathematical expression in a student's free-text answer ("x = 12.5 م" -> "12.5"). */
export function extractExpression(raw: string): string {
  let s = normalizeMath(String(raw || "")).replace(/\|([^|]+)\|/g, "abs($1)");
  s = s.replace(/[A-Za-z]{2,}/g, w => /^(sin|cos|tan|cot|sec|csc|asin|acos|atan|sinh|cosh|tanh|exp|ln|log|sqrt|abs|pi|inf)$/i.test(w) ? w : " \u0001 ");
  s = s.replace(/[\u0600-\u06FF]+/g, " \u0001 ");
  const parts = s.split("\u0001").map(x => x.trim()).filter(Boolean);
  let expr = parts.find(p => /[0-9A-Za-z]/.test(p)) || "";
  const eq = expr.lastIndexOf("=");
  if (eq >= 0 && /^[A-Za-z]\s*(\([A-Za-z]\))?\s*$/.test(expr.slice(0, eq).trim())) expr = expr.slice(eq + 1).trim();
  else if (eq >= 0) expr = expr.slice(eq + 1).trim();
  return expr.replace(/^[\s:：\-]+/, "").replace(/[.،,]+$/, "").trim();
}
function constValue(expr: string): number {
  const p = parseExpr(expr);
  return p && !p.ambiguous && freeVars(p.ast).size === 0 ? evalNode(p.ast, {}) : Number.NaN;
}
const closeTo = (a: number, b: number, rel = 1e-6) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= rel * (1 + Math.abs(a) + Math.abs(b));
const decimalsOf = (s: string) => { const m = /\.(\d+)\s*$/.exec(s.trim()); return m ? m[1].length : 0; };

/** Numbers/expressions listed in a roots answer: "2, 3", "x = 2 أو x = 3", "{-1, 4}". */
export function extractValues(raw: string): string[] {
  let s = normalizeMath(String(raw || "")).replace(/[{}]/g, " ");
  s = s.replace(/\b[a-zA-Z]\s*=\s*/g, "").replace(/(?<![\u0621-\u064A])(?:أو|او|و)(?![\u0621-\u064A])|\bor\b|\band\b|;|،|,/g, "|");
  return s.split("|").map(x => x.replace(/[\u0600-\u06FF]+/g, " ").trim()).filter(x => x && /[0-9]/.test(x));
}

/* ======================= key verification (engine) ======================= */

export type Rejection = { id: string; reason: string };
function truthOf(q: ExamQuestion): { kind: "expr" | "number" | "set"; expr?: string; num?: number; set?: number[] } | null {
  const c = q.check;
  if (!c) return null;
  const wrt = c.wrt || "x";
  switch (c.kind) {
    case "derivative": { const d = c.expr ? derivativeString(c.expr, wrt) : null; return d ? { kind: "expr", expr: d } : null; }
    case "value": { const v = c.expr ? constValue(c.expr) : Number.NaN; return Number.isFinite(v) ? { kind: "number", num: v } : null; }
    case "definite_integral": case "limit": return { kind: "number", num: Number.NaN };
    case "roots": { const L = c.lhs ? parseExpr(c.lhs) : null, R = c.rhs ? parseExpr(c.rhs) : null; if (!L || !R || L.ambiguous || R.ambiguous) return null; const s = solveEquationAst(L.ast, R.ast, wrt); return s && s.complete ? { kind: "set", set: s.roots } : null; }
    default: return null;
  }
}

/** Is `candidate` (a student's or a choice's text) a correct answer for q according to the ENGINE? true / false / null (cannot decide). */
export function engineAccepts(q: ExamQuestion, candidate: string): boolean | null {
  const c = q.check;
  if (!c) return null;
  const cand = extractExpression(candidate);
  if (!cand) return false;
  const wrt = c.wrt || "x";
  switch (c.kind) {
    case "derivative": { if (!c.expr) return null; const r = checkDerivative(c.expr, wrt, cand); return r.verdict === "unverified" ? null : r.verdict === "verified"; }
    case "antiderivative": { if (!c.expr) return null; const r = checkAntiderivative(c.expr, wrt, cand.replace(/\s*\+\s*[Cck]\s*$/, "")); return r.verdict === "unverified" ? null : r.verdict === "verified"; }
    case "identity": { if (!c.expr) return null; const r = checkIdentity(cand, c.expr); return r.verdict === "unverified" ? null : r.verdict === "verified"; }
    case "value": { const t = c.expr ? constValue(c.expr) : Number.NaN, v = constValue(cand); if (!Number.isFinite(t)) return null; if (!Number.isFinite(v)) return false; const dec = decimalsOf(cand); return closeTo(t, v) || (dec > 0 && Math.abs(t - v) <= Math.pow(10, -dec) * 1.0000001); }
    case "definite_integral": { if (!c.expr || c.lower === undefined || c.upper === undefined) return null; const r = checkDefiniteIntegral(c.expr, wrt, c.lower, c.upper, cand); return r.verdict === "unverified" ? null : r.verdict === "verified"; }
    case "limit": { if (!c.expr || c.point === undefined) return null; const r = checkLimit(c.expr, wrt, c.point, c.dir || "both", cand); return r.verdict === "unverified" ? null : r.verdict === "verified"; }
    case "roots": { const t = truthOf(q); if (!t || t.kind !== "set") return null; const vals = extractValues(candidate).map(constValue); if (vals.some(v => !Number.isFinite(v))) return false; return t.set!.length === vals.length && t.set!.every(r => vals.some(v => closeTo(v, r, 1e-6))); }
  }
  return null;
}

/**
 * Check every question's key with the independent engine. Returns the questions that passed (keyStatus "engine") or could not be decided
 * ("pending": need a cross-check), and the rejected ones with a reason. The model's `answer` is never trusted when a check exists.
 */
export function verifyKeys(spec: ExamSpec): { accepted: ExamQuestion[]; pending: ExamQuestion[]; rejected: Rejection[] } {
  const accepted: ExamQuestion[] = [], pending: ExamQuestion[] = [], rejected: Rejection[] = [];
  for (const q of spec.questions) {
    if (q.type === "short") { accepted.push({ ...q, keyStatus: "unverified" }); continue; }
    if (!q.check) { pending.push(q); continue; }
    if (q.type === "mcq") {
      const flags = (q.choices || []).map(ch => engineAccepts(q, ch));
      if (flags.some(f => f === null)) { pending.push(q); continue; }
      const correct = flags.map((f, i) => f ? i : -1).filter(i => i >= 0);
      if (correct.length !== 1) { rejected.push({ id: q.id, reason: correct.length === 0 ? "no_correct_choice" : "several_correct_choices" }); continue; }
      if (correct[0] !== letterIndex(q.answer)) { rejected.push({ id: q.id, reason: "key_disagrees_with_engine" }); continue; }
      accepted.push({ ...q, keyStatus: "engine" });
      continue;
    }
    if (q.type === "true_false") { pending.push(q); continue; }
    const verdict = engineAccepts(q, q.answer);
    if (verdict === null) { pending.push(q); continue; }
    if (!verdict) { rejected.push({ id: q.id, reason: "key_disagrees_with_engine" }); continue; }
    // make the stored key engine-derived where possible
    const t = truthOf(q);
    accepted.push({ ...q, answer: t?.kind === "expr" && t.expr ? t.expr : q.answer, keyStatus: "engine" });
  }
  return { accepted, pending, rejected };
}

/** Cross-check questions the engine cannot decide by having a different provider solve them blind. */
export function crossCheck(pending: ExamQuestion[], blindAnswers: Record<string, string> | null): { accepted: ExamQuestion[]; rejected: Rejection[] } {
  const accepted: ExamQuestion[] = [], rejected: Rejection[] = [];
  for (const q of pending) {
    const given = blindAnswers ? blindAnswers[q.id] : undefined;
    if (given === undefined) { rejected.push({ id: q.id, reason: "not_cross_checked" }); continue; }
    let agree = false;
    if (q.type === "mcq") agree = letterIndex(String(given)) === letterIndex(q.answer);
    else if (q.type === "true_false") agree = parseTF(String(given)) === (q.answer === "true");
    else { const a = constValue(extractExpression(q.answer)), b = constValue(extractExpression(String(given))); agree = closeTo(a, b); }
    if (agree) accepted.push({ ...q, keyStatus: "cross_checked" }); else rejected.push({ id: q.id, reason: "cross_check_disagreement" });
  }
  return { accepted, rejected };
}

export function parseBlindAnswers(text: string): Record<string, string> | null {
  const o = extractJsonObject(text);
  if (!o) return null;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(o)) out[k] = String(v);
  return out;
}

/* ======================= building an exam ======================= */

export type BuildDeps = { generate: (system: string, user: string) => Promise<string>; blindSolve?: (system: string, user: string) => Promise<string | null>; };
export type BuiltExam = { spec: ExamSpec; rejected: Rejection[]; stats: { requested: number; engine: number; crossChecked: number; unverifiedShort: number; rejected: number } };

export async function buildVerifiedExam(deps: BuildDeps, o: { topic: string; difficulty: "easy" | "medium" | "hard"; count: number }): Promise<BuiltExam | null> {
  const kept: ExamQuestion[] = [];
  const rejected: Rejection[] = [];
  let title = "", topic = o.topic;
  for (let round = 0; round < 2 && kept.length < o.count; round++) {
    const want = round === 0 ? o.count + Math.ceil(o.count / 3) : o.count - kept.length + 2; // ask for spares: some questions will be rejected
    let text = "";
    try { text = await deps.generate(examSystemPrompt(), examUserPrompt({ topic: o.topic, difficulty: o.difficulty, count: want, avoid: kept.map(q => q.text) })); } catch { break; }
    const spec = parseExamSpec(text, Math.min(15, want));
    if (!spec) continue;
    title ||= spec.title; topic = spec.topic || topic;
    const known = new Set(kept.map(q => q.text));
    const fresh = { ...spec, questions: spec.questions.filter(q => !known.has(q.text)) };
    const v = verifyKeys(fresh);
    rejected.push(...v.rejected);
    let cross: { accepted: ExamQuestion[]; rejected: Rejection[] } = { accepted: [], rejected: [] };
    if (v.pending.length) {
      let blind: Record<string, string> | null = null;
      if (deps.blindSolve) { try { const t = await deps.blindSolve(BLIND_SYSTEM, blindPrompt(v.pending)); blind = t ? parseBlindAnswers(t) : null; } catch { blind = null; } }
      cross = crossCheck(v.pending, blind);
      rejected.push(...cross.rejected);
    }
    // keep the order the model wrote the questions in (cross-checked ones arrive later, but belong where they were)
    const position = new Map(fresh.questions.map((q, i) => [q.text, i]));
    const passed = [...v.accepted, ...cross.accepted].sort((x, y) => (position.get(x.text) ?? 0) - (position.get(y.text) ?? 0));
    for (const q of passed) if (kept.length < o.count && !kept.some(k => k.text === q.text)) kept.push(q);
  }
  // short answers are model-graded and cannot be verified: never more than 30% of the exam
  const maxShort = Math.max(1, Math.floor(o.count * 0.3));
  let shorts = 0;
  const final = kept.filter(q => q.type !== "short" || ++shorts <= maxShort).map((q, i) => ({ ...q, id: "q" + (i + 1) }));
  if (final.length < Math.min(3, o.count)) return null;
  return {
    spec: { title: title || "امتحان تدريبي", topic, difficulty: o.difficulty, questions: final }, rejected,
    stats: { requested: o.count, engine: final.filter(q => q.keyStatus === "engine").length, crossChecked: final.filter(q => q.keyStatus === "cross_checked").length, unverifiedShort: final.filter(q => q.keyStatus === "unverified").length, rejected: rejected.length },
  };
}

/** Student-facing text: numbered questions, points and the answer format. No answers, no explanations. */
export function renderExam(spec: ExamSpec, stats?: BuiltExam["stats"]): string {
  const total = spec.questions.reduce((a, q) => a + q.points, 0);
  const lines: string[] = ["## " + spec.title, "", "الموضوع: " + (spec.topic || "—") + " · المستوى: " + ({ easy: "سهل", medium: "متوسط", hard: "صعب" }[spec.difficulty]) + " · الدرجة الكلية: " + total, ""];
  spec.questions.forEach((q, i) => {
    lines.push("**" + (i + 1) + ")** " + q.text + "  _(" + q.points + " درجة)_");
    if (q.type === "mcq") q.choices!.forEach((c, k) => lines.push("   " + LETTERS[k] + ") " + c));
    if (q.type === "true_false") lines.push("   (صح / خطأ)");
    if (q.type === "short") lines.push("   (إجابة قصيرة)");
    lines.push("");
  });
  lines.push("**كيف تجيب:** أرسل إجاباتك مرقمة في رسالة واحدة، مثل: `1) ب` ثم `2) صح` ثم `3) 12.5` ثم `4) 3x^2 - 6x`. سأصححها وأعرض درجتك ونقاط ضعفك.");
  if (stats) lines.push("", "> ✅ تم التحقق من مفتاح الإجابات قبل عرض الامتحان: " + stats.engine + " سؤالاً بمحرك رياضي مستقل" + (stats.crossChecked ? "، و" + stats.crossChecked + " بحل مستقل من نموذج آخر" : "") + (stats.unverifiedShort ? "، و" + stats.unverifiedShort + " سؤال قصير يُصحَّح تقديرياً بالنموذج ولا يمكن التحقق من مفتاحه آلياً" : "") + (stats.rejected ? ". استُبعد " + stats.rejected + " سؤالاً لم يجتز التحقق." : "."));
  return lines.join("\n");
}

/* ======================= sealed key token ======================= */

export type ExamKey = { v: 1; uid: string; exp: number; title: string; topic: string; questions: ExamQuestion[] };
const b64u = (buf: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(buf as ArrayBuffer))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
async function aesKey(secret: string): Promise<CryptoKey> {
  const raw = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("mozaker-exam-key|" + secret));
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}
export async function sealExamKey(key: ExamKey, secret: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aesKey(secret), new TextEncoder().encode(JSON.stringify(key)));
  return b64u(iv) + "." + b64u(ct);
}
/** Returns the key, or null when the token is malformed, tampered with, expired or belongs to another user. */
export async function openExamKey(token: string, secret: string, uid: string, now = Date.now()): Promise<ExamKey | null> {
  try {
    const [iv, ct] = String(token).split(".");
    if (!iv || !ct) return null;
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64u(iv) }, await aesKey(secret), unb64u(ct));
    const k = JSON.parse(new TextDecoder().decode(plain)) as ExamKey;
    if (k.v !== 1 || k.uid !== uid || !(k.exp > now) || !Array.isArray(k.questions)) return null;
    return k;
  } catch { return null; }
}

/* ======================= reading the student's answers ======================= */

/**
 * "1) ب  2) صح  3) 12.5" (one per line or on one line) -> {1:"ب", 2:"صح", 3:"12.5"}.
 * A marker is "N)" or "N:" anywhere, or "N." / "N-" only at the start of a line (so "12.5" and "2 - 5" inside an answer are safe).
 * Markers must be in increasing order, which also protects answers that contain small numbers.
 */
export function parseStudentAnswers(text: string, n: number): Record<number, string> {
  const t = String(text || "").replace(/[٠-٩]/g, d => String("٠١٢٣٤٥٦٧٨٩".indexOf(d))).replace(/\r/g, "");
  const found: { n: number; at: number; end: number }[] = [];
  const add = (m: RegExpMatchArray) => { found.push({ n: Number(m[1]), at: m.index!, end: m.index! + m[0].length }); };
  for (const m of t.matchAll(/(?:^|[\s,،؛;])(?:س|سؤال|q|question)?\s*(\d{1,2})\s*[):]\s*/gi)) add(m);
  for (const m of t.matchAll(/^[ \t]*(?:س|سؤال|q)?\s*(\d{1,2})\s*[.\-–][ \t]+/gim)) add(m);
  found.sort((x, y) => x.at - y.at);
  const marks: typeof found = [];
  for (const f of found) { const last = marks[marks.length - 1]; if (f.n >= 1 && f.n <= n && (!last || (f.n > last.n && f.at >= last.end))) marks.push(f); }
  const out: Record<number, string> = {};
  marks.forEach((mk, i) => { out[mk.n] = t.slice(mk.end, i + 1 < marks.length ? marks[i + 1].at : t.length).replace(/[\s,،;؛]+$/g, "").trim(); });
  return out;
}

/* ======================= grading ======================= */

export type ItemStatus = "correct" | "partial" | "wrong" | "blank" | "needs_review";
export type GradedItem = { id: string; n: number; topic: string; status: ItemStatus; earned: number; points: number; student: string; correct: string; explanation: string; evidence?: string; estimate?: boolean };
export type ExamResult = { earned: number; total: number; percent: number; grade: string; items: GradedItem[]; weakTopics: { topic: string; lost: number; questions: number[] }[]; advice: string[]; needsReview: number };
export type ShortGrader = (q: ExamQuestion, student: string) => Promise<{ fraction: number; feedback: string } | null>;

const displayKey = (q: ExamQuestion): string => q.type === "mcq" ? LETTERS[letterIndex(q.answer)] + ") " + q.choices![letterIndex(q.answer)] : q.type === "true_false" ? (q.answer === "true" ? "صح" : "خطأ") : q.type === "roots" ? q.answer : q.answer;

export async function gradeAnswer(q: ExamQuestion, n: number, rawIn: string | undefined, shortGrader?: ShortGrader): Promise<GradedItem> {
  const raw = String(rawIn ?? "").trim();
  const base = { id: q.id, n, topic: q.topic, points: q.points, student: raw, correct: displayKey(q), explanation: q.explanation };
  if (!raw) return { ...base, status: "blank", earned: 0 };
  const done = (ok: boolean, evidence?: string): GradedItem => ({ ...base, status: ok ? "correct" : "wrong", earned: ok ? q.points : 0, evidence });
  switch (q.type) {
    case "mcq": {
      const idx = letterIndex(raw.replace(/^[^\p{L}\p{N}]+/u, "").split(/[\s)]/)[0]);
      let chosen = idx;
      if (chosen < 0) chosen = (q.choices || []).findIndex(c => c.trim().toLowerCase() === raw.toLowerCase());
      if (chosen < 0 || chosen >= (q.choices || []).length) return { ...base, status: "wrong", earned: 0, evidence: "لم أتعرف على الخيار الذي اخترته." };
      return done(chosen === letterIndex(q.answer));
    }
    case "true_false": { const v = parseTF(raw.split(/\s/)[0]); return v === null ? { ...base, status: "wrong", earned: 0, evidence: "اكتب صح أو خطأ." } : done(v === (q.answer === "true")); }
    case "numeric": case "algebraic": {
      if (q.check?.kind === "roots") {
        const t = truthOf(q);
        const vals = extractValues(raw).map(constValue);
        if (t?.kind === "set" && vals.length && vals.every(Number.isFinite)) {
          const hits = t.set!.filter(r => vals.some(v => closeTo(v, r, 1e-6))).length;
          const wrong = vals.filter(v => !t.set!.some(r => closeTo(v, r, 1e-6))).length;
          if (hits === t.set!.length && !wrong) return done(true);
          const fraction = Math.max(0, (hits - wrong) / Math.max(1, t.set!.length));
          const earned = Math.round(q.points * fraction * 4) / 4;
          return fraction > 0 ? { ...base, status: "partial", earned, evidence: "ذكرت " + hits + " من " + t.set!.length + " حلول صحيحة" + (wrong ? " مع " + wrong + " قيمة خاطئة." : ".") } : done(false, wrong ? "القيم المذكورة لا تحقق المعادلة." : "لم تُذكر أي قيمة صحيحة.");
        }
      }
      let verdict = engineAccepts(q, raw);
      if (verdict === null) { // no engine check: fall back to the (cross-checked) key
        const a = constValue(extractExpression(q.answer)), b = constValue(extractExpression(raw));
        if (Number.isFinite(a)) verdict = Number.isFinite(b) ? closeTo(a, b) || (decimalsOf(raw) > 0 && Math.abs(a - b) <= Math.pow(10, -decimalsOf(raw)) * 1.0000001) : false;
        else { const r = checkIdentity(extractExpression(raw), extractExpression(q.answer)); verdict = r.verdict === "unverified" ? null : r.verdict === "verified"; }
      }
      if (verdict === null) return { ...base, status: "needs_review", earned: 0, evidence: "تعذر تقييم صيغة إجابتك آلياً؛ راجعها مع معلمك." };
      return done(verdict, verdict ? undefined : "إجابتك لا تكافئ الإجابة الصحيحة رياضياً.");
    }
    case "short": {
      const g = shortGrader ? await shortGrader(q, raw).catch(() => null) : null;
      if (!g) return { ...base, status: "needs_review", earned: 0, estimate: true, evidence: "الإجابة القصيرة تحتاج مراجعة بشرية." };
      const fraction = Math.max(0, Math.min(1, Math.round(g.fraction * 4) / 4));
      const status: ItemStatus = fraction >= 1 ? "correct" : fraction > 0 ? "partial" : "wrong";
      return { ...base, status, earned: Math.round(q.points * fraction * 4) / 4, evidence: g.feedback, estimate: true };
    }
  }
}

const gradeLabel = (p: number) => p >= 90 ? "ممتاز" : p >= 75 ? "جيد جداً" : p >= 60 ? "جيد" : p >= 50 ? "مقبول" : "يحتاج مراجعة";

export async function gradeExam(key: ExamKey, answers: Record<number, string>, shortGrader?: ShortGrader): Promise<ExamResult> {
  const items: GradedItem[] = [];
  for (let i = 0; i < key.questions.length; i++) items.push(await gradeAnswer(key.questions[i], i + 1, answers[i + 1], shortGrader));
  const total = key.questions.reduce((a, q) => a + q.points, 0);
  const earned = items.reduce((a, i) => a + i.earned, 0);
  const percent = total ? Math.round((earned / total) * 1000) / 10 : 0;
  const byTopic = new Map<string, { lost: number; questions: number[] }>();
  for (const it of items) {
    const lost = it.points - it.earned;
    if (lost <= 0 || it.status === "needs_review") continue;
    const t = byTopic.get(it.topic) || { lost: 0, questions: [] };
    t.lost += lost; t.questions.push(it.n); byTopic.set(it.topic, t);
  }
  const weakTopics = [...byTopic.entries()].map(([topic, v]) => ({ topic, ...v })).sort((a, b) => b.lost - a.lost);
  const advice = weakTopics.slice(0, 3).map(w => "راجع «" + w.topic + "»: فقدت " + w.lost + " درجة في الأسئلة " + w.questions.join("، ") + ". ابدأ بإعادة حل أمثلتها ثم جرّب سؤالاً جديداً في الجزء نفسه.");
  if (!weakTopics.length && items.every(i => i.status === "correct")) advice.push("أداء كامل. جرّب مستوى أصعب أو موضوعاً قريباً.");
  const blank = items.filter(i => i.status === "blank").length;
  if (blank) advice.push("تركت " + blank + " سؤالاً دون إجابة؛ حاول الإجابة حتى لو لم تكن واثقاً، فالمحاولة تكشف موضع الضعف.");
  return { earned, total, percent, grade: gradeLabel(percent), items, weakTopics, advice, needsReview: items.filter(i => i.status === "needs_review").length };
}

export function renderResult(r: ExamResult): string {
  const mark = { correct: "✅", partial: "🟡", wrong: "❌", blank: "⬜", needs_review: "❔" } as const;
  const lines: string[] = ["## نتيجتك: " + r.earned + " من " + r.total + " (" + r.percent + "٪) — " + r.grade, ""];
  for (const it of r.items) {
    lines.push(mark[it.status] + " **سؤال " + it.n + "** (" + it.earned + "/" + it.points + ")" + (it.status === "correct" ? "" : it.status === "blank" ? " — لم تجب" : " — إجابتك: " + (it.student || "—").slice(0, 80)));
    if (it.status !== "correct") {
      lines.push("   الإجابة الصحيحة: " + it.correct + (it.estimate ? " (تقدير تقريبي لإجابة قصيرة)" : ""));
      if (it.evidence) lines.push("   " + it.evidence);
      if (it.explanation) lines.push("   لماذا؟ " + it.explanation);
    }
  }
  if (r.needsReview) lines.push("", "> ❔ " + r.needsReview + " إجابة لم يتمكن النظام من تقييمها آلياً ولم تُحتسب؛ راجعها مع معلمك.");
  if (r.weakTopics.length) { lines.push("", "**نقاط الضعف:** " + r.weakTopics.map(w => w.topic + " (−" + w.lost + ")").join("، ")); }
  if (r.advice.length) lines.push("", "**ماذا تفعل الآن:**", ...r.advice.map(a => "- " + a));
  return lines.join("\n");
}

/* ======================= request detection ======================= */

/** Pull topic, count and difficulty out of "اعمل لي امتحان في التفاضل 8 أسئلة صعب". */
export function parseExamRequest(message: string): { topic: string; count: number; difficulty: "easy" | "medium" | "hard" } {
  const t = String(message || "").replace(/[٠-٩]/g, d => String("٠١٢٣٤٥٦٧٨٩".indexOf(d)));
  const count = Math.max(3, Math.min(12, Number(/(\d{1,2})\s*(?:سؤال|أسئلة|اسئلة|questions?)/i.exec(t)?.[1]) || 5));
  const difficulty = /(?:صعب|متقدم|hard|difficult)/i.test(t) ? "hard" : /(?:سهل|مبتدئ|بسيط|easy|simple)/i.test(t) ? "easy" : "medium";
  let topic = (/(?:امتحان|اختبار|exam|test)\s*(?:كامل|شامل|تدريبي)?\s*(?:في|على|عن|حول|بعنوان|on|about|in)\s+(.+)$/i.exec(t)?.[1] || t).replace(/\d+\s*(?:سؤال|أسئلة|اسئلة|questions?)/gi, "").replace(/(?:صعب|سهل|متوسط|hard|easy|medium)/gi, "").replace(/[؟?.!]+$/g, "").trim();
  if (topic.length < 2) topic = "المنهج العام";
  return { topic: topic.slice(0, 120), count, difficulty };
}

/** Does this message look like the student submitting answers to the exam of `n` questions? */
export function looksLikeAnswers(message: string, n: number): boolean {
  const got = Object.keys(parseStudentAnswers(message, n)).length;
  return got >= Math.min(2, n) || (got >= 1 && /(?:صحح|اجابات|إجابات|اجابتي|إجابتي|answers)/i.test(message));
}

export { toStr, mathSegments };
