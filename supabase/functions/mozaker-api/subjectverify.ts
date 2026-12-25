// Subject verification: deterministic, no model is called. The answer under test never determines the expected result.
// Silence means "not covered", never "correct".

import { checkParsing, fold } from "./irab.ts";
import { detectMathTask } from "./mathtext.ts";
import { parseExpr, evalNode, solveEquationAst } from "./mathcas.ts";
import { verifyChemicalEquations } from "./scienceverify.ts";
import { bad, ok, unknown, toLatinDigits, type Finding, type Severity, type Subject, type SubjectCheck } from "./verifytypes.ts";

type Q = "distance" | "time" | "mass" | "velocity" | "accel" | "force" | "energy" | "power" | "voltage" | "current" | "resistance" | "area" | "volume" | "density" | "pressure" | "momentum";

// unit spelling -> [quantity, factor to SI]. Longest spellings are matched first.
const UNITS: Record<string, [Q, number]> = {
  "m/s^2": ["accel", 1], "م/ث^2": ["accel", 1], "م/ث2": ["accel", 1], "m/s2": ["accel", 1],
  "km/h": ["velocity", 1 / 3.6], "كم/س": ["velocity", 1 / 3.6], "كم/ساعة": ["velocity", 1 / 3.6], "m/s": ["velocity", 1], "م/ث": ["velocity", 1],
  "kg/m^3": ["density", 1], "كجم/م^3": ["density", 1], "g/cm^3": ["density", 1000], "جم/سم^3": ["density", 1000],
  "kg·m/s": ["momentum", 1], "kg*m/s": ["momentum", 1], "كجم.م/ث": ["momentum", 1],
  "m^2": ["area", 1], "م^2": ["area", 1], "cm^2": ["area", 1e-4], "سم^2": ["area", 1e-4],
  "m^3": ["volume", 1], "م^3": ["volume", 1], "cm^3": ["volume", 1e-6], "سم^3": ["volume", 1e-6],
  km: ["distance", 1000], "كيلومتر": ["distance", 1000], "كم": ["distance", 1000], cm: ["distance", 0.01], "سنتيمتر": ["distance", 0.01], "سم": ["distance", 0.01], m: ["distance", 1], "مترا": ["distance", 1], "متر": ["distance", 1], "أمتار": ["distance", 1], "م": ["distance", 1],
  min: ["time", 60], "دقيقة": ["time", 60], "دقائق": ["time", 60], h: ["time", 3600], "ساعة": ["time", 3600], "ساعات": ["time", 3600], s: ["time", 1], "ثانية": ["time", 1], "ثوان": ["time", 1], "ثواني": ["time", 1], "ث": ["time", 1],
  kg: ["mass", 1], "كيلوجرام": ["mass", 1], "كيلوغرام": ["mass", 1], "كجم": ["mass", 1], "كغ": ["mass", 1], g: ["mass", 0.001], "جرام": ["mass", 0.001], "جم": ["mass", 0.001],
  kN: ["force", 1000], N: ["force", 1], "نيوتن": ["force", 1],
  kJ: ["energy", 1000], J: ["energy", 1], "جول": ["energy", 1], kW: ["power", 1000], W: ["power", 1], "وات": ["power", 1], "واط": ["power", 1],
  V: ["voltage", 1], "فولت": ["voltage", 1], A: ["current", 1], "أمبير": ["current", 1], "امبير": ["current", 1],
  ohm: ["resistance", 1], "Ω": ["resistance", 1], "أوم": ["resistance", 1], "اوم": ["resistance", 1],
  Pa: ["pressure", 1], "باسكال": ["pressure", 1],
};
const UNIT_RE = Object.keys(UNITS).sort((a, b) => b.length - a.length).map(u => u.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
const QTY_RE = new RegExp("(-?\\d+(?:\\.\\d+)?)\\s*(" + UNIT_RE + ")(?![A-Za-z\\u0621-\\u064A0-9^/])", "g");

export const normUnits = (s: string) => toLatinDigits(String(s || "")).replace(/²/g, "^2").replace(/³/g, "^3").normalize("NFKC")
  .replace(/\\(?:text|mathrm)\{([^{}]*)\}/g, "$1").replace(/[$`*]{2,}|\$/g, " ").replace(/متر\s*\/\s*ثانية/g, "م/ث");

export function quantities(s: string): { value: number; q: Q; unit: string; si: number }[] {
  return [...normUnits(s).matchAll(QTY_RE)].map(m => ({ value: Number(m[1]), q: UNITS[m[2]][0], unit: m[2], si: Number(m[1]) * UNITS[m[2]][1] }));
}


/* ---------------- final answer ---------------- */

const CUE = /(?:الإجابة النهائية|الاجابة النهائية|الناتج|إذن|اذن|final answer|the answer is|∴)/i;
/** The line stating the result. null when the answer has no clear result line: nothing is rejected on a guess. */
function finalLine(answer: string): string | null {
  const lines = normUnits(answer).replace(/\*\*/g, "").split("\n").map(l => l.trim()).filter(l => l && !l.startsWith(">"));
  for (let i = lines.length - 1; i >= 0; i--) if (CUE.test(lines[i])) return /\d/.test(lines[i]) ? lines[i] : lines[i + 1] || null;
  const last = lines[lines.length - 1] || "";
  return last.includes("=") ? last : null;
}
function numbers(line: string): number[] {
  const tail = line.slice(line.lastIndexOf("=") + 1).replace(/\^\s*-?\d+/g, "");
  return [...tail.matchAll(/(-?\d+(?:\.\d+)?)(?:\s*\/\s*(\d+))?/g)].map(m => Number(m[1]) / Number(m[2] || 1));
}
const near = (a: number, b: number) => Math.abs(a - b) <= Math.max(0.005, Math.abs(b) * 0.002);
const show = (n: number) => String(Number(n.toFixed(4)));

function compare(subject: Subject, got: number | undefined, gold: number, unit = ""): SubjectCheck {
  const text = show(gold) + (unit ? " " + unit : "");
  const finding = got === undefined ? unknown("final_missing", "", "لا توجد نتيجة نهائية واضحة.")
    : near(got, gold) ? ok("final_value", text, "مطابق للحساب المستقل.") : bad("final_value", "critical", String(got), "الناتج يخالف الحساب المستقل.", text);
  return { subject, covered: finding.verdict === "verified", findings: [finding], reference: "الإجابة النهائية: " + text };
}

/* ---------------- mathematics ---------------- */

export function checkMath(question: string, answer: string): SubjectCheck | null {
  const task = detectMathTask(question);
  if (task?.kind === "numeric") {
    const p = parseExpr(task.expr);
    if (!p || p.ambiguous) return null;
    const gold = evalNode(p.ast, {});
    if (!Number.isFinite(gold)) return null;
    const line = finalLine(answer);
    return compare("math", line ? numbers(line).pop() : undefined, gold);
  }
  if (task?.kind === "roots") {
    const l = parseExpr(task.lhs), r = parseExpr(task.rhs);
    if (!l || !r || l.ambiguous || r.ambiguous) return null;
    const s = solveEquationAst(l.ast, r.ast, task.wrt);
    if (!s || !s.complete || !s.roots.length) return null;
    const line = finalLine(answer);
    const got = line ? [...line.matchAll(/=\s*(-?\d+(?:\.\d+)?)(?:\s*\/\s*(\d+))?/g)].map(m => Number(m[1]) / Number(m[2] || 1)) : [];
    const gold = s.roots.map(x => task.wrt + " = " + show(x)).join(" أو ");
    const right = got.length === s.roots.length && s.roots.every(x => got.some(g => near(g, x)));
    const finding = !got.length ? unknown("final_missing", "", "لا توجد جذور نهائية واضحة.")
      : right ? ok("roots", gold, "مطابق للحل المستقل.") : bad("roots", "critical", got.join(", "), "الحل يخالف الحل المستقل.", gold);
    return { subject: "math", covered: right, findings: [finding], reference: "الإجابة النهائية: " + gold };
  }
  return null;
}

/* ---------------- physics ---------------- */

type Law = { asked: RegExp; out: Q; needs: Q[]; f: (v: number[]) => number; name: string; unit: string };
const LAWS: Law[] = [
  { asked: /طاقة (?:ال)?حرك|الطاقة الحركية|kinetic/i, out: "energy", needs: ["mass", "velocity"], f: ([m, v]) => 0.5 * m * v * v, name: "طح = ½ ك ع²", unit: "J" },
  { asked: /(?:احسب|أوجد|ما)\s+(?:مقدار )?القوة/, out: "force", needs: ["mass", "accel"], f: ([m, a]) => m * a, name: "ق = ك × ج", unit: "N" },
  { asked: /(?:احسب|أوجد|ما)\s+(?:مقدار )?(?:ال)?سرعة/, out: "velocity", needs: ["distance", "time"], f: ([d, t]) => d / t, name: "ع = ف ÷ ز", unit: "m/s" },
  { asked: /(?:احسب|أوجد|ما)\s+(?:ال)?مسافة/, out: "distance", needs: ["velocity", "time"], f: ([v, t]) => v * t, name: "ف = ع × ز", unit: "m" },
  { asked: /(?:احسب|أوجد|ما)\s+(?:ال)?كثافة/, out: "density", needs: ["mass", "volume"], f: ([m, v]) => m / v, name: "ث = ك ÷ ح", unit: "kg/m^3" },
  { asked: /(?:احسب|أوجد|ما)\s+(?:شدة )?(?:ال)?تيار/, out: "current", needs: ["voltage", "resistance"], f: ([v, r]) => v / r, name: "ت = جـ ÷ م", unit: "A" },
  { asked: /(?:احسب|أوجد|ما)\s+(?:فرق )?(?:ال)?جهد/, out: "voltage", needs: ["current", "resistance"], f: ([i, r]) => i * r, name: "جـ = ت × م", unit: "V" },
  { asked: /(?:احسب|أوجد|ما)\s+(?:ال)?قدرة/, out: "power", needs: ["voltage", "current"], f: ([v, i]) => v * i, name: "القدرة = جـ × ت", unit: "W" },
  { asked: /(?:كمية (?:ال)?حركة|momentum)/i, out: "momentum", needs: ["mass", "velocity"], f: ([m, v]) => m * v, name: "كح = ك × ع", unit: "kg*m/s" },
];

export function checkPhysics(question: string, answer: string): SubjectCheck | null {
  const q = normUnits(question);
  const laws = LAWS.filter(l => l.asked.test(q));
  if (laws.length !== 1) return null;
  const law = laws[0], given = quantities(q);
  if (given.length !== law.needs.length) return null;
  const values = law.needs.map(n => given.find(g => g.q === n)?.si);
  if (values.some(v => v === undefined)) return null;
  const gold = law.f(values as number[]);
  if (!Number.isFinite(gold)) return null;
  const line = finalLine(answer);
  const stated = line ? quantities(line.slice(line.lastIndexOf("=") + 1)).pop() : undefined;
  if (stated && stated.q !== law.out) return { subject: "physics", covered: false, findings: [bad("unit", "critical", stated.unit, "وحدة الناتج لا تناسب المطلوب.", law.unit)], reference: `${law.name}\nالإجابة النهائية: ${show(gold)} ${law.unit}` };
  const got = stated ? stated.si : line ? numbers(line).pop() : undefined;
  const check = compare("physics", got, gold, law.unit);
  check.reference = law.name + "\n" + check.reference;
  return check;
}

/* ---------------- chemistry ---------------- */

const MASS: Record<string, number> = { H: 1.008, He: 4.003, Li: 6.94, Be: 9.012, B: 10.81, C: 12.011, N: 14.007, O: 15.999, F: 18.998, Ne: 20.18, Na: 22.99, Mg: 24.305, Al: 26.982, Si: 28.085, P: 30.974, S: 32.06, Cl: 35.45, K: 39.098, Ar: 39.95, Ca: 40.078, Cr: 51.996, Mn: 54.938, Fe: 55.845, Ni: 58.693, Co: 58.933, Cu: 63.546, Zn: 65.38, Br: 79.904, Ag: 107.87, Sn: 118.71, I: 126.9, Ba: 137.33, Au: 196.97, Hg: 200.59, Pb: 207.2 };

export function molarMass(formula: string): number | null {
  if (!/^[A-Za-z0-9()]{1,30}$/.test(formula)) return null;
  const stack = [0];
  const re = /([A-Z][a-z]?)(\d*)|(\()|\)(\d*)/y;
  while (re.lastIndex < formula.length) {
    const m = re.exec(formula);
    if (!m) return null;
    if (m[3]) stack.push(0);
    else if (m[1]) { if (!(m[1] in MASS)) return null; stack[stack.length - 1] += MASS[m[1]] * Number(m[2] || 1); }
    else { if (stack.length < 2) return null; const g = stack.pop()!; stack[stack.length - 1] += g * Number(m[4] || 1); }
  }
  return stack.length === 1 && stack[0] ? stack[0] : null;
}

export function checkChemistry(question: string, answer: string): SubjectCheck | null {
  const molar = /(?:الكتلة المولية|molar mass)[^A-Z]{0,30}([A-Z][A-Za-z0-9()]*)/i.exec(toLatinDigits(question.normalize("NFKC")));
  if (molar) {
    const gold = molarMass(molar[1]);
    if (gold === null) return null;
    const line = finalLine(answer), got = line ? numbers(line).pop() : undefined;
    // School tables round atomic masses, so allow 1%.
    return compare("chemistry", got !== undefined && Math.abs(got - gold) <= gold * 0.01 ? gold : got, gold, "g/mol");
  }
  const reports = verifyChemicalEquations(answer) as any[];
  if (!reports.length) return null;
  const findings = reports.map(r => r.verdict === "refuted" || r.status === "refuted"
    ? bad("equation", "critical", String(r.text || ""), String(r.detail || "المعادلة غير موزونة."), r.expected)
    : r.verdict === "verified" || r.status === "verified" ? ok("equation", String(r.text || ""), "موزونة.") : unknown("equation", String(r.text || ""), "تعذر الفحص."));
  return { subject: "chemistry", covered: findings.every(f => f.verdict === "verified"), findings };
}

/* ---------------- biology and general science ---------------- */

type Fact = { id: string; about: RegExp; right: RegExp; wrong: RegExp; truth: string };
// Patterns run on folded text (hamza and taa marbuta unified). Extend only with textbook-level, undisputed facts.
const FACTS: Fact[] = [
  { id: "mitochondria", about: /الميتوكوندريا|mitochondri/i, right: /التنفس الخلوي|انتاج الطاقه|تنتج الطاقه|atp|cellular respiration/i, wrong: /(?:مسؤوله عن|تقوم ب)\s*(?:عمليه )?(?:البناء الضوئي|بناء البروتين|تصنيع البروتين)|photosynthesis|protein synthesis/i, truth: "الميتوكوندريا مسؤولة عن التنفس الخلوي وإنتاج ATP." },
  { id: "ribosome", about: /الريبوسوم|ribosome/i, right: /البروتين|protein/i, wrong: /(?:تنتج|انتاج)\s*(?:الطاقه|atp)|البناء الضوئي|produce energy|photosynthesis/i, truth: "الريبوسومات تصنع البروتين." },
  { id: "chloroplast", about: /البلاستيدات الخضراء(?! توجد)|chloroplasts? (?:are|is|do|perform)/i, right: /البناء الضوئي|photosynthesis/i, wrong: /مسؤوله عن (?:التنفس الخلوي|بناء البروتين)|cellular respiration/i, truth: "البلاستيدات الخضراء موقع البناء الضوئي." },
  { id: "bacteria_nucleus", about: /البكتيريا|bacteri/i, right: /(?:لا تحتوي علي|ليس لها|تفتقر الي)\s*نواه|بدائيه النوا|no (?:true )?nucleus|prokaryot/i, wrong: /(?<!لا )(?:تحتوي علي|لها)\s*نواه حقيقيه|have a (?:true )?nucleus|حقيقيه النوا/i, truth: "البكتيريا بدائية النواة بلا نواة محاطة بغشاء." },
  { id: "animal_wall", about: /الخليه الحيوانيه|الخلايا الحيوانيه|animal cells?/i, right: /(?:لا تحتوي علي|ليس لها)\s*(?:جدار|بلاستيدات)/, wrong: /(?<!لا )(?:تحتوي علي|لها)\s*(?:جدار خلوي|جدارا خلويا|بلاستيدات خضراء)|have (?:a )?(?:cell wall|chloroplasts)/i, truth: "الخلية الحيوانية بلا جدار خلوي وبلا بلاستيدات خضراء." },
  { id: "plant_wall", about: /الخليه النباتيه|الخلايا النباتيه|plant cells?/i, right: /(?:تحتوي علي|لها)\s*(?:جدار خلوي|جدارا خلويا)|have (?:a )?cell wall/i, wrong: /(?:لا تحتوي علي|ليس لها)\s*(?:جدار|بلاستيدات)|(?:lack|have no) (?:a )?cell wall/i, truth: "الخلية النباتية لها جدار خلوي." },
  { id: "arteries", about: /^.{0,10}(?:الشرايين|arteries)/i, right: /من القلب الي|away from the heart/i, wrong: /(?:من (?:اجزاء )?الجسم )?الي القلب|to the heart|towards the heart/i, truth: "الشرايين تنقل الدم من القلب." },
  { id: "veins", about: /^.{0,10}(?:الاورده|veins)/i, right: /الي القلب|to(?:wards)? the heart/i, wrong: /من القلب الي|away from the heart/i, truth: "الأوردة تعيد الدم إلى القلب." },
  { id: "insulin", about: /الانسولين|insulin/i, right: /البنكرياس|(?:يخفض|يقلل)\s*(?:مستوي )?(?:السكر|الجلوكوز)|pancreas|lowers/i, wrong: /(?:يرفع|يزيد)\s*(?:من )?(?:مستوي )?(?:السكر|الجلوكوز)|يفرز(?:ه)? (?:من )?(?:الكبد|الكليه)|raises blood/i, truth: "الأنسولين يفرزه البنكرياس ويخفض سكر الدم." },
];

export function checkFacts(answer: string): Finding[] {
  const out: Finding[] = [];
  for (const raw of answer.split(/[\n.!؟?؛]/)) {
    const s = fold(raw.trim());
    if (!s) continue;
    const hits = FACTS.filter(f => f.about.test(s));
    if (hits.length === 1) { // comparisons naming two subjects are not judged
      const f = hits[0], m = f.wrong.exec(s);
      if (m && !/(?:لا|ليس|ليست|not)\s*$/.test(s.slice(0, m.index))) out.push(bad("fact_" + f.id, "critical", raw.trim().slice(0, 80), "يخالف حقيقة علمية ثابتة.", f.truth));
      else if (f.right.test(s)) out.push(ok("fact_" + f.id, "", f.truth));
    }
    if (/اثبتت الدراسات|اكد العلماء|بنسبه 100|studies (?:show|prove)/i.test(s)) out.push(bad("unsupported_claim", "minor", raw.trim().slice(0, 80), "ادعاء بلا مصدر."));
  }
  return out;
}

/* ---------------- orchestrator ---------------- */

export type Decision = "release" | "qualify" | "reject";
export type VerificationResult = {
  schema: 1; applicable: boolean; subject: Subject;
  status: "verified" | "refuted" | "partial" | "unverified";
  decision: Decision; severity: Record<Severity, number>; findings: Finding[]; reference?: string;
};

export function verifySubject(input: { question?: string; answer: string; subject?: string }): VerificationResult {
  const question = String(input.question || ""), answer = String(input.answer || "");
  const run = <T>(fn: () => T): T | null => { try { return fn(); } catch { return null; } };
  const solver = run(() => checkParsing(question, answer)) || run(() => checkChemistry(question, answer))
    || run(() => checkPhysics(question, answer)) || run(() => checkMath(question, answer));
  const facts = run(() => checkFacts(answer)) || [];
  const findings = [...(solver?.findings || []), ...facts];
  const severity: Record<Severity, number> = { critical: 0, major: 0, minor: 0, info: 0 };
  for (const f of findings) if (f.verdict === "refuted") severity[f.severity]++;
  const refuted = severity.critical + severity.major + severity.minor;
  const verified = findings.some(f => f.verdict === "verified");
  const status = refuted ? "refuted" : solver?.covered ? "verified" : verified ? "partial" : "unverified";
  const decision: Decision = severity.critical ? "reject" : refuted || (solver && !solver.covered) ? "qualify" : "release";
  const truths = facts.filter(f => f.severity === "critical").map(f => f.expected!);
  return { schema: 1, applicable: !!solver || facts.length > 0, subject: solver?.subject || (facts.length ? "biology" : "general"), status, decision, severity, findings,
    reference: solver?.reference || (truths.length ? truths.join("\n") : undefined) };
}

export const WITHHELD = "تعذر التأكد من صحة هذه الإجابة، ولذلك لم تُعرض. راجعها مع معلمك أو أعد صياغة السؤال.";
export type Gate = { answer: string; corrected: boolean; withheld: boolean; qualified: boolean; result: VerificationResult };

/** Correct only from a deterministic reference that passes the independent verifier again. */
export function gateAnswer(input: { question?: string; answer: string; subject?: string }): Gate {
  const result = verifySubject(input);
  if (result.decision === "release") return { answer: input.answer, corrected: false, withheld: false, qualified: false, result };
  if (result.decision === "qualify") {
    const issue = result.findings.find(f => f.verdict === "refuted") || result.findings.find(f => f.verdict === "unverified");
    const note = issue?.verdict === "refuted"
      ? "تنبيه: رصد الفحص المستقل نقطة تحتاج مراجعة: " + issue.detail + (issue.expected ? " الصواب المرجعي: " + issue.expected : "") + ". لم تُعتمد الإجابة على أنها مؤكدة."
      : "تنبيه: تعذّر على المدقق المستقل إثبات صحة هذا التركيب بالكامل؛ اعتبر الإجابة مبدئية ولا تعتمد عليها قبل مراجعتها.";
    return { answer: input.answer + "\n\n> ⚠️ " + note, corrected: false, withheld: false, qualified: true, result };
  }
  if (result.reference) {
    const again = verifySubject({ ...input, answer: result.reference });
    if (again.decision === "release") return { answer: "> صُححت هذه الإجابة بعد تحقق آلي مستقل.\n\n" + result.reference, corrected: true, withheld: false, qualified: false, result: again };
  }
  return { answer: WITHHELD, corrected: false, withheld: true, qualified: false, result };
}

/** Outcome only: no question, answer, words, numbers or user id. */
export const verificationLog = (g: Gate) => ({ event: "subject_verification", subject: g.result.subject, status: g.result.status, decision: g.result.decision, severity: g.result.severity, codes: [...new Set(g.result.findings.filter(f => f.verdict === "refuted").map(f => f.code))], corrected: g.corrected, withheld: g.withheld, qualified: g.qualified });
