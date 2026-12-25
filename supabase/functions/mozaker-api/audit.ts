/**
 * Auditable, intentionally conservative answer ledger.
 * This is a heuristic sentence/statement splitter, not a semantic proof that every proposition was found.
 * Unsupported statements stay explicitly unverified; no model-supplied confidence is trusted.
 */
export type AuditClaimCategory = "computed" | "documented" | "general_knowledge" | "uncertain";
export type AuditClaim = {
  id: string;
  text: string;
  category: AuditClaimCategory;
  status: "verified" | "refuted" | "unverified";
  evidence: { type: "local_verifier" | "independent_provider" | "pdf_exact_text" | "none"; method?: string; page?: number; note?: string };
};

export const normalizeEvidenceText = (value: string) => String(value || "")
  .normalize("NFKC")
  .replace(/[\u064B-\u065F\u0670\u0640]/g, "")
  .replace(/[\u0660-\u0669]/g, d => String(d.charCodeAt(0) - 0x0660))
  .replace(/[\u06F0-\u06F9]/g, d => String(d.charCodeAt(0) - 0x06F0))
  .toLowerCase()
  .replace(/[أإآٱ]/g, "ا").replace(/ى/g, "ي")
  .replace(/[×·]/g, "*").replace(/÷/g, "/")
  .replace(/[^\p{L}\p{N}=+*/.^_%-]+/gu, " ")
  .trim()
  .replace(/[.!?؟،؛]+$/u, "")
  .trim()
  .replace(/\s+/g, " ");

const isUncertain = (text: string) => /\b(?:maybe|perhaps|possibly|uncertain|not sure|i think|might|could be)\b|(?:ربما|قد يكون|لست متأكد|غير مؤكد|لا أستطيع التأكد|على الأرجح)/iu.test(text);

/** Split answer prose into bounded candidate claims. Headings and very short labels are omitted. */
export function extractCandidateClaims(answer: string, maxClaims = 80): string[] {
  const lines = String(answer || "").replace(/```[\s\S]*?```/g, " ").split(/\r?\n/);
  const out: string[] = [];
  for (const raw of lines) {
    const line = raw.replace(/^\s{0,3}(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+)/, "").replace(/^>\s?/, "").trim();
    if (!line || /^\|?[-:| ]+\|?$/.test(line) || /^\[.*\]$/.test(line)) continue;
    const chunks = line.split(/(?<=[.!?؟؛])\s+|\s+[•|]\s+/u);
    for (const chunk of chunks) {
      const claim = chunk.trim().replace(/^\*\*|\*\*$/g, "").slice(0, 700);
      const shortDeterministicClaim = claim.length >= 5 && /(?:\d|[٠-٩])\s*(?:=|≈|≠|<|>)\s*(?:-?\d|[٠-٩])/u.test(claim);
      if ((claim.length < 18 && !shortDeterministicClaim) || /^https?:\/\//i.test(claim)) continue;
      if (out.length >= maxClaims) return out;
      out.push(claim);
    }
  }
  return out;
}

function citedPages(text: string): number[] {
  const pages = new Set<number>();
  const re = /\[\s*(?:ص|صفحة|p|page)\s*\.?\s*(\d{1,3})\s*\]/giu;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text))) pages.add(Number(match[1]));
  return [...pages];
}

/** Exact evidence matching only: no fuzzy semantic match is allowed to promote a PDF claim. */
export function buildClaimLedger(
  answer: string,
  opts: {
    verifierClaims?: Array<{ text?: string; verdict?: string; method?: string; detail?: string }>;
    sourcePages?: Array<{ page: number; text: string }>;
    processedPages?: number[];
  } = {},
): AuditClaim[] {
  const reports = opts.verifierClaims || [];
  const sourceByPage = new Map((opts.sourcePages || []).map(p => [p.page, p.text]));
  const processed = new Set(opts.processedPages || []);
  return extractCandidateClaims(answer).map((text, index) => {
    const n = normalizeEvidenceText(text.replace(/\[\s*(?:ص|صفحة|p|page)\s*\.?\s*\d{1,3}\s*\]/giu, ""));
    const mathReport = reports.find(r => {
      const rn = normalizeEvidenceText(r.text || "");
      return rn.length >= 5 && (n.includes(rn) || rn.includes(n));
    });
    if (mathReport) {
      const verdict = mathReport.verdict === "verified" ? "verified" : mathReport.verdict === "refuted" ? "refuted" : "unverified";
      return { id: `claim-${String(index + 1).padStart(3, "0")}`, text, category: "computed", status: verdict,
        evidence: { type: "local_verifier", method: String(mathReport.method || "deterministic_engine"), note: String(mathReport.detail || "").slice(0, 180) } };
    }
    const pages = citedPages(text);
    for (const page of pages) {
      const source = sourceByPage.get(page);
      const ns = normalizeEvidenceText(source || "");
      if (source && processed.has(page) && n.length >= 12 && ns.includes(n)) {
        return { id: `claim-${String(index + 1).padStart(3, "0")}`, text, category: "documented", status: "verified",
          evidence: { type: "pdf_exact_text", page, method: "exact_normalized_substring" } };
      }
    }
    const uncertain = isUncertain(text);
    return { id: `claim-${String(index + 1).padStart(3, "0")}`, text,
      category: uncertain ? "uncertain" : "general_knowledge", status: "unverified",
      evidence: { type: "none", note: pages.length ? "citation_not_proven_against_processed_page_text" : "no_independent_evidence" } };
  });
}

export function buildAuditTrail(input: {
  auditId: string;
  promptVersion: string;
  promptVersionHash: string;
  provider: string;
  model: string;
  providerAttempts: Array<Record<string, unknown>>;
  route: string[];
  fallbacks: number;
  stages: Array<Record<string, unknown>>;
  verification: Record<string, unknown>;
  claims: AuditClaim[];
  highRisk: boolean;
  limitations?: string[];
}) {
  const counts = { computed: 0, documented: 0, general_knowledge: 0, uncertain: 0, verified: 0, refuted: 0, unverified: 0 };
  for (const claim of input.claims) { counts[claim.category]++; counts[claim.status]++; }
  return {
    schema_version: 1,
    audit_id: input.auditId,
    high_risk: input.highRisk,
    prompt: { version: input.promptVersion, sha256: input.promptVersionHash },
    generation: { provider: input.provider || null, model: input.model || null },
    decision_log: {
      route: input.route,
      winner: input.provider || null,
      fallback_count: input.fallbacks,
      attempts: input.providerAttempts,
      stages: input.stages,
    },
    tools: {
      verifier: input.verification,
      independent_reviewer: input.stages.some(s => s.stage === "review") ? "invoked; verdict recorded in verification" : "not_invoked",
    },
    claims: input.claims,
    claim_counts: counts,
    confidence: { value: null, calibration: "not_calibrated", reason: "لا توجد مجموعة معايرة مرجعية كافية لدرجة ثقة نموذجية؛ لم تُستنتج الثقة من صياغة النموذج." },
    limitations: input.limitations || [],
    evidence_coverage: { method: "heuristic_sentence_segmentation_and_exact_evidence_match", complete: false,
      note: "استخراج الادعاءات الحالي تقريبي؛ لا يثبت اكتشاف كل الادعاءات الدلالية في النص." },
    persistence: "pending",
  };
}

export function detectUnretrievedReferences(
  answer: string,
  opts: { hasDocument?: boolean; allowedSources?: string[] } = {},
): string[] {
  const text = String(answer || "");
  const allowedBlob = (opts.allowedSources || []).join("\n").toLowerCase();
  const hits = new Set<string>();
  for (const m of text.matchAll(/https?:\/\/[^\s)<>\]"']+/gi)) {
    const url = m[0].replace(/[.,;!?]+$/, "");
    if (!allowedBlob.includes(url.toLowerCase())) hits.add(url.slice(0, 120));
  }
  for (const m of text.matchAll(/\b(?:doi:\s*10\.\d{4,9}\/[^\s,;)]+|10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+|ISBN(?:-1[03])?:?\s*[0-9-]{10,17})\b/gi)) {
    if (!allowedBlob.includes(m[0].toLowerCase())) hits.add(m[0].slice(0, 80));
  }
  if (!opts.hasDocument) {
    for (const m of text.matchAll(/\[\s*(?:ص|صفحة|p|page)\s*\.?\s*(\d{1,4})\s*\]/giu)) {
      if (!allowedBlob.includes(m[0].toLowerCase())) hits.add(m[0]);
    }
    // Page numbers written in prose ("صفحة 45", "page 45") that the student never mentioned.
    const ascii = (v: string) => v.replace(/[٠-٩]/g, d => String(d.charCodeAt(0) & 0xf));
    const known = new Set(ascii(allowedBlob).match(/\d+/g) || []);
    for (const m of ascii(text).matchAll(/(?<![\p{L}])(?:[بوف]?(?:ال)?صفحة|page)\s*(?:رقم\s*)?(\d{1,4})(?!\d)/giu)) {
      if (!known.has(m[1]) && ![...hits].some(h => h.includes(m[1]))) hits.add(m[0].trim());
    }
  }
  return [...hits].slice(0, 6);
}

export function referenceIntegrityNote(
  answer: string,
  opts: { hasDocument?: boolean; allowedSources?: string[] } = {},
): string {
  const unretrieved = detectUnretrievedReferences(answer, opts);
  if (!unretrieved.length) return "";
  return "\n\n> 🔗 **تنبيه المراجع:** وردت إحالات أو روابط/أرقام صفحات لم يتم استرجاعها أو فحصها من مصدر فعلي في هذا الطلب (" + unretrieved.join("، ") + ")؛ تحقّق من صحتها قبل الاعتماد عليها.";
}

export function studentAuditSummary(claims: AuditClaim[], highRisk: boolean): string {
  const verified = claims.filter(c => c.status === "verified").length;
  const unsupported = claims.filter(c => c.status === "unverified").length;
  if (!claims.length) return "كيف تأكدنا: لم يُستخرج ادعاء قابل للفحص آليًا؛ هذا لا يعني أن الإجابة خضعت للتحقق.";
  return `كيف تأكدنا: فُحص ${claims.length} ادعاءً مرشحًا؛ ${verified} مدعوم بفحص مستقل أو نص مطابق، و${unsupported} لم يحصل على دليل مستقل. ${highRisk && unsupported ? "تحتاج الادعاءات غير المدعومة إلى مراجعة قبل الاعتماد عليها." : "التحقق لا يغطي كل المعاني الدلالية للإجابة."}`;
}
