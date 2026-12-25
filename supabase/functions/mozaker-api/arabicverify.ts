// Deterministic Arabic language & grammar (نحو/صرف/إعراب/إملاء/بلاغة) verification layer.
// Pure TypeScript: no network or Deno APIs, so it runs in Edge Functions and Node tests.
// Design rule: PRECISION OVER RECALL. Never fabricate certainty; refute only clear grammatical/rule violations
// or missing mandatory dimensions when detailed parsing (الإعراب التفصيلي) is explicitly requested.

export type ArabicGrammarReport = {
  kind: "arabic_grammar";
  rule: string;
  text: string;
  line: number;
  verdict: "verified" | "refuted" | "unverified";
  method: "arabic_grammar_rules";
  errorCategory: "linguistic" | "missing_explanation" | "incorrect_assumptions";
  detail: string;
  expected?: string;
};

export const FIVE_NOUNS = ["أب", "أخ", "حم", "فو", "ذو"] as const;

export const PARSING_DIMENSIONS = [
  { key: "word_type", label: "نوع الكلمة" },
  { key: "grammatical_position", label: "الموقع الإعرابي" },
  { key: "grammatical_case", label: "الحالة الإعرابية" },
  { key: "inflection_sign", label: "علامة الإعراب" },
  { key: "sign_reason", label: "سبب اختيار العلامة" },
  { key: "sentence_relation", label: "العلاقة ببقية الجملة" },
] as const;

const stripTashkeel = (s: string) =>
  String(s || "")
    .normalize("NFKC")
    .replace(/[\u064B-\u065F\u0670\u0640]/g, "");

const normAr = (s: string) =>
  stripTashkeel(s)
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه")
    .replace(/\s+/g, " ")
    .trim();

function findLine(text: string, pattern: RegExp): number {
  const lines = String(text || "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (pattern.test(lines[i])) return i + 1;
  }
  return 1;
}

/** Detect whether the student question is asking for detailed parsing (الإعراب التفصيلي). */
export function isDetailedParsingRequest(question: string): boolean {
  const q = normAr(question);
  return /(?:اعرب|اعراب|إعراب|أعرب|ما اعراب|كيف تعرب|بين اعراب)/.test(q)
    && !/(?:الاسماء الخمسه|ما هي|عرف|اذكر|الفرق بين|لماذا|هل الجمله صحيحه)/.test(q);
}

/** Check which of the 6 required detailed-parsing dimensions are present in an Arabic parsing answer. */
export function checkParsingDimensions(answer: string): { present: string[]; missing: string[] } {
  const raw = String(answer || "").normalize("NFKC");
  const n = normAr(raw);

  const checks: Array<{ label: string; re: RegExp }> = [
    {
      label: "نوع الكلمة",
      re: /(?:نوع الكلمه|اسم\b|فعل\s*(?:ماض|مضارع|امر)|حرف\s*(?:جر|نصب|جزم|عطف|ناسخ|توكيد|نفي|مشبه)|ضمير\s*(?:متصل|منفصل|مستتر))/,
    },
    {
      label: "الموقع الإعرابي",
      re: /(?:الموقع الاعرابي|مبتدا|خبر\b|فاعل\b|نائب فاعل|مفعول به|مفعول مطلق|مفعول لاجله|مفعول فيه|مفعول معه|اسم ان|خبر ان|اسم كان|خبر كان|حال\b|تمييز\b|نعت\b|صفه\b|معطوف\b|بدل\b|توكيد\b|مضاف اليه|اسم مجرور)/,
    },
    {
      label: "الحالة الإعرابية",
      re: /(?:الحاله الاعرابيه|مرفوع|منصوب|مجرور|مجزوم|في محل رفع|في محل نصب|في محل جر|مبني على)/,
    },
    {
      label: "علامة الإعراب",
      re: /(?:علامه الاعراب|علامه رفعه|علامه نصبه|علامه جره|علامه جزمه|بالضمه|بالفتحه|بالكسره|بالالف|بالواو|بالياء|بالسكون|الضمه|الفتحه|الكسره|الالف|الواو|الياء|ثبوت النون|حذف النون|حذف حرف العله)/,
    },
    {
      label: "سبب اختيار العلامة",
      re: /(?:سبب العلامه|سبب اختيار العلامه|لانه\s+(?:اسم\s+)?مفرد|لانها\s+(?:اسم\s+)?مفرد|مفرد|لانه مثني|لانها مثني|مثني|لانه جمع مذكر|جمع مذكر سالم|لانه جمع مؤنث|جمع مؤنث سالم|جمع تكسير|من الاسماء الخمسه|اسماء خمسه|ممنوع من الصرف|صحيح الاخر|معتل الاخر|من الافعال الخمسه|علامه اصليه|علامه فرعيه|نيابه عن|مضاف الي غير ياء المتكلم)/,
    },
    {
      label: "العلاقة ببقية الجملة",
      re: /(?:العلاقه|تتعلق ب|متعلق ب|تعلق ب|يربطها ب|عاملها|يعود علي|يخبر عن|خبر ل|اسم ل|صفه ل|نعت ل|يتبع|تابعه ل|متبوعه|فاعل للفعل|مفعول للفعل|توضح هيئه|يبين هيئه|تاتي بعد|تحتاج الي|تتمم معني|تخصص|يقع عليه الفعل|مضاف الي|ركنا الجمله|الجمله الاسميه|الجمله الفعليه)/,
    },
  ];

  const present: string[] = [];
  const missing: string[] = [];
  for (const item of checks) {
    if (item.re.test(n)) present.push(item.label);
    else missing.push(item.label);
  }
  return { present, missing };
}

/**
 * Verify ungrammatical Arabic premises in a student's question before the tutor answers.
 * Example: "إن الطالبان مجتهدان" -> must alert that "الطالبان" is wrong and should be "الطالبين".
 */
export function checkArabicPremises(question: string): ArabicGrammarReport[] {
  const raw = String(question || "").normalize("NFKC");
  const n = normAr(raw);
  const reports: ArabicGrammarReport[] = [];

  // 1. إنَّ / أنَّ / كأنَّ / لكنَّ / ليت / لعل followed by a nominative dual (..ان) or sound masculine plural (..ون)
  if (/(?:^|\s|«|"|')(?:ان|كان|لكن|ليت|لعل)\s+[\u0621-\u064A]{2,}(?:ان|ون)(?:\s|$|[.!؟»"'])/.test(n)) {
    // Exclude "إنْ كان" or verbal conditional "إن يأت" or "كان" as verb when not preceded by particle
    const badInnaDual = /(?:^|\s|«|"|')ان\s+([\u0621-\u064A]{2,})(ان|ون)\s+([\u0621-\u064A]{2,}(?:ان|ون))/.exec(n);
    if (badInnaDual) {
      const noun = badInnaDual[1] + badInnaDual[2];
      const corrected = badInnaDual[1] + (badInnaDual[2] === "ان" ? "ين" : "ين");
      reports.push({
        kind: "arabic_grammar",
        rule: "inna_noun_case_premise",
        text: `إن ${noun} ${badInnaDual[3]}`,
        line: 1,
        verdict: "refuted",
        method: "arabic_grammar_rules",
        errorCategory: "incorrect_assumptions",
        detail: `الجملة تحتوي خطأً نحوياً: «${noun}» جاءت مرفوعة بعد «إنَّ»، واسم إنَّ يجب أن يكون منصوباً.`,
        expected: `الصواب: «إنَّ ${corrected}ِ ${badInnaDual[3]}» (اسم إنَّ منصوب وعلامة نصبه الياء).`,
      });
    }
  }

  // 2. إنَّ + singular noun explicitly marked with damma (إنَّ الطالبُ)
  const badInnaDamma = /(?:^|\s|«|"|')(?:إِنَّ|إنَّ|إنّ|إِنّ)\s+([\u0621-\u064A]+[\u064F\u064C])/.exec(raw);
  if (badInnaDamma) {
    reports.push({
      kind: "arabic_grammar",
      rule: "inna_damma_premise",
      text: badInnaDamma[0].trim(),
      line: 1,
      verdict: "refuted",
      method: "arabic_grammar_rules",
      errorCategory: "incorrect_assumptions",
      detail: `اسم «إنَّ» لا يُرفع بالضمة بل يُنصب.`,
      expected: `يجب نصب اسم «إنَّ» (مثل: إنَّ الطالبَ).`,
    });
  }

  // 3. جاء أخاه / جاء أباه (five nouns in nominative position written with alif instead of waw)
  const badFiveNounSubj = /(?:جاء|حضر|ذهب|نجح|فاز|قال)\s+(اباه|اخاه|حماه|فاه|ابيه|اخيه|حميه|فيه)(?:\s|$|[.!؟»"'])/.exec(n);
  if (badFiveNounSubj) {
    const fixed = badFiveNounSubj[1].replace(/[اي]ه$/, "وه");
    reports.push({
      kind: "arabic_grammar",
      rule: "five_nouns_nominative_premise",
      text: badFiveNounSubj[0].trim(),
      line: 1,
      verdict: "refuted",
      method: "arabic_grammar_rules",
      errorCategory: "incorrect_assumptions",
      detail: `الفاعل من الأسماء الخمسة يُرفع بالواو لا بالألف ولا بالياء.`,
      expected: `الصواب: «${fixed}» (فاعل مرفوع وعلامة رفعه الواو لأنه من الأسماء الخمسة).`,
    });
  }

  return reports;
}

/**
 * Verify Arabic grammar/parsing claims inside a model answer.
 * `context` is the student's question (optional, used to detect detailed parsing requests and sentence context).
 */
export function verifyArabicGrammar(answer: string, context = ""): ArabicGrammarReport[] {
  const raw = String(answer || "").normalize("NFKC");
  const n = normAr(raw);
  const ctxNorm = normAr(context);
  const combined = `${ctxNorm}\n${n}`;
  const reports: ArabicGrammarReport[] = [];

  if (!/[\u0600-\u06FF]/.test(raw)) return reports;

  // 1. Never classify إنَّ (nasikh) as a conditional particle (أداة شرط / حرف شرط).
  const hasInnaMushaddada = /إِنَّ|إنَّ|إنّ|إِنّ|انها|انه|إنها|إنه|اخوات ان|من اخوات ان|اسم ان|خبر ان/.test(raw)
    || /إنَّ|إنّ|ان\s+الطالب|ان\s+العلم|ان\s+المجتهد/.test(combined);
  const wrongConditional = /(?:ان|إن|إنَّ|إنّ)\s*(?::|—|-|هي|هو)?\s*(?:اداه|أداة|حرف|اسم)?\s*شرط(?:\s+جازمه|\s+غير\s+جازمه)?/iu.test(n)
    || /(?:تعتبر|تصنف|تعرب)\s+(?:ان|إن)\s+.*?شرط/iu.test(n);
  if (wrongConditional && (hasInnaMushaddada || !/إنْ|انْ|فعل الشرط|جواب الشرط/.test(raw))) {
    reports.push({
      kind: "arabic_grammar",
      rule: "inna_not_conditional",
      text: "تصنيف إنَّ كأداة شرط",
      line: findLine(raw, /شرط/),
      verdict: "refuted",
      method: "arabic_grammar_rules",
      errorCategory: "linguistic",
      detail: "خُلِط بين «إنَّ» الناسخة المشبّهة بالفعل وبين «إنْ» الشرطية الجازمة.",
      expected: "«إنَّ» حرف توكيد ونصب ناسخ (من أخوات إنَّ)، تنصب المبتدأ وترفع الخبر، وليست أداة شرط.",
    });
  }

  // 1b. إنَّ governs nouns, not verbs; it نصب الاسم وترفع الخبر.
  const wrongInnaGovernment =
    /(?:ان|انّ)[^\n.]{0,120}(?:يرفع|ترفع)\s+(?:الفعل|الاسم بعده|الاسم الذي بعدها)/.test(n)
    || /حرف نصب[^\n.]{0,70}يرفع\s+(?:الفعل|الاسم بعده)/.test(n)
    || /(?:ان|انّ)[^\n.]{0,100}(?:ينصب|تنصب)\s+الفعل/.test(n);
  if (wrongInnaGovernment) {
    reports.push({
      kind: "arabic_grammar",
      rule: "inna_governs_nouns_not_verbs",
      text: "القاعدة المنسوبة إلى إنَّ",
      line: findLine(raw, /إن|ان/),
      verdict: "refuted",
      method: "arabic_grammar_rules",
      errorCategory: "linguistic",
      detail: "نُسب إلى «إنَّ» عملٌ في الفعل أو قيل إنها ترفع الاسم الذي يليها، وهذا غير صحيح.",
      expected: "«إنَّ» حرف توكيد ونصب ناسخ: تنصب اسمها وترفع خبرها، ولا تعمل في الفعل.",
    });
  }

  // Reject malformed labels such as «علامة النصب للرفع السالم».
  if (/علامه النصب للرفع السالم|علامه النصب للرفع(?:\s|$)/.test(n)) {
    reports.push({
      kind: "arabic_grammar",
      rule: "invalid_inflection_sign_explanation",
      text: "صياغة سبب علامة الإعراب",
      line: findLine(raw, /علامة|علامه/),
      verdict: "refuted",
      method: "arabic_grammar_rules",
      errorCategory: "missing_explanation",
      detail: "سبب العلامة صيغ بمصطلح غير صحيح؛ «الرفع السالم» ليس نوعًا إعرابيًا يفسر نصب الاسم المفرد.",
      expected: "قل: الفتحة علامة النصب الأصلية للاسم المفرد هنا.",
    });
  }

  // 2. Five nouns membership check when enumerating الأسماء الخمسة
  if (/الاسماء الخمسه/.test(n) && /(?:هي|تتكون من|تشمل|عباره عن|:)/.test(n)) {
    const snippetMatch = /الاسماء الخمسه[^.\n؟!]{0,180}/.exec(n);
    const snippet = snippetMatch ? snippetMatch[0] : n;
    const mentionsList = /(?:اب|اخ|حم|فو|ذو)/.test(snippet);
    if (mentionsList) {
      const hasAllFive = ["اب", "اخ", "حم", "فو", "ذو"].every(w => new RegExp(`(?:^|\\s|«|"|'|،|و)${w}(?:\\s|$|[،.»"':])`).test(snippet));
      const badFom = /(?:^|\s|،|و)فم(?:\s|$|[،.])/.test(snippet) && !/فو/.test(snippet);
      if (!hasAllFive || badFom) {
        reports.push({
          kind: "arabic_grammar",
          rule: "five_nouns_set",
          text: snippet.slice(0, 120),
          line: findLine(raw, /الأسماء الخمسة|الاسماء الخمسه/),
          verdict: "refuted",
          method: "arabic_grammar_rules",
          errorCategory: "linguistic",
          detail: "قائمة الأسماء الخمسة غير دقيقة أو ناقصة (أو استُخدم «فم» بالميم بدل «فو»).",
          expected: "الأسماء الخمسة هي: أب، أخ، حم، فو (بمعنى فم دون ميم)، ذو (بمعنى صاحب).",
        });
      }
    }
  }

  // 3. Five nouns inflection signs check (رفع بالواو، نصب بالألف، جر بالياء)
  const fiveNounPhrase = /(اخوه|ابوه|حموه|فوه|ذو|اخاه|اباه|حماه|فاه|ذا|اخيه|ابيه|حميه|فيه|ذي)[^\n.]{0,120}/g;
  let fnMatch: RegExpExecArray | null;
  while ((fnMatch = fiveNounPhrase.exec(n))) {
    const word = fnMatch[1];
    const seg = fnMatch[0];
    if (/^(اخوه|ابوه|حموه|فوه|ذو)$/.test(word) && /علامه رفعه الضمه|مرفوع بالضمه/.test(seg)) {
      reports.push({
        kind: "arabic_grammar",
        rule: "five_nouns_waw",
        text: seg.slice(0, 120),
        line: findLine(raw, new RegExp(word.slice(0, 2))),
        verdict: "refuted",
        method: "arabic_grammar_rules",
        errorCategory: "linguistic",
        detail: `«${word}» من الأسماء الخمسة المستوفية للشروط، فلا يُرفع بالضمة.`,
        expected: "علامة الرفع هي الواو نيابةً عن الضمة لأنه من الأسماء الخمسة.",
      });
    }
    if (/^(اخاه|اباه|حماه|فاه|ذا)$/.test(word) && /علامه نصبه الفتحه|منصوب بالفتحه/.test(seg)) {
      reports.push({
        kind: "arabic_grammar",
        rule: "five_nouns_alif",
        text: seg.slice(0, 120),
        line: findLine(raw, new RegExp(word.slice(0, 2))),
        verdict: "refuted",
        method: "arabic_grammar_rules",
        errorCategory: "linguistic",
        detail: `«${word}» من الأسماء الخمسة المستوفية للشروط، فلا يُنصب بالفتحة.`,
        expected: "علامة النصب هي الألف نيابةً عن الفتحة لأنه من الأسماء الخمسة.",
      });
    }
    if (/^(اخيه|ابيه|حميه|فيه|ذي)$/.test(word) && /علامه جره الكسره|مجرور بالكسره/.test(seg)) {
      reports.push({
        kind: "arabic_grammar",
        rule: "five_nouns_ya",
        text: seg.slice(0, 120),
        line: findLine(raw, new RegExp(word.slice(0, 2))),
        verdict: "refuted",
        method: "arabic_grammar_rules",
        errorCategory: "linguistic",
        detail: `«${word}» من الأسماء الخمسة المستوفية للشروط، فلا يُجر بالكسرة.`,
        expected: "علامة الجر هي الياء نيابةً عن الكسرة لأنه من الأسماء الخمسة.",
      });
    }
  }

  // 4. Branch inflection signs: dual, sound masculine plural, sound feminine plural
  if (/مثني[^\n.]{0,90}(?:مرفوع بالضمه|علامه رفعه الضمه|منصوب بالفتحه|علامه نصبه الفتحه|مجرور بالكسره|علامه جره الكسره)/.test(n)) {
    reports.push({
      kind: "arabic_grammar",
      rule: "dual_inflection_sign",
      text: "علامة إعراب المثنى",
      line: findLine(raw, /مثن/),
      verdict: "refuted",
      method: "arabic_grammar_rules",
      errorCategory: "linguistic",
      detail: "المثنى يُعرب بعلامات فرعية لا بالضمة أو الفتحة أو الكسرة.",
      expected: "المثنى يُرفع بالألف، ويُنصب ويُجر بالياء.",
    });
  }
  if (/جمع مذكر سالم[^\n.]{0,90}(?:مرفوع بالضمه|علامه رفعه الضمه|منصوب بالفتحه|علامه نصبه الفتحه|مجرور بالكسره|علامه جره الكسره)/.test(n)) {
    reports.push({
      kind: "arabic_grammar",
      rule: "sound_masc_plural_sign",
      text: "علامة إعراب جمع المذكر السالم",
      line: findLine(raw, /جمع مذكر/),
      verdict: "refuted",
      method: "arabic_grammar_rules",
      errorCategory: "linguistic",
      detail: "جمع المذكر السالم يُعرب بعلامات فرعية (الواو والياء)، لا بالحركات الأصلية.",
      expected: "جمع المذكر السالم يُرفع بالواو، ويُنصب ويُجر بالياء.",
    });
  }
  if (/جمع مؤنث سالم[^\n.]{0,90}(?:منصوب بالفتحه|علامه نصبه الفتحه)/.test(n)) {
    reports.push({
      kind: "arabic_grammar",
      rule: "sound_fem_plural_nasb",
      text: "علامة نصب جمع المؤنث السالم",
      line: findLine(raw, /جمع مؤنث/),
      verdict: "refuted",
      method: "arabic_grammar_rules",
      errorCategory: "linguistic",
      detail: "جمع المؤنث السالم لا يُنصب بالفتحة.",
      expected: "جمع المؤنث السالم يُنصب بالكسرة نيابةً عن الفتحة.",
    });
  }

  // 5. Ungrammatical input accepted as valid without correction (e.g., "إن الطالبان مجتهدان")
  const premiseIssues = checkArabicPremises(context);
  if (premiseIssues.length && !/(?:غير صحيح|جمله خاطئ|خطا نحو|الصواب|تصحيح|يجب ان تكون|الطالبين|اخوه)/.test(n)) {
    reports.push({
      kind: "arabic_grammar",
      rule: "accepted_ungrammatical_premise",
      text: premiseIssues[0].text,
      line: 1,
      verdict: "refuted",
      method: "arabic_grammar_rules",
      errorCategory: "incorrect_assumptions",
      detail: "تقبل الإجابة جملة عربية خاطئة نحوياً دون التنبيه على الخطأ وتصويبه.",
      expected: premiseIssues[0].expected,
    });
  }

  // 6. Specific common parsing confusions in known constructions
  if (/عاد المسافر متعب/.test(combined) && /متعب[اًا]*[^\n.]{0,60}(?:مفعول به|نعت|تمييز)/.test(n)) {
    reports.push({
      kind: "arabic_grammar",
      rule: "hal_vs_object_or_naat",
      text: "إعراب «متعبًا» في «عاد المسافر متعبًا»",
      line: findLine(raw, /متعب/),
      verdict: "refuted",
      method: "arabic_grammar_rules",
      errorCategory: "linguistic",
      detail: "«متعبًا» اسم نكرة مشتق يبيّن هيئة الفاعل (المسافر) وقت عودته، والفعل «عاد» لازم لا ينصب مفعولاً به، و«المسافر» معرفة فلا يكون «متعبًا» نعتًا له.",
      expected: "«متعبًا»: حال منصوبة وعلامة نصبها الفتحة الظاهرة.",
    });
  }

  if (/العلم نور/.test(combined) && /نور[^\n.]{0,60}(?:فاعل|مفعول|نعت|حال)/.test(n)) {
    reports.push({
      kind: "arabic_grammar",
      rule: "mubtada_khabar",
      text: "إعراب «العلم نور»",
      line: findLine(raw, /نور/),
      verdict: "refuted",
      method: "arabic_grammar_rules",
      errorCategory: "linguistic",
      detail: "«العلم نور» جملة اسمية تتكون من مبتدأ وخبر.",
      expected: "«العلم»: مبتدأ مرفوع بالضمة، و«نور»: خبر مرفوع بالضمة.",
    });
  }

  // 7. Required 6-dimension completeness when detailed parsing (الإعراب التفصيلي) is requested
  if (isDetailedParsingRequest(context) && !premiseIssues.length) {
    const dims = checkParsingDimensions(raw);
    if (dims.missing.length > 0) {
      reports.push({
        kind: "arabic_grammar",
        rule: "detailed_parsing_dimensions",
        text: "اكتمال عناصر الإعراب التفصيلي الستة",
        line: 1,
        verdict: "refuted",
        method: "arabic_grammar_rules",
        errorCategory: "missing_explanation",
        detail: `الإعراب التفصيلي ينقصه تحديد العناصر الآتية: ${dims.missing.join("، ")}.`,
        expected: `يجب أن يوضح الإعراب لكل كلمة: ${PARSING_DIMENSIONS.map(d => d.label).join("، ")}.`,
      });
    } else {
      reports.push({
        kind: "arabic_grammar",
        rule: "detailed_parsing_dimensions",
        text: "عناصر الإعراب التفصيلي الستة",
        line: 1,
        verdict: "verified",
        method: "arabic_grammar_rules",
        errorCategory: "linguistic",
        detail: "استوفى الإعراب التفصيلي العناصر الستة المطلوبة ولم تُرصد مخالفة نحوية في القواعد المفحوصة.",
      });
    }
  }

  return reports;
}
