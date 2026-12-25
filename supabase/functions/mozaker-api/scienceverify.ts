/** Deterministic validators for narrowly supported science claims. Unknown syntax is left unverified. */

const ELEMENTS = new Set((
  "H He Li Be B C N O F Ne Na Mg Al Si P S Cl Ar K Ca Sc Ti V Cr Mn Fe Co Ni Cu Zn Ga Ge As Se Br Kr " +
  "Rb Sr Y Zr Nb Mo Tc Ru Rh Pd Ag Cd In Sn Sb Te I Xe Cs Ba La Ce Pr Nd Pm Sm Eu Gd Tb Dy Ho Er Tm Yb Lu " +
  "Hf Ta W Re Os Ir Pt Au Hg Tl Pb Bi Po At Rn Fr Ra Ac Th Pa U Np Pu Am Cm Bk Cf Es Fm Md No Lr " +
  "Rf Db Sg Bh Hs Mt Ds Rg Cn Nh Fl Mc Lv Ts Og"
).split(/\s+/));

export type ChemicalBalanceReport = {
  kind: "chemical_balance";
  text: string;
  line: number;
  verdict: "verified" | "refuted";
  method: "exact_atom_count";
  detail: string;
  expected?: string;
};

type Counts = Map<string, number>;

function addCounts(target: Counts, source: Counts, multiplier = 1): void {
  for (const [element, count] of source) target.set(element, (target.get(element) || 0) + count * multiplier);
}

/** Parse a simple molecular formula, including nested parentheses (e.g. Al2(SO4)3). */
function parseFormula(source: string): Counts | null {
  const text = String(source || "").trim();
  if (!text || text.length > 80 || /[.·^\[\]{}]/.test(text)) return null; // hydrates, charges and brackets are intentionally unsupported
  let index = 0;

  function parseGroup(nested: boolean): Counts | null {
    const counts: Counts = new Map();
    let sawElement = false;
    while (index < text.length) {
      const char = text[index];
      if (char === ")") {
        if (!nested) return null;
        index++;
        return counts;
      }
      if (char === "(") {
        index++;
        const inner = parseGroup(true);
        if (!inner || inner.size === 0) return null;
        const multiplier = readNumber();
        if (multiplier === null) return null;
        addCounts(counts, inner, multiplier);
        sawElement = true;
        continue;
      }
      if (char < "A" || char > "Z") return null;
      let symbol = char;
      index++;
      if (index < text.length && text[index] >= "a" && text[index] <= "z") symbol += text[index++];
      if (!ELEMENTS.has(symbol)) return null;
      const amount = readNumber();
      if (amount === null) return null;
      counts.set(symbol, (counts.get(symbol) || 0) + amount);
      sawElement = true;
    }
    return nested || !sawElement ? null : counts;
  }

  function readNumber(): number | null {
    const start = index;
    while (index < text.length && /[0-9]/.test(text[index])) index++;
    if (start === index) return 1;
    const value = Number(text.slice(start, index));
    return Number.isSafeInteger(value) && value > 0 && value <= 10000 ? value : null;
  }

  const result = parseGroup(false);
  return result && index === text.length && result.size ? result : null;
}

function parseTerm(source: string): { coefficient: number; atoms: Counts } | null {
  const cleaned = String(source || "").trim().replace(/\((?:s|l|g|aq)\)$/i, "").trim();
  const match = cleaned.match(/^(\d{1,4})?\s*([A-Z][A-Za-z0-9()]*)$/);
  if (!match) return null;
  const coefficient = match[1] ? Number(match[1]) : 1;
  if (!Number.isSafeInteger(coefficient) || coefficient < 1 || coefficient > 10000) return null;
  const atoms = parseFormula(match[2]);
  return atoms ? { coefficient, atoms } : null;
}

function parseSide(source: string): Counts | null {
  const terms = source.split(/\s*\+\s*/);
  if (!terms.length || terms.length > 12) return null;
  const total: Counts = new Map();
  for (const term of terms) {
    const parsed = parseTerm(term);
    if (!parsed) return null;
    addCounts(total, parsed.atoms, parsed.coefficient);
  }
  return total;
}

function describeCounts(counts: Counts): string {
  return [...counts.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([element, count]) => `${element}=${count}`).join(", ");
}

/**
 * Check one standalone chemical reaction per line. Only plain element formulas,
 * integer coefficients, plus signs and common reaction arrows are supported.
 * Unsupported syntax produces no verdict rather than a guessed answer.
 */
export function verifyChemicalEquations(input: string): ChemicalBalanceReport[] {
  const reports: ChemicalBalanceReport[] = [];
  const arrows = /(?:<=>|⇌|↔|->|→|=>)/;
  const equation = /^((?:\d{1,4}\s*)?[A-Z][A-Za-z0-9()]*(?:\((?:s|l|g|aq)\))?(?:\s*\+\s*(?:\d{1,4}\s*)?[A-Z][A-Za-z0-9()]*(?:\((?:s|l|g|aq)\))?)*)\s*(?:<=>|⇌|↔|->|→|=>)\s*((?:\d{1,4}\s*)?[A-Z][A-Za-z0-9()]*(?:\((?:s|l|g|aq)\))?(?:\s*\+\s*(?:\d{1,4}\s*)?[A-Z][A-Za-z0-9()]*(?:\((?:s|l|g|aq)\))?)*)$/;
  const lines = String(input || "").split(/\r?\n/);

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    let candidate = lines[lineIndex].trim().replace(/^```(?:[a-z]+)?\s*/i, "").replace(/```\s*$/, "");
    candidate = candidate.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, "");
    if (candidate.includes(":")) candidate = candidate.slice(candidate.indexOf(":") + 1).trim();
    candidate = candidate.replace(/^[`$]+|[`$]+$/g, "").replace(/[.;]+$/, "").trim();
    if (!arrows.test(candidate)) continue;
    const match = candidate.match(equation);
    if (!match) continue;
    const left = parseSide(match[1]);
    const right = parseSide(match[2]);
    if (!left || !right) continue;
    const elements = new Set([...left.keys(), ...right.keys()]);
    const balanced = [...elements].every(element => (left.get(element) || 0) === (right.get(element) || 0));
    reports.push({
      kind: "chemical_balance",
      text: candidate,
      line: lineIndex + 1,
      verdict: balanced ? "verified" : "refuted",
      method: "exact_atom_count",
      detail: balanced ? "المعادلة متزنة من حيث عدد ذرات كل عنصر." : "المعادلة غير متزنة؛ عدد ذرات عنصر واحد أو أكثر مختلف بين الطرفين.",
      expected: balanced ? undefined : `Left: ${describeCounts(left)}; Right: ${describeCounts(right)}`,
    });
  }
  return reports;
}


/**
 * Dimensional-analysis checker for a deliberately small SI unit grammar.
 * It checks dimensions only (not numeric equality or unit-scale conversion).
 * Unsupported symbols/grammars are reported as unsupported, never guessed.
 */
export type UnitCheck = { kind: "physics_dimensions"; status: "verified" | "refuted" | "unsupported"; left?: string; right?: string; method: "si_dimension_vector"; detail: string };
const DIMENSIONLESS = [0, 0, 0, 0, 0, 0, 0];
const UNIT_DIMENSIONS: Record<string, number[]> = {
  "1": DIMENSIONLESS,
  m: [1, 0, 0, 0, 0, 0, 0], km: [1, 0, 0, 0, 0, 0, 0], cm: [1, 0, 0, 0, 0, 0, 0], mm: [1, 0, 0, 0, 0, 0, 0], um: [1, 0, 0, 0, 0, 0, 0], nm: [1, 0, 0, 0, 0, 0, 0],
  L: [3, 0, 0, 0, 0, 0, 0], mL: [3, 0, 0, 0, 0, 0, 0],
  s: [0, 1, 0, 0, 0, 0, 0], ms: [0, 1, 0, 0, 0, 0, 0], us: [0, 1, 0, 0, 0, 0, 0], ns: [0, 1, 0, 0, 0, 0, 0], min: [0, 1, 0, 0, 0, 0, 0], h: [0, 1, 0, 0, 0, 0, 0], hr: [0, 1, 0, 0, 0, 0, 0],
  kg: [0, 0, 1, 0, 0, 0, 0], g: [0, 0, 1, 0, 0, 0, 0], mg: [0, 0, 1, 0, 0, 0, 0],
  A: [0, 0, 0, 1, 0, 0, 0], mA: [0, 0, 0, 1, 0, 0, 0], kA: [0, 0, 0, 1, 0, 0, 0],
  K: [0, 0, 0, 0, 1, 0, 0],
  mol: [0, 0, 0, 0, 0, 1, 0], mmol: [0, 0, 0, 0, 0, 1, 0],
  cd: [0, 0, 0, 0, 0, 0, 1],
  N: [1, -2, 1, 0, 0, 0, 0], kN: [1, -2, 1, 0, 0, 0, 0], MN: [1, -2, 1, 0, 0, 0, 0],
  J: [2, -2, 1, 0, 0, 0, 0], kJ: [2, -2, 1, 0, 0, 0, 0], MJ: [2, -2, 1, 0, 0, 0, 0], mJ: [2, -2, 1, 0, 0, 0, 0],
  W: [2, -3, 1, 0, 0, 0, 0], kW: [2, -3, 1, 0, 0, 0, 0], MW: [2, -3, 1, 0, 0, 0, 0], mW: [2, -3, 1, 0, 0, 0, 0],
  Pa: [-1, -2, 1, 0, 0, 0, 0], hPa: [-1, -2, 1, 0, 0, 0, 0], kPa: [-1, -2, 1, 0, 0, 0, 0], MPa: [-1, -2, 1, 0, 0, 0, 0], GPa: [-1, -2, 1, 0, 0, 0, 0],
  C: [0, 1, 0, 1, 0, 0, 0], mC: [0, 1, 0, 1, 0, 0, 0],
  V: [2, -3, 1, -1, 0, 0, 0], mV: [2, -3, 1, -1, 0, 0, 0], kV: [2, -3, 1, -1, 0, 0, 0],
  Hz: [0, -1, 0, 0, 0, 0, 0], kHz: [0, -1, 0, 0, 0, 0, 0], MHz: [0, -1, 0, 0, 0, 0, 0], GHz: [0, -1, 0, 0, 0, 0, 0],
  ohm: [2, -3, 1, -2, 0, 0, 0], kohm: [2, -3, 1, -2, 0, 0, 0], Mohm: [2, -3, 1, -2, 0, 0, 0],
};
function unitVector(expression: string): number[] | null {
  const source = String(expression || "").replace(/[·⋅]/g, "*").replace(/Ω/g, "ohm").replace(/\s+/g, "");
  if (!source || source.length > 100 || !/^[A-Za-z0-9*/^+-]+$/.test(source)) return null;
  const tokens = source.match(/(?:^|[*/])(?:[A-Za-z]+|1)(?:\^-?\d+)?/g);
  if (!tokens || tokens.join("") !== source.replace(/([*/])/g, "$1")) return null;
  const result = [...DIMENSIONLESS];
  let sign = 1;
  let pos = 0;
  while (pos < source.length) {
    const op = source[pos] === "*" || source[pos] === "/" ? source[pos++] : "*";
    sign = op === "/" ? -1 : 1;
    const match = source.slice(pos).match(/^([A-Za-z]+|1)(?:\^(-?\d+))?/);
    if (!match) return null;
    const dim = UNIT_DIMENSIONS[match[1]];
    const power = match[2] === undefined ? 1 : Number(match[2]);
    if (!dim || !Number.isSafeInteger(power) || Math.abs(power) > 6) return null;
    for (let i = 0; i < result.length; i++) result[i] += dim[i] * power * sign;
    pos += match[0].length;
    if (pos < source.length && source[pos] !== "*" && source[pos] !== "/") return null;
  }
  return result;
}

export function verifyUnitEquation(left: string, right: string): UnitCheck {
  const l = unitVector(left), r = unitVector(right);
  if (!l || !r) return { kind: "physics_dimensions", status: "unsupported", method: "si_dimension_vector", detail: "صيغة الوحدة خارج القواعد المدعومة؛ لم يصدر حكم." };
  const same = l.every((v, i) => v === r[i]);
  return { kind: "physics_dimensions", status: same ? "verified" : "refuted", left, right, method: "si_dimension_vector", detail: same ? "الأبعاد متسقة، وهذا لا يثبت صحة المعادلة العددية." : "الأبعاد الفيزيائية للطرفين مختلفة." };
}

export type ScienceUnitReport = {
  kind: "physics_dimensions";
  text: string;
  line: number;
  verdict: "verified" | "refuted";
  method: "si_dimension_vector";
  detail: string;
  expected?: string;
};

const QUANTITY_EXPECTATIONS: Array<{ re: RegExp; expectedUnit: string; label: string }> = [
  { re: /^(?:القوة|force)$/i, expectedUnit: "N", label: "القوة" },
  { re: /^(?:الشغل|الطاقة الحركية|طاقة الوضع|الطاقة|work|kinetic energy|potential energy|energy)$/i, expectedUnit: "J", label: "الطاقة/الشغل" },
  { re: /^(?:القدرة|power)$/i, expectedUnit: "W", label: "القدرة" },
  { re: /^(?:الضغط|الإجهاد|pressure|stress)$/i, expectedUnit: "Pa", label: "الضغط/الإجهاد" },
  { re: /^(?:السرعة|السرعة المتوسطة|velocity|speed)$/i, expectedUnit: "m/s", label: "السرعة" },
  { re: /^(?:التسارع|العجلة|acceleration)$/i, expectedUnit: "m/s^2", label: "التسارع" },
  { re: /^(?:فرق الجهد|الجهد الكهربائي|voltage)$/i, expectedUnit: "V", label: "فرق الجهد" },
  { re: /^(?:شدة التيار|التيار الكهربائي|current)$/i, expectedUnit: "A", label: "شدة التيار" },
  { re: /^(?:المقاومة الكهربائية|المقاومة|resistance)$/i, expectedUnit: "ohm", label: "المقاومة" },
  { re: /^(?:التردد|frequency)$/i, expectedUnit: "Hz", label: "التردد" },
];

/**
 * Scan answer lines for explicit physical quantity assignments ("القوة = 10 J") or explicit unit comparisons ("الوحدة: N = J").
 * Only emits a verdict when both the physical quantity (or unit label) and the SI unit expression parse cleanly.
 */
export function verifyPhysicsDimensionsInText(input: string): ScienceUnitReport[] {
  const reports: ScienceUnitReport[] = [];
  const lines = String(input || "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim().replace(/^\s*(?:[-*•]|\d+[.)])\s*/, "");
    if (!line) continue;
    // 1. Explicit unit comparison: "الوحدة: kg*m/s^2 = N"
    const unitCue = /^(?:الوحدة|وحدة القياس|الأبعاد|تحليل الأبعاد|unit|units|dimensions?)\s*[:：]\s*([A-Za-z0-9*/^Ω·⋅\s]+?)\s*=\s*([A-Za-z0-9*/^Ω·⋅\s]+)$/i.exec(line);
    if (unitCue) {
      const check = verifyUnitEquation(unitCue[1].trim(), unitCue[2].trim());
      if (check.status !== "unsupported") {
        reports.push({
          kind: "physics_dimensions",
          text: `${unitCue[1].trim()} = ${unitCue[2].trim()}`,
          line: i + 1,
          verdict: check.status,
          method: "si_dimension_vector",
          detail: check.detail,
          expected: check.status === "refuted" ? `أبعاد ${unitCue[1].trim()} لا تطابق ${unitCue[2].trim()}` : undefined,
        });
      }
      continue;
    }
    // 2. Named quantity with numeric value and explicit SI unit: "القوة = 10 J" or "Force F = 10 N"
    const qtyMatch = /^([\u0621-\u064AA-Za-z\s]{2,40}?)(?:\s+[A-Za-z])?\s*=\s*-?\d+(?:\.\d+)?\s+([A-Za-zΩ][A-Za-z0-9*/^Ω·⋅-]{0,20})\s*[.,؛]?$/.exec(line);
    if (qtyMatch) {
      const qName = qtyMatch[1].trim();
      const unitStr = qtyMatch[2].replace(/\^?\-?(\d)/g, (m, d, off, str) => str[off - 1] === "^" ? m : `^${d}`).trim();
      const spec = QUANTITY_EXPECTATIONS.find(q => q.re.test(qName));
      if (!spec) continue;
      const cmp = verifyUnitEquation(unitStr, spec.expectedUnit);
      if (cmp.status !== "unsupported") {
        reports.push({
          kind: "physics_dimensions",
          text: `${qName} = ... ${qtyMatch[2].trim()}`,
          line: i + 1,
          verdict: cmp.status,
          method: "si_dimension_vector",
          detail: cmp.status === "verified" ? `وحدة ${spec.label} متسقة أبعادياً.` : `وحدة «${qtyMatch[2].trim()}» لا تطابق أبعاد ${spec.label}.`,
          expected: cmp.status === "refuted" ? `الأبعاد المتوقعة لـ ${spec.label} مثل: ${spec.expectedUnit}` : undefined,
        });
      }
    }
  }
  return reports;
}

/** Small allow-list of unambiguous introductory-biology propositions; unknown facts remain unsupported. */
export function verifyBiologyStatement(statement: string): { kind: "biology_fact"; status: "verified" | "refuted" | "unsupported"; method: "allowlisted_introductory_facts"; detail: string } {
  const t = String(statement || "").normalize("NFKC").toLowerCase().replace(/[\u064B-\u065F\u0670\u0640]/g, "").replace(/\s+/g, " ").trim();
  const facts: Array<[RegExp, boolean, string]> = [
    [/^(?:bacteria|البكتيريا) (?:do not have|lack|لا تحتوي على) (?:a )?(?:true )?nucleus|^(?:البكتيريا) لا تحتوي على نواة حقيقية/u, true, "البكتيريا بدائية النوى ولا تمتلك نواة محاطة بغشاء."],
    [/^(?:bacteria|البكتيريا) (?:have|contains?|تحتوي على) (?:a )?(?:true )?nucleus|^(?:البكتيريا) تحتوي على نواة حقيقية/u, false, "البكتيريا بدائية النوى ولا تمتلك نواة محاطة بغشاء."],
    [/^(?:plant cells|الخلايا النباتية) (?:have|contain|تحتوي على) (?:a )?cell wall|^(?:الخلايا النباتية) تحتوي على جدار خلوي/u, true, "الخلايا النباتية المعتادة لها جدار خلوي."],
    [/^(?:animal cells|الخلايا الحيوانية) (?:have|contain|تحتوي على) (?:a )?cell wall|^(?:الخلايا الحيوانية) تحتوي على جدار خلوي/u, false, "الخلايا الحيوانية لا تمتلك جدارًا خلويًا."],
    [/^(?:plant cells|الخلايا النباتية) (?:have|contain|تحتوي على) chloroplasts?|^(?:الخلايا النباتية) تحتوي على بلاستيدات خضراء/u, true, "توجد البلاستيدات الخضراء في خلايا الأنسجة النباتية الخضراء."],
    [/^(?:animal cells|الخلايا الحيوانية) (?:have|contain|تحتوي على) chloroplasts?|^(?:الخلايا الحيوانية) تحتوي على بلاستيدات خضراء/u, false, "الخلايا الحيوانية لا تحتوي على بلاستيدات خضراء."],
    [/^(?:ribosomes|الريبوسومات) (?:are responsible for|synthesize|مسؤولة عن|تقوم ب) (?:protein synthesis|بناء البروتين|تصنيع البروتين)/u, true, "الريبوسومات مسؤولة عن تصنيع البروتينات في الخلية."],
    [/^(?:mitochondria|الميتوكوندريا) (?:produce|generate|تنتج) (?:atp|energy|الطاقة)/u, true, "الميتوكوندريا هي موقع التنفس الخلوي وإنتاج ATP."],
    [/^(?:dna|الحمض النووي dna) (?:carries|stores|يحمل|يخزن) genetic information|^(?:dna|الحمض النووي) يحمل المعلومات الوراثية/u, true, "الحمض النووي DNA يحمل المعلومات الوراثية في الكائنات الحية."],
  ];
  for (const [pattern, truth, detail] of facts) if (pattern.test(t)) {
    return { kind: "biology_fact", status: truth ? "verified" : "refuted", method: "allowlisted_introductory_facts", detail };
  }
  return { kind: "biology_fact", status: "unsupported", method: "allowlisted_introductory_facts", detail: "المعلومة ليست ضمن الحقائق المحدودة التي يغطيها هذا الفاحص؛ يلزم مصدر أو مراجعة مستقلة." };
}
