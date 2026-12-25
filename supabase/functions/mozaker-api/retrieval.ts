// Text cleanup, search normalisation, section detection and passage ranking for the student's own document.
// Pure functions, no I/O. Nothing here is stored: a document lives only for the request that carries it.

export type PageText = { page: number; text: string };
export type OutlineEntry = { page: number; level: number; title: string };
export type Passage = { id: number; page: number; text: string; chapter: string; section: string };

/* ---------------- extraction cleanup ---------------- */

const AR_LETTER = /[\u0621-\u064A\u0671-\u06D3]/;
const PRESENTATION = /[\uFB50-\uFDFF\uFE70-\uFEFF]/;

/** Arabic extracted in VISUAL order (characters reversed): words end with a reversed article or start with a final-only letter. */
export function looksVisualOrder(text: string): boolean {
  const words = String(text || "").normalize("NFKC").replace(/[\p{M}\u0640\u0000]/gu, "").match(/[\u0621-\u064A]{3,}/g) || [];
  if (words.length < 3) return false;
  let reversed = 0, normal = 0;
  for (const w of words) {
    if (/^[ةى]/.test(w) || (w.length >= 4 && /ل[اأإآ]$/.test(w))) reversed++;
    if (/^(?:و|ب|ف|ك)?ال/.test(w)) normal++;
  }
  return reversed >= 3 && reversed > normal * 2;
}

/**
 * Rebuild lines from pdf.js text items of a visually-ordered page. pdf.js already flipped each multi-character RTL item,
 * so flip it back to get the visual stream, then reverse the whole line while keeping Latin and digit runs readable.
 */
export function repairVisualOrder(items: { str?: string; dir?: string; hasEOL?: boolean }[]): string {
  const lines: string[] = [];
  let visual = "";
  const flush = () => {
    let line = [...visual.replace(/\u0000/g, "")].reverse().join("");
    line = line.replace(/[A-Za-z0-9\u0660-\u0669]+(?:[ .,:'/-]+[A-Za-z0-9\u0660-\u0669]+)*/g, run => [...run].reverse().join(""));
    line = line.replace(/[()[\]]/g, c => ({ "(": ")", ")": "(", "[": "]", "]": "[" })[c] as string);
    // after reversal a combining mark sits before its letter; put it back after
    line = line.replace(/(\p{M}+)(\p{L})/gu, "$2$1").normalize("NFKC").replace(/\s+/g, " ").trim();
    if (line) lines.push(line);
    visual = "";
  };
  let afterUnmapped = false;
  for (const item of items || []) {
    const s = String(item.str || "");
    // a glyph with no Unicode mapping (often a shadda) comes with a synthetic space that would split the word
    if (!(afterUnmapped && s === " ")) visual += item.dir === "rtl" ? [...s].reverse().join("") : s;
    afterUnmapped = s.includes("\u0000") || /^\p{M}+$/u.test(s);
    if (item.hasEOL) flush();
  }
  flush();
  return lines.join("\n");
}

/** Safe, meaning-preserving cleanup of extracted text. */
export function cleanExtractedText(text: string): string {
  let t = String(text || "").replace(/[\u0000-\u0008\u000B-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2066-\u2069]/g, "");
  if (PRESENTATION.test(t)) t = t.replace(/[\uFB50-\uFDFF\uFE70-\uFEFF]+/g, m => m.normalize("NFKC"));
  return t
    // Some PDF producers emit the lam-alef ligature letters swapped ("األول" for "الأول"). Alef followed by a
    // hamza-alef where the article belongs (start of a word, after an optional prefix) is that damage. Elsewhere it is
    // left alone ("ياإلهي"). Plain "لا"/"ال" is handled only in search keys.
    .replace(/(?<![\p{L}\p{M}])([وبفك]?)ا([أإآ])ل/gu, "$1ال$2")
    .replace(/\u0640+/g, "")
    // a document must not be able to forge the page markers the app uses
    .replace(/\[(?=\s*صفحة\s*[0-9٠-٩])/g, "(");
}

/* ---------------- search normalisation ---------------- */

export function foldForSearch(value: string): string {
  return String(value || "")
    .normalize("NFKC")
    .replace(/[\p{M}\u0640]/gu, "") // marks must go BEFORE splitting, or a vocalised word falls apart into letters
    .replace(/[\u0660-\u0669]/g, d => String(d.charCodeAt(0) - 0x0660))
    .replace(/[\u06F0-\u06F9]/g, d => String(d.charCodeAt(0) - 0x06F0))
    .replace(/[أإآٱ]/g, "ا").replace(/[ىئی]/g, "ي").replace(/ؤ/g, "و").replace(/ة/g, "ه").replace(/ک/g, "ك")
    .toLowerCase();
}

const STOP = new Set(foldForSearch(`
من في على الى عن مع ما ماذا هو هي هم هذا هذه ذلك تلك التي الذي ان أن إن كان كانت يكون لا لم لن قد كل بعض غير بين عند ثم او أو و يا لي له لها به بها فيه فيها منه منها
ايه إيه ازاي إزاي ليه فين امتى مين كيف لماذا متى اين هل عايز عاوز ممكن لو سمحت من فضلك طب طيب يعني كده بقى انا أنا انت
اشرح اشرحلي اشرحي فهمني وضح وضحلي لخص لخصلي عرف اذكر عدد قارن حلل ابدأ ابدا كمل
الملف ملف الكتاب كتاب المرفق pdf صفحة صفحه ص الصفحة موضوع الموضوع للموضوع درس الدرس فصل الفصل وحدة الوحدة باب الباب جزء الجزء
معلم مدرس كأنك كانك خريطة بخريطة خطوة خطوه بخطوة الأول اول التالي كامل كاملا شرح تلخيص ملخص سؤال السؤال اسئلة أسئلة مثال امثلة بالتفصيل بسيط بسرعة
الفرق فرق وظيفة تعريف معنى يعمل بيعمل
the a an and or of to in on at is are was were be been being it its this that these those what which who whom why how when where
do does did can could would should will may might i me my you your we our they their he she his her with from for by as about into than then
explain summarize summarise describe define list compare tell give show help please file book page pages chapter unit lesson section part document attached
teacher like map step start first next more full whole difference between function meaning example examples question questions answer detail simple
`).split(/\s+/).filter(Boolean));

const AR_PREFIXES = ["وبال", "وكال", "فبال", "وال", "بال", "فال", "كال", "لل", "ال", "و"];
const AR_SUFFIXES = ["ات", "ون", "ين", "ها", "هم", "يه", "ه"];

function stem(word: string): string {
  if (/^[a-z]+$/.test(word)) {
    if (word.length > 4 && word.endsWith("ies")) return word.slice(0, -3) + "y";
    if (word.length > 5 && word.endsWith("ing")) return word.slice(0, -3);
    if (word.length > 4 && word.endsWith("ed")) return word.slice(0, -2);
    if (word.endsWith("sses")) return word.slice(0, -2);
    if (word.length > 3 && word.endsWith("s") && !/(?:ss|us|is)$/.test(word)) return word.slice(0, -1);
    return word;
  }
  if (!AR_LETTER.test(word)) return word;
  let w = word;
  const p = AR_PREFIXES.find(x => w.startsWith(x) && w.length - x.length >= 3);
  if (p) w = w.slice(p.length);
  const s = AR_SUFFIXES.find(x => w.endsWith(x) && w.length - x.length >= 3);
  if (s) w = w.slice(0, -s.length);
  // search key only: unify "لا"/"ال" so lam-alef extraction damage ("الخاليا") still matches "الخلايا"
  return w.replace(/لا/g, "ال");
}

/** Content terms: stop words and request verbs removed, light stemming applied to both languages. */
export function searchTerms(value: string): string[] {
  const out: string[] = [];
  for (const word of foldForSearch(value).split(/[^\p{L}\p{N}]+/u)) {
    if (word.length < 2 || STOP.has(word)) continue;
    const bare = word.replace(/^(?:و|ب|ف|ك)?ال(?=.{2})/, "");
    if (STOP.has(bare)) continue;
    out.push(stem(word));
  }
  return out;
}

export function scriptOf(value: string): "ar" | "en" | "mixed" | "none" {
  const ar = (String(value).match(/[\u0621-\u064A]/g) || []).length;
  const en = (String(value).match(/[A-Za-z]/g) || []).length;
  if (!ar && !en) return "none";
  if (ar > (ar + en) * 0.9) return "ar";
  if (en > (ar + en) * 0.9) return "en";
  return "mixed";
}

/* ---------------- titles, chapters, sections ---------------- */

export const cleanTitle = (s: string) => cleanExtractedText(String(s || "")).replace(/[*_`#<>[\]\n\r]/g, " ").replace(/\s+/g, " ").trim().slice(0, 90);

const ORDINALS: Record<string, number> = {};
[["الاول", "الاولي", "one", "first"], ["الثاني", "الثانيه", "التاني", "التانيه", "two", "second"], ["الثالث", "الثالثه", "التالت", "three", "third"],
 ["الرابع", "الرابعه", "four", "fourth"], ["الخامس", "الخامسه", "five", "fifth"], ["السادس", "السادسه", "six", "sixth"], ["السابع", "السابعه", "seven", "seventh"],
 ["الثامن", "الثامنه", "التامن", "eight", "eighth"], ["التاسع", "التاسعه", "nine", "ninth"], ["العاشر", "العاشره", "ten", "tenth"]]
  .forEach((names, i) => names.forEach(n => { ORDINALS[n] = i + 1; }));

type Kind = "chapter" | "unit" | "part" | "lesson";
const KINDS: Record<string, Kind> = { "الفصل": "chapter", "فصل": "chapter", chapter: "chapter", "الوحده": "unit", "وحده": "unit", unit: "unit", "الباب": "part", "باب": "part", part: "part", "الدرس": "lesson", "درس": "lesson", "المبحث": "lesson", lesson: "lesson", section: "lesson" };
const KIND_RE = new RegExp("(?<![\\p{L}])(?:[وبل])?(" + Object.keys(KINDS).join("|") + ")\\s+([\\p{L}\\p{N}]+)", "u");

/** "الفصل الثاني" / "chapter 2" -> { kind: "chapter", n: 2 } */
export function sectionReference(value: string): { kind: Kind; n: number } | null {
  const folded = foldForSearch(value);
  const before = /(?<![a-z])(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth)\s+(chapter|unit|lesson|part)(?![a-z])/.exec(folded);
  if (before) return { kind: KINDS[before[2]], n: ORDINALS[before[1]] };
  const m = KIND_RE.exec(folded);
  if (!m) return null;
  const n = /^\d{1,2}$/.test(m[2]) ? Number(m[2]) : ORDINALS[m[2]];
  return n ? { kind: KINDS[m[1]], n } : null;
}

function headingLevel(line: string): 1 | 2 | 0 {
  if (line.length > 80 || /[.،,؛;:؟?!]$/.test(line)) return 0;
  const ref = sectionReference(line);
  if (ref && KIND_RE.exec(foldForSearch(line))?.index === 0) return ref.kind === "lesson" ? 2 : 1;
  return /^\d{1,2}(?:\.\d{1,2}){1,2}\s+\p{L}/u.test(line) && !/[=+×÷]/.test(line) ? 2 : 0;
}

/* ---------------- passages ---------------- */

/** Split pages into bounded passages that never cross a page and remember the chapter and section they sit under. */
export function buildPassages(pages: PageText[], outline: OutlineEntry[] = [], maxChars = 1200): Passage[] {
  const out: Passage[] = [];
  const key = (s: string) => foldForSearch(s).replace(/[^\p{L}\p{N}]+/gu, "").replace(/لا/g, "ال");
  const entries = outline.map(o => ({ ...o, title: cleanTitle(o.title), key: key(cleanTitle(o.title)) })).filter(o => o.title);
  let chapter = "", section = "";
  const apply = (level: number, title: string) => { if (level <= 1) { chapter = title; section = ""; } else section = title; };
  for (const p of pages) {
    const lines = p.text.split(/\r?\n/);
    const keys = new Set(lines.map(l => key(l.trim())));
    const here = entries.filter(o => o.page === p.page);
    // outline entries whose title line cannot be found in the page text still apply to the page
    for (const o of here) if (!keys.has(o.key)) apply(o.level, o.title);
    let buffer = "";
    const flush = () => { if (buffer.trim()) out.push({ id: out.length, page: p.page, text: buffer.trim(), chapter, section }); buffer = ""; };
    for (const raw of lines) {
      const line = raw.trim();
      const entry = here.find(o => o.key === key(line));
      const level = entry ? entry.level : headingLevel(line);
      if (level) { flush(); apply(level, entry ? entry.title : cleanTitle(line)); }
      // very long lines (PDFs without line breaks) are cut at sentence ends
      const pieces = line.length > maxChars ? line.match(new RegExp(`[\\s\\S]{1,${maxChars}}(?:[.!?؟](?=\\s|$)|(?=\\s)|$)|[\\s\\S]{1,${maxChars}}`, "g")) || [line] : [line];
      for (const piece of pieces) {
        if (buffer && buffer.length + piece.length > maxChars) flush();
        buffer += (buffer ? "\n" : "") + piece.trim();
      }
    }
    flush();
  }
  return out;
}

export const headingOf = (p: { chapter: string; section: string }) => [p.chapter, p.section].filter(Boolean).join(" › ");

/** BM25 over passages; heading words count twice. Returns one score per passage, 0 = no query term at all. */
export function rankPassages(passages: Passage[], terms: string[]): { scores: number[]; missing: string[] } {
  const docs = passages.map(p => {
    const tf = new Map<string, number>();
    const all = searchTerms(p.text), head = searchTerms(headingOf(p));
    for (const t of [...all, ...head, ...head]) tf.set(t, (tf.get(t) || 0) + 1);
    return { tf, len: all.length || 1 };
  });
  const avg = docs.reduce((a, d) => a + d.len, 0) / (docs.length || 1);
  const unique = [...new Set(terms)];
  const df = new Map(unique.map(t => [t, docs.filter(d => d.tf.has(t)).length]));
  const scores = docs.map(d => unique.reduce((sum, t) => {
    const f = d.tf.get(t) || 0;
    if (!f) return sum;
    const idf = Math.log(1 + (docs.length - df.get(t)! + 0.5) / (df.get(t)! + 0.5));
    return sum + idf * (f * 2.2) / (f + 1.2 * (0.25 + 0.75 * d.len / avg));
  }, 0));
  return { scores, missing: unique.filter(t => !df.get(t)) };
}
