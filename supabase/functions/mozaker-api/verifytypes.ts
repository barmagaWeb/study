// Shared shapes for the subject verifiers. Pure TypeScript.

export type Severity = "critical" | "major" | "minor" | "info";
export type Subject = "arabic" | "math" | "physics" | "chemistry" | "biology" | "general";

/**
 * One checked point. "critical" is reserved for a contradiction between the answer and a result this code derived
 * on its own from the student's question (or from the curated fact table). Heuristics never emit it.
 */
export type Finding = {
  code: string;
  verdict: "verified" | "refuted" | "unverified";
  severity: Severity;
  text: string;       // the word, value or equation concerned - never the whole question
  detail: string;
  expected?: string;
};

export type SubjectCheck = {
  subject: Subject;
  findings: Finding[];
  /** true only when the thing the student actually asked for was checked end to end. */
  covered: boolean;
  /** Deterministic correct answer, available when the verifier could solve the question itself. */
  reference?: string;
};

export const ok = (code: string, text: string, detail: string): Finding => ({ code, verdict: "verified", severity: "info", text, detail });
export const bad = (code: string, severity: Severity, text: string, detail: string, expected?: string): Finding => ({ code, verdict: "refuted", severity, text, detail, expected });
export const unknown = (code: string, text: string, detail: string): Finding => ({ code, verdict: "unverified", severity: "info", text, detail });

export const toLatinDigits = (s: string) => String(s || "")
  .replace(/[\u0660-\u0669]/g, d => String(d.charCodeAt(0) - 0x0660))
  .replace(/[\u06F0-\u06F9]/g, d => String(d.charCodeAt(0) - 0x06F0))
  .replace(/\u066B/g, ".");
