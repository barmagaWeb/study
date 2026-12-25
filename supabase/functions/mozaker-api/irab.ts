// Independent Arabic parser for a deliberately CLOSED school-level grammar, plus a checker for parsing answers.
// The gold analysis is derived from the student's sentence only; the model's answer is never an input to it.
// Anything outside the lexicon or the supported patterns returns null -> reported as unverified, never guessed.

import { bad, ok, unknown, type Finding, type SubjectCheck } from "./verifytypes.ts";

export type Case = "raf" | "nasb" | "jarr";
export type Sign = "damma" | "fatha" | "kasra" | "alif" | "waw" | "ya";
export type Role = "particle" | "verb" | "ism_inna" | "khabar_inna" | "ism_kana" | "khabar_kana" | "mubtada" | "khabar"
  | "fail" | "mafool" | "naat" | "mudaf_ilayh" | "harf_jarr" | "majrur";
export type Parsed = { word: string; role: Role; case?: Case; sign?: Sign };

export const stripMarks = (s: string) => String(s || "").normalize("NFKC").replace(/[\u064B-\u065F\u0670\u0640]/g, "");
export const fold = (s: string) => stripMarks(s).replace(/[أإآٱ]/g, "ا").replace(/ى/g, "ي").replace(/ة/g, "ه");

/* ---------------- lexicon ---------------- */

type Num = "sg" | "dual" | "smp" | "sfp";
type Noun = { num: Num; five?: Case; idafa?: boolean; def: boolean; adj: boolean; pron?: boolean };

// Sound masculine plural only where marked "+"; other plurals are broken and listed as singular-inflecting words.
const PEOPLE = "طالب معلم مدرس مهندس مسافر فلاح لاعب كاتب عامل مسلم مؤمن".split(" ");
const THINGS = "ولد رجل كتاب درس قلم علم بيت نور شجر فصل مدرس حديق امتحان رسال قصه زهر سيار مدين شارع باب".split(" ");
const ADJS_PLUS = "مجتهد محبوب ماهر صادق مخلص نشيط ناجح حاضر غائب مسرور متفوق مهذب".split(" ");
const ADJS = "نافع مفيد جميل كبير صغير طويل قصير واسع سهل صعب كريم سعيد".split(" ");
const FEM_ONLY = "مدرسة حديقة رسالة قصة زهرة سيارة مدينة شجرة".split(" ");

const LEX = new Map<string, Noun>();
function add(form: string, n: Omit<Noun, "def">) {
  LEX.set(fold(form), { ...n, def: false });
  LEX.set(fold("ال" + form), { ...n, def: true });
}
function inflect(stem: string, adj: boolean, sound: boolean) {
  add(stem, { num: "sg", adj }); add(stem + "ا", { num: "sg", adj });
  add(stem + "ان", { num: "dual", adj }); add(stem + "ين", { num: sound ? "smp" : "dual", adj });
  if (sound) {
    add(stem + "ون", { num: "smp", adj });
    add(stem + "ة", { num: "sg", adj }); add(stem + "تان", { num: "dual", adj }); add(stem + "تين", { num: "dual", adj });
    add(stem + "ات", { num: "sfp", adj });
  }
}
for (const s of PEOPLE) inflect(s, false, true);
for (const s of ADJS_PLUS) inflect(s, true, true);
for (const s of ADJS) { inflect(s, true, false); add(s + "ة", { num: "sg", adj: true }); }
for (const s of THINGS) if (!["مدرس", "حديق", "رسال", "زهر", "سيار", "مدين", "شجر"].includes(s)) add(s, { num: "sg", adj: false });
for (const s of FEM_ONLY) {
  add(s, { num: "sg", adj: false });
  const t = s.slice(0, -1);
  add(t + "تان", { num: "dual", adj: false }); add(t + "تين", { num: "dual", adj: false }); add(t + "ات", { num: "sfp", adj: false });
}

/* ---------------- parser ---------------- */

const set = (s: string) => new Set(s.split(" ").map(fold));
// Matched without folding hamza: «كأن» (sister of inna) must not collide with «كان».
const INNA = new Set("إن أن ان كأن لكن ليت لعل".split(" "));
const KANA = set("كان كانت أصبح أصبحت أضحى أمسى ظل بات صار ليس ليست");
const PREP = set("في من إلى على عن");
const TRANSITIVE = set("كتب كتبت قرأ قرأت فهم فهمت شرح شرحت أكرم أكرمت شاهد شاهدت");
const INTRANSITIVE = set("حضر حضرت نجح نجحت ذهب ذهبت فاز فازت جاء جاءت");
const FIVE = /^(ا[بخ]|حم|فو)([وا]|ي)(ك|ه|ها|هم)?$/;
const PRON_CHECK = /^(ذو|ذا|ذي)$/;

function noun(word: string): Noun | null {
  const w = fold(word);
  const five = FIVE.exec(w);
  if (five) return { num: "sg", five: five[2] === "و" ? "raf" : five[2] === "ا" ? "nasb" : "jarr", pron: !!five[3], def: !!five[3], adj: false };
  if (PRON_CHECK.test(w)) return { num: "sg", five: w === "ذو" ? "raf" : w === "ذا" ? "nasb" : "jarr", idafa: true, def: false, adj: false };
  return LEX.get(w) || null;
}

function signOf(n: Noun, c: Case): Sign {
  if (n.five) return c === "raf" ? "waw" : c === "nasb" ? "alif" : "ya";
  if (n.num === "dual") return c === "raf" ? "alif" : "ya";
  if (n.num === "smp") return c === "raf" ? "waw" : "ya";
  if (c === "raf") return "damma";
  return c === "jarr" || n.num === "sfp" ? "kasra" : "fatha";
}

/** The written form must agree with the case the position requires; otherwise the sentence is not judged. */
function formFits(word: string, n: Noun, c: Case): boolean {
  const w = fold(word);
  if (n.five) return n.five === c;
  if ((n.num === "smp" && w.endsWith("ون")) || (n.num === "dual" && w.endsWith("ان"))) return c === "raf";
  if ((n.num === "smp" || n.num === "dual") && w.endsWith("ين")) return c !== "raf";
  return true;
}

export type ParseResult = { status: "parsed"; words: Parsed[] } | { status: "unsupported"; words: Parsed[] };

export function parseSentence(sentence: string): ParseResult {
  const words = stripMarks(sentence).replace(/[.،؛:؟!«»"()]/g, " ").trim().split(/\s+/);
  const out: Parsed[] = [];
  let i = 0;
  const fail = (): ParseResult => ({ status: "unsupported", words: [] });
  const push = (word: string, role: Role, n?: Noun, c?: Case) => {
    out.push(c && n ? { word, role, case: c, sign: signOf(n, c) } : { word, role });
  };
  /** head [mudaf ilayh] [naat] */
  const phrase = (role: Role, c: Case): boolean => {
    const word = words[i], n = word ? noun(word) : null;
    if (!n || !formFits(word, n, c)) return false;
    push(word, role, n, c); i++;
    let def = n.def;
    const next = words[i] ? noun(words[i]) : null;
    if (n.idafa || (!def && !n.five && next && next.def && !next.adj)) {
      if (!next || !formFits(words[i], next, "jarr")) return false;
      push(words[i], "mudaf_ilayh", next, "jarr"); i++; def = next.def;
    }
    const adj = words[i] ? noun(words[i]) : null;
    if (adj && adj.adj && adj.def && def && formFits(words[i], adj, c)) { push(words[i], "naat", adj, c); i++; }
    return true;
  };
  const jarr = (): boolean => {
    while (words[i] && PREP.has(fold(words[i]))) { push(words[i], "harf_jarr"); i++; if (!phrase("majrur", "jarr")) return false; }
    return true;
  };

  const first = fold(words[0] || "");
  if (INNA.has(words[0] || "")) {
    push(words[i++], "particle");
    if (!phrase("ism_inna", "nasb") || !phrase("khabar_inna", "raf")) return fail();
  } else if (KANA.has(first)) {
    push(words[i++], "verb");
    if (!phrase("ism_kana", "raf") || !phrase("khabar_kana", "nasb")) return fail();
  } else if (TRANSITIVE.has(first) || INTRANSITIVE.has(first)) {
    push(words[i++], "verb");
    if (!phrase("fail", "raf")) return fail();
    if (TRANSITIVE.has(first) && words[i] && !PREP.has(fold(words[i])) && !phrase("mafool", "nasb")) return fail();
  } else {
    if (!noun(words[0] || "")?.def || !phrase("mubtada", "raf") || !phrase("khabar", "raf")) return fail();
  }
  if (!jarr() || i !== words.length) return fail();
  return { status: "parsed", words: out };
}

/* ---------------- checking an answer ---------------- */

const REQUEST = /^\s*(?:(?:من فضلك|ممكن|لو سمحت)\s*)?(?:أعرب|اعرب|أعربي|إعراب|اعراب|ما إعراب|ما اعراب)\s*(?:الجملة(?: التالية| الآتية)?)?\s*[:：]?\s*/;
export const isParsingRequest = (q: string) => REQUEST.test(stripMarks(q));

const ROLE_AR: Record<Role, string> = { particle: "حرف", verb: "فعل", ism_inna: "اسم إن", khabar_inna: "خبر إن", ism_kana: "اسم كان", khabar_kana: "خبر كان", mubtada: "مبتدأ", khabar: "خبر", fail: "فاعل", mafool: "مفعول به", naat: "نعت", mudaf_ilayh: "مضاف إليه", harf_jarr: "حرف جر", majrur: "اسم مجرور" };
const ROLE_RE: [Role, RegExp][] = [["ism_inna", /اسم (?:ان|كان واخوات ان|لعل|ليت|لكن)(?![ء-ي])/], ["khabar_inna", /خبر (?:ان|لعل|ليت|لكن)(?![ء-ي])/],
  ["ism_kana", /اسم (?:كان|اصبح|اضحي|امسي|ظل|بات|صار|ليس)/], ["khabar_kana", /خبر (?:كان|اصبح|اضحي|امسي|ظل|بات|صار|ليس)/],
  ["mubtada", /مبتدا/], ["khabar", /خبر/], ["fail", /فاعل/], ["mafool", /مفعول/], ["naat", /نعت|صفه/], ["mudaf_ilayh", /مضاف اليه/], ["majrur", /اسم مجرور/]];
const CASE_RE: [Case, RegExp][] = [["raf", /مرفوع|محل رفع/], ["nasb", /منصوب|محل نصب/], ["jarr", /مجرور|محل جر/]];
const CASE_AR: Record<Case, string> = { raf: "مرفوع", nasb: "منصوب", jarr: "مجرور" };
const SIGN_RE: [Sign, RegExp][] = [["damma", /الضمه/], ["fatha", /الفتحه/], ["kasra", /الكسره/], ["alif", /الالف/], ["waw", /الواو/], ["ya", /الياء/]];
const SIGN_AR: Record<Sign, string> = { damma: "الضمة", fatha: "الفتحة", kasra: "الكسرة", alif: "الألف", waw: "الواو", ya: "الياء" };
const SIGN_NOUN: Record<Case, string> = { raf: "رفعه", nasb: "نصبه", jarr: "جره" };

const earliest = <T>(table: [T, RegExp][], s: string): T | null => {
  let best: T | null = null, at = Infinity;
  for (const [key, re] of table) { const i = s.search(re); if (i >= 0 && i < at) { at = i; best = key; } }
  return best;
};

function segment(answer: string, word: string): string | null {
  const w = fold(word);
  for (const line of answer.split("\n")) {
    const l = fold(line).replace(/^[\s|*\-•«"(\d.)]+/, "");
    if (l.startsWith(w) && /^[\s:|»*")\-]/.test(l.slice(w.length))) return l.slice(w.length).split(/والكاف|والهاء|والضمير|وهو مضاف/)[0];
  }
  return null;
}

const CASE_WHY: Partial<Record<Role, string>> = {
  ism_inna: "لأن «إنَّ» وأخواتها تنصب اسمها", khabar_inna: "لأن «إنَّ» وأخواتها ترفع خبرها",
  ism_kana: "لأن «كان» وأخواتها ترفع اسمها", khabar_kana: "لأن «كان» وأخواتها تنصب خبرها",
  mubtada: "لأن المبتدأ مرفوع", khabar: "لأنه يتمم معنى المبتدأ", fail: "لأنه الذي قام بالفعل",
  mafool: "لأنه وقع عليه فعل الفاعل", naat: "لأنه يتبع منعوته في الإعراب", mudaf_ilayh: "لأن المضاف إليه مجرور", majrur: "لأنه سبقه حرف جر",
};
function signWhy(p: Parsed): string {
  if (FIVE.test(fold(p.word)) || PRON_CHECK.test(fold(p.word))) return "لأنه من الأسماء الخمسة";
  const num = noun(p.word)?.num;
  if (num === "dual") return "لأنه مثنى";
  if (num === "smp") return "لأنه جمع مذكر سالم";
  if (num === "sfp") return p.case === "nasb" ? "لأنه جمع مؤنث سالم، ينصب بالكسرة نيابة عن الفتحة" : "لأنه جمع مؤنث سالم";
  return "لأنها العلامة الأصلية للاسم المفرد وما في حكمه";
}

export function reference(words: Parsed[]): string {
  return words.map(p => {
    if (!p.case) return `«${p.word}»: ${ROLE_AR[p.role]}${p.role === "particle" ? " ناسخ" : ""}، ولا محل له من الإعراب.`;
    return `«${p.word}»: ${ROLE_AR[p.role]} ${CASE_AR[p.case]} ${CASE_WHY[p.role] || ""}، وعلامة ${SIGN_NOUN[p.case]} ${SIGN_AR[p.sign!]} ${signWhy(p)}. نوع الكلمة: اسم، وعلاقتها بالجملة أنها ${ROLE_AR[p.role]}.`;
  }).join("\n");
}

export function checkParsing(question: string, answer: string): SubjectCheck | null {
  if (!isParsingRequest(question)) return null;
  const parsed = parseSentence(stripMarks(question).replace(REQUEST, ""));
  if (parsed.status !== "parsed") return { subject: "arabic", covered: false, findings: [unknown("parse_unsupported", "", "الجملة خارج القواعد التي يغطيها المحلل.")] };
  const findings: Finding[] = [];
  let covered = true;
  for (const p of parsed.words) {
    if (!p.case) continue;
    const seg = segment(answer, p.word);
    if (seg === null) { covered = false; findings.push(unknown("word_missing", p.word, "لم أجد إعراب الكلمة.")); continue; }
    const claims: [string, string | null, string, string][] = [
      ["role", earliest(ROLE_RE, seg), p.role, ROLE_AR[p.role]],
      ["case", earliest(CASE_RE, seg), p.case, CASE_AR[p.case]],
      ["sign", earliest(SIGN_RE, seg), p.sign!, SIGN_AR[p.sign!]],
    ];
    for (const [kind, got, want, label] of claims) {
      if (got === null) { covered = false; findings.push(unknown(kind + "_missing", p.word, "لم يُذكر: " + label)); }
      else if (got !== want) findings.push(bad("parse_" + kind, "critical", p.word, "يخالف التحليل المستقل.", label));
      else findings.push(ok("parse_" + kind, p.word, label));
    }
  }
  return { subject: "arabic", covered, findings, reference: reference(parsed.words) };
}
