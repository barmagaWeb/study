// Verification orchestrator. Pure (the network call is injected), so it is fully testable with Node.
//
// Layers, in order of trust:
//   1. SymPy service (optional, MATH_VERIFIER_URL): exact symbolic checks.
//   2. Local engine (mathcas.ts): always available, exact for polynomial/rational algebra, numeric elsewhere.
//   3. Legacy arithmetic checker (mathcheck.ts): plain "a × b = c".
// The model is never asked to verify its own arithmetic. When no engine can decide, the claim is reported as unverified.

import {
  checkIdentity, checkNumeric, checkDerivative, checkAntiderivative, checkDefiniteIntegral, checkLimit, checkRoots, checkExtremum, checkInequality, checkLinearSystem, solveLinearSystem, fmtRational,
  analyzeFunction, solveEquationAst, parseExpr, integrateNumeric, evalNode, freeVars, derivativeString, toStr,
} from "./mathcas.ts";
import type { CheckResult } from "./mathcas.ts";
import { extractClaims, detectMathTask } from "./mathtext.ts";
import type { Claim, MathTask } from "./mathtext.ts";
import { verifyArithmetic } from "./mathcheck.ts";
import { verifyChemicalEquations, verifyPhysicsDimensionsInText } from "./scienceverify.ts";
import { verifyArabicGrammar, checkArabicPremises } from "./arabicverify.ts";
import { checkParsing } from "./irab.ts";

export type ErrorCategory = "scientific" | "mathematical" | "linguistic" | "logical" | "conceptual" | "missing_explanation" | "unsupported_claim" | "incorrect_assumptions";

export type ClaimReport = {
  id: string; kind: string; text: string; line: number;
  verdict: "verified" | "refuted" | "unverified";
  method: string; engine: "local" | "sympy" | "legacy"; detail: string;
  expected?: string; reason?: string; suspect?: boolean;
  errorCategory?: ErrorCategory;
};
export type VerificationReport = {
  engine: "none" | "local" | "sympy+local";
  status: "verified" | "refuted" | "partial" | "unchecked";
  checked: number;      // claims with a definitive verdict (verified or refuted)
  verified: number; refuted: number; unverified: number; skipped: number;
  issues: ClaimReport[];
  claims: ClaimReport[];
  service: { configured: boolean; used: boolean; error?: string };
};

export type ServiceConfig = { url: string; token: string; fetchImpl?: typeof fetch; timeoutMs?: number };

/** Run one claim on the local engine. Never throws. */
export function runClaimLocal(c: Claim): CheckResult {
  try {
    switch (c.kind) {
      case "identity": return checkIdentity(c.lhs!, c.rhs!);
      case "numeric": return checkNumeric(c.lhs!, c.rhs!);
      case "derivative": return checkDerivative(c.expr!, c.wrt!, c.result!, c.order || 1);
      case "antiderivative": return checkAntiderivative(c.expr!, c.wrt!, c.result!);
      case "definite_integral": return checkDefiniteIntegral(c.expr!, c.wrt!, c.lower!, c.upper!, c.result!);
      case "limit": return checkLimit(c.expr!, c.wrt!, c.point!, c.dir || "both", c.result!);
      case "roots": return checkRoots(c.lhs!, c.rhs!, c.wrt!, c.claimed || [], !!c.claimsAll);
      case "extremum": return checkExtremum(c.expr!, c.wrt!, c.at!, c.type!, c.value);
      case "inequality": return checkInequality(c.lhs!, c.rel!, c.rhs!, c.wrt!, c.intervals || []);
      case "linear_system": return checkLinearSystem(c.equations || [], c.vars || [], c.claimedMap || {});
    }
    return { verdict: "unverified", method: "none", detail: "نوع غير مدعوم", reason: "unsupported_kind" };
  } catch (e) {
    return { verdict: "unverified", method: "none", detail: "تعذر التحقق", reason: "engine_error:" + String((e as Error)?.message || e).slice(0, 60) };
  }
}

/**
 * Rewrite every expression of a claim in the fully explicit grammar (explicit *, parenthesised calls, rationals) using OUR parser,
 * so SymPy evaluates exactly the same reading of the text as the local engine. Returns null when any field is unparseable or ambiguous.
 */
export function canonicalizeClaim(c: Claim): Claim | null {
  const canon = (src?: string): string | null | undefined => {
    if (src === undefined) return undefined;
    const p = parseExpr(src);
    return !p || p.ambiguous ? null : toStr(p.ast);
  };
  const out: Claim = { ...c };
  for (const k of ["lhs", "rhs", "expr", "result", "lower", "upper", "point", "at", "value"] as const) {
    if (c[k] === undefined) continue;
    const v = canon(c[k]);
    if (v === null || v === undefined) return null;
    out[k] = v;
  }
  if (c.claimed) { const list = c.claimed.map(canon); if (list.some(x => !x)) return null; out.claimed = list as string[]; }
  if (c.intervals) {
    const ivs = c.intervals.map(i => ({ ...i, lo: canon(i.lo), hi: canon(i.hi) }));
    if (ivs.some(i => !i.lo || !i.hi)) return null;
    out.intervals = ivs as typeof c.intervals;
  }
  if (c.kind === "numeric") (out as Claim & { rhsText?: string }).rhsText = c.rhs;
  return out;
}

/** POST all claims to the SymPy service. Returns a map id -> result, or an error string. Never throws. */
export async function callSympyService(claims: Claim[], cfg: ServiceConfig): Promise<{ results: Map<string, CheckResult>; error?: string }> {
  const results = new Map<string, CheckResult>();
  const sendable = claims.map(canonicalizeClaim).filter((x): x is Claim => !!x);
  if (!cfg.url || !cfg.token || !sendable.length) return { results };
  try {
    const f = cfg.fetchImpl || fetch;
    const res = await f(cfg.url.replace(/\/+$/, "") + "/verify", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + cfg.token },
      body: JSON.stringify({ claims: sendable }),
      signal: AbortSignal.timeout(cfg.timeoutMs ?? 6000),
    });
    if (!res.ok) return { results, error: "http_" + res.status };
    const payload = await res.json().catch(() => null);
    const list = Array.isArray(payload?.results) ? payload.results : null;
    if (!list) return { results, error: "bad_payload" };
    for (const r of list) {
      if (!r || typeof r.id !== "string" || !["verified", "refuted", "unverified"].includes(r.verdict)) continue;
      results.set(r.id, {
        verdict: r.verdict, method: r.method === "exact" ? "exact" : r.method === "numeric" ? "numeric" : "none",
        detail: String(r.detail || "").slice(0, 300), expected: r.expected ? String(r.expected).slice(0, 300) : undefined, reason: r.reason ? String(r.reason).slice(0, 80) : undefined,
      });
    }
    return { results };
  } catch (e) {
    const name = (e as Error)?.name === "TimeoutError" || (e as Error)?.name === "AbortError" ? "timeout" : "network_error";
    return { results, error: name };
  }
}

/** Combine a local and a SymPy verdict. Disagreement is never reported as an error against the student's or tutor's work. */
export function mergeVerdicts(local: CheckResult, remote?: CheckResult): { result: CheckResult; engine: "local" | "sympy" } {
  if (!remote || remote.verdict === "unverified") return { result: local, engine: "local" };
  if (local.verdict === "unverified") return { result: remote, engine: "sympy" };
  if (local.verdict === remote.verdict) {
    // Prefer the exact explanation; keep the local counterexample/expected text when SymPy gives none.
    return { result: { ...remote, expected: remote.expected || local.expected, counterexample: local.counterexample, method: remote.method === "none" ? local.method : remote.method }, engine: "sympy" };
  }
  return { result: { verdict: "unverified", method: "none", detail: "تعارض بين محركي التحقق؛ لم يُحكم على هذه الخطوة.", reason: "engine_conflict" }, engine: "local" };
}

const norm = (s: string) => String(s).replace(/[×·]/g, "*").replace(/\s+/g, "").replace(/[()]/g, "").toLowerCase();

export async function verifyAnswer(answer: string, opts: { context?: string; service?: ServiceConfig; domain?: string } = {}): Promise<VerificationReport> {
  const text = String(answer || "");
  const { claims, skipped } = extractClaims(text, opts.context || "");
  const configured = !!(opts.service?.url && opts.service?.token);
  let remote = new Map<string, CheckResult>();
  let serviceError: string | undefined;
  let serviceUsed = false;
  if (configured && claims.length) {
    const r = await callSympyService(claims, opts.service!);
    remote = r.results; serviceError = r.error; serviceUsed = r.results.size > 0;
  }
  const reports: ClaimReport[] = [];
  for (const c of claims) {
    const local = runClaimLocal(c);
    const { result, engine } = mergeVerdicts(local, remote.get(c.id));
    reports.push({
      id: c.id, kind: c.kind, text: c.text, line: c.line, verdict: result.verdict, method: result.method, engine,
      detail: result.detail, expected: result.expected, reason: result.reason, suspect: c.suspect,
      ...(result.verdict === "refuted" ? { errorCategory: "mathematical" as const } : {}),
    });
  }
  // Deterministic chemistry & physics-dimension validation for explicitly supported lines.
  try {
    for (const c of verifyChemicalEquations(text)) {
      reports.push({ id: "C" + reports.length, kind: c.kind, text: c.text, line: c.line, verdict: c.verdict,
        method: c.method, engine: "local", detail: c.detail, expected: c.expected,
        ...(c.verdict === "refuted" ? { errorCategory: "scientific" as const } : {}) });
    }
    for (const u of verifyPhysicsDimensionsInText(text)) {
      reports.push({ id: "U" + reports.length, kind: u.kind, text: u.text, line: u.line, verdict: u.verdict,
        method: u.method, engine: "local", detail: u.detail, expected: u.expected,
        ...(u.verdict === "refuted" ? { errorCategory: "scientific" as const } : {}) });
    }
  } catch { /* unsupported chemistry/physics syntax must not break the main answer path */ }

  // Deterministic Arabic grammar verification when relevant cues are present.
  try {
    const arabicSignals = opts.domain === "arabic" || /(?:إعراب|اعراب|أعرب|اعرب|النحو|الأسماء الخمسة|الاسماء الخمسة|إنَّ|إنّ|أداة شرط|مبتدأ|خبر|فاعل|حال|تمييز|نعت|مثنى|جمع مذكر|جمع مؤنث)/.test((opts.context || "") + "\n" + text);
    if (arabicSignals) {
      for (const a of verifyArabicGrammar(text, opts.context || "")) {
        reports.push({
          id: "A" + reports.length, kind: a.kind, text: a.text, line: a.line, verdict: a.verdict,
          method: a.method, engine: "local", detail: a.detail, expected: a.expected,
          ...(a.verdict === "refuted" ? { errorCategory: a.errorCategory } : {}),
        });
      }
    }
  } catch { /* Arabic verification must never break the main answer path */ }

  // A separate closed-school parser compares the model analysis with a reference derived from the original sentence.
  // Unsupported constructions produce an explicit unverified finding, never an implied pass.
  try {
    const parsing = checkParsing(opts.context || "", text);
    if (parsing) {
      for (const f of parsing.findings) {
        reports.push({
          id: "IR" + reports.length,
          kind: "arabic_parsing",
          text: f.text || f.code,
          line: -1,
          verdict: f.verdict,
          method: "closed_school_arabic_parser",
          engine: "local",
          detail: f.detail,
          expected: f.expected,
          ...(f.verdict === "refuted" ? { errorCategory: "linguistic" as const } : {}),
        });
      }
    }
  } catch { /* Unsupported or malformed parsing requests must not break the answer path. */ }

  // The closed-school parser checks word roles/cases/signs, not every explanatory sentence.
  // Mark accompanying rule explanations as unverified so a partial parse cannot certify the whole answer.
  if (opts.domain === "arabic" && reports.some(r => r.method === "closed_school_arabic_parser")
      && /(?:سبب|لان|علامه|حرف|قاعده|الشرح|شرح مبسط|يرفع|تنصب|ينصب|يجر)/.test(normAr(text))) {
    reports.push({
      id: "ARX",
      kind: "arabic_explanation_coverage",
      text: "التعليلات والقواعد المصاحبة للإعراب",
      line: -1,
      verdict: "unverified",
      method: "none",
      engine: "local",
      detail: "المحلل تحقق من وظائف الكلمات وحالاتها وعلاماتها المدعومة، لكنه لا يثبت تلقائياً صحة كل تعليل لفظي أو قاعدة عامة في الشرح.",
      reason: "explanatory_claims_not_fully_covered",
    });
  }

  // Plain arithmetic the claim extractor did not already cover (kept from the original checker so nothing regresses).
  try {
    const seen = new Set(reports.filter(r => r.kind === "numeric").map(r => norm(r.text)));
    const legacy = verifyArithmetic(text);
    for (const e of legacy.errors) {
      const key = norm(e.expression + "=" + e.claimed);
      if (seen.has(key) || [...seen].some(k => k.includes(norm(e.expression)))) continue;
      reports.push({ id: "L" + reports.length, kind: "numeric", text: e.expression + " = " + e.claimed, line: -1, verdict: "refuted", method: "numeric", engine: "legacy", detail: "الناتج غير صحيح.", expected: "القيمة الصحيحة = " + e.actual, errorCategory: "mathematical" });
    }
  } catch { /* legacy checker is best-effort */ }

  const verified = reports.filter(r => r.verdict === "verified").length;
  const refuted = reports.filter(r => r.verdict === "refuted").length;
  const unverified = reports.filter(r => r.verdict === "unverified").length;
  const status: VerificationReport["status"] = refuted ? "refuted" : !reports.length ? "unchecked" : unverified ? (verified ? "partial" : "unchecked") : "verified";
  return {
    engine: serviceUsed ? "sympy+local" : reports.length ? "local" : "none",
    status, checked: verified + refuted, verified, refuted, unverified, skipped,
    issues: reports.filter(r => r.verdict === "refuted").slice(0, 8),
    claims: reports.slice(0, 40),
    service: { configured, used: serviceUsed, error: serviceError },
  };
}

/* ======================= messages ======================= */

/** Internal repair instruction. Not shown to the student. */
export function repairNote(issues: ClaimReport[], previousAnswer: string): string {
  const lines = issues.slice(0, 6).map(i => "- الخطوة: " + i.text + "\n  المشكلة: " + i.detail + (i.expected ? "\n  الصحيح حسب محرك التحقق: " + i.expected : ""));
  return [
    "[مراجعة آلية مستقلة — تعليمات داخلية ولا تذكرها للطالب]",
    "حلل محرك رياضي مستقل (ليس أنت) إجابتك السابقة ووجد خطوات غير صحيحة:",
    ...lines,
    "أعد حل المسألة من البداية بعناية، ولا تكتفِ بتعديل النتيجة النهائية: صحح الخطوة الخاطئة وكل ما يترتب عليها، وتحقق من كل تحويل جبري قبل كتابته. إن لم تكن متأكداً من خطوة فاذكر ذلك صراحة بدل اختلاقها. لا تشر إلى أنك صححت شيئاً.",
    "",
    "إجابتك السابقة:",
    String(previousAnswer || "").slice(0, 6000),
  ].join("\n");
}

/** Visible note when a verified mistake survives the repair attempts, so the student is never silently misled. */
export function verificationWarning(issues: ClaimReport[]): string {
  if (!issues.length) return "";
  const items = issues.slice(0, 3).map(i => "`" + i.text + "` — " + i.detail + (i.expected ? " (" + i.expected + ")" : ""));
  return "\n\n> ⚠️ **تنبيه:** فحص آلي مستقل وجد أن بعض الخطوات أعلاه غير صحيحة، فلا تعتمد عليها قبل مراجعتها: " + items.join(" ؛ ");
}

/** Honest label for math answers where the engine could not check anything. Empty for non-math answers. */
export function uncheckedNote(report: VerificationReport, isMathTask: boolean): string {
  if (!isMathTask || report.status === "verified" || report.status === "refuted") return "";
  return report.checked === 0 || report.unverified > 0 || report.status === "partial" || report.status === "unchecked" ? "\n\n> ℹ️ لم يتمكن المحرك الآلي من التحقق من جميع خطوات هذا الحل؛ توجد خطوات غير مدعومة أو خارج نطاق المحرك، فراجعها بنفسك أو مع معلمك." : "";
}

/* ======================= engine-computed reference (for math questions) ======================= */

export type Reference = { kind: string; lines: string[]; source: "local" };
const rr = (x: number) => String(Number(x.toFixed(6)));

/**
 * For a simple, unambiguous math request, let the engine compute the answer first. The result is handed to the model as a
 * trusted reference to build the worked solution around, and the final answer is verified against the engine again afterwards.
 */
export function computeReference(task: MathTask | null): Reference | null {
  if (!task) return null;
  try {
    switch (task.kind) {
      case "derivative": {
        const d = derivativeString(task.expr, task.wrt, task.order);
        return d ? { kind: task.kind, source: "local", lines: ["المشتقة " + (task.order === 2 ? "الثانية " : "") + "للدالة " + task.expr + " بالنسبة إلى " + task.wrt + " تساوي: " + d] } : null;
      }
      case "roots": {
        const L = parseExpr(task.lhs), R = parseExpr(task.rhs);
        if (!L || !R || L.ambiguous || R.ambiguous) return null;
        const s = solveEquationAst(L.ast, R.ast, task.wrt);
        if (!s) return null;
        return { kind: task.kind, source: "local", lines: [s.roots.length ? "الحلول الحقيقية للمعادلة " + task.lhs + " = " + task.rhs + ": " + task.wrt + " = " + s.roots.map(rr).join(" ، ") + (s.complete ? " (حلول كاملة)" : " (تقدير عددي، قد لا تكون كاملة)") : "لا توجد حلول حقيقية للمعادلة " + task.lhs + " = " + task.rhs + (s.complete ? "" : " ضمن النطاق المفحوص")] };
      }
      case "critical": {
        const a = analyzeFunction(task.expr, task.wrt);
        if (!a) return null;
        const lines = ["مشتقة الدالة: " + a.derivative];
        lines.push(a.critical.length ? "النقاط الحرجة: " + a.critical.map(p => task.wrt + " = " + rr(p.x) + " (القيمة " + rr(p.y) + "، " + (p.type === "max" ? "نهاية عظمى" : p.type === "min" ? "نهاية صغرى" : "غير محددة بالاختبار الثاني") + ")").join(" ؛ ") : "لا توجد نقاط حرجة حقيقية");
        lines.push(a.inflection.length ? "نقاط الانعطاف: " + a.inflection.map(p => task.wrt + " = " + rr(p.x) + " (القيمة " + rr(p.y) + ")").join(" ؛ ") : "لا توجد نقاط انعطاف حقيقية");
        return { kind: task.kind, source: "local", lines };
      }
      case "definite_integral": {
        const f = parseExpr(task.expr), lo = parseExpr(task.lower), hi = parseExpr(task.upper);
        if (!f || !lo || !hi || f.ambiguous || freeVars(f.ast).size > 1) return null;
        const v = [...freeVars(f.ast)][0] || task.wrt;
        const r = integrateNumeric(x => evalNode(f.ast, { [v]: x }), evalNode(lo.ast, {}), evalNode(hi.ast, {}));
        return r.stable && Number.isFinite(r.value) ? { kind: task.kind, source: "local", lines: ["القيمة العددية للتكامل المحدد ≈ " + rr(r.value)] } : null;
      }
      case "linear_system": {
        const sol = solveLinearSystem(task.equations, task.vars);
        if (!sol) return null;
        if (sol.status === "none") return { kind: task.kind, source: "local", lines: ["نظام المعادلات غير متسق (لا يوجد حل)."] };
        if (sol.status === "infinite") return { kind: task.kind, source: "local", lines: ["لنظام المعادلات عدد لا نهائي من الحلول."] };
        return { kind: task.kind, source: "local", lines: ["حل النظام: " + task.vars.map(v => `${v} = ${fmtRational(sol.values[v])}`).join(" ، ")] };
      }
      case "numeric": {
        const p = parseExpr(task.expr);
        if (!p || p.ambiguous || freeVars(p.ast).size) return null;
        const v = evalNode(p.ast, {});
        if (!Number.isFinite(v)) return null;
        return { kind: task.kind, source: "local", lines: [`القيمة المحسوبة لـ (${task.expr}) = ${rr(v)}`] };
      }
      default: return null;
    }
  } catch { return null; }
}

/** Reference block appended to the system prompt. Contains only engine output. */
export function referenceGuidance(ref: Reference | null): string {
  if (!ref) return "";
  return "مرجع محسوب آلياً بمحرك رياضي مستقل (موثوق؛ ابنِ الحل خطوة بخطوة ليصل إلى هذه النتيجة، ولا تغيّرها. إن وجدت أن خطواتك تؤدي إلى نتيجة مختلفة فراجع خطواتك أنت):\n- " + ref.lines.join("\n- ");
}

export { detectMathTask, toStr };

/* ======================= false premises in the student's own question ======================= */

/** Verify mathematical claims the STUDENT states as facts ("since 3 × 4 = 11 ..."). Only definitive refutations are returned. */
export async function checkPremises(question: string): Promise<ClaimReport[]> {
  const rep = await verifyAnswer(question, { context: "" });
  const mathIssues = rep.issues.filter(i => !i.suspect && i.kind !== "arabic_grammar");
  const arIssues: ClaimReport[] = checkArabicPremises(question).map((a, idx) => ({
    id: "AP" + idx, kind: a.kind, text: a.text, line: a.line, verdict: a.verdict,
    method: a.method, engine: "local", detail: a.detail, expected: a.expected, errorCategory: a.errorCategory,
  }));
  return [...mathIssues, ...arIssues];
}

/** Internal guidance telling the tutor to correct a wrong premise first instead of building on it. */
export function premiseGuidance(issues: ClaimReport[]): string {
  if (!issues.length) return "";
  const items = issues.slice(0, 3).map(i => "«" + i.text + "»" + (i.expected ? " (" + i.expected + ")" : ""));
  return "تنبيه: يحتوي سؤال الطالب على معلومة غير صحيحة تحقق منها محرك مستقل: " + items.join(" ؛ ") + ". صحح هذا الافتراض أولاً بلطف وبإيجاز، ثم أجب عن السؤال بناءً على الصواب، ولا تبنِ على الافتراض الخاطئ.";
}
