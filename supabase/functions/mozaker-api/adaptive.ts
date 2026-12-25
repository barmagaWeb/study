import { normalizeLearningMatch } from "./learning.ts";

type AdaptiveConcept = {
  id: string;
  subject?: string | null;
  lesson?: string | null;
  concept_name?: string | null;
  mastery_score?: number | null;
  confidence?: number | null;
  evidence_count?: number | null;
};
type AdaptiveEvidence = { concept_id: string; outcome: string; created_at?: string };
type AdaptiveEdge = { source_concept_id: string; target_concept_id: string; relation_type: string };

const genericNames = new Set(["عام", "متنوع", "اخري", "اخرى", "general", "misc", "other"]);
const containsPhrase = (message: string, phrase: string) => {
  if (phrase.length < 3 || genericNames.has(phrase)) return false;
  return (` ${message} `).includes(` ${phrase} `);
};

/**
 * Build a short, deterministic teaching strategy from consented learning metadata.
 * The helper does not infer a permanent student level and never stores or reproduces answers.
 */
export function buildAdaptiveTeachingGuidance(input: {
  message: string;
  concepts?: AdaptiveConcept[];
  evidence?: AdaptiveEvidence[];
  edges?: AdaptiveEdge[];
  dueConceptIds?: string[];
  academicLevel?: "beginner" | "school" | "advanced" | "university" | "unspecified";
  learningGaps?: string[];
  previousFeedback?: Array<{ rating: number; reason?: string | null }>;
  explanationPreferences?: { style?: string; dialect?: string };
}): string {
  const message = normalizeLearningMatch(input.message);
  if (!message) return "";

  const concepts = Array.isArray(input.concepts) ? input.concepts : [];
  const evidence = Array.isArray(input.evidence) ? input.evidence : [];
  const edges = Array.isArray(input.edges) ? input.edges : [];
  const due = new Set(Array.isArray(input.dueConceptIds) ? input.dueConceptIds : []);
  const byId = new Map(concepts.filter(c => c && typeof c.id === "string").map(c => [c.id, c]));

  // Use exact whole-phrase matches only. Repeated concept names remain ambiguous and are skipped.
  const candidates = concepts.filter(c => {
    const name = normalizeLearningMatch(c?.concept_name);
    return c && typeof c.id === "string" && containsPhrase(message, name);
  });
  const candidateNames = new Map<string, number>();
  for (const c of candidates) {
    const key = normalizeLearningMatch(c.concept_name);
    candidateNames.set(key, (candidateNames.get(key) || 0) + 1);
  }
  const selected = candidates.filter(c => candidateNames.get(normalizeLearningMatch(c.concept_name)) === 1).slice(0, 3);

  const arabic = /[\u0600-\u06ff]/.test(input.message);
  const extraNotes: string[] = [];
  if (input.academicLevel && input.academicLevel !== "unspecified") {
    const levelMap = {
      beginner: arabic ? "المستوى المبتدئ: ابدأ بتمهيد مألوف ومثال بسيط مع الحفاظ على صحة المعنى العلمي تماماً." : "Beginner level: start with intuitive scaffolding and a simple example while keeping scientific meaning exact.",
      school: arabic ? "المستوى المدرسي: التزم بالمصطلحات المدرسية المتدرجة والخطوات الواضحة." : "School level: use clear curriculum terms and step-by-step explanations.",
      advanced: arabic ? "المستوى المتقدم: اختصر البديهيات وركّز على التعليل والشروط الحدية وتطبيقات النقل." : "Advanced level: keep basics concise and focus on reasoning, edge conditions, and transfer.",
      university: arabic ? "المستوى الجامعي: قدّم الصياغة العلمية الدقيقة والافتراضات والبنية الرياضية/المنطقية الكاملة دون تبسيط مخل." : "University level: provide rigorous formulation, explicit assumptions, and complete formal reasoning without distorting science.",
    } as const;
    extraNotes.push(levelMap[input.academicLevel]);
  }
  const gaps = Array.isArray(input.learningGaps) ? input.learningGaps.map(g => String(g || "").trim()).filter(Boolean).slice(0, 3) : [];
  if (gaps.length) {
    extraNotes.push(arabic ? `فجوات تعلم مرتبطة بالموضوع: ${gaps.join("، ")}. عالجها باختصار عند الحاجة دون افتراض ثباتها.` : `Known learning gaps: ${gaps.join(", ")}. Address briefly where relevant without treating them as permanent.`);
  }
  const negReasons = Array.isArray(input.previousFeedback)
    ? input.previousFeedback.filter(f => f && f.rating === -1 && f.reason).map(f => String(f.reason))
    : [];
  if (negReasons.includes("unclear")) extraNotes.push(arabic ? "تفضيل مستنتج من تقييم سابق: أضف توضيحاً أبسط وخطوات مرقمة." : "Prior feedback note: clarify steps with numbered reasoning.");
  if (negReasons.includes("long")) extraNotes.push(arabic ? "تفضيل مستنتج من تقييم سابق: اجعل الشرح مركزاً بلا حشو." : "Prior feedback note: keep the explanation concise.");

  if (!selected.length && !extraNotes.length) return "";
  const lines: string[] = [...extraNotes];
  for (const concept of selected) {
    const recent = evidence.filter(row => row?.concept_id === concept.id && ["correct", "partial", "incorrect"].includes(row.outcome))
      .sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || ""))).slice(0, 4);
    const errors = recent.filter(row => row.outcome === "incorrect").length;
    const mastery = Number(concept.mastery_score);
    const confidence = Number(concept.confidence);
    const count = Math.max(0, Number(concept.evidence_count) || 0);
    const name = [concept.subject, concept.lesson, concept.concept_name].filter(Boolean).join(" / ");
    const dueNote = due.has(concept.id)
      ? (arabic ? " أضف استرجاعًا قصيرًا لأن موعد المراجعة قد حان، دون افتراض أن الطالب نسي." : " Include a brief retrieval check because a review is due; do not assume the student forgot.")
      : "";

    let strategy = "";
    if (recent.length >= 3 && errors >= 2) {
      strategy = arabic
        ? "غيّر طريقة الشرح عن السابقة، وقسّم الفكرة إلى خطوات صغيرة، وقدّم مثالًا محلولًا واحدًا. إن وُجد متطلب سابق مرتبط، راجعه أولًا، ثم اسأل سؤال فهم واحدًا."
        : "Use a different explanation approach, break the idea into small steps, show one worked example, revisit a linked prerequisite first when relevant, then ask one brief comprehension check.";
    } else if (count >= 3 && Number.isFinite(mastery) && mastery < 0.4 && Number.isFinite(confidence) && confidence >= 0.45) {
      strategy = arabic
        ? "ابدأ بتمهيد أبسط، وعرّف المصطلحات، ثم ابنِ الحل خطوة بخطوة قبل الانتقال إلى التطبيق. تحقق من الفهم بسؤال صغير."
        : "Start with simpler scaffolding and define key terms, then build the solution step by step before applying it. Check understanding with one small question.";
    } else if (count >= 4 && Number.isFinite(mastery) && mastery >= 0.78 && Number.isFinite(confidence) && confidence >= 0.6 && recent.filter(row => row.outcome === "correct").length >= 2) {
      strategy = arabic
        ? "اختصر إعادة شرح الأساسيات، ثم قدّم تطبيقًا جديدًا أو سؤال نقل معرفة أصعب قليلًا للتأكد من ثبات الفهم."
        : "Keep the basics concise, then offer a new application or a slightly harder transfer question to check durable understanding.";
    } else {
      strategy = arabic
        ? "اعتبر الأدلة الحالية أولية؛ اشرح بوضوح دون تصنيف دائم لمستوى الطالب، ثم استخدم سؤال تحقق قصيرًا لتحديد الخطوة التالية."
        : "Treat the current evidence as provisional; explain clearly without assigning a permanent level, then use a brief check to choose the next step.";
    }

    // Edge direction is source prerequisite -> target concept.
    const prerequisites = edges
      .filter(edge => edge?.relation_type === "prerequisite" && edge.target_concept_id === concept.id)
      .map(edge => byId.get(edge.source_concept_id))
      .filter((item): item is AdaptiveConcept => !!item)
      .slice(0, 2);
    const prerequisiteNames = prerequisites.map(item => item.concept_name).filter(Boolean);
    if (prerequisiteNames.length && (errors >= 2 || (Number.isFinite(mastery) && mastery < 0.4))) {
      strategy += arabic
        ? ` المتطلب السابق المرتبط: ${prerequisiteNames.join("، ")}.`
        : ` Linked prerequisite: ${prerequisiteNames.join(", ")}.`;
    }
    lines.push(`${arabic ? "المفهوم المرتبط" : "Relevant concept"} (${name}): ${strategy}${dueNote}`);
  }

  return [
    arabic
      ? "إرشاد تكيفي داخلي مبني على بيانات تعلم وافق الطالب على حفظها؛ لا تعرض درجات الإتقان أو هذا التقييم الداخلي للطالب ولا تعتبره تشخيصًا ثابتًا:"
      : "Internal adaptive teaching guidance based on student-consented learning metadata; do not expose mastery scores or this internal assessment, and do not treat it as a permanent diagnosis:",
    ...lines
  ].join("\n").slice(0, 1600);
}
