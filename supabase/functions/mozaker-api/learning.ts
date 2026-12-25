/** Small pure helpers for consent-based educational memory. No raw student answers are stored. */
export function learningLabel(value: unknown, max: number): string {
  return String(value ?? "").normalize("NFC").trim().replace(/\s+/g, " ").replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\ufeff]/g, "").slice(0, max);
}

export function learningConceptKey(subject: string, lesson: string, name: string): string {
  return [subject, lesson, name].map(part => part.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase()).join("::");
}

export function validateLearningEvidence(input: Record<string, unknown>) {
  const outcomes = new Set(["correct", "partial", "incorrect"]);
  const sources = new Set(["practice", "exam", "self_check"]);
  if (typeof input.conceptId !== "string" || !/^[0-9a-f-]{36}$/i.test(input.conceptId)) return null;
  if (typeof input.outcome !== "string" || !outcomes.has(input.outcome)) return null;
  if (typeof input.sourceKind !== "string" || !sources.has(input.sourceKind)) return null;
  const score = input.score === undefined ? (input.outcome === "correct" ? 1 : input.outcome === "incorrect" ? 0 : 0.5) : Number(input.score);
  if (!Number.isFinite(score) || score < 0 || score > 1) return null;
  if (input.outcome === "correct" && score < 0.8) return null;
  if (input.outcome === "incorrect" && score > 0.2) return null;
  if (input.outcome === "partial" && (score <= 0.2 || score >= 0.8)) return null;
  return { conceptId: input.conceptId, outcome: input.outcome, sourceKind: input.sourceKind, score };
}


/** Normalize labels only for exact topic matching; this is not semantic or fuzzy matching. */
export function normalizeLearningMatch(value: unknown): string {
  return String(value ?? "").normalize("NFKC").toLowerCase()
    .replace(/[\u061c\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "")
    .replace(/[\u064B-\u065F\u0670\u0640]/g, "")
    .replace(/[أإآٱ]/g, "ا").replace(/ى/g, "ي")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim().replace(/\s+/g, " ");
}

/**
 * Convert trusted server-graded exam items into bounded learning signals.
 * Only exact, unique concept-name matches are accepted. Blank, unreviewable,
 * and model-estimated short answers are excluded to avoid weak evidence.
 */
export type ExamLearningConcept = { id: string; concept_name?: string | null };
export type ExamLearningGradeItem = { topic?: string; status?: string; points?: number; earned?: number; estimate?: boolean };
export type ExamLearningEvidence = { conceptId: string; outcome: "correct" | "partial" | "incorrect"; score: number };

export function mapExamResultsToConceptEvidence(items: unknown, concepts: unknown): ExamLearningEvidence[] {
  if (!Array.isArray(items) || !Array.isArray(concepts)) return [];
  const byName = new Map<string, ExamLearningConcept[]>();
  for (const concept of concepts as ExamLearningConcept[]) {
    if (!concept || typeof concept.id !== "string" || !/^[0-9a-f-]{36}$/i.test(concept.id)) continue;
    const name = normalizeLearningMatch(concept.concept_name);
    if (name.length < 3 || ["عام", "متنوع", "اخري", "اخرى", "general", "misc"].includes(name)) continue;
    const rows = byName.get(name) || [];
    rows.push(concept);
    byName.set(name, rows);
  }

  const totals = new Map<string, { points: number; earned: number }>();
  for (const item of items as ExamLearningGradeItem[]) {
    if (!item || !["correct", "partial", "wrong"].includes(String(item.status)) || item.estimate === true) continue;
    const topic = normalizeLearningMatch(item.topic);
    if (topic.length < 3) continue;
    const matches = byName.get(topic) || [];
    // Duplicate concept names across subjects/lessons are ambiguous; do not guess.
    if (matches.length !== 1) continue;
    const points = Number(item.points), earned = Number(item.earned);
    if (!Number.isFinite(points) || points <= 0 || !Number.isFinite(earned) || earned < 0 || earned > points) continue;
    const id = matches[0].id;
    const total = totals.get(id) || { points: 0, earned: 0 };
    total.points += points;
    total.earned += earned;
    totals.set(id, total);
  }

  return [...totals.entries()].map(([conceptId, total]) => {
    const score = Math.max(0, Math.min(1, total.earned / total.points));
    const outcome = score >= 0.8 ? "correct" : score <= 0.2 ? "incorrect" : "partial";
    return { conceptId, outcome, score: Number(score.toFixed(4)) };
  }).slice(0, 15);
}
