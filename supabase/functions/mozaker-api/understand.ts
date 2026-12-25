// Question understanding helpers. Pure and synchronous.
// Normalisation here is used for MATCHING only: the student's words are never rewritten before reaching the model.

const DIGITS = /[٠-٩۰-۹]/g;
/** Arabic-Indic and Persian digits -> ASCII, so "٢س + ٣ = ٧" is recognised as maths. */
export function toAsciiDigits(value: string): string {
  return String(value ?? "").replace(DIGITS, d => String(d.charCodeAt(0) & 0xf));
}

/** Fold the spelling variants students type: tashkeel, tatweel, hamza-on-alef, final alef maqsura. */
export function foldArabic(value: string): string {
  return toAsciiDigits(value).replace(/[\u064B-\u065F\u0670\u0640]/g, "").replace(/[أإآٱ]/g, "ا").replace(/ى/g, "ي");
}

/** Match the text as written first, then its folded spelling, so existing patterns keep their behaviour. */
export function matches(re: RegExp, value: string): boolean {
  const text = toAsciiDigits(value);
  re.lastIndex = 0;
  if (re.test(text)) return true;
  re.lastIndex = 0;
  return re.test(foldArabic(text));
}

/** Exam stress ("عندي ضغط من الامتحانات") must not be read as the physics quantity "pressure". */
export function withoutStressTalk(value: string): string {
  return String(value ?? "").replace(/(?:عندي|عليا|عليّا|حاسس(?:ة)? ب|تحت)\s*ضغط(?!\s*(?:دم|الدم|جوي))|ضغط\s+(?:نفسي|عصبي|(?:من\s+)?(?:ال)?(?:امتحانات?|مذاكرة|دراسة))|متضغط(?:ة)?|مضغوط(?:ة)?/g, " ");
}

/* ---------- question type ---------- */

export type QuestionType = "multiple_choice" | "true_false" | "fill_blank" | "justify" | "definition" | "enumerate" | "open";

export function detectQuestionType(message: string): QuestionType {
  const t = foldArabic(message).trim();
  if (/صح\s*(?:ام|او|ولا)\s*(?:خطا|غلط)|ضع\s+علامة|\btrue\s+or\s+false\b/i.test(t)) return "true_false";
  if (/(?:^|[\s:])(?:اختر|اختار)\s+(?:الاجابة|الصحيح|مما|من بين)|اي\s+مما\s+يلي|choose the (?:correct|right|best)|which of the following/i.test(t)) return "multiple_choice";
  if (/(?:^|\s)اكمل(?!\s*(?:المربع|اجاب|الاجاب|الشرح|من|الحل))\s|fill in the blank|_{3,}|\.{5,}/i.test(t)) return "fill_blank";
  if (/(?:^|[\s:])(?:علل|بم تفسر)(?:\s|:|$)|give (?:a )?reasons?\b/i.test(t)) return "justify";
  if (/^(?:عرف|ما المقصود|ما تعريف|ما هو تعريف|define)(?:\s|:)/i.test(t)) return "definition";
  if (/^(?:اذكر|عدد)\s|^list\s/i.test(t)) return "enumerate";
  return "open";
}

/* ---------- multi-part questions ---------- */

export type Parts = { count: number; labels: string[]; explicit: boolean };

const LETTERS_AR = "ابجدهوزحط";
const LETTERS_EN = "abcdefghi";

function markerIndex(mark: string): { kind: string; n: number } | null {
  if (/^\d$/.test(mark)) return { kind: "num", n: Number(mark) };
  const low = mark.toLowerCase();
  if (LETTERS_EN.includes(low)) return { kind: "en", n: LETTERS_EN.indexOf(low) + 1 };
  const ar = foldArabic(mark).replace("ه", "ه");
  if (LETTERS_AR.includes(ar)) return { kind: "ar", n: LETTERS_AR.indexOf(ar) + 1 };
  return null;
}

/** Sequential "1) 2) 3)" / "أ- ب-" / "a) b)" markers. */
function numberedParts(text: string): string[] {
  const found: Record<string, string[]> = {};
  // ")" may appear inline; "." and "-" only count at the start of a line (otherwise they are decimals or minus signs).
  const re = /(?:^|\n)[ \t]*\(?([0-9]|[A-Ia-i]|[أابجدهـوزحط])\s*[).\-–:]\s+(?=\S)|(?<=\s)\(?([0-9]|[A-Ia-i]|[أابجدهوزحط])\)\s*(?=\S)/g;
  for (const m of text.matchAll(re)) {
    const mark = m[1] || m[2];
    const idx = markerIndex(mark);
    if (!idx) continue;
    const list = (found[idx.kind] ||= []);
    if (idx.n === list.length + 1) list.push(mark);
  }
  return Object.values(found).sort((a, b) => b.length - a.length)[0] || [];
}

const COMMANDS = /(?<![\p{L}])[وف]?(?:عرف|اذكر|اشرح|قارن|علل|وضح|احسب|اوجد|حدد|استنتج|ارسم)(?![\p{L}])|\b(?:define|explain|give|list|compare|calculate|describe|state|find)\b/giu;

export function detectParts(message: string): Parts {
  const text = toAsciiDigits(String(message || ""));
  const numbered = numberedParts(text);
  // Lettered options of a single multiple-choice question are not separate parts.
  const isOptions = detectQuestionType(text) === "multiple_choice" && numbered.length && !/^\d$/.test(numbered[0]);
  if (numbered.length >= 2 && !isOptions) return { count: numbered.length, labels: numbered, explicit: true };
  const questions = (text.match(/[^؟?\n]{6,}[؟?]/g) || []).length;
  const commands = (foldArabic(text).match(COMMANDS) || []).length;
  const count = Math.max(questions, commands);
  return count >= 2 ? { count: Math.min(count, 9), labels: [], explicit: false } : { count: 1, labels: [], explicit: false };
}

/** For explicitly numbered questions only: which labels have no matching heading/line in the answer. */
export function missingPartLabels(answer: string, parts: Parts): string[] {
  if (!parts.explicit) return [];
  const text = toAsciiDigits(String(answer || ""));
  const ordinals = [["اولا", "first"], ["ثانيا", "second"], ["ثالثا", "third"], ["رابعا", "fourth"], ["خامسا", "fifth"]];
  return parts.labels.filter((label, i) => {
    const idx = markerIndex(label)!;
    const names = [String(i + 1), label];
    if (idx.kind === "ar") names.push(i === 0 ? "[اأ]" : label);
    const start = "(?:^|\\n)[ \\t>#*_\\-|]*(?:(?:المطلوب|الجزء|السؤال|النقطة|part|question)\\s*(?:رقم\\s*)?)?";
    if (new RegExp(start + "\\(?(?:" + names.join("|") + ")(?![\\p{L}\\p{N}])", "iu").test(text)) return false;
    const words = ordinals[i];
    return !(words && new RegExp(start + "(?:" + words.join("|") + ")(?![\\p{L}])", "iu").test(foldArabic(text)));
  });
}

/* ---------- references to material the tutor cannot see ---------- */

const BOOK = "(?:ال)?(?:كتاب|ملزمة|مذكرة)";
const SOURCE_REFERENCE = new RegExp([
  "صفحة\\s*\\d+[^\\n]{0,30}" + BOOK, BOOK + "[^\\n]{0,30}صفحة\\s*\\d+",
  "(?:سؤال|تمرين|مسالة)\\s*(?:رقم\\s*)?\\d+[^\\n]{0,30}(?:في|من)\\s+" + BOOK,
  "\\bpage\\s*\\d+[^\\n]{0,20}(?:book|textbook)", "(?:textbook|book)[^\\n]{0,20}\\bpage\\s*\\d+",
  "الشكل\\s+(?:المقابل|السابق|التالي|المجاور|اللي (?:فوق|تحت))", "(?:في|من)\\s+الصورة(?!\\s+(?:الفنية|البلاغية|الجمالية))", "الصورة المرفقة",
  "\\b(?:figure|diagram|image|picture)\\s+(?:above|below|shown|attached)", "\\bin the (?:attached )?(?:image|picture|photo)\\b",
].join("|"), "i");

export function refersToUnseenSource(message: string): boolean {
  return matches(SOURCE_REFERENCE, message);
}

/** True when nothing but the pointer to the source is in the message, so there is no question to answer. */
export function sourceReferenceOnly(message: string): boolean {
  const t = foldArabic(message);
  return refersToUnseenSource(message) && t.length < 90 && !/["«“:\n=]|\d\s*[+*/^×÷-]\s*\d/.test(t);
}

/** "Solve the question" / "explain the lesson" with no question or lesson attached. */
export function namesNothing(message: string): boolean {
  const t = foldArabic(message).replace(/[؟?.!،,\s]+$/g, "").replace(/\s+(?:لو سمحت|من فضلك|please)$/i, "").trim();
  return /^(?:(?:ممكن|عايز|عاوز)\s+)?(?:حل|تحل|اشرح|تشرح|جاوب|صحح|راجع)(?:لي|ي)?\s+(?:لي\s+)?(?:(?:هذا|هذه)\s+)?(?:ال)?(?:سؤال|مسالة|تمرين|درس|اجابتي|اجابه|حل|واجب)(?:\s+(?:ده|دي|دا))?$/.test(t)
    || /^(?:please\s+)?(?:(?:solve|answer|explain) (?:this|the|my) (?:question|problem|exercise|lesson)|(?:check|grade|review) my answer)$/i.test(t);
}

/* ---------- follow-ups ---------- */

export function isFollowUp(message: string): boolean {
  const t = foldArabic(message).trim();
  if (!t || t.split(/\s+/).length > 7) return false;
  if (/^(?:(?:اديني|هات|عايز|عاوز)\s+)?مثال(?:\s+(?:تاني|كمان|اخر))?\s*[؟?]?$|^(?:بسط(?:ها|ه)?|ابسط|تلميح(?:\s+(?:كمان|تاني))?|مافهمتش|another example|simpler)(?:\s+(?:اكتر|شويه|شوية))?\s*[؟?]?$/i.test(t)) return true;
  return /^(?:طب|طيب|و\s|ولو|وليه|وازاي|ليه|يعني|وبعدين|كمل|مش فاهم|وضح|and\b|so\b|why\b|what about|how about|then\b|continue)|(?:التاني|التانية|الثاني|الثانية|اللي قبله|اللي فات|نفس)|(?:the second|the previous|that one)/i.test(t);
}
