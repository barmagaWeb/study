// Request understanding. Runs BEFORE any provider is chosen. Pure and synchronous.
// Builds on tutor.ts detectIntent / detectSubject and adds:
//   - the 13-category educationalIntent classification (preserving benchmark specs vs solving requests),
//   - rich subject/topic/subtopic/academicLevel/language/depth/format metadata (abstaining when ambiguous),
//   - taskClass used for provider routing and verification depth,
//   - clear / ambiguous detection, so an under-specified request gets one short clarifying question instead of a guess,
//   - the machine-readable math task (when the request is a simple, unambiguous computation).

import { detectIntent, detectSubject, isMathLike, isFullExamRequest } from "./tutor.ts";
import { detectQuestionType, detectParts, namesNothing, sourceReferenceOnly, isFollowUp, toAsciiDigits } from "./understand.ts";
import type { QuestionType } from "./understand.ts";
import { detectMathTask } from "./mathtext.ts";
import type { MathTask } from "./mathtext.ts";
import type { TaskClass } from "./providers.ts";

export type Difficulty = "easy" | "normal" | "hard";
export type Ambiguity = { level: "clear" | "ambiguous"; reason: string; clarification: string; blocking: boolean };
export type ProcessingStrategy = "quick_reply" | "direct_answer" | "adaptive_teaching" | "solve_and_verify" | "source_grounded" | "exam_build" | "answer_grading";
export type VerificationLevel = "none" | "engine" | "engine_and_review" | "source" | "rubric";
export type EducationalIntent =
  | "direct_question"
  | "multi_step_problem"
  | "explanation_request"
  | "translation"
  | "grammar_analysis"
  | "code_generation"
  | "code_debugging"
  | "exam_generation"
  | "exam_solving"
  | "document_analysis"
  | "benchmark_execution"
  | "evaluation_request"
  | "ambiguous_or_incomplete";

export type AcademicLevel = "beginner" | "school" | "advanced" | "university" | "unspecified";
export type AnswerFormat = "chat" | "steps" | "source_cited" | "exam" | "rubric" | "grammar_table" | "code" | "translation" | "evaluation";

export type Analysis = {
  intent: string;
  educationalIntent: EducationalIntent;
  subject: string;
  topic: string;
  subtopic: string;
  academicLevel: AcademicLevel;
  language: "ar" | "en" | "mixed";
  explanationDepth: "brief" | "standard" | "deep";
  expectedAnswerFormat: AnswerFormat;
  taskClass: TaskClass;
  difficulty: Difficulty;
  strategy: ProcessingStrategy;
  verificationLevel: VerificationLevel;
  responseFormat: "chat" | "steps" | "source_cited" | "exam" | "rubric";
  isMath: boolean;
  isChemistryEquation: boolean;
  isArabicGrammar: boolean;
  isScience: boolean;
  isBenchmarkSpec: boolean;
  needsVerification: boolean;
  mathTask: MathTask | null;
  ambiguity: Ambiguity;
  questionType: QuestionType;
  partsCount: number;
};

const REASONING = /(?:استنتج|استنتاج|منطق|منطقي|لغز|أحجية|احجية|تناقض|برهن|أثبت|اثبت|إثبات|اثبات|صح أم خطأ|هل يلزم|هل يمكن أن|puzzle|logic|prove|deduce|contradiction)/i;
const HARD_MATH = /(?:تكامل|∫|نهاية|نهايات|\blim\b|مشتق|تفاضل|نقاط? حرجة|حرجة|انعطاف|عظمى|صغرى|متباينة|نظام معادلات|نظام|متتالية|متسلسلة|احتمال|مصفوفة|لوغاريتم|مثلثات|derivative|integral|limit|optimi[sz]|inequalit|matrix|series|probability)/i;
const BARE_REFERENT = /^(?:حل(?:ها|ه|ي)?|اشرح(?:ها|ه|لي)?|كمل|كمّل|وضح(?:ها|ه)?|ايه|إيه|ليه|لية|طيب|وبعدين|يعني|مش فاهم(?:ة)?|ساعدني|أعربها|اعربها|solve it|explain it|help|why|continue)$/i;
const NEEDS_EQUATION = /(?:حل(?: لي)?(?: المعادلة| المعادله)|solve the equation|اوجد|أوجد|جد)\s*(?:المعادلة|المعادله|الحل|الجذور)?\s*[؟?.!]*$/i;
const NEEDS_FUNCTION = /^(?:اشتق|أشتق|تفاضل|differentiate|integrate|كامل|أوجد (?:ال)?(?:مشتقة|تكامل)|احسب (?:ال)?(?:نهاية|تكامل|مشتقة))\s*[؟?.!]*$/i;
const ARABIC_GRAMMAR_CUE = /(?:أعرب|اعرب|إعراب|اعراب|النحو|الصرف|البلاغة|الإملاء|الاسماء الخمسة|الأسماء الخمسة|المبتدأ|الخبر|الفاعل|نائب الفاعل|المفعول|الحال|التمييز|النعت|العطف|البدل|التوكيد|أخوات إن|علامات الإعراب|parse.*arabic|arabic grammar)/i;
const CODE_DEBUG_CUE = /(?:debug|fix (?:the )?(?:bug|error|code)|why does this (?:code|script) fail|traceback|exception|صحح الكود|أصلح الخطأ|سبب الخطأ في الكود|خطأ برمجي|عطل في الكود)/i;
const CODE_GEN_CUE = /(?:write (?:a )?(?:code|function|script|program|sql)|implement\b|اكتب كود|برمج|اكتب دالة|اكتب برنامج|كود\s+(?:بايثون|جافا|جافاسكربت|سي))/i;
const BENCHMARK_SPEC_CUE = /(?:benchmark specification|benchmark spec|مواصفات (?:الاختبار المعياري|البنشمارك|المعيار)|تقرير تدقيق|audit report|نظام التقييم|do not confuse a benchmark|run the \d+-question|automated benchmark framework)/i;
const BENCHMARK_EXEC_CUE = /(?:run (?:the )?benchmark|execute (?:the )?benchmark|شغّل البنشمارك|تشغيل الاختبار المعياري|نفّذ التقييم المعياري)/i;
const EVAL_REQ_CUE = /(?:evaluate|assessment|audit|review (?:the )?(?:architecture|system|quality|benchmark)|قيّم|تقييم|تدقيق|فحص جودة|مراجعة المعمارية)/i;

function detectLanguage(text: string): "ar" | "en" | "mixed" {
  const hasAr = /[\u0600-\u06FF]/.test(text);
  const hasEn = /[A-Za-z]{3,}/.test(text);
  if (hasAr && hasEn) return "mixed";
  return hasEn && !hasAr ? "en" : "ar";
}

function detectAcademicLevel(message: string, profile?: Record<string, unknown> | null): AcademicLevel {
  const stage = String(profile?.stage || "").toLowerCase();
  if (stage === "beginner") return "beginner";
  if (stage === "school" || stage === "prep" || stage === "secondary") return "school";
  if (stage === "advanced") return "advanced";
  if (stage === "university") return "university";
  const m = message.toLowerCase();
  if (/(?:مبتدئ|من الصفر|ببساطة شديدة|للأطفال|beginner|from scratch|eli5)/i.test(m)) return "beginner";
  if (/(?:جامعي|جامعة|كلية|بكالوريوس|ماجستير|تفاضل وتكامل متقدم|university|undergraduate|college)/i.test(m)) return "university";
  if (/(?:متقدم|أولمبياد|تعمق|advanced|olympiad)/i.test(m)) return "advanced";
  if (/(?:ثانوي|إعدادي|ابتدائي|الصف|توجيهي|ثانوية|مدرسة|school|grade \d)/i.test(m)) return "school";
  return "unspecified";
}

function extractTopicSubtopic(subject: string, message: string): { topic: string; subtopic: string } {
  if (!subject) return { topic: "", subtopic: "" };
  const m = message.normalize("NFKC");
  if (subject === "اللغة العربية") {
    if (/إعراب|اعراب|أعرب|اعرب/.test(m)) return { topic: "النحو", subtopic: "الإعراب التفصيلي" };
    if (/الأسماء الخمسة|الاسماء الخمسة/.test(m)) return { topic: "النحو", subtopic: "الأسماء الخمسة" };
    if (/صرف|الميزان الصرفي|مشتق/.test(m)) return { topic: "الصرف", subtopic: "الصيغ والميزان" };
    if (/بلاغة|تشبيه|استعارة|كناية/.test(m)) return { topic: "البلاغة", subtopic: "البيان والبديع" };
    if (/إملاء|املاء|همزة/.test(m)) return { topic: "الإملاء", subtopic: "قواعد الرسم الإملائي" };
    return { topic: "النحو والأدب", subtopic: "" };
  }
  if (subject === "الرياضيات") {
    if (/مشتق|تفاضل|derivative|حرجة|انعطاف/.test(m)) return { topic: "التفاضل", subtopic: /حرجة|انعطاف/.test(m) ? "النقاط الحرجة" : "المشتقات" };
    if (/تكامل|integral|∫/.test(m)) return { topic: "التكامل", subtopic: "التكامل" };
    if (/نهاية|نهايات|\blim\b|limit/.test(m)) return { topic: "النهايات", subtopic: "حساب النهايات" };
    if (/احتمال|probability|مكمل/.test(m)) return { topic: "الاحتمالات", subtopic: /مكمل|complement/.test(m) ? "الحدث المكمل" : "الاحتمال" };
    if (/مثلث|دائرة|مساحة|محيط|triangle|circle|area|geometry/.test(m)) return { topic: "الهندسة", subtopic: "المساحات والأشكال" };
    if (/نظام|system/.test(m)) return { topic: "الجبر الخطي", subtopic: "نظم المعادلات" };
    if (/حلل|تحليل|factor/.test(m)) return { topic: "الجبر", subtopic: "التحليل" };
    if (/معادلة|جذور|equation|roots/.test(m)) return { topic: "الجبر", subtopic: "حل المعادلات" };
    if (/sin|cos|tan|جا|جتا|ظا|مثلثات/.test(m)) return { topic: "حساب المثلثات", subtopic: "الدوال المثلثية" };
    return { topic: "الرياضيات العامة", subtopic: "" };
  }
  if (subject === "الفيزياء") {
    if (/نيوتن|قوة|تسارع|عجلة|سرعة/.test(m)) return { topic: "الميكانيكا", subtopic: "الحركة والقوى" };
    if (/كهرب|تيار|مقاومة|جهد|فولت|أوم/.test(m)) return { topic: "الكهرباء", subtopic: "الدوائر والتيار" };
    if (/ضوء|عدسة|موجة|انكسار/.test(m)) return { topic: "البصريات والموجات", subtopic: "" };
    return { topic: "الفيزياء العامة", subtopic: "" };
  }
  if (subject === "الكيمياء") {
    if (/وازن|اتزن|معادلة كيميائية|<=>|⇌|→|->/.test(m)) return { topic: "التفاعلات الكيميائية", subtopic: "موازنة المعادلات" };
    if (/مول|كتلة مولية|تركيز/.test(m)) return { topic: "الحساب الكيميائي", subtopic: "المول والتركيز" };
    return { topic: "الكيمياء العامة", subtopic: "" };
  }
  if (subject === "الأحياء") return { topic: "علوم الحياة", subtopic: /خلية|cell/.test(m) ? "بنية الخلية" : "" };
  if (subject === "الهندسة") return { topic: "المبادئ الهندسية", subtopic: "" };
  if (subject === "البرمجة" || subject === "علوم الحاسب والإلكترونيات") return { topic: "الحوسبة", subtopic: "" };
  return { topic: subject, subtopic: "" };
}

export function analyzeRequest(input: {
  message: string;
  mode?: string;
  hasDocument?: boolean;
  hasHistory?: boolean;
  activeQuiz?: boolean;
  context?: string;
  profile?: Record<string, unknown> | null;
  previousUserMessages?: string[];
}): Analysis {
  const message = String(input.message || "").normalize("NFKC").trim();
  const isBenchmarkSpec = BENCHMARK_SPEC_CUE.test(message) && !/(?:أجب على الأسئلة التالية فقط|solve question)/i.test(message);
  const intent = isBenchmarkSpec ? "analyze" : detectIntent(message, input.mode || "study", { activeQuiz: !!input.activeQuiz });
  // A short follow-up ("طب ليه؟") stays in the subject of the latest earlier question that had one.
  const rawSubject = detectSubject(message) || (input.hasHistory && isFollowUp(message)
    ? [...(input.previousUserMessages || [])].reverse().map(detectSubject).find(Boolean) || "" : "");
  const mathTask = isBenchmarkSpec ? null : detectMathTask(message);
  const mathy = !isBenchmarkSpec && (isMathLike(message) || !!mathTask);
  const chemistryEquationTask = !isBenchmarkSpec
    && /(?:وازن|اتزن|معادلة كيميائية|معادله كيميائيه|موزونة|متزنة|balanced|balance(?: the)? (?:chemical )?equation|chemical equation)/i.test(message)
    && /(?:<=>|⇌|↔|->|→|=>)/.test(message);
  const arabicGrammarTask = !isBenchmarkSpec && (ARABIC_GRAMMAR_CUE.test(message) || rawSubject === "اللغة العربية");

  let taskClass: TaskClass;
  switch (intent) {
    case "greeting": taskClass = "greeting"; break;
    case "quiz": taskClass = "exam"; break;
    case "review": taskClass = "grading"; break;
    case "summarize": taskClass = "summarize"; break;
    case "analyze": taskClass = "analysis"; break;
    case "explain": case "compare": case "memorize": case "translate": taskClass = mathy && HARD_MATH.test(message) ? "math" : "explain"; break;
    case "code": taskClass = "reasoning"; break;
    case "solve": taskClass = REASONING.test(message) && !mathy ? "reasoning" : "math"; break;
    default: taskClass = mathy ? "math" : REASONING.test(message) ? "reasoning" : "general";
  }
  if (input.hasDocument && taskClass !== "summarize" && taskClass !== "analysis" && taskClass !== "exam" && taskClass !== "grading") taskClass = "summarize";

  const isMath = !isBenchmarkSpec && (taskClass === "math" || (taskClass === "grading" && mathy) || (taskClass === "exam" && /(?:رياضيات|تفاضل|تكامل|معادلات|جبر|calculus|algebra)/i.test(message)));
  const stripped = toAsciiDigits(message).replace(/\s+/g, " ");
  let difficulty: Difficulty = "normal";
  if (taskClass === "greeting" || (stripped.length < 40 && !mathy && !arabicGrammarTask && taskClass === "general")) difficulty = "easy";
  else if (mathy) {
    const ops = new Set((stripped.match(/[+\-*/^=<>∫√]|sin|cos|tan|ln|lim|sqrt/gi) || []).map(x => x.toLowerCase()));
    difficulty = HARD_MATH.test(stripped) || stripped.length > 220 || ops.size >= 5 ? "hard" : stripped.length < 60 && ops.size <= 2 ? "easy" : "normal";
  } else if (REASONING.test(stripped) || isBenchmarkSpec || stripped.length > 600) difficulty = "hard";

  const ambiguity = judgeAmbiguity(message, input, taskClass);
  const subject = ambiguity.blocking ? "" : rawSubject;

  const isScience = ["الفيزياء", "الكيمياء", "الأحياء", "الهندسة"].includes(subject);
  const hasPhysicsOrEngCalc = (subject === "الفيزياء" || subject === "الهندسة")
    && (/(?:=|kg|km|m\/s|N\b|J\b|W\b|Pa\b|V\b|A\b|Hz\b|ohm|Ω)/i.test(message) || /\d/.test(message) && /(?:احسب|أوجد|قوة|سرعة|عجلة|تسارع|طاقة|شغل|قدرة|ضغط|جهد|تيار|مقاومة|تردد|مسافة|زمن|كتلة)/.test(message));

  let educationalIntent: EducationalIntent;
  if (ambiguity.blocking) educationalIntent = "ambiguous_or_incomplete";
  else if (BENCHMARK_EXEC_CUE.test(message)) educationalIntent = "benchmark_execution";
  else if (isBenchmarkSpec || (EVAL_REQ_CUE.test(message) && !/(?:صحح إجابتي|راجع إجابتي|grade my|check my answer)/i.test(message))) educationalIntent = "evaluation_request";
  else if (input.hasDocument) educationalIntent = "document_analysis";
  else if (intent === "quiz" && (isFullExamRequest(message) || /امتحان|اختبار|exam|test/i.test(message))) educationalIntent = "exam_generation";
  else if (CODE_DEBUG_CUE.test(message)) educationalIntent = "code_debugging";
  else if (intent === "review" || input.activeQuiz) educationalIntent = "exam_solving";
  else if (intent === "translate") educationalIntent = "translation";
  else if (intent === "code" || CODE_GEN_CUE.test(message)) educationalIntent = "code_generation";
  else if (arabicGrammarTask && /(?:أعرب|اعرب|إعراب|اعراب|ما إعراب|قواعد|نحو|صرف|بلاغة|إملاء|الأسماء الخمسة|إنَّ|إنّ|اسم إن|خبر إن|كان وأخواتها|المبتدأ|المبتدا|الخبر|الفاعل|المفعول|النعت|الحال|التمييز|البدل|العطف|التوكيد|المثنى|جمع المذكر|جمع المؤنث|علامات الإعراب|parse)/i.test(message)) educationalIntent = "grammar_analysis";
  else if (intent === "explain" && /^(?:ما هي|ما هو|ما اسم|ما عاصمة|متى|أين|من هو|من هي|what is the capital|who is|when was|where is)(?:\s|$)/i.test(message) && message.length < 70 && !/(?:اشرح|فسر|وضح|علل|كيف|لماذا|explain|why|how)/i.test(message)) educationalIntent = "direct_question";
  else if (intent === "explain" || intent === "compare" || intent === "memorize") educationalIntent = "explanation_request";
  else if (isMath && (difficulty !== "easy" || /(?:خطوات|بالتفصيل|نظام|مشتقة|تكامل|نهاية|برهن|أثبت|step)/i.test(message))) educationalIntent = "multi_step_problem";
  else educationalIntent = "direct_question";

  const strategy: ProcessingStrategy = intent === "greeting" ? "quick_reply"
    : input.hasDocument ? "source_grounded"
    : intent === "quiz" ? "exam_build"
    : intent === "review" ? "answer_grading"
    : (isMath || chemistryEquationTask || hasPhysicsOrEngCalc || educationalIntent === "grammar_analysis") ? "solve_and_verify"
    : intent === "explain" || intent === "compare" || intent === "memorize" ? "adaptive_teaching"
    : "direct_answer";

  const verificationLevel: VerificationLevel = (isMath || chemistryEquationTask)
    ? (isMath && !chemistryEquationTask && difficulty !== "easy" ? "engine_and_review" : "engine")
    : educationalIntent === "grammar_analysis" ? "engine_and_review"
    : (educationalIntent === "explanation_request" || educationalIntent === "direct_question") && !!subject && subject !== "البرمجة" ? "engine_and_review"
    : hasPhysicsOrEngCalc
      ? (difficulty === "hard" ? "engine_and_review" : "engine")
    : taskClass === "grading" || taskClass === "exam" ? "rubric"
    : input.hasDocument ? "source" : "none";

  const responseFormat: Analysis["responseFormat"] = strategy === "solve_and_verify" ? "steps"
    : strategy === "source_grounded" ? "source_cited"
    : strategy === "exam_build" ? "exam"
    : strategy === "answer_grading" ? "rubric" : "chat";

  const expectedAnswerFormat: AnswerFormat = educationalIntent === "grammar_analysis" ? "grammar_table"
    : educationalIntent === "code_generation" || educationalIntent === "code_debugging" ? "code"
    : educationalIntent === "translation" ? "translation"
    : educationalIntent === "evaluation_request" || educationalIntent === "benchmark_execution" ? "evaluation"
    : responseFormat;

  const academicLevel = detectAcademicLevel(message, input.profile);
  const explanationDepth: Analysis["explanationDepth"] = academicLevel === "beginner" || /بإيجاز|باختصار|مختصر|brief/i.test(message)
    ? "brief"
    : difficulty === "hard" || academicLevel === "advanced" || academicLevel === "university" || /بالتفصيل|تفصيل|مفصل|detailed/i.test(message)
      ? "deep"
      : "standard";
  const { topic, subtopic } = extractTopicSubtopic(subject, message);

  return {
    intent,
    educationalIntent,
    subject,
    topic,
    subtopic,
    academicLevel,
    language: detectLanguage(message),
    explanationDepth,
    expectedAnswerFormat,
    taskClass,
    difficulty,
    strategy,
    verificationLevel,
    responseFormat,
    isMath: isMath && !chemistryEquationTask,
    isChemistryEquation: chemistryEquationTask,
    isArabicGrammar: arabicGrammarTask,
    isScience,
    isBenchmarkSpec,
    needsVerification: verificationLevel !== "none",
    mathTask,
    ambiguity,
    questionType: detectQuestionType(message),
    partsCount: detectParts(message).count,
  };
}

function judgeAmbiguity(message: string, input: { hasDocument?: boolean; hasHistory?: boolean; activeQuiz?: boolean; context?: string }, taskClass: TaskClass): Ambiguity {
  const clear: Ambiguity = { level: "clear", reason: "", clarification: "", blocking: false };
  const hasContext = !!(input.hasHistory || input.hasDocument || input.activeQuiz || (input.context && input.context.trim().length > 20));
  const text = message.replace(/[؟?.!،,\s]+$/g, "").trim();
  const english = detectLanguage(message) === "en";
  // A bare pronoun-like request, or "solve the question" without the question.
  if (!hasContext && (BARE_REFERENT.test(text) || namesNothing(text))) {
    return { level: "ambiguous", reason: "missing_referent", blocking: true, clarification: english
      ? "I don't have the question yet. Please type the problem or lesson you want help with."
      : "لم أفهم المقصود بدقة. ما المسألة أو الدرس الذي تريد أن أساعدك فيه؟ اكتب نص السؤال أو أرفقه." };
  }
  // Only a pointer to a book page or picture that was never sent: answering would mean inventing it.
  if (!hasContext && sourceReferenceOnly(message)) {
    return { level: "ambiguous", reason: "unseen_source", blocking: true, clarification: english
      ? "I can't see that book page or picture. Please type the question exactly as written, including any numbers or labels."
      : "لا أستطيع رؤية صفحة الكتاب أو الصورة التي تقصدها. اكتب نص السؤال كما هو، بكل الأرقام والبيانات الموجودة في الشكل." };
  }
  // Math verbs without any object to work on.
  if (!hasContext && (NEEDS_FUNCTION.test(text) || NEEDS_EQUATION.test(text))) {
    return { level: "ambiguous", reason: "underspecified_math", blocking: true, clarification: english
      ? "Please write the function or equation (for example f(x) = x³ − 3x) and I will solve it step by step."
      : "اكتب الدالة أو المعادلة المطلوبة (مثلاً: f(x) = x³ − 3x) وسأحلها معك خطوة بخطوة." };
  }
  // Several separate equations and no sign that they form a system.
  if (taskClass === "math") {
    const equationLines = message.split("\n").filter(l => /(?<![<>!=])=(?!=)/.test(l)).length;
    if (equationLines >= 3 && !/(?:نظام|معادلتين|معادلتان|simultaneous|system)/i.test(message)) {
      return { level: "ambiguous", reason: "several_equations", blocking: false, clarification: "تحتوي رسالتك على عدة معادلات؛ اذكر أيها تريد حلّه، أو إن كانت نظاماً يُحل معاً." };
    }
  }
  return clear;
}

/** One line of internal guidance when a request is under-specified but still answerable. */
export function ambiguityGuidance(a: Ambiguity): string {
  if (a.level === "clear") return "";
  return a.blocking ? "" : "الطلب يحتمل أكثر من معنى: اذكر الافتراض الذي اعتمدته بجملة قصيرة في بدايته، أو اطرح سؤالاً توضيحياً واحداً بدل التخمين الصامت.";
}