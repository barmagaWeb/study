// Provider resilience layer. Pure TypeScript: the network call, the clock and the sleep function are injected, so every failure
// mode (timeout, quota, 5xx, empty or garbage content, circuit breaker) is unit-tested without a network.
//
// Providers are capability-ranked per task. Secrets and model IDs are resolved server-side by index.ts.

export const PROVIDERS = ["cloudflare", "groq", "openrouter", "cohere"] as const;

export const DEFAULT_TIMEOUTS_MS: Record<string, number> = { cloudflare: 20000, groq: 25000, openrouter: 30000, cohere: 25000 };

export type FailureKind = "auth" | "quota" | "rate_limit" | "timeout" | "server" | "client" | "empty" | "network" | "invalid_content" | "not_configured" | "unknown";
export type Failure = { kind: FailureKind; retryable: boolean; status?: number; retryAfterMs?: number };

/** Longest pause a provider's Retry-After header can impose on this isolate. */
export const MAX_RETRY_AFTER_MS = 10 * 60 * 1000;

/** Retry-After is either seconds or an HTTP date. Returns undefined when absent or unusable. */
export function parseRetryAfter(value: string | null | undefined, now: number = Date.now()): number | undefined {
  if (!value) return undefined;
  const ms = /^\s*\d+(\.\d+)?\s*$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
  return Number.isFinite(ms) && ms > 0 ? Math.min(ms, MAX_RETRY_AFTER_MS) : undefined;
}

/** Map any thrown value to a failure class. The call sites throw errors such as "groq_http_429" or "groq_empty_response". */
export function classifyFailure(e: unknown): Failure {
  const msg = String((e as Error)?.message ?? e ?? "");
  const name = String((e as Error)?.name ?? "");
  if (name === "TimeoutError" || name === "AbortError" || /timeout|timed out|aborted/i.test(msg)) return { kind: "timeout", retryable: false };
  const http = /_http_(\d{3})/.exec(msg);
  if (http) {
    const status = Number(http[1]);
    if (status === 401 || status === 403) return { kind: "auth", retryable: false, status };
    if (status === 402) return { kind: "quota", retryable: false, status };
    if (status === 429) return { kind: "rate_limit", retryable: false, status, retryAfterMs: (e as { retryAfterMs?: number })?.retryAfterMs };
    if (status === 408 || status === 425 || status >= 500) return { kind: "server", retryable: true, status };
    return { kind: "client", retryable: false, status };
  }
  if (/_not_configured/.test(msg)) return { kind: "not_configured", retryable: false };
  if (/_empty_response/.test(msg)) return { kind: "empty", retryable: true };
  if (/invalid_content/.test(msg)) return { kind: "invalid_content", retryable: true };
  if (/fetch failed|network|ECONN|ENOTFOUND|socket|TypeError/i.test(msg + name)) return { kind: "network", retryable: true };
  return { kind: "unknown", retryable: false };
}

/* ======================= health / circuit breaker ======================= */

export type ProviderStats = { ok: number; fail: number; totalMs: number; fallbacksFrom: number; lastError: string; lastKind: FailureKind | ""; consecutive: number; openUntil: number; byKind: Record<string, number> };

export class HealthRegistry {
  stats: Record<string, ProviderStats> = {};
  now: () => number;
  failureThreshold: number;
  baseCooldownMs: number;
  constructor(now: () => number = () => Date.now(), failureThreshold = 3, baseCooldownMs = 30000) {
    this.now = now; this.failureThreshold = failureThreshold; this.baseCooldownMs = baseCooldownMs;
  }
  private s(p: string): ProviderStats {
    return this.stats[p] ||= { ok: 0, fail: 0, totalMs: 0, fallbacksFrom: 0, lastError: "", lastKind: "", consecutive: 0, openUntil: 0, byKind: {} };
  }
  isOpen(p: string): boolean { return this.s(p).openUntil > this.now(); }
  recordSuccess(p: string, ms: number) { const s = this.s(p); s.ok++; s.totalMs += ms; s.consecutive = 0; s.openUntil = 0; }
  recordFailure(p: string, f: Failure, ms: number) {
    const s = this.s(p);
    if (f.kind === "not_configured") return;
    // 413 means this one request was too big for the provider. It says nothing about the provider's health.
    const requestTooLarge = f.status === 413;
    s.fail++; s.totalMs += ms; if (!requestTooLarge) s.consecutive++; s.lastKind = f.kind; s.lastError = f.kind + (f.status ? "_" + f.status : "");
    s.byKind[f.kind] = (s.byKind[f.kind] || 0) + 1;
    // Auth and exhausted quota will not fix themselves in seconds: open the circuit at once for a longer time.
    if (f.kind === "auth" || f.kind === "quota") s.openUntil = this.now() + this.baseCooldownMs * 10;
    else if (f.kind === "rate_limit") s.openUntil = this.now() + Math.max(this.baseCooldownMs, f.retryAfterMs ?? 0);
    else if (requestTooLarge) return;
    else if (s.consecutive >= this.failureThreshold) s.openUntil = this.now() + this.baseCooldownMs * Math.min(8, 2 ** (s.consecutive - this.failureThreshold));
  }
  recordFallback(from: string) { this.s(from).fallbacksFrom++; }
  /** Public, secret-free status. Safe to show to administrators. */
  snapshot() {
    const out: Record<string, unknown> = {};
    for (const [p, s] of Object.entries(this.stats)) {
      const n = s.ok + s.fail;
      out[p] = { ok: s.ok, fail: s.fail, successRate: n ? Number((s.ok / n).toFixed(3)) : null, avgMs: n ? Math.round(s.totalMs / n) : null, fallbacksFrom: s.fallbacksFrom, circuitOpen: s.openUntil > this.now(), lastError: s.lastError || null, byKind: s.byKind };
    }
    return out;
  }
}

/** Module-level registry shared by requests that land on the same Edge isolate (in memory; durable history goes to the database). */
export const sharedHealth = new HealthRegistry();

/* ======================= answer content validation ======================= */

/**
 * HTTP 200 proves nothing about the content. Reject answers that are empty, an error object in disguise, degenerate loops,
 * or implausibly short for the kind of request. Returns a reason string, or null when the answer is acceptable.
 */
export function validateAnswer(text: string, opts: { task?: string; question?: string } = {}): string | null {
  const t = String(text ?? "").trim();
  if (!t) return "empty";
  if (/^\s*\{\s*"(?:error|errors|message|detail)"\s*:/i.test(t)) return "error_object";
  if (/^(?:error|internal server error|bad gateway|service unavailable|rate limit)/i.test(t) && t.length < 200) return "error_text";
  const asks = String(opts.question ?? "");
  const longForm = opts.task === "explain" || opts.task === "summarize" || opts.task === "analysis" || opts.task === "exam";
  const minLen = !longForm || asks.length < 12 ? 2 : 16;
  if (t.length < minLen) return "too_short";
  if (t.length > 400) {
    // degenerate repetition: many repeated 5-grams of words
    const words = t.split(/\s+/);
    if (words.length > 80) {
      const grams = new Set<string>();
      for (let i = 0; i + 5 <= words.length; i++) grams.add(words.slice(i, i + 5).join(" "));
      if (grams.size / (words.length - 4) < 0.3) return "repetition_loop";
    }
  }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(t)) return "control_characters";
  return null;
}

/* ======================= model identity ======================= */

/** The weights behind a model id, ignoring the host's prefix and variant suffix: "@cf/openai/gpt-oss-120b" and "openai/gpt-oss-120b:free" match. */
export function modelKey(id: string | null | undefined): string {
  return String(id ?? "").trim().toLowerCase().split("/").pop()!.split(":")[0];
}

/* ======================= chain construction ======================= */

export type TaskClass = "greeting" | "general" | "explain" | "math" | "reasoning" | "summarize" | "analysis" | "exam" | "grading";
const CAPABILITY_ORDER: Record<TaskClass, string[]> = {
  greeting: ["cloudflare", "groq", "openrouter", "cohere"],
  general: ["cloudflare", "groq", "openrouter", "cohere"],
  explain: ["groq", "openrouter", "cohere", "cloudflare"],
  math: ["groq", "openrouter", "cohere"],
  reasoning: ["groq", "openrouter", "cohere"],
  summarize: ["openrouter", "cohere", "groq"],
  analysis: ["openrouter", "cohere", "groq"],
  exam: ["groq", "openrouter", "cohere"],
  grading: ["groq", "openrouter", "cohere"],
};

/**
 * Final ordered provider list: administrator route first (if configured and available), then the capability order for the task,
 * de-duplicated and restricted to configured + enabled providers.
 */
export function buildChain(taskClass: TaskClass, available: string[], adminRoute: (string | null | undefined)[] = []): string[] {
  const ok = new Set(available.filter(p => (PROVIDERS as readonly string[]).includes(p)));
  const weakForTask = taskClass === "math" || taskClass === "reasoning" || taskClass === "exam" || taskClass === "grading";
  const wanted = [...adminRoute.filter(Boolean) as string[], ...CAPABILITY_ORDER[taskClass]];
  const out: string[] = [];
  for (const p of wanted) {
    if (!ok.has(p) || out.includes(p)) continue;
    if (weakForTask && p === "cloudflare") continue;
    out.push(p);
  }
  return out;
}

/* ======================= running the chain ======================= */

export type Attempt = { provider: string; attempt: number; ok: boolean; ms: number; model?: string; kind?: FailureKind; status?: number; skipped?: "circuit_open" };
export type ChainResult<T> = { ok: boolean; provider?: string; result?: T; attempts: Attempt[]; fallbacks: number; lastFailure?: Failure };

export async function runChain<T>(opts: {
  chain: string[];
  call: (provider: string, ctx: { timeoutMs: number; attempt: number }) => Promise<T>;
  health?: HealthRegistry;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  textOf?: (r: T) => string;
  validate?: (text: string) => string | null;
  maxAttemptsPerProvider?: number;
  budgetMs?: number;
  timeouts?: Record<string, number>;
  backoffMs?: number;
  log?: (event: string, data: Record<string, unknown>) => void;
  signal?: AbortSignal;
}): Promise<ChainResult<T>> {
  const health = opts.health || sharedHealth;
  const now = opts.now || (() => Date.now());
  const sleep = opts.sleep || ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
  const maxAttempts = opts.maxAttemptsPerProvider ?? 2;
  const budget = opts.budgetMs ?? 70000;
  const started = now();
  const attempts: Attempt[] = [];
  let fallbacks = 0, lastFailure: Failure | undefined;

  // Providers whose circuit is open are tried only after every healthy one failed (never a hard dead end).
  const healthy = opts.chain.filter(p => !health.isOpen(p));
  const tripped = opts.chain.filter(p => health.isOpen(p));
  for (const p of tripped) attempts.push({ provider: p, attempt: 0, ok: false, ms: 0, skipped: "circuit_open" });
  const order = [...healthy, ...tripped];

  for (let pi = 0; pi < order.length; pi++) {
    if (opts.signal?.aborted) return { ok: false, attempts, fallbacks, lastFailure: { kind: "timeout", retryable: false } };
    const provider = order[pi];
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const remaining = budget - (now() - started);
      if (remaining < 1500) return { ok: false, attempts, fallbacks, lastFailure: lastFailure || { kind: "timeout", retryable: false } };
      const timeoutMs = Math.min((opts.timeouts || DEFAULT_TIMEOUTS_MS)[provider] ?? 25000, remaining);
      const t0 = now();
      try {
        if (opts.signal?.aborted) return { ok: false, attempts, fallbacks, lastFailure: { kind: "timeout", retryable: false } };
        const result = await opts.call(provider, { timeoutMs, attempt });
        const text = opts.textOf ? opts.textOf(result) : "";
        const bad = opts.validate && opts.textOf ? opts.validate(text) : null;
        if (bad) throw new Error("invalid_content:" + bad);
        const ms = now() - t0;
        health.recordSuccess(provider, ms);
        const modelValue = result && typeof result === "object" ? (result as { model?: unknown }).model : undefined;
        attempts.push({ provider, attempt, ok: true, ms, ...(typeof modelValue === "string" && modelValue ? { model: modelValue } : {}) });
        return { ok: true, provider, result, attempts, fallbacks };
      } catch (e) {
        const f = classifyFailure(e);
        const ms = now() - t0;
        // The student pressed Stop or closed the page: not the provider's fault, so it must not count against its health.
        if (opts.signal?.aborted) {
          attempts.push({ provider, attempt, ok: false, ms, kind: f.kind });
          return { ok: false, attempts, fallbacks, lastFailure: f };
        }
        health.recordFailure(provider, f, ms);
        attempts.push({ provider, attempt, ok: false, ms, kind: f.kind, status: f.status });
        lastFailure = f;
        opts.log?.("provider_failure", { provider, attempt, kind: f.kind, status: f.status, ms });
        if (f.kind === "not_configured") break;
        // retry the same provider only for transient failures, with a short growing pause, and never past the budget
        if (f.retryable && attempt < maxAttempts && !health.isOpen(provider)) { await sleep((opts.backoffMs ?? 500) * attempt); continue; }
        break;
      }
    }
    if (pi < order.length - 1) { fallbacks++; health.recordFallback(provider); }
  }
  return { ok: false, attempts, fallbacks, lastFailure };
}
