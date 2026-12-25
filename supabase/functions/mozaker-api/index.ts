import { createClient } from "npm:@supabase/supabase-js@2";
import { extractText, getDocumentProxy } from "npm:unpdf@1.9.1";
import { examRoute } from "./exams.ts";
import { sanitizeProfile, prepareHistory, classifyTask, generationPlan, buildSystemPrompt, TUTOR_PROMPT_VERSION, TUTOR_PROMPT_REGISTRY_TEXT, stripReasoning, detectSubject, extractFollowups, refineRequest, intentTask, intentMode, isMathLike, isFullExamRequest, stripBidiControls } from "./tutor.ts";
import { verifyArithmetic, correctionNote, warningNote } from "./mathcheck.ts";
import { analyzeRequest, ambiguityGuidance } from "./analyze.ts";
import { buildChain, runChain, sharedHealth, validateAnswer, modelKey, parseRetryAfter } from "./providers.ts";
import { runTutorPipeline, parseReview, REVIEWER_SYSTEM, reviewerSystemFor, reviewPromptFor, extractJsonObject } from "./pipeline.ts";
import { fenceDocument, parsePages, planDocument, coverageGuidance, coverageNoteForStudent, summarizeChunks, documentChecksNote, matchGuidance, sourceReferences } from "./pdfdoc.ts";
import { cleanExtractedText, cleanTitle, looksVisualOrder, repairVisualOrder } from "./retrieval.ts";
import { isFollowUp } from "./understand.ts";
import { buildVerifiedExam, renderExam, sealExamKey, openExamKey, parseStudentAnswers, gradeExam, renderResult, looksLikeAnswers, parseExamRequest, parseExamSpec } from "./aiexam.ts";
import { verifyAnswer, checkPremises, premiseGuidance, computeReference, referenceGuidance } from "./verifier.ts";
import { gateAnswer, verificationLog } from "./subjectverify.ts";
import { learningLabel, learningConceptKey, validateLearningEvidence, mapExamResultsToConceptEvidence } from "./learning.ts";
import { buildAdaptiveTeachingGuidance } from "./adaptive.ts";
import { missingPartLabels } from "./understand.ts";
import { levelLayer } from "./prompts.ts";
import { buildAuditTrail, buildClaimLedger, studentAuditSummary, referenceIntegrityNote } from "./audit.ts";
import { social } from "./social.ts";
import { tutorTurn, tutoringGuidance, revealsSolution, fallbackHint, guardAgreement, HINT_REPAIR_NOTE, HINT_LENGTH } from "./tutoring.ts";
const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "";
const pub = JSON.parse(Deno.env.get("SUPABASE_PUBLISHABLE_KEYS") || "{}").default || Deno.env.get("SUPABASE_ANON_KEY") || "";
const secret = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}").default || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const EXAM_SECRET = Deno.env.get("AI_EXAM_SECRET") || secret; // seals the exam answer key; set AI_EXAM_SECRET to rotate it independently
const db = SUPABASE_URL && secret ? createClient(SUPABASE_URL, secret, { auth: { persistSession: false, autoRefreshToken: false } }) : null;
const enc = new TextEncoder();
const j = (x, status, origin) => new Response(JSON.stringify(x), { status: status || 200, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "access-control-allow-origin": origin || SITE, "access-control-allow-headers": "authorization, apikey, content-type", "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS", "vary": "Origin" } });
const err = (code, status, origin) => j({ error: code }, status || 400, origin);
const mail = u => u.toLowerCase() + "@accounts.mozaker.invalid";
const hash = async s => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s))), b => b.toString(16).padStart(2, "0")).join("");
const auditClaimHash = async (uid, auditId, text) => {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, enc.encode(uid + "|" + auditId + "|" + text));
  return hex(signature);
};
const auditUserKeyHash = async uid => {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, enc.encode("audit-user|" + uid));
  return hex(signature);
};
// Persist only keyed claim fingerprints and bounded audit metadata. Raw prompt/answer text never enters this table.
async function persistAuditEvent({ uid, taskKey, taskClass, provider = "", model = "", auditTrail, claims, verification }) {
  if (!db) throw new Error("audit_database_unavailable");
  const allowedProvider = ["cloudflare", "groq", "openrouter", "cohere"].includes(provider) ? provider : "";
  const redactedClaims = await Promise.all((claims || []).map(async claim => ({
    id: String(claim.id || "").slice(0, 48),
    text_hmac_sha256: await auditClaimHash(uid, auditTrail.audit_id, String(claim.text || "")),
    category: claim.category,
    status: claim.status,
    evidence_type: claim.evidence?.type || "none",
    page: Number.isInteger(claim.evidence?.page) ? claim.evidence.page : null,
    method: String(claim.evidence?.method || "").slice(0, 100) || null,
  })));
  const saved = await db.from("app_ai_audit_events").insert({
    audit_id: auditTrail.audit_id,
    user_key_hash: await auditUserKeyHash(uid),
    task_key: String(taskKey || "").slice(0, 40),
    task_class: String(taskClass || "").slice(0, 40),
    high_risk: auditTrail.high_risk === true,
    created_at: new Date().toISOString(),
    prompt_version: String(auditTrail.prompt?.version || TUTOR_PROMPT_VERSION).slice(0, 80),
    prompt_version_hash: String(auditTrail.prompt?.sha256 || ""),
    provider: allowedProvider,
    model: String(model || "").slice(0, 160),
    provider_attempts: Array.isArray(auditTrail.decision_log?.attempts) ? auditTrail.decision_log.attempts : [],
    decision_log: auditTrail.decision_log || {},
    verification: verification || {},
    claims: redactedClaims,
    limitations: Array.isArray(auditTrail.limitations) ? auditTrail.limitations : [],
  });
  if (saved.error) throw new Error(saved.error.message || "audit_insert_failed");
  auditTrail.persistence = "persisted";
  return auditTrail;
}
const random = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, "0")).join("");
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const clean = (x, max) => String(x || "").normalize("NFC").trim().replace(/\s+/g, " ").slice(0, max || 30);
const uname = x => /^[A-Za-z0-9_]{3,24}$/.test(x);
const normalizeCode = x => String(x || "").normalize("NFKC").replace(/[\u0660-\u0669\u06f0-\u06f9]/g, d => String("\u0660\u0661\u0662\u0663\u0664\u0665\u0666\u0667\u0668\u0669\u06f0\u06f1\u06f2\u06f3\u06f4\u06f5\u06f6\u06f7\u06f8\u06f9".indexOf(d) % 10)).replace(/[\u064B-\u065F\u0670\u0640]/g, "").replace(/[\u0622\u0623\u0625]/g, "\u0627").trim().replace(/\s+/g, " ").toLowerCase();
const badCode = c => c.length < 8 ? "code_short" : c.length > 40 ? "code_long" : new Set(c).size < 4 || ["password","12345678","123456789","qwertyui","abcdefgh","abcd1234","11111111","00000000","iloveyou","mozaker1","study1234"].includes(c) || (/^\d+$/.test(c) && c.length < 12) ? "code_weak" : null;
const codeHash = async raw => hash(normalizeCode(raw) + "|" + secret);
const hex = bytes => Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join("");
// Atomically consume a sealed exam token once. The database stores only a keyed fingerprint, never the token.
async function claimExamTokenReceipt(token, examKey) {
  if (!db || !EXAM_SECRET) throw new Error("exam_receipt_database_unavailable");
  const receiptKey = await crypto.subtle.importKey("raw", enc.encode(EXAM_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", receiptKey, enc.encode("exam-token-receipt|" + token));
  const result = await db.rpc("mz_claim_exam_token_receipt", {
    p_token_fingerprint: hex(signature),
    p_expires_at: new Date(examKey.exp).toISOString(),
  });
  if (result.error) throw new Error(result.error.message || "exam_receipt_claim_failed");
  return result.data === true;
}
const unhex = value => new Uint8Array(String(value).match(/.{2}/g)?.map(x => parseInt(x, 16)) || []);
async function roomCodeKey() {
  const material = await crypto.subtle.digest("SHA-256", enc.encode("mozaker-room-code-encryption-v1|" + secret));
  return crypto.subtle.importKey("raw", material, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}
async function encryptRoomCode(raw) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await roomCodeKey(), enc.encode(normalizeCode(raw)));
  return "v1:" + hex(iv) + ":" + hex(encrypted);
}
async function decryptRoomCode(value) {
  const [version, iv, data] = String(value || "").split(":");
  if (version !== "v1" || !iv || !data) throw new Error("bad_room_code_ciphertext");
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unhex(iv) }, await roomCodeKey(), unhex(data));
  return new TextDecoder().decode(plain);
}
function newRoomCode() { return hex(crypto.getRandomValues(new Uint8Array(16))); }
const hasGoogle = u => !!(u && Array.isArray(u.identities) && u.identities.some(i => i.provider === "google"));
const safe = (p, g) => ({ id: Number(p.legacy_id), username: p.username, displayName: p.display_name || p.username, publicBoard: !!p.public_board, boardName: (p.public_board && p.board_name) || "", googleLinked: !!g });
const likeEsc = x => String(x).replace(/[\\%_]/g, c => "\\" + c);
const SITE = "https://mozaker.pages.dev";

// Pages that may call this API from a browser: the site, its preview deployments, local development, and anything listed in ALLOWED_ORIGINS (comma separated).
const EXTRA_ORIGINS = (Deno.env.get("ALLOWED_ORIGINS") || "").split(",").map(x => x.trim()).filter(Boolean);
const originOk = o => o === SITE || EXTRA_ORIGINS.includes(o) || /^https:\/\/[a-z0-9-]+\.mozaker\.pages\.dev$/.test(o) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o);
const clientIp = req => String(req.headers.get("cf-connecting-ip") || req.headers.get("x-real-ip") || (req.headers.get("x-forwarded-for") || "").split(",")[0] || "unknown").trim().slice(0, 64);
// Rate limits use public.mz_rate_hit() (one fixed window per key). Keys are hashed with the server secret, so no address, username or email is stored.
// Fail closed: an unavailable limiter is not proof that the caller is within quota.
async function overLimit(bucket, key, max, windowSec) {
  try {
    const r = await db.rpc("mz_rate_hit", { p_key: bucket + ":" + (await hash(bucket + "|" + key + "|" + secret)).slice(0, 40), p_limit: max, p_window_seconds: windowSec });
    if (r.error) { console.error("rate limit check failed", r.error.message); return true; }
    return r.data === false;
  } catch (e) { console.error("rate limit check error", String(e)); return true; }
}
const tooMany = (windowSec, origin) => j({ error: "rate_limited", retryAfterSeconds: windowSec }, 429, origin);
const aiRequestSignal = (requestSignal, timeoutMs) => {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!requestSignal) return timeoutSignal;
  if (typeof AbortSignal.any === "function") return AbortSignal.any([requestSignal, timeoutSignal]);
  const controller = new AbortController();
  const abort = () => controller.abort();
  requestSignal.addEventListener("abort", abort, { once: true });
  timeoutSignal.addEventListener("abort", abort, { once: true });
  return controller.signal;
};
// Provider responses. A timeout while the body is still arriving must stay a timeout, and unreadable JSON is its own failure:
// both used to be reported as an "empty response". Error bodies are never required to be JSON.
async function providerJson(response, name) {
  const raw = await response.text();
  try { return JSON.parse(raw); }
  catch { if (response.ok) throw new Error(name + "_invalid_content_json"); return null; }
}
const providerHttpError = (name, status, headers) => Object.assign(new Error(name + "_http_" + status), { retryAfterMs: parseRetryAfter(headers?.get("retry-after")) });
// The browser gives up after 110 s. All model calls of one request share this smaller budget, so no tokens are spent on an answer nobody receives.
const AI_REQUEST_DEADLINE_MS = 95000;
// Identical AI requests from one student that are still running (double tap, second tab). Per isolate, in memory only.
const aiInFlight = new Map();
// Passwords found in known data leaks are refused (the HaveIBeenPwned range API: only the first 5 characters of the SHA-1 leave the server).
// If that service is down the password is accepted, so sign-up never depends on it.
async function pwned(password) {
  try {
    const sha1 = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-1", enc.encode(password))), b => b.toString(16).padStart(2, "0")).join("").toUpperCase();
    const r = await fetch("https://api.pwnedpasswords.com/range/" + sha1.slice(0, 5), { headers: { "Add-Padding": "true" }, signal: AbortSignal.timeout(2500) });
    if (!r.ok) return 0;
    for (const line of (await r.text()).split("\n")) { const [suffix, n] = line.trim().split(":"); if (suffix === sha1.slice(5)) return Number(n) || 0; }
    return 0;
  } catch { return 0; }
}
const COMMON_PASSWORDS = new Set(["password","password1","password123","12345678","123456789","1234567890","123123123","12341234","987654321","qwertyuiop","qwerty123","qwer1234","asdf1234","asdfghjkl","1q2w3e4r","1qaz2wsx","zaq12wsx","iloveyou","admin123","welcome1","letmein1","abc12345","abcd1234","a1b2c3d4","aa123456","pass1234","test1234","11111111","00000000","mozaker123","mozaker1","study123","study1234","ahmed123","mohamed123","egypt123","football1","superman1","monkey123","dragon123","princess1","sunshine1","trustno1"]);
async function passwordProblem(password, username) {
  if (password.length < 8 || password.length > 128) return "bad_password";
  const low = password.toLowerCase();
  if (COMMON_PASSWORDS.has(low) || (username && low === String(username).toLowerCase())) return "weak_password";
  if (await pwned(password) > 0) return "breached_password";
  return null;
}
// Optional bot check on sign-up: active only when the TURNSTILE_SECRET secret is set (Cloudflare Turnstile).
const TURNSTILE_SECRET = Deno.env.get("TURNSTILE_SECRET") || "";
async function captchaOk(token, ip) {
  if (!TURNSTILE_SECRET) return true;
  if (!token || String(token).length > 2048) return false;
  try {
    const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: new URLSearchParams({ secret: TURNSTILE_SECRET, response: String(token), remoteip: ip }), signal: AbortSignal.timeout(4000) });
    return (await r.json()).success === true;
  } catch (e) { console.error("captcha check error", String(e)); return false; } // fail closed when verification is configured
}
const returnUrl = x => { try { const u = new URL(String(x || "")); if (u.origin === SITE || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(u.origin)) return u.origin + "/"; } catch { /* fall through */ } return SITE + "/"; };
const SYNTH = "@accounts.mozaker.invalid";
const periodDays = p => p === "week" ? 7 : p === "month" ? 30 : 390;

// Extract a PDF text layer before choosing an AI provider. This makes normal text PDFs
// provider-neutral: Groq/OpenRouter/Cloudflare can process text-layer PDFs.
async function extractPdfDocument(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const pdf = await getDocumentProxy(bytes, { isEvalSupported: false, maxImageSize: 16_777_216 });
  try {
    const pageCount = Number(pdf.numPages) || 0;
    if (!pageCount || pageCount > 120) throw new Error("pdf_page_limit");
    const result = await extractText(pdf, { mergePages: false });
    const pages = Array.isArray(result.text) ? result.text : [String(result.text || "")];
    const maxChars = 400000; // what is SENT to a model is decided later by planDocument(); this is only the extraction safety cap
    let text = "";
    let truncated = false;
    const pagesOut = [];
    const unreadable = [];
    for (let i = 0; i < pages.length; i++) {
      let part = String(pages[i] || "");
      if (looksVisualOrder(part)) {
        // Some producers yield reversed Arabic. Rebuild it from the page items; if that fails, do not ground on garbage.
        let repaired = "";
        try { repaired = repairVisualOrder((await (await pdf.getPage(i + 1)).getTextContent()).items); } catch { /* reported below */ }
        if (!repaired || looksVisualOrder(repaired)) { unreadable.push(i + 1); continue; }
        part = repaired;
      }
      part = cleanExtractedText(part).trim();
      if (!part) continue;
      const section = "\n\n[صفحة " + (i + 1) + "]\n" + part;
      if (text.length + section.length > maxChars) {
        text += section.slice(0, Math.max(0, maxChars - text.length));
        truncated = true;
        break;
      }
      text += section;
      pagesOut.push({ page: i + 1, text: part });
    }
    if (text.replace(/\s/g, "").length < 40) throw new Error(unreadable.length ? "pdf_text_unavailable" : "pdf_no_text_layer");
    const meta = await pdfMetadata(pdf);
    return { text: text.trim(), pageCount, truncated, pages: pagesOut, unreadable, ...meta };
  } finally {
    try { await pdf.destroy(); } catch { /* best-effort cleanup */ }
  }
}
// Document title and bookmarks (chapters/sections). Optional: many PDFs have neither.
async function pdfMetadata(pdf) {
  let title = "";
  const outline = [];
  try { title = cleanTitle((await pdf.getMetadata())?.info?.Title || ""); } catch { /* no metadata */ }
  try {
    const walk = async (items, level) => {
      for (const item of items || []) {
        if (outline.length >= 200) return;
        const dest = typeof item.dest === "string" ? await pdf.getDestination(item.dest) : item.dest;
        if (Array.isArray(dest) && item.title) outline.push({ page: (await pdf.getPageIndex(dest[0])) + 1, level, title: cleanTitle(item.title) });
        if (level < 2) await walk(item.items, level + 1);
      }
    };
    await walk(await pdf.getOutline(), 1);
  } catch { /* no usable bookmarks: headings are detected from the text instead */ }
  return { title, outline };
}
const MAX_JSON_BODY_BYTES = 4_500_000;
async function body(req) {
  const announced = Number(req.headers.get("content-length") || 0);
  if (Number.isFinite(announced) && announced > MAX_JSON_BODY_BYTES) return { __requestError: { code: "request_too_large", status: 413 } };
  if (!req.body) return {};
  const reader = req.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > MAX_JSON_BODY_BYTES) {
        try { await reader.cancel(); } catch { /* best-effort request stream cancellation */ }
        return { __requestError: { code: "request_too_large", status: 413 } };
      }
      chunks.push(part.value);
    }
  } catch {
    return { __requestError: { code: "bad_json", status: 400 } };
  }
  if (size === 0) return {};
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try {
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return value && typeof value === "object" && !Array.isArray(value) ? value : { __requestError: { code: "bad_json", status: 400 } };
  } catch {
    return { __requestError: { code: "bad_json", status: 400 } };
  }
}
// A Supabase Auth failure is a verdict on the token only when the service answered with a 4xx (other than 429).
// Network errors, 5xx, 429 and anything without a status mean "could not check": never "signed out".
const authTransient = e => !!e && (e.name === "AuthRetryableFetchError" || e.name === "AuthUnknownError" || Number(e.status) === 429 || !(Number(e.status) >= 400 && Number(e.status) < 500));
// null = the token is not valid; { unavailable: true } = the check itself failed (the client must keep its session and retry later).
async function who(req) {
  const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) return null;
  const client = createClient(SUPABASE_URL, pub, { auth: { persistSession: false, autoRefreshToken: false }, global: { headers: { Authorization: "Bearer " + token } } });
  let u;
  try { u = await client.auth.getUser(token); } catch (e) { console.error("auth check failed", String(e)); return { unavailable: true }; }
  if (u.error) return authTransient(u.error) ? { unavailable: true } : null;
  if (!u.data?.user) return null;
  const p = await db.from("profiles").select("id,legacy_id,username,display_name,public_board,board_name,recovery_code_hash").eq("id", u.data.user.id).maybeSingle();
  if (p.error) { console.error("profile lookup failed", p.error.message); return { unavailable: true }; }
  return !p.data ? null : { p: p.data, token: token, email: u.data.user.email || null, google: hasGoogle(u.data.user) };
}
async function legacy(id) {
  const n = Number(id);
  if (!Number.isSafeInteger(n) || n <= 0) return null;
  const r = await db.from("profiles").select("id,legacy_id,username,display_name,public_board").eq("legacy_id", n).maybeSingle();
  return r.data || null;
}
async function member(room, user) { return (await db.from("room_members").select("room_id,user_id,role,joined_at").eq("room_id", room).eq("user_id", user).maybeSingle()).data; }
async function deleteRoomIfEmpty(roomId) {
  const remaining = await db.from("room_members").select("user_id", { count: "exact", head: true }).eq("room_id", roomId);
  if (!remaining.error && (remaining.count || 0) === 0) {
    await db.from("rooms").delete().eq("id", roomId);
    await db.from("room_call_presence").delete().eq("room_id", roomId);
    await db.from("call_signals").delete().eq("room_id", roomId);
  }
}
async function requireRoom(room, user) {
  const m = await member(room, user);
  if (!m) throw new Error("room_not_found");
  const r = await db.from("rooms").select("id,name,invite_code_hash,max_members,created_by,created_at").eq("id", room).maybeSingle();
  if (r.error || !r.data) throw new Error("room_not_found");
  return { room: r.data, member: m };
}
async function notBlocked(a,b) {
  const r = await db.from("user_blocks").select("blocker_id").or("and(blocker_id.eq."+a+",blocked_id.eq."+b+"),and(blocker_id.eq."+b+",blocked_id.eq."+a+")").limit(1);
  return !r.data || !r.data.length;
}
async function totals(period, ids) {
  const since = new Date(Date.now() - periodDays(period)*86400000).toISOString().slice(0,10);
  let q = db.from("daily_minutes").select("user_id,study_day,minutes").gte("study_day", since);
  if (ids) q = q.in("user_id", ids);
  const r = await q;
  if (r.error) throw r.error;
  const days = new Map();
  for (const x of r.data || []) { const k = x.user_id+"|"+x.study_day; days.set(k,(days.get(k)||0)+Number(x.minutes)); }
  const out = new Map();
  for (const [k,v] of days) { const id = k.slice(0,k.indexOf("|")); out.set(id,(out.get(id)||0)+Math.min(v,960)); }
  return out;
}
// Leaderboard cache. Holds raw RPC rows (they include user_id, which never leaves the server); every response
// is rebuilt per viewer from board_ref. Cleared whenever someone joins/leaves the board or an admin hides a row.
const BOARD_TTL_MS = 30000;
const boardCache = new Map();
const PRESENCE_TTL_MS = 10000;
let presenceCache = null;
function boardCacheClear() { boardCache.clear(); presenceCache = null; }
// A cached list may be older than an opt-out, rename or admin hide made through another instance: re-check it.
async function stillOnBoard(rows) {
  if (!rows.length) return rows;
  const r = await db.rpc("mz_board_check", { p_ids: rows.map(x => x.user_id) });
  if (r.error) throw r.error;
  const names = new Map((Array.isArray(r.data) ? r.data : []).map(x => [x.user_id, x.name]));
  return rows.filter(x => names.has(x.user_id)).map(x => ({ ...x, name: names.get(x.user_id) }));
}
async function boardRowsCached(period) {
  const hit = boardCache.get(period);
  if (hit && hit.exp > Date.now()) return hit.rows;
  const r = await db.rpc("mz_board_rows", { p_period: period, p_limit: 100, p_query: null });
  if (r.error) throw r.error;
  const rows = Array.isArray(r.data) ? r.data : [];
  boardCache.set(period, { rows, exp: Date.now() + BOARD_TTL_MS });
  return rows;
}
// Public shape: pseudonym + board_ref only. Never id, username, display_name or user_id.
const boardEntry = (x, meRef) => ({ ref: String(x.board_ref), name: String(x.name), minutes: Number(x.minutes) || 0, streak: Number(x.streak) || 0, rank: Number(x.rank) || 0, isMe: !!meRef && String(x.board_ref) === meRef });
async function blockedWith(uid) {
  const bl = await db.from("user_blocks").select("blocker_id,blocked_id").or("blocker_id.eq." + uid + ",blocked_id.eq." + uid);
  if (bl.error) throw bl.error;
  return new Set((bl.data || []).map(x => x.blocker_id === uid ? x.blocked_id : x.blocker_id));
}
async function members(room, viewer) {
  const ms = await db.from("room_members").select("user_id,role,joined_at").eq("room_id",room).order("joined_at");
  if (ms.error) throw ms.error;
  const ids = (ms.data||[]).map(x=>x.user_id);
  const ps = ids.length ? await db.from("profiles").select("id,legacy_id,username,display_name").in("id",ids) : {data:[],error:null};
  if (ps.error) throw ps.error;
  const bl = await db.from("user_blocks").select("blocker_id,blocked_id").or("blocker_id.eq."+viewer+",blocked_id.eq."+viewer);
  const hidden = new Set((bl.data||[]).map(x=>x.blocker_id===viewer?x.blocked_id:x.blocker_id));
  const pres = await db.from("room_call_presence").select("user_id").eq("room_id",room).gte("last_seen_at",new Date(Date.now()-25000).toISOString());
  const online = new Set((pres.data||[]).map(x=>x.user_id)), people = new Map((ps.data||[]).map(x=>[x.id,x]));
  return (ms.data||[]).filter(m=>m.user_id===viewer||!hidden.has(m.user_id)).map(m=>{const p=people.get(m.user_id);return p?{userId:Number(p.legacy_id),name:p.display_name||p.username,role:m.role,online:online.has(p.id)}:null;}).filter(Boolean);
}
Deno.serve(async req => {
  const ctx = { requestId: random(), started: Date.now(), cleanups: [], trace: null };
  let response;
  try { response = await handleRequest(req, ctx); return response; }
  finally {
    for (const done of ctx.cleanups) done();
    // One line per AI request that reached routing. No question, answer, user id or credential.
    if (ctx.trace) {
      response?.headers.set("x-request-id", ctx.requestId);
      console.log(JSON.stringify({ event: "ai_request", requestId: ctx.requestId, status: response?.status ?? 500, ms: Date.now() - ctx.started, ...ctx.trace() }));
    }
  }
});

async function handleRequest(req, ctx) {
  const rawOrigin = req.headers.get("origin") || "";
  // A page opened from a file (and some app shells) sends the origin "null": it keeps working, answered with "*" (this API uses bearer tokens, never cookies).
  // Any other web site that is not listed is refused. No Origin header at all = not a cross-site browser call.
  const origin = !rawOrigin ? SITE : rawOrigin === "null" ? "*" : originOk(rawOrigin) ? rawOrigin : "null";
  if (req.method === "OPTIONS") return new Response(null,{status:204,headers:{"access-control-allow-origin":origin,"access-control-allow-headers":"authorization, apikey, content-type","access-control-allow-methods":"GET, POST, PUT, PATCH, DELETE, OPTIONS","vary":"Origin"}});
  if (!db || !pub || !secret) return err("server_not_configured",503,origin);
  if (origin === "null") return err("origin_not_allowed",403,origin);
  const u = new URL(req.url), parts = u.pathname.split("/").filter(Boolean), ai = parts.indexOf("api");
  if (ai >= 0) parts.splice(0,ai+1); else if (parts[0] === "mozaker-api") parts.shift();
  const path = "/"+parts.join("/");
  const parsedBody = ["POST","PUT","PATCH","DELETE"].includes(req.method) ? await body(req) : {};
  if (parsedBody.__requestError) return err(parsedBody.__requestError.code, parsedBody.__requestError.status, origin);
  const b = parsedBody;
  try {
    if (req.method==="GET" && path==="/health") return j({ok:true,service:"mozaker-api",version:3,captcha:!!TURNSTILE_SECRET},200,origin);
    if (req.method==="POST" && path==="/register") { // the limits and the bot check come first, before any work is done
      const ip = clientIp(req);
      if (await overLimit("reg-ip", ip, 5, 3600) || await overLimit("reg-all", "all", 300, 3600)) return tooMany(3600, origin);
      if (!(await captchaOk(b.captcha, ip))) return err("captcha_failed", 400, origin);
    }
    if (req.method==="POST" && path==="/register") {
      // Username + password only. The account gets an internal placeholder address (same one the legacy accounts use),
      // already confirmed, so no email is typed and none is sent. A real address arrives later through Google linking.
      const username=String(b.username||"").trim(), password=String(b.password||""), display=clean(b.displayName||username,30);
      if (!uname(username)) return err("bad_username",400,origin);
      { const pw = await passwordProblem(password, username); if (pw) return err(pw, 400, origin); }
      if (!display||/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\ufeff]/.test(display)) return err("bad_display_name",400,origin);
      const taken=async()=>!!(await db.from("profiles").select("id").ilike("username",likeEsc(username)).maybeSingle()).data;
      if(await taken()) return err("username_taken",409,origin);
      const made=await db.auth.admin.createUser({email:mail(username),password,email_confirm:true,user_metadata:{username,display_name:display}});
      if(made.error||!made.data.user) {
        if(await taken()||/already|exists|registered/i.test(made.error?.message||"")) return err("username_taken",409,origin);
        console.error("register createUser failed",made.error?.message);
        return err("server_error",500,origin);
      }
      const s=await createClient(SUPABASE_URL,pub,{auth:{persistSession:false,autoRefreshToken:false}}).auth.signInWithPassword({email:mail(username),password});
      if(s.error||!s.data.session) { console.error("register sign-in failed",s.error?.message); return err("server_error",500,origin); }
      const p=await db.from("profiles").select("id,legacy_id,username,display_name,public_board").eq("id",made.data.user.id).single();
      if(p.error) return err("server_error",500,origin);
      return j({token:s.data.session.access_token,refreshToken:s.data.session.refresh_token,user:safe(p.data,hasGoogle(s.data.user)),linkGoogle:true},201,origin);
    }
    if (req.method==="POST" && path==="/verify-email" && (await overLimit("ver-ip", clientIp(req), 20, 600) || await overLimit("ver-em", String(b.email||"").trim().toLowerCase(), 10, 600))) return tooMany(600, origin);
    if (req.method==="POST" && path==="/verify-email") {
      const email=String(b.email||"").trim().toLowerCase(), token=String(b.token||"").trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || !/^\d{6,10}$/.test(token)) return err("bad_verification_code",400,origin);
      const authClient=createClient(SUPABASE_URL,pub,{auth:{persistSession:false,autoRefreshToken:false}});
      const verified=await authClient.auth.verifyOtp({email,token,type:"signup"});
      if(verified.error||!verified.data.session||!verified.data.user) return err("bad_verification_code",400,origin);
      const p=await db.from("profiles").select("id,legacy_id,username,display_name,public_board").eq("id",verified.data.user.id).single();
      if(p.error||!p.data) return err("server_error",500,origin);
      return j({token:verified.data.session.access_token,refreshToken:verified.data.session.refresh_token,user:safe(p.data,hasGoogle(verified.data.user))},200,origin);
    }
    if (req.method==="POST" && path==="/forgot-password" && (await overLimit("fp-ip", clientIp(req), 5, 3600) || await overLimit("fp-em", String(b.email||"").trim().toLowerCase(), 3, 3600))) return tooMany(3600, origin);
    if (req.method==="POST" && path==="/forgot-password") {
      const email=String(b.email||"").trim().toLowerCase();
      if(!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)||email.length>254)return err("bad_email",400,origin);
      const authClient=createClient(SUPABASE_URL,pub,{auth:{persistSession:false,autoRefreshToken:false}});
      const sent=await authClient.auth.resetPasswordForEmail(email,{redirectTo:"https://mozaker.pages.dev"});
      if(sent.error){
        const msg=String(sent.error.message||""), status=Number(sent.error.status||0);
        if(status===429||/rate limit|after \d+ seconds?|too many/i.test(msg)){
          const m=msg.match(/(\d+)\s*seconds?/i), retry=m?Math.min(Number(m[1])+1,3600):60;
          return j({error:"rate_limited",retryAfterSeconds:retry},429,origin);
        }
        if(status>=500||/error sending|smtp|send(ing)? (recovery|email)/i.test(msg)){console.error("forgot-password email failure",status,msg);return err("email_send_failed",502,origin);}
        console.error("forgot-password error",status,msg);
      }
      return j({ok:true},200,origin);
    }
    if (req.method==="POST" && path==="/reset-password" && (await overLimit("rp-ip", clientIp(req), 10, 3600) || await overLimit("rp-em", String(b.email||"").trim().toLowerCase(), 5, 3600))) return tooMany(3600, origin);
    if (req.method==="POST" && path==="/reset-password") {
      const email=String(b.email||"").trim().toLowerCase(), token=String(b.token||"").trim(), next=String(b.newPassword||"");
      if(!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)||email.length>254||!/^\d{6,10}$/.test(token))return err("bad_reset_code",400,origin);
      { const pw = await passwordProblem(next, ""); if (pw) return err(pw, 400, origin); }
      const authClient=createClient(SUPABASE_URL,pub,{auth:{persistSession:false,autoRefreshToken:false}});
      const verified=await authClient.auth.verifyOtp({email,token,type:"recovery"});
      if(verified.error||!verified.data.session)return err("bad_reset_code",400,origin);
      const updated=await authClient.auth.updateUser({password:next});
      if(updated.error)return err("bad_password",400,origin);
      return j({ok:true},200,origin);
    }
    if (req.method==="POST" && path==="/login" && (await overLimit("lg-ip", clientIp(req), 40, 600) || await overLimit("lg-user", String(b.username||"").trim().toLowerCase(), 10, 600))) return tooMany(600, origin);
    if (req.method==="POST" && path==="/login") {
      const username=String(b.username||"").trim(),password=String(b.password||"");
      if(!username||!password)return err("bad_credentials",401,origin);
      let loginEmail=username.includes("@")?username.toLowerCase():"";
      if(!loginEmail){
        const profile=await db.from("profiles").select("id").ilike("username",likeEsc(username)).maybeSingle();
        if(profile.data){
          const authUser=await db.auth.admin.getUserById(profile.data.id);
          loginEmail=authUser.data?.user?.email||mail(username);
        } else loginEmail=mail(username);
      }
      const s=await createClient(SUPABASE_URL,pub,{auth:{persistSession:false,autoRefreshToken:false}}).auth.signInWithPassword({email:loginEmail,password});
      if(s.error||!s.data.session)return err("bad_credentials",401,origin);
      const p=await db.from("profiles").select("id,legacy_id,username,display_name,public_board").eq("id",s.data.user.id).single();
      return p.error?err("bad_credentials",401,origin):j({token:s.data.session.access_token,refreshToken:s.data.session.refresh_token,user:safe(p.data,hasGoogle(s.data.user))},200,origin);
    }
    if (req.method==="POST" && path==="/recover" && (await overLimit("rc-ip", clientIp(req), 10, 3600) || await overLimit("rc-user", String(b.username||"").trim().toLowerCase(), 5, 3600))) return tooMany(3600, origin);
    if (req.method==="POST" && path==="/recover") {
      const username=String(b.username||"").trim(),next=String(b.newPassword||"");
      const p=await db.from("profiles").select("id,legacy_id,username,display_name,public_board,recovery_code_hash").ilike("username",likeEsc(username)).maybeSingle();
      if(!p.data?.recovery_code_hash||(await hash(String(b.recoveryCode||"")))!==p.data.recovery_code_hash)return err("bad_recovery",401,origin);
      { const pw = await passwordProblem(next, username); if (pw) return err(pw, 400, origin); }
      const upd=await db.auth.admin.updateUserById(p.data.id,{password:next});if(upd.error)return err("bad_password",400,origin);
      const recoveryCode=random(), rh=await db.from("profiles").update({recovery_code_hash:await hash(recoveryCode)}).eq("id",p.data.id);
      const s=await createClient(SUPABASE_URL,pub,{auth:{persistSession:false,autoRefreshToken:false}}).auth.signInWithPassword({email:(await db.auth.admin.getUserById(p.data.id)).data.user?.email||mail(username),password:next});
      if(rh.error||s.error||!s.data.session)return err("server_error",500,origin);
      return j({token:s.data.session.access_token,refreshToken:s.data.session.refresh_token,user:safe(p.data,hasGoogle(s.data.user)),recoveryCode},200,origin);
    }
    if (req.method === "POST" && path === "/refresh") {
      const refreshToken = String(b.refreshToken || "").trim();
      if (!refreshToken || refreshToken.length > 2048) return err("session_expired", 401, origin);
      const authClient = createClient(SUPABASE_URL, pub, { auth: { persistSession: false, autoRefreshToken: false } });
      let refreshed;
      try { refreshed = await authClient.auth.refreshSession({ refresh_token: refreshToken }); } catch (e) { console.error("refresh failed", String(e)); return err("auth_unavailable", 503, origin); }
      const session = refreshed.data?.session;
      // Only a definite answer from Supabase Auth ends the session; an outage must not sign people out.
      if (refreshed.error && authTransient(refreshed.error)) return err("auth_unavailable", 503, origin);
      if (refreshed.error || !session?.access_token || !session?.refresh_token) return err("session_expired", 401, origin);
      return j({ token: session.access_token, refreshToken: session.refresh_token }, 200, origin);
    }
    // Sign in / sign up with Google. Supabase Auth does the OAuth work; this only builds the redirect address (the return page is checked against the site's own origins).
    // The browser comes back with the session in the address hash, and the app then calls GET /me with it. The profile row is created by the handle_new_user trigger.
    if (req.method === "POST" && path === "/google/start") {
      if (await overLimit("gs-ip", clientIp(req), 60, 600)) return tooMany(600, origin);
      try {
        const sr = await fetch(SUPABASE_URL + "/auth/v1/settings", { headers: { apikey: pub } });
        const sd = await sr.json().catch(() => ({}));
        if (sr.ok && sd?.external && sd.external.google === false) return err("google_not_enabled", 502, origin);
      } catch (e) { console.error("google settings check failed", String(e)); }
      return j({ url: SUPABASE_URL + "/auth/v1/authorize?provider=google&prompt=select_account&redirect_to=" + encodeURIComponent(returnUrl(b.returnTo)) }, 200, origin);
    }
    const auth=await who(req);if(auth?.unavailable)return err("auth_unavailable",503,origin);if(!auth)return err("unauthorized",401,origin);
    const p=auth.p, uid=p.id;
    // Friends and Study Hall endpoints; both use the database's service-role-only RPCs.
    { const fm=path.match(/^\/friends(?:\/(\d{1,15}))?$/);
      if(fm){
        const id=fm[1]?Number(fm[1]):null;
        const answer=(r,ok)=>{if(!r.error)return j(ok(r.data),200,origin);const c=String(r.error.message||""),st={friend_self:400,friend_not_found:404,request_not_found:404,too_many_requests:409}[c];return st?err(c,st,origin):err("server_error",500,origin);};
        if(req.method==="GET"&&!id)return answer(await db.rpc("mz_friends",{p_user:uid}),d=>d);
        if(req.method==="POST"&&!id){if(await overLimit("friend-add",uid,20,600))return tooMany(600,origin);return answer(await db.rpc("mz_friend_request",{p_user:uid,p_who:String(b.who||"").slice(0,40)}),d=>({status:d}));}
        if(req.method==="POST"&&id){if(typeof b.accept!=="boolean")return err("bad_action",400,origin);return answer(await db.rpc("mz_friend_answer",{p_user:uid,p_from:id,p_accept:b.accept}),d=>({status:d}));}
        if(req.method==="DELETE"&&id)return answer(await db.rpc("mz_friend_remove",{p_user:uid,p_other:id}),()=>({ok:true}));
      }
    }
    if(req.method==="GET"&&path==="/hall"){
      const r=await db.rpc("mz_hall_list");if(r.error)return err("server_error",500,origin);
      const blocked=await blockedWith(uid);
      const people=(Array.isArray(r.data)?r.data:[]).filter(x=>!blocked.has(x.user_id)).map(x=>({ref:String(x.board_ref),name:String(x.name),isMe:x.user_id===uid}));
      return j({people,count:people.length,now:Date.now()},200,origin);
    }
    if(req.method==="POST"&&path==="/hall/presence"){
      if(await overLimit("hall",uid,8,60))return tooMany(60,origin);
      const r=await db.rpc("mz_hall_beat",{p_user:uid});
      if(r.error)return /not_on_board/.test(String(r.error.message))?err("not_on_board",409,origin):err("server_error",500,origin);
      return j({ok:true},200,origin);
    }
    if(req.method==="DELETE"&&path==="/hall/presence"){
      const r=await db.rpc("mz_hall_leave",{p_user:uid});
      return r.error?err("server_error",500,origin):j({ok:true},200,origin);
    }

    const extra=await social({req,u,path,b,uid,origin,db,j,err,hash,random,overLimit,tooMany,clientIp,site:SITE});
    if(extra)return extra;

    // Consent-based learning memory. These endpoints intentionally store learning metadata only;
    // conversation text and raw student answers are never copied into the graph.
    const learningConsent = async () => {
      const r = await db.from("student_learning_consents").select("enabled,consented_at,revoked_at,updated_at").eq("user_id", uid).maybeSingle();
      if (r.error) throw r.error;
      return r.data || { enabled: false, consented_at: null, revoked_at: null, updated_at: null };
    };
    // Update learning mastery from a server-graded exam only with explicit consent.
    // Matching is exact and unique; unmapped topics are intentionally ignored.
    // The exam token is hashed server-side and used only as an idempotency reference.
    const recordExamLearningProgress = async (result, examToken) => {
      try {
        if (!examToken || typeof examToken !== "string") return null;
        const consent = await learningConsent();
        if (!consent.enabled) return null;
        const owned = await db.from("student_learning_concepts").select("id,concept_name").eq("user_id", uid).limit(300);
        if (owned.error) throw owned.error;
        const items = mapExamResultsToConceptEvidence(result?.items, owned.data || []);
        if (!items.length) return { enabled: true, matched: 0, recorded: 0, duplicate: false };
        const sourceRef = await hash("mozaker-exam-learning-v1|" + uid + "|" + examToken);
        const saved = await db.rpc("mz_learning_record_exam_evidence", {
          p_user_id: uid, p_source_ref: sourceRef, p_items: items
        });
        if (saved.error) throw saved.error;
        return {
          enabled: true, matched: items.length,
          recorded: Number(saved.data?.recorded) || 0,
          duplicate: saved.data?.duplicate === true
        };
      } catch (_e) {
        // Learning-memory failure must never turn a valid grade into a failed exam response, but it is surfaced distinctly.
        console.warn("exam learning progress update unavailable");
        return { enabled: true, unavailable: true };
      }
    };
    if (path === "/learning/consent" && req.method === "GET") {
      try { return j({ consent: await learningConsent() }, 200, origin); }
      catch (e) { console.error("learning consent lookup failed", String(e)); return err("server_error", 500, origin); }
    }
    if (path === "/learning/consent" && req.method === "PATCH") {
      if (typeof b.enabled !== "boolean") return err("bad_learning_consent", 400, origin);
      const now = new Date().toISOString();
      const saved = await db.from("student_learning_consents").upsert({
        user_id: uid, enabled: b.enabled, consented_at: b.enabled ? now : null,
        revoked_at: b.enabled ? null : now, updated_at: now
      }, { onConflict: "user_id" }).select("enabled,consented_at,revoked_at,updated_at").single();
      if (saved.error) { console.error("learning consent update failed", saved.error.message); return err("server_error", 500, origin); }
      return j({ consent: saved.data }, 200, origin);
    }
    if (path === "/learning/data" && req.method === "DELETE") {
      // One database transaction deletes the graph and revokes consent together.
      const removed = await db.rpc("mz_learning_delete_all", { p_user_id: uid });
      if (removed.error) { console.error("learning data deletion failed", removed.error.message); return err("server_error", 500, origin); }
      return j({ ok: true, deleted: true, enabled: false, deletedConcepts: removed.data?.deletedConcepts ?? null }, 200, origin);
    }
    if (path === "/learning/graph" && req.method === "GET") {
      try {
        const consent = await learningConsent();
        if (!consent.enabled) return err("learning_consent_required", 403, origin);
        const [concepts, edges, schedules, evidence] = await Promise.all([
          db.from("student_learning_concepts").select("id,subject,lesson,concept_name,parent_id,mastery_score,confidence,revision_priority,evidence_count,last_practiced_at,created_at,updated_at").eq("user_id", uid).order("subject").order("lesson").limit(300),
          db.from("student_learning_edges").select("id,source_concept_id,target_concept_id,relation_type,created_at").eq("user_id", uid).order("created_at", { ascending: false }).limit(600),
          db.from("student_revision_schedule").select("concept_id,due_at,interval_days,repetitions,lapses,ease_factor,updated_at").eq("user_id", uid).order("due_at").limit(300),
          db.from("student_learning_evidence").select("id,concept_id,outcome,score,source_kind,created_at").eq("user_id", uid).order("created_at", { ascending: false }).limit(300)
        ]);
        if ([concepts, edges, schedules, evidence].some(x => x.error)) throw new Error("learning graph query failed");
        return j({ consent, concepts: concepts.data || [], edges: edges.data || [], revisionSchedule: schedules.data || [], evidence: evidence.data || [] }, 200, origin);
      } catch (e) { console.error("learning graph lookup failed", String(e)); return err("server_error", 500, origin); }
    }
    if (path === "/learning/concepts" && req.method === "POST") {
      const consent = await learningConsent();
      if (!consent.enabled) return err("learning_consent_required", 403, origin);
      if (await overLimit("learning-write", uid, 60, 3600)) return tooMany(3600, origin);
      const subject = learningLabel(b.subject, 40), lesson = learningLabel(b.lesson, 80), name = learningLabel(b.name, 100);
      if (subject.length < 2 || lesson.length < 2 || name.length < 2) return err("bad_learning_concept", 400, origin);
      const parentId = b.parentId == null || b.parentId === "" ? null : String(b.parentId);
      if (parentId && !/^[0-9a-f-]{36}$/i.test(parentId)) return err("bad_learning_parent", 400, origin);
      if (parentId) {
        const parent = await db.from("student_learning_concepts").select("id").eq("id", parentId).eq("user_id", uid).maybeSingle();
        if (parent.error || !parent.data) return err("bad_learning_parent", 400, origin);
      }
      const key = learningConceptKey(subject, lesson, name);
      const saved = await db.from("student_learning_concepts").upsert({ user_id: uid, subject, lesson, concept_name: name, concept_key: key, parent_id: parentId }, { onConflict: "user_id,concept_key" })
        .select("id,subject,lesson,concept_name,parent_id,mastery_score,confidence,revision_priority,evidence_count,last_practiced_at").single();
      if (saved.error || !saved.data) { console.error("learning concept save failed", saved.error?.message); return err("learning_concept_save_failed", 400, origin); }
      return j({ concept: saved.data }, 201, origin);
    }
    const learningConceptMatch = path.match(/^\/learning\/concepts\/([0-9a-f-]{36})$/i);
    if (learningConceptMatch && req.method === "PATCH") {
      const consent = await learningConsent();
      if (!consent.enabled) return err("learning_consent_required", 403, origin);
      if (await overLimit("learning-write", uid, 60, 3600)) return tooMany(3600, origin);
      const conceptId = learningConceptMatch[1], current = await db.from("student_learning_concepts").select("id,subject,lesson,concept_name,parent_id").eq("id", conceptId).eq("user_id", uid).maybeSingle();
      if (current.error || !current.data) return err("learning_concept_not_found", 404, origin);
      const subject = b.subject === undefined ? current.data.subject : learningLabel(b.subject, 40);
      const lesson = b.lesson === undefined ? current.data.lesson : learningLabel(b.lesson, 80);
      const name = b.name === undefined ? current.data.concept_name : learningLabel(b.name, 100);
      const parentId = b.parentId === undefined ? current.data.parent_id : (b.parentId == null || b.parentId === "" ? null : String(b.parentId));
      if (subject.length < 2 || lesson.length < 2 || name.length < 2 || (parentId && (!/^[0-9a-f-]{36}$/i.test(parentId) || parentId === conceptId))) return err("bad_learning_concept", 400, origin);
      if (parentId) {
        const parent = await db.from("student_learning_concepts").select("id").eq("id", parentId).eq("user_id", uid).maybeSingle();
        if (parent.error || !parent.data) return err("bad_learning_parent", 400, origin);
      }
      const updated = await db.from("student_learning_concepts").update({ subject, lesson, concept_name: name, concept_key: learningConceptKey(subject, lesson, name), parent_id: parentId, updated_at: new Date().toISOString() }).eq("id", conceptId).eq("user_id", uid)
        .select("id,subject,lesson,concept_name,parent_id,mastery_score,confidence,revision_priority,evidence_count,last_practiced_at").single();
      if (updated.error) return err("learning_concept_update_failed", 400, origin);
      return j({ concept: updated.data }, 200, origin);
    }
    if (learningConceptMatch && req.method === "DELETE") {
      const removed = await db.from("student_learning_concepts").delete().eq("id", learningConceptMatch[1]).eq("user_id", uid);
      if (removed.error) return err("server_error", 500, origin);
      return j({ ok: true }, 200, origin);
    }
    if (path === "/learning/edges" && req.method === "POST") {
      const consent = await learningConsent();
      if (!consent.enabled) return err("learning_consent_required", 403, origin);
      if (await overLimit("learning-write", uid, 60, 3600)) return tooMany(3600, origin);
      const sourceId = String(b.sourceId || ""), targetId = String(b.targetId || ""), relation = String(b.relationType || "related");
      if (!/^[0-9a-f-]{36}$/i.test(sourceId) || !/^[0-9a-f-]{36}$/i.test(targetId) || sourceId === targetId || !["prerequisite", "related", "contains"].includes(relation)) return err("bad_learning_edge", 400, origin);
      const nodes = await db.from("student_learning_concepts").select("id").eq("user_id", uid).in("id", [sourceId, targetId]);
      if (nodes.error || (nodes.data || []).length !== 2) return err("learning_concept_not_found", 404, origin);
      const saved = await db.from("student_learning_edges").upsert({ user_id: uid, source_concept_id: sourceId, target_concept_id: targetId, relation_type: relation }, { onConflict: "user_id,source_concept_id,target_concept_id,relation_type" })
        .select("id,source_concept_id,target_concept_id,relation_type").single();
      if (saved.error) return err("learning_edge_save_failed", 400, origin);
      return j({ edge: saved.data }, 201, origin);
    }
    if (path === "/learning/evidence" && req.method === "POST") {
      const consent = await learningConsent();
      if (!consent.enabled) return err("learning_consent_required", 403, origin);
      if (await overLimit("learning-write", uid, 60, 3600)) return tooMany(3600, origin);
      const item = validateLearningEvidence(b);
      if (!item) return err("bad_learning_evidence", 400, origin);
      const concept = await db.from("student_learning_concepts").select("id").eq("id", item.conceptId).eq("user_id", uid).maybeSingle();
      if (concept.error || !concept.data) return err("learning_concept_not_found", 404, origin);
      const result = await db.rpc("mz_learning_record_evidence", { p_user_id: uid, p_concept_id: item.conceptId, p_outcome: item.outcome, p_score: item.score, p_source_kind: item.sourceKind });
      if (result.error) {
        if (/learning_consent_required/.test(result.error.message || "")) return err("learning_consent_required", 403, origin);
        console.error("learning evidence recording failed", result.error.message);
        return err("learning_evidence_save_failed", 400, origin);
      }
      return j({ result: result.data }, 201, origin);
    }
    if (path === "/learning/revision" && req.method === "GET") {
      const consent = await learningConsent();
      if (!consent.enabled) return err("learning_consent_required", 403, origin);
      const schedules = await db.from("student_revision_schedule").select("concept_id,due_at,interval_days,repetitions,lapses").eq("user_id", uid).lte("due_at", new Date().toISOString()).order("due_at").limit(50);
      if (schedules.error) return err("server_error", 500, origin);
      const ids = (schedules.data || []).map(row => row.concept_id);
      const concepts = ids.length ? await db.from("student_learning_concepts").select("id,subject,lesson,concept_name,mastery_score,confidence,revision_priority,last_practiced_at").eq("user_id", uid).in("id", ids) : { data: [], error: null };
      if (concepts.error) return err("server_error", 500, origin);
      const byId = new Map((concepts.data || []).map(row => [row.id, row]));
      const due = (schedules.data || []).map(row => ({ ...row, concept: byId.get(row.concept_id) })).filter(row => row.concept)
        .sort((a, b) => Number(b.concept.revision_priority) - Number(a.concept.revision_priority) || a.due_at.localeCompare(b.due_at));
      return j({ due, count: due.length }, 200, origin);
    }

    // Provider routing: choose only from the server-side allowlist for each task.
    if (req.method === "GET" && path === "/ai/status") {
      const cloudflareConfigured = !!(Deno.env.get("CLOUDFLARE_API_TOKEN") && Deno.env.get("CLOUDFLARE_ACCOUNT_ID"));
      const groqConfigured = !!(Deno.env.get("GROQ_API_KEY") || Deno.env.get("GROQ_API_KEY_2"));
      const openrouterConfigured = !!Deno.env.get("OPENROUTER_API_KEY");
      const cohereConfigured = !!Deno.env.get("COHERE_API_KEY");
      const feature = await db.from("app_feature_flags").select("enabled").eq("key", "ai_enabled").maybeSingle();
      if (feature.error) { console.error("AI feature flag lookup failed", feature.error.message); return err("server_error", 500, origin); }
      const admin = await db.from("app_admins").select("user_id").eq("user_id", uid).maybeSingle();
      if (admin.error) { console.error("AI admin check failed", admin.error.message); return err("server_error", 500, origin); }
      const configured = cloudflareConfigured || groqConfigured || openrouterConfigured || cohereConfigured;
      let quota = null;
      try {
        const peek = await db.rpc("mz_ai_daily_peek", { p_user: uid, p_unlimited: !!admin.data });
        const row = Array.isArray(peek.data) ? peek.data[0] : peek.data;
        if (!peek.error && row) quota = { used: row.used_today, limit: row.day_limit, remaining: row.unlimited ? null : row.remaining, unlimited: !!row.unlimited };
      } catch (e) { console.error("AI quota peek failed", String(e)); }
      return j({
        enabled: configured && (feature.data?.enabled !== false || !!admin.data),
        quota,
        provider: "hybrid",
        providers: { cloudflare: cloudflareConfigured, groq: groqConfigured, openrouter: openrouterConfigured, cohere: cohereConfigured }
      }, 200, origin);
    }
    if (req.method === "POST" && path === "/ai/chat") {
      const feature = await db.from("app_feature_flags").select("enabled").eq("key", "ai_enabled").maybeSingle();
      if (feature.error) { console.error("AI feature flag lookup failed", feature.error.message); return err("server_error", 500, origin); }
      if (feature.data?.enabled === false) {
        const admin = await db.from("app_admins").select("user_id").eq("user_id", uid).maybeSingle();
        if (admin.error) { console.error("AI admin check failed", admin.error.message); return err("server_error", 500, origin); }
        if (!admin.data) return err("ai_disabled", 503, origin);
      }
      if (await overLimit("ai-chat", uid, 60, 3600)) return tooMany(3600, origin);

      const cloudflareToken = Deno.env.get("CLOUDFLARE_API_TOKEN") || "";
      const cloudflareAccount = Deno.env.get("CLOUDFLARE_ACCOUNT_ID") || "";
      const cloudflareReady = !!(cloudflareToken && cloudflareAccount);
      const groqKey = Deno.env.get("GROQ_API_KEY") || "";
      const groqBackupKey = Deno.env.get("GROQ_API_KEY_2") || "";
      const groqReady = !!(groqKey || groqBackupKey);
      const openrouterKey = Deno.env.get("OPENROUTER_API_KEY") || "";
      const openrouterReady = !!openrouterKey;
      const cohereKey = Deno.env.get("COHERE_API_KEY") || "";
      const cohereReady = !!cohereKey;

      // Model IDs are editable by administrators in the database. Secrets remain environment-only.
      let savedModels = [];
      try {
        const modelRows = await db.from("app_ai_provider_models").select("provider,model_id,enabled");
        if (modelRows.error) console.error("AI provider model settings lookup failed", modelRows.error.message);
        else savedModels = modelRows.data || [];
      } catch (e) { console.error("AI provider model settings lookup failed", String(e)); }
      const savedModelMap = new Map(savedModels.map(row => [row.provider, row]));
      const modelEnabled = provider => savedModelMap.get(provider)?.enabled !== false;
      const modelFor = (provider, secretName, fallback) =>
        String(savedModelMap.get(provider)?.model_id || Deno.env.get(secretName) || fallback).trim();
      const cloudflareModel = modelFor("cloudflare", "CLOUDFLARE_AI_MODEL", "@cf/meta/llama-3.1-8b-instruct-fast");
      const groqModel = modelFor("groq", "GROQ_MODEL", "openai/gpt-oss-120b");
      const openrouterModel = modelFor("openrouter", "OPENROUTER_MODEL", "openai/gpt-oss-120b");
      const cohereModel = modelFor("cohere", "COHERE_MODEL", "command-r7b-12-2024");
      if (!(cloudflareReady && modelEnabled("cloudflare")) && !(groqReady && modelEnabled("groq")) && !(openrouterReady && modelEnabled("openrouter")) && !(cohereReady && modelEnabled("cohere"))) return err("ai_not_configured", 503, origin);

      const message = typeof b.message === "string" ? stripBidiControls(b.message).trim() : "";
      const allowedModes = new Set(["study", "explain", "summarize", "quiz", "plan", "review", "analyze", "classify"]);
      const mode = allowedModes.has(String(b.mode || "")) ? String(b.mode) : "study";
      if (!message || message.length > 8000) return err("bad_ai_message", 400, origin);

      // A request whose caller has already gone away does not block a retry, and no entry outlives the deadline by much.
      const flightKey = uid + ":" + await hash(JSON.stringify(b));
      const running = aiInFlight.get(flightKey);
      if (running && !running.signal?.aborted && Date.now() - running.started < AI_REQUEST_DEADLINE_MS + 15000) return err("ai_duplicate_request", 409, origin);
      const flight = { signal: req.signal, started: Date.now() };
      aiInFlight.set(flightKey, flight);
      ctx.cleanups.push(() => { if (aiInFlight.get(flightKey) === flight) aiInFlight.delete(flightKey); });

      // Extract text before provider selection. Only text-layer PDFs are supported; scanned PDFs
      // are rejected explicitly because no OCR provider is enabled in this deployment.
      let documentData = null;
      if (b.document !== undefined && b.document !== null) {
        if (!b.document || b.document.mimeType !== "application/pdf" || typeof b.document.data !== "string"
          || !/^[A-Za-z0-9+/]+={0,2}$/.test(b.document.data) || b.document.data.length > 4200000) {
          return err("bad_ai_document", 400, origin);
        }
        documentData = {
          name: String(b.document.name || "study-document.pdf").replace(/[\\/\u0000-\u001f]/g, "_").slice(0, 120),
          mimeType: "application/pdf",
          data: b.document.data,
          text: "",
          pageCount: 0,
          textTruncated: false,
          extractionError: ""
        };
        try {
          const extracted = await extractPdfDocument(documentData.data);
          documentData.text = extracted.text;
          documentData.pages = extracted.pages;
          documentData.pageCount = extracted.pageCount;
          documentData.textTruncated = extracted.truncated;
          documentData.unreadable = extracted.unreadable;
          documentData.outline = extracted.outline;
          // a metadata title like "Microsoft Word - x.docx" says less than the file name
          documentData.title = extracted.title && !/^(?:untitled|microsoft |document\d*$)/i.test(extracted.title) ? extracted.title : documentData.name;
        } catch (e) {
          documentData.extractionError = String(e?.message || e).slice(0, 100);
          console.warn("PDF text extraction unavailable", documentData.extractionError);
          if (documentData.extractionError !== "pdf_no_text_layer") {
            return err(documentData.extractionError === "pdf_page_limit" ? "pdf_page_limit" : "pdf_text_unavailable", 422, origin);
          }
          return err("pdf_ocr_unavailable", 422, origin);
        }
      }

      // Tutor intelligence lives in tutor.ts: profile, task classification, smart history budget, prompt builder.
      const profile = sanitizeProfile(b.profile);
      const prepared = prepareHistory(b.history, { maxChars: 9000 });
      const history = prepared.messages;
      let context = typeof b.context === "string" ? stripBidiControls(b.context).trim().slice(0, 2200) : "";
      let learningContextUnavailable = false;
      // Only load durable learning signals after explicit consent. No chat text or raw answer data is queried.
      try {
        const learningConsentRow = await learningConsent();
        if (learningConsentRow.enabled) {
          const [learningConcepts, learningDue, learningEdges, learningEvidence] = await Promise.all([
            db.from("student_learning_concepts").select("id,subject,lesson,concept_name,mastery_score,confidence,evidence_count,revision_priority")
              .eq("user_id", uid).order("revision_priority", { ascending: false }).limit(100),
            db.from("student_revision_schedule").select("concept_id,due_at").eq("user_id", uid).lte("due_at", new Date().toISOString()).limit(50),
            db.from("student_learning_edges").select("source_concept_id,target_concept_id,relation_type").eq("user_id", uid).limit(100),
            db.from("student_learning_evidence").select("concept_id,outcome,created_at").eq("user_id", uid).order("created_at", { ascending: false }).limit(160)
          ]);
          if (learningConcepts.error || learningDue.error || learningEdges.error || learningEvidence.error) throw new Error("learning_context_unavailable");
          // Keep other subjects' records out of this question's context; untagged records stay.
          const askedSubject = detectSubject(message);
          const concepts = (learningConcepts.data || []).filter(row => { const s = askedSubject ? detectSubject(String(row.subject || "")) : ""; return !s || s === askedSubject; });
          const dueIds = new Set((learningDue.data || []).map(row => row.concept_id));
          const learningNotes = concepts.slice(0, 10).map(row => {
            const mastery = Math.round(Number(row.mastery_score || 0) * 100);
            const confidence = Math.round(Number(row.confidence || 0) * 100);
            const due = dueIds.has(row.id) ? "، مراجعة مستحقة" : "";
            return `${row.subject} / ${row.lesson} / ${row.concept_name}: إتقان تقريبي ${mastery}%، ثقة الدليل ${confidence}%، أدلة ${Number(row.evidence_count || 0)}${due}`;
          });
          const adaptiveLevel = profile?.stage === "beginner" ? "beginner" : profile?.stage === "advanced" ? "advanced" : profile?.stage === "university" ? "university" : (profile?.stage === "prep" || profile?.stage === "secondary" || profile?.stage === "school") ? "school" : "unspecified";
          const adaptiveGuidance = buildAdaptiveTeachingGuidance({
            message, concepts, dueConceptIds: [...dueIds],
            edges: learningEdges.data || [], evidence: learningEvidence.data || [],
            academicLevel: adaptiveLevel
          });
          if (learningNotes.length || adaptiveGuidance) {
            context = [context, "مؤشرات التعلم المحفوظة بموافقة الطالب (ليست تشخيصاً ثابتاً):", ...learningNotes,
              "كيّف الشرح تدريجياً مع هذه المؤشرات، ولا تفترض أن الطالب لا يفهم. لا تعرض درجات الإتقان أو التقييم الداخلي كحقائق قطعية.", adaptiveGuidance]
              .filter(Boolean).join("\n").slice(0, 4200);
          }
        }
      } catch (e) { learningContextUnavailable = true; console.warn("consented learning context unavailable; continuing without it"); }
      // Prompt-refinement layer: detect intent and subject, then wrap the student's words with a precise internal brief.
      const priorQuizSession = b.quizSession === true && !documentData;
      const previousUserMessages = history.filter(item => item.sourceRole === "user").slice(-3).map(item => item.text);
      const previousSubject = [...previousUserMessages].reverse().map(detectSubject).find(Boolean) || "";
      // What the student wants from this turn, read from their own messages only (never from assistant turns).
      const studentTurns = (Array.isArray(b.history) ? b.history.slice(-30) : [])
        .filter(item => item?.role === "user" && typeof item.text === "string").map(item => stripBidiControls(item.text).slice(0, 1200));
      const turnIntent = refineRequest({ message, mode, hasDocument: !!documentData, hasHistory: history.length > 0, activeQuiz: priorQuizSession, previousSubject }).intent;
      const turn = tutorTurn({ message, intent: turnIntent, previous: studentTurns, profile, activeQuiz: priorQuizSession });
      const refined = refineRequest({ message, mode, hasDocument: !!documentData, hasHistory: history.length > 0, activeQuiz: priorQuizSession, previousSubject, hintOnly: turn.hintOnly });
      // A judged attempt or a hint request is not a general question, whatever its wording looked like.
      if (turn.action === "review" && turn.assessment && !priorQuizSession) refined.intent = "review";
      const endingQuiz = priorQuizSession && /(?:خلصت|انتهيت|انتهى الاختبار|انهاء الاختبار|إنهاء الاختبار|الغاء الاختبار|إلغاء الاختبار|وقف الاختبار|سيب الاختبار|خلينا نرجع للمذاكرة|خلاص كفاية|انهِ الاختبار|stop (?:the )?quiz|end (?:the )?quiz)/i.test(message);
      const quizSessionActive = !documentData && !endingQuiz && (refined.intent === "quiz" || (priorQuizSession && refined.intent !== "greeting"));
      const effectiveMode = mode === "study" ? intentMode(refined.intent) : mode;
      const taskKey = classifyTask({ message, mode: effectiveMode, hasDocument: !!documentData, requestedTask: String(b.task || "").trim() || intentTask(refined.intent) });
      const plan = generationPlan(taskKey);
      // Request understanding runs before any provider is chosen (analyze.ts).
      const analysis = analyzeRequest({ message, mode, hasDocument: !!documentData, hasHistory: history.length > 0, activeQuiz: priorQuizSession, context, profile, previousUserMessages });
      if (analysis.ambiguity.blocking && !documentData && !quizSessionActive) {
        // Nothing to refer to ("solve it" with no problem): one short question costs no model call and no daily allowance.
        return j({ answer: analysis.ambiguity.clarification, followups: [], truncated: false, task: taskKey, intent: refined.intent, educationalIntent: analysis.educationalIntent, quizSessionActive, verification: { checked: 0, issues: 0, corrected: false, status: "skipped", engine: "none", verified: 0, refuted: 0, unverified: 0, skipped: 0, rounds: 0, reviewed: false, reviewVerdict: null, errorCategories: [], details: [] }, quota: null, provider: "", model: "", usage: null, document: null, clarification: true }, 200, origin);
      }
      // Mathematical or Arabic grammatical claims the student states as fact are checked before the tutor builds on them.
      let premiseIssues = [];
      let premiseCheckUnavailable = false;
      if (!analysis.isChemistryEquation && (analysis.isMath || isMathLike(message) || analysis.isArabicGrammar)) {
        try { premiseIssues = await checkPremises(message); }
        catch (e) { premiseCheckUnavailable = true; console.warn("premise check unavailable; answer marked for review", String(e)); }
      }
      // For a simple unambiguous computation the engine solves first; the model builds the worked solution around that result.
      const mathReference = analysis.taskClass === "math" && !turn.hintOnly ? referenceGuidance(computeReference(analysis.mathTask)) : "";
      const wholeDocument = refined.intent === "summarize" || refined.intent === "analyze" || effectiveMode === "summarize" || effectiveMode === "analyze";
      const docPlan = documentData?.text ? planDocument(documentData.pages || parsePages(documentData.text), { totalPages: documentData.pageCount, question: message, wholeDocument, extractionTruncated: documentData.textTruncated, outline: documentData.outline, unreadablePages: documentData.unreadable, previousQuestions: previousUserMessages, followUp: history.length > 0 && isFollowUp(message), subjectOf: detectSubject }) : null;
      const requestGuidance = [refined.guidance, ambiguityGuidance(analysis.ambiguity), profile?.stage || profile?.grade || turn.level ? "" : levelLayer(analysis.academicLevel), premiseGuidance(turn.hintOnly ? premiseIssues.map(i => ({ ...i, expected: "" })) : premiseIssues), premiseCheckUnavailable ? "لم يكتمل فحص افتراضات السؤال؛ لا تفترض صحة مقدماته، واذكر أن هذه النقطة تحتاج مراجعة مستقلة." : "", mathReference, docPlan ? coverageGuidance(docPlan.coverage, docPlan.strategy) : "", docPlan ? matchGuidance(docPlan.match) : "", tutoringGuidance(turn, { message, subject: String(analysis.subject || detectSubject(turn.question)), hasDocument: !!documentData })].filter(Boolean).join("\n\n");
      const systemText = buildSystemPrompt({ mode: effectiveMode, task: taskKey, hasDocument: !!documentData, profile, context, digest: prepared.digest, requestGuidance, lengthOverride: turn.hintOnly ? HINT_LENGTH : "", smallTalk: taskKey === "greeting" && analysis.taskClass === "greeting" && !documentData });
      let userTurnText = refined.text; // for PDFs this is completed after the quota step, once the document plan is known
      let baseUserTurnText = userTurnText;
      const cfMessages = () => [
        { role: "system", content: systemText },
        ...history.map(item => ({ role: "user", content: item.text })),
        { role: "user", content: userTurnText }
      ];
      let truncated = false;
      let answer = "";
      let usedProvider = "";
      let usedModel = "";
      let usage = null;

      const callCloudflare = async (ctx) => {
        if (!cloudflareReady) throw new Error("cloudflare_not_configured");
        const safeModel = /^@cf\/[A-Za-z0-9._/-]+$/.test(cloudflareModel) ? cloudflareModel : "@cf/meta/llama-3.1-8b-instruct-fast";
        const response = await fetch("https://api.cloudflare.com/client/v4/accounts/" + encodeURIComponent(cloudflareAccount) + "/ai/run/" + safeModel, {
          method: "POST",
          headers: { "authorization": "Bearer " + cloudflareToken, "content-type": "application/json" },
          body: JSON.stringify({ messages: ctx?.messages || cfMessages(), max_tokens: Math.min((ctx?.maxTokens ?? plan.other), 1800), temperature: (ctx?.temperature ?? plan.temperature) }),
          signal: aiRequestSignal(ctx?.signal || req.signal, ctx?.timeoutMs ?? 20000)
        });
        const payload = await providerJson(response, "cloudflare");
        if (response.ok && payload?.success === false) throw new Error("cloudflare_invalid_content_unsuccessful");
        if (!response.ok) {
          console.error("Cloudflare AI returned", response.status, payload?.errors?.[0]?.code || "provider_error");
          throw providerHttpError("cloudflare", response.status, response.headers);
        }
        const text = payload?.result?.response || payload?.result?.choices?.[0]?.message?.content || "";
        if (typeof text !== "string" || !text.trim()) throw new Error("cloudflare_empty_response");
        const cut = payload?.result?.choices?.[0]?.finish_reason === "length";
        return { text: text.trim(), truncated: cut, model: payload?.result?.model || safeModel, usage: payload?.result?.usage || null };
      };

      const callGroqWithKey = async (key, ctx) => {
        const messages = ctx?.messages || cfMessages();
        const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
          method: "POST",
          headers: { "authorization": "Bearer " + key, "content-type": "application/json" },
          body: JSON.stringify({ model: groqModel, messages, max_completion_tokens: (ctx?.maxTokens ?? plan.other), temperature: (ctx?.temperature ?? plan.temperature) }),
          signal: aiRequestSignal(ctx?.signal || req.signal, ctx?.timeoutMs ?? 25000)
        });
        const payload = await providerJson(response, "groq");
        if (!response.ok) {
          // Never copy upstream error fields into logs: provider content is untrusted and may echo credentials.
          console.error("Groq API returned", response.status);
          throw providerHttpError("groq", response.status, response.headers);
        }
        const text = String(payload?.choices?.[0]?.message?.content || "").trim();
        if (!text) throw new Error("groq_empty_response");
        const cut = payload?.choices?.[0]?.finish_reason === "length";
        const u = payload?.usage || {};
        return { text, truncated: cut, model: payload?.model || groqModel, usage: {
          prompt_tokens: u.prompt_tokens || 0,
          completion_tokens: u.completion_tokens || 0,
          total_tokens: u.total_tokens || 0
        } };
      };
      const callGroq = async (ctx) => {
        if (!groqReady) throw new Error("groq_not_configured");
        // Use the primary key normally. The secondary is a credential-availability backup only:
        // use it when the primary is absent or rejected (401/403), never to route around 402/429 quotas.
        if (!groqKey) return callGroqWithKey(groqBackupKey, ctx);
        try {
          return await callGroqWithKey(groqKey, ctx);
        } catch (e) {
          const authRejected = /groq_http_(401|403)$/.test(String(e?.message || e));
          if (!authRejected || !groqBackupKey || groqBackupKey === groqKey) throw e;
          console.warn("Groq primary credential rejected; trying configured backup credential");
          return callGroqWithKey(groqBackupKey, ctx);
        }
      };

      const callOpenRouter = async (ctx) => {
        if (!openrouterReady) throw new Error("openrouter_not_configured");
        const messages = ctx?.messages || cfMessages();
        const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
          method: "POST",
          headers: { authorization: "Bearer " + openrouterKey, "content-type": "application/json", "HTTP-Referer": SITE, "X-OpenRouter-Title": "Mozaker" },
          body: JSON.stringify({ model: openrouterModel, messages, max_tokens: (ctx?.maxTokens ?? plan.other), temperature: (ctx?.temperature ?? plan.temperature), reasoning: { effort: plan.thinking === "HIGH" ? "medium" : "low" } }),
          signal: aiRequestSignal(ctx?.signal || req.signal, ctx?.timeoutMs ?? 30000)
        });
        const payload = await providerJson(response, "openrouter");
        if (!response.ok) {
          const providerCode = String(payload?.error?.code || payload?.error?.type || "provider_error").slice(0, 80);
          console.error("OpenRouter API returned", response.status, providerCode);
          throw providerHttpError("openrouter", response.status, response.headers);
        }
        // OpenRouter can report an upstream failure inside a 200 response.
        if (payload?.error) {
          const code = Number(payload.error.code);
          throw code >= 400 && code <= 599 ? providerHttpError("openrouter", code, response.headers) : new Error("openrouter_invalid_content_error_body");
        }
        const messageContent = payload?.choices?.[0]?.message?.content;
        const text = (typeof messageContent === "string" ? messageContent : Array.isArray(messageContent) ? messageContent.map(part => typeof part === "string" ? part : part?.text || "").join("\n") : "").trim();
        if (!text) throw new Error("openrouter_empty_response");
        const cut = payload?.choices?.[0]?.finish_reason === "length";
        const u = payload?.usage || {};
        return { text, truncated: cut, model: payload?.model || openrouterModel, usage: { prompt_tokens: u.prompt_tokens || 0, completion_tokens: u.completion_tokens || 0, total_tokens: u.total_tokens || 0 } };
      };

      const callCohere = async (ctx) => {
        if (!cohereReady) throw new Error("cohere_not_configured");
        const messages = ctx?.messages || cfMessages();
        const response = await fetch("https://api.cohere.com/v2/chat", {
          method: "POST",
          headers: { authorization: "Bearer " + cohereKey, "content-type": "application/json" },
          body: JSON.stringify({ model: cohereModel, messages, max_tokens: (ctx?.maxTokens ?? plan.other), temperature: (ctx?.temperature ?? plan.temperature) }),
          signal: aiRequestSignal(ctx?.signal || req.signal, ctx?.timeoutMs ?? 25000)
        });
        const payload = await providerJson(response, "cohere");
        if (!response.ok) {
          // The upstream message can quote the request, so only the status is logged.
          console.error("Cohere API returned", response.status);
          throw providerHttpError("cohere", response.status, response.headers);
        }
        const content = payload?.message?.content;
        const text = (Array.isArray(content) ? content.filter(part => part?.type === "text").map(part => part.text || "").join("\n") : "").trim();
        if (!text) throw new Error("cohere_empty_response");
        const meta = payload?.usage || {};
        return { text, truncated: payload?.finish_reason === "MAX_TOKENS", model: payload?.model || cohereModel, usage: {
          prompt_tokens: meta?.tokens?.input_tokens || 0,
          completion_tokens: meta?.tokens?.output_tokens || 0,
          total_tokens: (meta?.tokens?.input_tokens || 0) + (meta?.tokens?.output_tokens || 0)
        } };
      };

      // Task routing is read from the database on every request so admins can change providers without a frontend release.
      const defaultRoutes = {
        greeting: ["cloudflare","groq"], explain: ["groq","openrouter"], summarize: ["openrouter","cohere"],
        quiz: ["groq","openrouter"], complex_problem: ["groq","openrouter"], answer_review: ["groq","cohere"],
        classify: ["cloudflare","groq"], long_text: ["openrouter","cohere"]
      };
      let selectedRoute = defaultRoutes[taskKey] || defaultRoutes.classify;
      // PDF routing is finalized after the admin route lookup below.
      const routeRow = await db.from("app_ai_task_routes").select("primary_provider,fallback_provider,enabled").eq("task_key", taskKey).maybeSingle();
      if (routeRow.error) console.error("AI task route lookup failed; using safe defaults", routeRow.error.message);
      else if (routeRow.data) {
        if (routeRow.data.enabled === false) return err("ai_task_disabled", 503, origin);
        selectedRoute = [routeRow.data.primary_provider, routeRow.data.fallback_provider];
      }
      // Never silently pass an image-only PDF as an empty prompt. OCR is not enabled.
      if (documentData && !documentData.text) return err("pdf_ocr_unavailable", 422, origin);

      // Daily allowance per student (Cairo calendar day, limit stored in app_ai_settings). Administrators are exempt.
      // PDFs cost 3 messages. If the counter itself fails, deny the request to preserve the quota boundary.
      // Exam answers: a sealed key (issued with the exam) lets the server grade deterministically with the independent engine.
      const examTokenIn = typeof b.examToken === "string" ? b.examToken.slice(0, 24000) : "";
      const examKey = examTokenIn && !documentData ? await openExamKey(examTokenIn, EXAM_SECRET, uid) : null;
      const examAnswers = examKey && looksLikeAnswers(message, examKey.questions.length) ? parseStudentAnswers(message, examKey.questions.length) : null;
      const gradingNeedsModel = !!examAnswers && examKey.questions.some((q, i) => q.type === "short" && examAnswers[i + 1]);
      if (examAnswers && !gradingNeedsModel) {
        // Claim the one-use receipt before grading; a duplicate or unavailable receipt store never grades twice.
        try {
          if (!await claimExamTokenReceipt(examTokenIn, examKey)) return err("exam_token_replayed", 409, origin);
        } catch (e) {
          console.error("AI exam receipt claim failed", String(e));
          return err("exam_token_receipt_unavailable", 503, origin);
        }
        // Free: nothing but code and the math engine is involved, so no daily allowance is spent.
        const result = await gradeExam(examKey, examAnswers);
        const learningProgress = await recordExamLearningProgress(result, examTokenIn);
        const examVerification = { checked: result.items.length - result.needsReview, issues: result.items.filter(x => x.status === "wrong").length, corrected: false, status: result.needsReview ? "partial" : "verified", engine: "local_sealed_exam_key", verified: result.items.filter(x => x.status === "correct").length, refuted: result.items.filter(x => x.status === "wrong").length, unverified: result.items.filter(x => ["partial", "blank", "needs_review"].includes(x.status)).length, skipped: 0, rounds: 0, reviewed: false, reviewVerdict: null, details: [] };
        const examClaims = result.items.map(item => ({
          id: `claim-${String(item.n).padStart(3, "0")}`,
          text: `سؤال ${item.n}: نتيجة التصحيح ${item.status} (${item.earned}/${item.points})`,
          category: "computed", status: item.status === "correct" ? "verified" : item.status === "wrong" ? "refuted" : "unverified",
          evidence: { type: "local_verifier", method: "sealed_exam_key_grader", note: "تصحيح محلي لمفتاح امتحان مختوم؛ صحة المفتاح الأصلي تعتمد على مرحلة إنشائه." },
        }));
        const auditTrail = buildAuditTrail({
          auditId: random(), promptVersion: TUTOR_PROMPT_VERSION, promptVersionHash: await hash(TUTOR_PROMPT_REGISTRY_TEXT),
          provider: "", model: "local-exam-grader", providerAttempts: [], route: [], fallbacks: 0,
          stages: [{ stage: "verify", ok: result.needsReview === 0, detail: "local_sealed_exam_key_grader" }, { stage: "finalize", ok: result.needsReview === 0, detail: examVerification.status }],
          verification: examVerification, claims: examClaims, highRisk: true,
          limitations: ["التصحيح محلي باستخدام مفتاح امتحان مختوم؛ ذلك لا يثبت صحة مفتاح السؤال إن كانت مرحلة إنشاء الامتحان نفسها غير صحيحة.", "الإجابات القصيرة أو الصيغ غير المدعومة قد تتطلب مراجعة بشرية."],
        });
        try {
          await persistAuditEvent({ uid, taskKey, taskClass: "grading", provider: "", model: "local-exam-grader", auditTrail, claims: examClaims, verification: examVerification });
        } catch (e) {
          console.error("AI exam audit persistence failed", String(e));
          return err("ai_audit_unavailable", 503, origin);
        }
        return j({ answer: renderResult(result), audit_summary: studentAuditSummary(examClaims, true), audit_trail: auditTrail, followups: [], truncated: false, task: taskKey, intent: "review", quizSessionActive: false, verification: examVerification, taskClass: "grading", examResult: { earned: result.earned, total: result.total, percent: result.percent, needsReview: result.needsReview, weakTopics: result.weakTopics }, learningProgress, examToken: "", quota: null, provider: "", model: "local-exam-grader", usage: null, document: null }, 200, origin);
      }
      const quotaAdmin = await db.from("app_admins").select("user_id").eq("user_id", uid).maybeSingle();
      const isQuotaAdmin = !quotaAdmin.error && !!quotaAdmin.data;
      const quotaCost = documentData ? 3 : 1;
      let quota = null;
      try {
        const take = await db.rpc("mz_ai_daily_take", { p_user: uid, p_cost: quotaCost, p_unlimited: isQuotaAdmin });
        if (take.error) throw new Error(take.error.message);
        quota = Array.isArray(take.data) ? take.data[0] : take.data;
      } catch (e) {
        console.error("AI daily limit check failed; denying request", String(e));
        return err("ai_quota_unavailable", 503, origin);
      }
      if (!quota || typeof quota.allowed !== "boolean") return err("ai_quota_unavailable", 503, origin);
      if (quota && quota.allowed === false) {
        return j({ error: "ai_daily_limit", limit: quota.day_limit, used: quota.used_today, remaining: 0, cost: quotaCost }, 429, origin);
      }
      const quotaCharged = !!quota && quota.allowed === true && !isQuotaAdmin;
      const refundQuota = async () => {
        if (!quotaCharged) return;
        try { await db.rpc("mz_ai_daily_refund", { p_user: uid, p_cost: quotaCost }); } catch (e) { console.error("AI quota refund failed", String(e)); }
      };
      const quotaInfo = quota ? { used: quota.used_today, limit: quota.day_limit, remaining: isQuotaAdmin ? null : quota.remaining, unlimited: isQuotaAdmin } : null;
      const providerCalls = {
        cloudflare: { ready: cloudflareReady && modelEnabled("cloudflare"), call: callCloudflare },
        groq: { ready: groqReady && modelEnabled("groq"), call: callGroq },
        openrouter: { ready: openrouterReady && modelEnabled("openrouter"), call: callOpenRouter },
        cohere: { ready: cohereReady && modelEnabled("cohere"), call: callCohere }
      };
      const availableProviders = Object.keys(providerCalls).filter(name => providerCalls[name].ready);
      const chain = buildChain(analysis.taskClass, availableProviders, selectedRoute);
      const runStarted = Date.now();
      const allAttempts = [];
      let totalFallbacks = 0;
      let lastProvider = "";
      let lastModel = "";
      ctx.trace = () => ({ task: taskKey, taskClass: analysis.taskClass, route: chain, fallbacks: totalFallbacks, attempts: allAttempts.map(a => ({ p: a.provider, ok: a.ok, ms: a.ms, ...(a.kind ? { kind: a.kind } : {}), ...(a.status ? { status: a.status } : {}), ...(a.skipped ? { skipped: a.skipped } : {}) })) });
      // One model call through the resilient chain: per-attempt timeout, bounded retries, circuit breaker, content validation, fallback.
      const callModel = async (order, options = {}) => {
        const r = await runChain({
          chain: order,
          signal: req.signal,
          // Private reasoning is removed before validation, verification or display ever see the text.
          call: async (provider, ctx) => {
            const x = await providerCalls[provider].call({ ...ctx, signal: req.signal, messages: options.messages, maxTokens: options.maxTokens, temperature: options.temperature });
            return { ...x, text: stripReasoning(x.text) };
          },
          textOf: x => x.text,
          validate: options.validate || (text => validateAnswer(text, { task: taskKey, question: message })),
          health: sharedHealth,
          maxAttemptsPerProvider: options.maxAttempts,
          // "reserveMs" keeps time back for the step that has to follow this one.
          budgetMs: Math.min(options.budgetMs ?? 70000, ctx.started + AI_REQUEST_DEADLINE_MS - Date.now() - (options.reserveMs ?? 0)),
          log: (event, data) => console.error("AI provider route failed", taskKey, JSON.stringify({ requestId: ctx.requestId, ...data }))
        });
        const attempts = r.attempts.map(a => ({ ...a, ...(r.ok && a.provider === r.provider ? { model: r.result?.model || null } : {}) }));
        allAttempts.push(...attempts);
        totalFallbacks += r.fallbacks;
        if (!r.ok) throw new Error("chain_failed:" + (r.lastFailure?.kind || "unknown"));
        return { ...r.result, provider: r.provider };
      };
      let docProcessed = docPlan ? docPlan.coverage.pagesProcessed : [];
      let docCoverage = docPlan ? docPlan.coverage : null;
      if (docPlan) {
        let docBlock = "";
        if (docPlan.strategy === "map_reduce") {
          // Long summary: summarise page-aligned parts in parallel (each keeps its page numbers), then write the answer from those notes.
          const mapOrder = buildChain("summarize", availableProviders, selectedRoute);
          const mapped = await summarizeChunks(docPlan.chunks, async (system, user) => (await callModel(mapOrder, {
            maxAttempts: 1, budgetMs: 40000, reserveMs: 35000, validate: t => t.trim() ? null : "empty",
            messages: [{ role: "system", content: system }, { role: "user", content: user }], maxTokens: 900, temperature: 0.2
          })).text, 3);
          if (!mapped.processedPages.length) { await refundQuota(); return err("pdf_ai_unavailable", 502, origin); }
          docProcessed = mapped.processedPages.slice().sort((x, y) => x - y);
          const processedSet = new Set(docProcessed);
          docCoverage = { ...docPlan.coverage, pagesProcessed: docProcessed, pagesNotReached: (documentData.pages || []).map(pg => pg.page).filter(n => !processedSet.has(n)) };
          if (mapped.failedPages.length) docCoverage.reasons = [...docCoverage.reasons.filter(r => !r.startsWith("صفحات لم تُعالج")), "صفحات لم تُعالج في هذا الطلب: " + mapped.failedPages.join("، ")];
          docCoverage.complete = !docCoverage.reasons.length;
          docBlock = "ملاحظات مستخرجة من أجزاء الملف (كل جزء لُخّص على حدة مع أرقام صفحاته):\n" + fenceDocument(mapped.notes);
        } else {
          docBlock = "محتوى ملف PDF المستخرج (مع فواصل الصفحات) — عنوان الملف: «" + cleanTitle(documentData.title) + "»:\n" + fenceDocument(docPlan.selectedText);
        }
        baseUserTurnText = refined.text + "\n\n" + docBlock;
        userTurnText = baseUserTurnText;
      }
      const generate = async note => {
        userTurnText = note ? baseUserTurnText + "\n\n" + note : baseUserTurnText;
        try {
          // A repair goes back to the provider that wrote the answer first; the first call follows the routed chain.
          const order = note && lastProvider ? [lastProvider, ...chain.filter(name => name !== lastProvider)] : chain;
          const r = await callModel(order);
          lastProvider = r.provider;
          lastModel = r.model || lastModel;
          return r;
        } finally { userTurnText = baseUserTurnText; }
      };
      // Independent review: require BOTH a different provider and a different model identifier.
      // A provider switch that serves the same model is not an independent second opinion.
      const configuredModels = { cloudflare: cloudflareModel, groq: groqModel, openrouter: openrouterModel, cohere: cohereModel };
      const independentOf = (writer, writerModel) => {
        // Judge the writer by the model that actually answered; the configured id is only the fallback.
        const taken = modelKey(writerModel || configuredModels[writer]);
        return chain.filter(name => name !== writer && modelKey(configuredModels[name]) !== taken);
      };
      const domainTag = analysis.isArabicGrammar ? "arabic" : analysis.isScience ? "science" : analysis.isMath ? "math" : analysis.verificationLevel === "engine_and_review" ? "reasoning" : undefined;
      const review = async (text, avoid, avoidModel) => {
        const order = independentOf(avoid, avoidModel);
        const reviewerPrompt = domainTag ? reviewerSystemFor(domainTag) : REVIEWER_SYSTEM;
        for (const candidate of order) {
          let r;
          try {
            r = await callModel([candidate], {
              maxAttempts: 1, budgetMs: 25000, validate: t => t.trim() ? null : "empty",
              messages: [{ role: "system", content: reviewerPrompt }, { role: "user", content: reviewPromptFor(message, text) }],
              maxTokens: 900, temperature: 0
            });
          } catch (e) {
            console.warn("AI reviewer candidate failed", candidate, String(e?.message || e));
            continue;
          }
          const sameModel = !r.model || !avoidModel || modelKey(r.model) === modelKey(avoidModel);
          if (r.provider === avoid || sameModel) {
            console.warn("AI reviewer rejected as non-independent", { writerProvider: avoid, writerModel: avoidModel, reviewerProvider: r.provider, reviewerModel: r.model || null });
            continue;
          }
          const parsed = parseReview(r.text);
          if (parsed) return { ...parsed, provider: r.provider, model: r.model };
        }
        return null;
      };
      let pipelineResult = null;
      let pipelineFailure = "";
      const recordMetrics = async extra => {
        try {
          if (!db) return;
          const v = pipelineResult?.verification;
          const ins = await db.from("app_ai_metrics").insert({
            task_key: taskKey, task_class: analysis.taskClass, difficulty: analysis.difficulty, has_document: !!documentData,
            provider: extra.provider || "", model: extra.model || "", ok: !!extra.ok, error_kind: extra.errorKind || "",
            latency_ms: Date.now() - runStarted, attempts: allAttempts.filter(a => !a.skipped).length, fallbacks: totalFallbacks,
            generations: pipelineResult?.generations || 0, engine: v?.engine || "none", verification_status: v?.status || "skipped",
            claims_verified: v?.verified || 0, claims_refuted: v?.refuted || 0, claims_unverified: v?.unverified || 0,
            repair_rounds: v?.rounds || 0, corrected: !!v?.corrected, reviewed: !!v?.reviewed, review_verdict: v?.reviewVerdict || "",
            premise_flagged: premiseIssues.length > 0,
            prompt_tokens: Number(extra.promptTokens) || 0, completion_tokens: Number(extra.completionTokens) || 0
          });
          if (ins.error) console.error("AI metrics insert failed", ins.error.message);
        } catch (e) { console.error("AI metrics insert failed", String(e)); }
      };

      const wantsExam = !documentData && !examAnswers && refined.intent === "quiz" && isFullExamRequest(message);
      if (examAnswers || wantsExam) {
        const jsonOnly = text => text.trim() ? null : "empty";
        if (examAnswers) {
          // Consume the same one-use receipt after quota admission but before any model-assisted grading.
          try {
            if (!await claimExamTokenReceipt(examTokenIn, examKey)) { await refundQuota(); return err("exam_token_replayed", 409, origin); }
          } catch (e) {
            console.error("AI exam receipt claim failed", String(e));
            await refundQuota();
            return err("exam_token_receipt_unavailable", 503, origin);
          }
          // Only the short-answer questions need a model; everything else is graded by code and the engine.
          let modelCalls = 0;
          const shortGrader = async (q, student) => {
            modelCalls++;
            const r = await callModel(chain, { maxAttempts: 1, budgetMs: 20000, validate: jsonOnly, maxTokens: 400, temperature: 0, messages: [
              { role: "system", content: "أنت مصحح متمكن. قيّم إجابة الطالب القصيرة اعتماداً على النقاط المطلوبة فقط. أجب بكائن JSON واحد: {\"fraction\":0|0.25|0.5|0.75|1,\"feedback\":\"جملة واحدة\"}. أعطِ درجة جزئية بحسب النقاط الصحيحة ولا تكافئ الإجابة الغامضة." },
              { role: "user", content: "السؤال: " + q.text + "\nالنقاط المطلوبة:\n- " + (q.rubric || []).join("\n- ") + "\nالإجابة النموذجية: " + q.answer + "\nإجابة الطالب: " + student.slice(0, 600) }] });
            lastProvider = r.provider;
            lastModel = r.model || lastModel;
            const o = extractJsonObject(r.text);
            return o && Number.isFinite(Number(o.fraction)) ? { fraction: Number(o.fraction), feedback: String(o.feedback || "").slice(0, 300) } : null;
          };
          const result = await gradeExam(examKey, examAnswers, shortGrader);
          const learningProgress = await recordExamLearningProgress(result, examTokenIn);
          const examVerification = { checked: result.items.length - result.needsReview, issues: result.items.filter(x => x.status === "wrong").length, corrected: false, status: result.needsReview ? "partial" : "verified", engine: "local_and_model_estimate", verified: result.items.filter(x => x.status === "correct" && !x.estimate).length, refuted: result.items.filter(x => x.status === "wrong").length, unverified: result.items.filter(x => x.status === "partial" || x.status === "needs_review" || x.estimate).length, skipped: 0, rounds: 0, reviewed: modelCalls > 0, reviewVerdict: modelCalls > 0 ? "estimate" : null, details: [] };
          const examClaims = result.items.map(item => {
            const estimated = !!item.estimate || item.status === "needs_review" || item.status === "partial";
            const status = item.status === "correct" && !estimated ? "verified" : item.status === "wrong" ? "refuted" : "unverified";
            return { id: `claim-${String(item.n).padStart(3, "0")}`, text: `سؤال ${item.n}: نتيجة التصحيح ${item.status} (${item.earned}/${item.points})`, category: estimated ? "uncertain" : "computed", status,
              evidence: estimated ? { type: "none", note: "model_estimated_short_answer_not_independently_proven" } : { type: "local_verifier", method: "sealed_exam_key_grader" } };
          });
          const auditTrail = buildAuditTrail({ auditId: random(), promptVersion: TUTOR_PROMPT_VERSION, promptVersionHash: await hash(TUTOR_PROMPT_REGISTRY_TEXT),
            provider: lastProvider, model: lastModel || "local-exam-grader", providerAttempts: allAttempts.map(a => ({ provider: a.provider, model: a.model || null, attempt: a.attempt, ok: a.ok, ms: a.ms, kind: a.kind || null, status: a.status || null, skipped: a.skipped || null })),
            route: chain, fallbacks: totalFallbacks, stages: [{ stage: "grade", ok: true, detail: "sealed_exam_key_with_model_estimates=" + modelCalls, provider: lastProvider || undefined, model: lastModel || undefined, tool: "local_exam_grader_and_model_estimate" }], verification: examVerification, claims: examClaims, highRisk: true,
            limitations: ["الإجابات القصيرة التي قيّمها النموذج تقديرات وليست تحققاً مستقلاً.", "صحة مفتاح الامتحان تعتمد على التحقق الذي حدث وقت الإنشاء."] });
          try { await persistAuditEvent({ uid, taskKey, taskClass: "grading", provider: lastProvider, model: lastModel || "local-exam-grader", auditTrail, claims: examClaims, verification: examVerification }); }
          catch (e) { console.error("AI model-assisted exam audit persistence failed", String(e)); await refundQuota(); return err("ai_audit_unavailable", 503, origin); }
          await recordMetrics({ ok: true, provider: lastProvider, model: lastModel });
          return j({ answer: renderResult(result), audit_summary: studentAuditSummary(examClaims, true), audit_trail: auditTrail, followups: [], truncated: false, task: taskKey, intent: "review", quizSessionActive: false, verification: examVerification, taskClass: "grading", examResult: { earned: result.earned, total: result.total, percent: result.percent, needsReview: result.needsReview, weakTopics: result.weakTopics }, learningProgress, examToken: "", quota: quotaInfo, provider: lastProvider, model: lastModel, usage: null, document: null }, 200, origin);
        }
        const wanted = parseExamRequest(message);
        let writer = "", writerModel = "", blindProvider = "", blindModel = "";
        const built = await buildVerifiedExam({
          generate: async (system, user) => {
            const r = await callModel(chain, { maxAttempts: 1, budgetMs: 50000, validate: t => parseExamSpec(t) ? null : "bad_exam_json", maxTokens: 3500, temperature: 0.4, messages: [{ role: "system", content: system }, { role: "user", content: user }] });
            writer = r.provider; writerModel = r.model || ""; return r.text;
          },
          // The second solver is always a different provider AND model than the ones that wrote the exam.
          blindSolve: async (system, user) => {
            const others = independentOf(writer, writerModel);
            if (!others.length) return null;
            const r = await callModel(others, { maxAttempts: 1, budgetMs: 30000, validate: jsonOnly, maxTokens: 800, temperature: 0, messages: [{ role: "system", content: system }, { role: "user", content: user }] });
            if (modelKey(r.model) === modelKey(writerModel)) return null;
            blindProvider = r.provider; blindModel = r.model || ""; return r.text;
          }
        }, wanted).catch(() => null);
        if (!built) { await refundQuota(); await recordMetrics({ ok: false, errorKind: "exam_generation_failed" }); return err("exam_generation_failed", 502, origin); }
        const examVerification = { checked: built.stats.engine + built.stats.crossChecked, issues: built.stats.rejected, corrected: false, status: built.stats.unverifiedShort ? "partial" : "verified", engine: "exam_key_engine_and_independent_provider", verified: built.stats.engine + built.stats.crossChecked, refuted: 0, unverified: built.stats.unverifiedShort, skipped: 0, rounds: 0, reviewed: built.stats.crossChecked > 0, reviewVerdict: built.stats.crossChecked ? "cross_checked" : null, details: [] };
        const examClaims = built.spec.questions.map((q, index) => {
          const checkedByEngine = q.keyStatus === "engine", crossChecked = q.keyStatus === "cross_checked";
          return { id: `claim-${String(index + 1).padStart(3, "0")}`, text: `سؤال ${index + 1}: ${q.text} — حالة المفتاح ${q.keyStatus || "unknown"}`,
            category: q.keyStatus === "unverified" ? "uncertain" : "computed", status: checkedByEngine || crossChecked ? "verified" : "unverified",
            evidence: checkedByEngine ? { type: "local_verifier", method: "exam_answer_key_engine" } : crossChecked ? { type: "independent_provider", method: "blind_cross_check_by_different_provider", note: blindProvider } : { type: "none", note: "short_answer_key_is_not_machine_verifiable" } };
        });
        const auditId = random();
        const auditTrail = buildAuditTrail({ auditId, promptVersion: TUTOR_PROMPT_VERSION, promptVersionHash: await hash(TUTOR_PROMPT_REGISTRY_TEXT),
          provider: writer, model: writerModel, providerAttempts: allAttempts.map(a => ({ provider: a.provider, model: a.model || null, attempt: a.attempt, ok: a.ok, ms: a.ms, kind: a.kind || null, status: a.status || null, skipped: a.skipped || null })),
          route: chain, fallbacks: totalFallbacks, stages: [{ stage: "solve", ok: !!writer, ms: Date.now() - runStarted, detail: writer, provider: writer, model: writerModel }, { stage: "verify", ok: built.stats.engine > 0, detail: `engine=${built.stats.engine}; rejected=${built.stats.rejected}`, tool: "exam_answer_key_engine" }, ...(built.stats.crossChecked ? [{ stage: "review", ok: true, detail: `blind_cross_check_by=${blindProvider}`, provider: blindProvider, model: blindModel, tool: "independent_blind_solver" }] : [])],
          verification: examVerification, claims: examClaims, highRisk: true,
          limitations: ["الأسئلة القصيرة لا يمكن التحقق من مفاتيحها آلياً وتُصحّح تقديرياً لاحقاً.", ...(built.stats.crossChecked ? ["الأسئلة غير المحسومة بالمحرك فُحصت بواسطة مزود آخر؛ هذا ليس برهاناً رياضياً مستقلاً."] : []), `استُبعد ${built.stats.rejected} سؤالاً لم يجتز التحقق.`] });
        try { await persistAuditEvent({ uid, taskKey, taskClass: "exam", provider: writer, model: writerModel, auditTrail, claims: examClaims, verification: examVerification }); }
        catch (e) { console.error("AI exam generation audit persistence failed", String(e)); await refundQuota(); return err("ai_audit_unavailable", 503, origin); }
        const token = await sealExamKey({ v: 1, uid, exp: Date.now() + 7 * 86400000, title: built.spec.title, topic: built.spec.topic, questions: built.spec.questions }, EXAM_SECRET);
        await recordMetrics({ ok: true, provider: writer, model: writerModel });
        return j({ answer: renderExam(built.spec, built.stats), audit_summary: studentAuditSummary(examClaims, true), audit_trail: auditTrail, followups: [], truncated: false, task: taskKey, intent: "quiz", quizSessionActive: false, verification: examVerification, taskClass: "exam", examToken: token, exam: { questions: built.spec.questions.length, engineVerified: built.stats.engine, crossChecked: built.stats.crossChecked, unverifiedShort: built.stats.unverifiedShort, rejected: built.stats.rejected }, quota: quotaInfo, provider: writer, model: writerModel, usage: null, document: null }, 200, origin);
      }
      const verifierUrl = Deno.env.get("MATH_VERIFIER_URL") || "", verifierToken = Deno.env.get("MATH_VERIFIER_TOKEN") || "";
      const verifierService = verifierUrl && verifierToken ? { url: verifierUrl, token: verifierToken, timeoutMs: 6000 } : undefined;
      // Definitions such as f(x) = ... may sit in an earlier student message, so recent student turns are verification context.
      const verifyContext = [message, ...history.filter(item => item.sourceRole === "user").slice(-2).map(item => item.text)].join("\n").slice(0, 3000);

      try {
        pipelineResult = await runTutorPipeline({
          generate,
          verify: text => verifyAnswer(text, { context: verifyContext, service: verifierService, domain: domainTag }),
          review: analysis.verificationLevel === "engine_and_review" && !turn.hintOnly ? review : undefined,
          isMath: analysis.isMath,
          domain: domainTag,
          difficulty: analysis.difficulty,
          verifyEnabled: analysis.verificationLevel === "engine" || analysis.verificationLevel === "engine_and_review",
          maxRepairs: 2,
          // Explicitly numbered questions only; hints and live quizzes are deliberately partial.
          missingParts: refined.parts?.explicit && !quizSessionActive && !priorQuizSession && !documentData && !turn.hintOnly
            ? text => missingPartLabels(text, refined.parts) : undefined
        });
      } catch (e) { pipelineFailure = String(e?.message || e); }

      if (!pipelineResult) {
        await refundQuota();
        const authFailure = allAttempts.some(a => a.kind === "auth") && !allAttempts.some(a => a.ok);
        await recordMetrics({ ok: false, errorKind: authFailure ? "auth" : (pipelineFailure.split(":")[1] || "unavailable") });
        if (documentData) return err("pdf_ai_unavailable", 502, origin);
        return err(authFailure ? "ai_provider_auth" : "ai_unavailable", 502, origin);
      }
      answer = pipelineResult.gen.text;
      truncated = !!pipelineResult.gen.truncated;
      // Independent subject gate. Skipped for hints, quizzes and documents, where the full solution must not be substituted.
      // A student's attempt is judged against the exercise it belongs to (turn.assessment), not against the attempt text.
      if (!truncated && !documentData && !quizSessionActive && !priorQuizSession && !turn.hintOnly && !turn.assessment) {
        const gate = gateAnswer({ question: message, answer, subject: analysis.subject });
        if (gate.result.applicable) console.log(JSON.stringify(verificationLog(gate)));
        if (gate.corrected || gate.withheld || gate.qualified) {
          answer = gate.answer;
          pipelineResult.gen.text = gate.answer;
          if (gate.corrected || gate.withheld) pipelineResult.answerNotes = "";
          const gateRefuted = gate.result.findings.filter(f => f.verdict === "refuted").length;
          const gateUnverified = gate.result.findings.filter(f => f.verdict === "unverified").length;
          pipelineResult.verification = {
            ...pipelineResult.verification,
            corrected: gate.corrected || pipelineResult.verification.corrected,
            status: gate.withheld ? "refuted" : gate.qualified ? "partial" : "verified",
            refuted: Math.max(pipelineResult.verification.refuted, gate.withheld ? Math.max(1, gateRefuted) : gateRefuted),
            unverified: Math.max(pipelineResult.verification.unverified, gateUnverified),
            issues: Math.max(pipelineResult.verification.issues, gateRefuted, gate.withheld ? 1 : 0),
            errorCategories: [...new Set([...pipelineResult.verification.errorCategories, ...gate.result.findings.filter(f => f.verdict === "refuted").map(() => "linguistic" as const)])],
          };
        }
      }
      // Hints only: one rewrite if the answer gave the solution away, then a model-free hint.
      if (turn.hintOnly) {
        if (revealsSolution(turn.question, answer)) {
          let rewritten = "";
          try { const again = await generate(HINT_REPAIR_NOTE); if (!again.truncated) rewritten = again.text; }
          catch (e) { console.warn("hint rewrite failed", String(e?.message || e)); }
          answer = rewritten && !revealsSolution(turn.question, rewritten) ? rewritten : fallbackHint(turn.question, turn.hintLevel);
          truncated = false;
        }
        // Verifier notes and details quote the correct values.
        pipelineResult.answerNotes = "";
        pipelineResult.verification = { ...pipelineResult.verification, details: [], claims: [] };
      }
      // Never let the answer confirm something an independent check found to be wrong.
      const guarded = guardAgreement(answer, turn);
      if (guarded.changed) { answer = guarded.answer; if (turn.hintOnly) pipelineResult.answerNotes = ""; }
      pipelineResult.gen.text = answer;
      usedProvider = pipelineResult.gen.provider || lastProvider;
      usedModel = pipelineResult.gen.model || "";
      usage = pipelineResult.usage || pipelineResult.gen.usage || null;
      const verification = pipelineResult.verification;

      const tokenUsage = usage ? {
        promptTokens: Number(usage.promptTokenCount ?? usage.prompt_tokens) || 0,
        outputTokens: Number(usage.candidatesTokenCount ?? usage.completion_tokens) || 0,
        totalTokens: Number(usage.totalTokenCount ?? usage.total_tokens) || 0
      } : null;
      const post = extractFollowups(answer);
      // PDF honesty: what was actually read, citations to unread pages, and figures that appear nowhere in the processed text.
      const processedSet = new Set(docProcessed);
      // Only what was actually sent can support a claim; for staged summaries that is every page of the processed chunks.
      const sentPages = !docPlan ? [] : docPlan.strategy === "map_reduce" ? (documentData.pages || []).filter(pg => processedSet.has(pg.page)) : docPlan.sent;
      const docSource = sentPages.map(pg => pg.text).join("\n");
      const docNotes = docPlan && !truncated ? documentChecksNote(answer, docProcessed, docSource) + coverageNoteForStudent(docCoverage) : "";
      const cited = docPlan && !truncated ? sourceReferences(post.text || answer, { sent: sentPages, headings: docPlan.headings }, documentData.title, analysis.language === "en" ? "en" : "ar") : { sources: [], note: "" };
      const refNote = !documentData && !truncated ? referenceIntegrityNote(post.text || answer, { hasDocument: false, allowedSources: [message, context, ...previousUserMessages] }) : "";
      const finalAnswer = (post.text || answer) + pipelineResult.answerNotes + cited.note + docNotes + refNote;
      const sourcePages = sentPages.map(pg => ({ page: pg.page, text: pg.text }));
      // Math/science findings use the verifier's own claim records; document findings are page-aligned and exact-match only.
      const verifierClaims = (verification.claims || []).map(c => ({ text: c.text, verdict: c.verdict, method: c.method, detail: c.detail }));
      const auditedClaims = buildClaimLedger(post.text || answer, { verifierClaims, sourcePages, processedPages: docProcessed });
      const highRisk = !!documentData || analysis.needsVerification || analysis.isMath || analysis.isChemistryEquation || ["الفيزياء", "الكيمياء", "الأحياء", "الرياضيات"].includes(analysis.subject) || analysis.taskClass === "exam" || analysis.taskClass === "grading";
      const auditId = random();
      const auditTrail = buildAuditTrail({
        auditId, promptVersion: TUTOR_PROMPT_VERSION, promptVersionHash: await hash(TUTOR_PROMPT_REGISTRY_TEXT),
        provider: usedProvider, model: usedModel,
        providerAttempts: allAttempts.map(a => ({ provider: a.provider, model: a.model || null, attempt: a.attempt, ok: a.ok, ms: a.ms, kind: a.kind || null, status: a.status || null, skipped: a.skipped || null })),
        route: chain, fallbacks: totalFallbacks, stages: pipelineResult.stages,
        verification: { ...verification, details: verification.details?.map(d => ({ kind: "claim", status: verification.status, method: verification.engine })) || [] },
        claims: auditedClaims, highRisk,
        limitations: [
          "درجة الثقة النموذجية غير معايرة ولم تُعرض كرقم.",
          "استخراج الادعاءات تقريبي ولا يثبت تغطية كل الادعاءات الدلالية.",
          ...(premiseCheckUnavailable ? ["تعذر فحص افتراضات السؤال."] : []),
          ...(learningContextUnavailable ? ["تعذر تحميل مؤشرات التعلم المحفوظة؛ أُنتج الشرح دون تكيّف يستند إليها."] : []),
          ...(documentData && !docCoverage?.complete ? ["تغطية PDF جزئية أو توجد صفحات لم تُعالج."] : []),
          ...(analysis.taskClass !== "math" && !documentData ? ["لا يوجد تحقق مستقل شامل لكل الادعاءات غير الرياضية في هذه الإجابة."] : []),
        ],
      });
      let auditPersisted = false;
      try {
        await persistAuditEvent({ uid, taskKey, taskClass: analysis.taskClass, provider: usedProvider, model: usedModel, auditTrail, claims: auditedClaims,
          verification: { status: verification.status, engine: verification.engine, verified: verification.verified, refuted: verification.refuted, unverified: verification.unverified, reviewed: verification.reviewed, review_verdict: verification.reviewVerdict } });
        auditPersisted = true;
      } catch (e) { console.error("AI audit persistence failed", String(e)); }
      auditTrail.persistence = auditPersisted ? "persisted" : "not_persisted";
      if (highRisk && !auditPersisted) {
        await refundQuota();
        return err("ai_audit_unavailable", 503, origin);
      }
      await recordMetrics({ ok: true, provider: usedProvider, model: usedModel, promptTokens: tokenUsage?.promptTokens, completionTokens: tokenUsage?.outputTokens });
      return j({ answer: finalAnswer, audit_summary: studentAuditSummary(auditedClaims, highRisk), audit_trail: auditTrail, followups: truncated ? [] : turn.hintOnly ? post.followups.filter(f => !revealsSolution(turn.question, f)) : post.followups, tutor: { action: turn.action, hintOnly: turn.hintOnly, level: turn.level, attempt: turn.assessment?.verdict || null }, truncated, task: taskKey, intent: refined.intent, educationalIntent: analysis.educationalIntent, subject: analysis.subject, topic: analysis.topic, academicLevel: analysis.academicLevel, language: analysis.language, explanationDepth: analysis.explanationDepth, expectedAnswerFormat: analysis.expectedAnswerFormat, questionType: analysis.questionType, partsCount: analysis.partsCount, quizSessionActive, verification, taskClass: analysis.taskClass, strategy: analysis.strategy, verificationLevel: analysis.verificationLevel, responseFormat: analysis.responseFormat, quota: quotaInfo, provider: usedProvider, model: usedModel, usage: tokenUsage, document: documentData ? { pages: documentData.pageCount, textExtracted: !!documentData.text, textTruncated: !!documentData.textTruncated, coverage: docCoverage ? { strategy: docPlan.strategy, pagesProcessed: docCoverage.pagesProcessed.length, totalPages: docCoverage.totalPages, pagesWithoutText: docCoverage.pagesWithoutText, complete: docCoverage.complete, match: docPlan.match.status } : null, title: documentData.title, sources: cited.sources } : null }, 200, origin);
    }

    // Thumbs up / down after an answer. Only metadata is stored (no question or answer text); one row per user and message.
    if (req.method === "POST" && path === "/ai/feedback") {
      if (await overLimit("ai-feedback", uid, 120, 3600)) return tooMany(3600, origin);
      const rating = Number(b.rating);
      const ref = typeof b.ref === "string" ? b.ref.trim() : "";
      const reasons = ["wrong", "unclear", "long", "off_topic"];
      const reason = reasons.includes(b.reason) ? b.reason : null;
      const short = (v, n) => typeof v === "string" ? v.replace(/[^A-Za-z0-9@._\/:-]/g, "").slice(0, n) : "";
      if (![1, -1].includes(rating) || !/^[A-Za-z0-9_-]{6,64}$/.test(ref)) return err("bad_ai_feedback", 400, origin);
      const saved = await db.from("app_ai_feedback").upsert({
        user_id: uid, message_ref: ref, rating, reason: rating === -1 ? reason : null,
        task: short(b.task, 40), provider: short(b.provider, 40), model: short(b.model, 120), updated_at: new Date().toISOString()
      }, { onConflict: "user_id,message_ref" });
      if (saved.error) { console.error("AI feedback save failed", saved.error.message); return err("server_error", 500, origin); }
      return j({ ok: true }, 200, origin);
    }
    if (req.method !== "GET" && await overLimit("mut", uid, 120, 60)) return tooMany(60, origin); // every change a signed-in user makes

    // Community forum: the administrator controls a single global open/closed switch.
    const getForumState = async () => {
      const state = await db.from("forum_settings").select("is_open").eq("id", 1).maybeSingle();
      if (state.error) throw state.error;
      return state.data?.is_open === true;
    };
    // One grouped count in the database (mz_forum_comment_counts) instead of pulling every comment row. If the migration
    // is not applied yet the old bounded read is used, so deploying the function before the migration does not break the forum.
    const forumCommentCounts = async postIds => {
      const grouped = await db.rpc("mz_forum_comment_counts", { p_post_ids: postIds });
      if (!grouped.error) return { counts: new Map((Array.isArray(grouped.data) ? grouped.data : []).map(r => [r.post_id, Number(r.comments_count) || 0])) };
      if (!/mz_forum_comment_counts|schema cache|PGRST202|42883/i.test(String(grouped.error.message || "") + String(grouped.error.code || ""))) return { error: grouped.error };
      console.error("mz_forum_comment_counts missing: using the legacy bounded count", grouped.error.message);
      const legacy = await db.from("forum_comments").select("post_id").in("post_id", postIds).limit(1000);
      if (legacy.error) return { error: legacy.error };
      const counts = new Map();
      for (const c of legacy.data || []) counts.set(c.post_id, (counts.get(c.post_id) || 0) + 1);
      return { counts };
    };
    if (req.method === "GET" && path === "/forum/posts") {
      if (await overLimit("forum-read", uid, 60, 60)) return tooMany(60, origin);
      let forumIsOpen;
      try { forumIsOpen = await getForumState(); } catch (e) { console.error("forum state lookup failed", e); return err("server_error", 500, origin); }
      if (!forumIsOpen) return j({ isOpen: false, posts: [] }, 200, origin);
      const posts = await db.from("forum_posts").select("id,user_id,category,title,body,created_at").order("created_at", { ascending: false }).limit(80);
      if (posts.error) return err("server_error", 500, origin);
      const blockRows = await db.from("user_blocks").select("blocker_id,blocked_id").or("blocker_id.eq."+uid+",blocked_id.eq."+uid);
      if (blockRows.error) return err("server_error", 500, origin);
      const hidden = new Set((blockRows.data || []).map(x => x.blocker_id === uid ? x.blocked_id : x.blocker_id));
      const visible = (posts.data || []).filter(x => x.user_id === uid || !hidden.has(x.user_id));
      const ids = [...new Set(visible.map(x => x.user_id))], postIds = visible.map(x => x.id);
      const profiles = ids.length ? await db.from("profiles").select("id,username,display_name").in("id", ids) : { data: [], error: null };
      const counted = postIds.length ? await forumCommentCounts(postIds) : { counts: new Map() };
      if (profiles.error || counted.error) return err("server_error", 500, origin);
      const people = new Map((profiles.data || []).map(x => [x.id, x]));
      const counts = counted.counts;
      const out = visible.map(x => {
        const p = people.get(x.user_id);
        return { id: x.id, userId: x.user_id, authorName: p?.display_name || p?.username || "مستخدم", username: p?.username || "", category: x.category, title: x.title, body: x.body, createdAt: x.created_at, commentsCount: counts.get(x.id) || 0, isMine: x.user_id === uid };
      });
      return j({ isOpen: true, posts: out }, 200, origin);
    }
    if (req.method === "POST" && path === "/forum/posts") {
      let forumIsOpen;
      try { forumIsOpen = await getForumState(); } catch (e) { console.error("forum state lookup failed", e); return err("server_error", 500, origin); }
      if (!forumIsOpen) return err("forum_closed", 403, origin);
      if (await overLimit("forum-post-burst", uid, 3, 60)) return tooMany(60, origin);
      if (await overLimit("forum-post", uid, 8, 3600)) return tooMany(3600, origin);
      // Over-long text is refused, never silently cut (the database CHECKs are 3-120 for the title and 1-3000 for the body).
      const title = clean(b.title, 1000), content = String(b.body || "").normalize("NFC").trim();
      const category = ["suggestion","study","question","general"].includes(b.category) ? b.category : "general";
      if (title.length < 3 || title.length > 120 || !content || content.length > 3000) return err("bad_forum_post", 400, origin);
      const saved = await db.from("forum_posts").insert({ user_id: uid, category, title, body: content }).select("id,user_id,category,title,body,created_at").single();
      if (saved.error) return err("server_error", 500, origin);
      return j({ post: { id: saved.data.id, userId: uid, authorName: p.display_name || p.username, username: p.username, category, title, body: content, createdAt: saved.data.created_at, commentsCount: 0, isMine: true } }, 201, origin);
    }
    const forumCommentsMatch = path.match(/^\/forum\/posts\/([0-9a-f-]{36})\/comments$/i);
    if (forumCommentsMatch && req.method === "GET") {
      if (await overLimit("forum-cread", uid, 120, 60)) return tooMany(60, origin);
      let forumIsOpen;
      try { forumIsOpen = await getForumState(); } catch (e) { console.error("forum state lookup failed", e); return err("server_error", 500, origin); }
      if (!forumIsOpen) return err("forum_closed", 403, origin);
      const postId = forumCommentsMatch[1];
      const post = await db.from("forum_posts").select("id,user_id").eq("id", postId).maybeSingle();
      if (!post.data || !await notBlocked(uid, post.data.user_id)) return err("forum_post_not_found", 404, origin);
      const rows = await db.from("forum_comments").select("id,user_id,body,created_at").eq("post_id", postId).order("created_at", { ascending: true }).limit(150);
      if (rows.error) return err("server_error", 500, origin);
      const ids = [...new Set((rows.data || []).map(x => x.user_id))];
      const profiles = ids.length ? await db.from("profiles").select("id,username,display_name").in("id", ids) : { data: [], error: null };
      const blocks = await db.from("user_blocks").select("blocker_id,blocked_id").or("blocker_id.eq."+uid+",blocked_id.eq."+uid);
      if (profiles.error || blocks.error) return err("server_error", 500, origin);
      const hidden = new Set((blocks.data || []).map(x => x.blocker_id === uid ? x.blocked_id : x.blocker_id));
      const people = new Map((profiles.data || []).map(x => [x.id, x]));
      const comments = (rows.data || []).filter(x => x.user_id === uid || !hidden.has(x.user_id)).map(x => {
        const author = people.get(x.user_id);
        return { id: x.id, userId: x.user_id, authorName: author?.display_name || author?.username || "مستخدم", body: x.body, createdAt: x.created_at, isMine: x.user_id === uid };
      });
      return j({ comments }, 200, origin);
    }
    if (forumCommentsMatch && req.method === "POST") {
      let forumIsOpen;
      try { forumIsOpen = await getForumState(); } catch (e) { console.error("forum state lookup failed", e); return err("server_error", 500, origin); }
      if (!forumIsOpen) return err("forum_closed", 403, origin);
      if (await overLimit("forum-comment-burst", uid, 10, 60)) return tooMany(60, origin);
      if (await overLimit("forum-comment", uid, 40, 3600)) return tooMany(3600, origin);
      const postId = forumCommentsMatch[1], content = String(b.body || "").normalize("NFC").trim();
      if (!content || content.length > 1600) return err("bad_forum_comment", 400, origin); // database CHECK: 1-1600, refused rather than cut
      const post = await db.from("forum_posts").select("id,user_id").eq("id", postId).maybeSingle();
      if (!post.data || !await notBlocked(uid, post.data.user_id)) return err("forum_post_not_found", 404, origin);
      const saved = await db.from("forum_comments").insert({ post_id: postId, user_id: uid, body: content }).select("id,created_at").single();
      if (saved.error) return err("server_error", 500, origin);
      return j({ comment: { id: saved.data.id, userId: uid, authorName: p.display_name || p.username, body: content, createdAt: saved.data.created_at, isMine: true } }, 201, origin);
    }
    const forumPostDelete = path.match(/^\/forum\/posts\/([0-9a-f-]{36})$/i);
    if (forumPostDelete && req.method === "DELETE") {
      const postId = forumPostDelete[1], post = await db.from("forum_posts").select("id,user_id").eq("id", postId).maybeSingle();
      if (!post.data) return err("forum_post_not_found", 404, origin);
      const admin = await db.from("app_admins").select("user_id").eq("user_id", uid).maybeSingle();
      if (post.data.user_id !== uid && !admin.data) return err("forbidden", 403, origin);
      const removed = await db.from("forum_posts").delete().eq("id", postId);
      return removed.error ? err("server_error", 500, origin) : j({ ok: true }, 200, origin);
    }
    const forumCommentDelete = path.match(/^\/forum\/comments\/([0-9a-f-]{36})$/i);
    if (forumCommentDelete && req.method === "DELETE") {
      const commentId = forumCommentDelete[1], comment = await db.from("forum_comments").select("id,user_id").eq("id", commentId).maybeSingle();
      if (!comment.data) return err("forum_comment_not_found", 404, origin);
      const admin = await db.from("app_admins").select("user_id").eq("user_id", uid).maybeSingle();
      if (comment.data.user_id !== uid && !admin.data) return err("forbidden", 403, origin);
      const removed = await db.from("forum_comments").delete().eq("id", commentId);
      return removed.error ? err("server_error", 500, origin) : j({ ok: true }, 200, origin);
    }


    // Admin role management: only existing admins may grant or revoke admin access.
    const adminUserMatch = path.match(/^\/admin\/users\/(\d+)$/);
    const adminEventMatch = path.match(/^\/admin\/events\/([0-9a-f-]{36})(?:\/(action))?$/i);
    if (path === "/admin/me" || (path === "/admin/events" && ["GET","POST"].includes(req.method)) || (path === "/admin/events/kill-switch" && req.method === "PATCH") || (adminEventMatch && (req.method === "PATCH" || adminEventMatch[2] === "action" && req.method === "POST")) || (path === "/admin/board/hide" && req.method === "POST") || (path === "/admin/ai-routing" && (req.method === "GET" || req.method === "PATCH")) || (path === "/admin/ai-models" && (req.method === "GET" || req.method === "PATCH")) || (path === "/admin/ai-test" && req.method === "POST") || (path === "/admin/ai-audit" && req.method === "GET") || (path === "/admin/ai-metrics" && req.method === "GET") || (path === "/admin/features" && (req.method === "GET" || req.method === "PATCH")) || (path === "/admin/forum" && (req.method === "GET" || req.method === "PATCH")) || (path === "/admin/users" && req.method === "GET") || (adminUserMatch && (req.method === "GET" || req.method === "PATCH")) || (path === "/admin/rooms" && req.method === "GET") || (path === "/admin/announcements" && (req.method === "GET" || req.method === "POST")) || (/^\/admin\/announcements\/\d+$/.test(path) && req.method === "PATCH")) {
      const callerAdmin = await db.from("app_admins").select("user_id").eq("user_id", uid).maybeSingle();
      if (callerAdmin.error) {
        console.error("admin authorization lookup failed", callerAdmin.error.message);
        return err("server_error", 500, origin);
      }
      if (path === "/admin/me") return j({ isAdmin: !!callerAdmin.data }, 200, origin);
      if (!callerAdmin.data) return err("forbidden", 403, origin);
      if (path === "/admin/events" && req.method === "GET") {
        const [events, flag] = await Promise.all([
          db.from("events").select("*").order("created_at", { ascending: false }).limit(20),
          db.from("app_feature_flags").select("enabled").eq("key", "study_buddies_collection").maybeSingle()
        ]);
        if (events.error || flag.error) return err("server_error", 500, origin);
        const rows = await Promise.all((events.data || []).map(async event => {
          const [avatars, stats, audit] = await Promise.all([
            db.from("event_avatars").select("avatar_id,unlock_threshold,enabled,sort_order").eq("event_id", event.id).order("sort_order").limit(12),
            db.rpc("mz_event_admin_stats", { p_event_id: event.id }),
            db.from("audit_log").select("id,actor_id,action,old_value,new_value,created_at").eq("event_id", event.id).order("created_at", { ascending: false }).limit(10)
          ]);
          if (avatars.error || stats.error || audit.error) throw new Error("event_admin_read_failed");
          return { ...event, avatars: avatars.data || [], stats: stats.data || {}, audit: audit.data || [] };
        }));
        return j({ events: rows, featureEnabled: flag.data?.enabled === true }, 200, origin);
      }
      if (path === "/admin/events" && req.method === "POST") {
        const source = await db.from("events").select("id,version").order("created_at", { ascending: false }).limit(1).maybeSingle();
        if (source.error || !source.data) return err("event_not_found", 404, origin);
        const created = await db.rpc("mz_event_admin_action", { p_event_id: source.data.id, p_expected_version: source.data.version, p_actor: uid, p_action: "duplicate" });
        if (created.error) { console.error("event duplicate failed", created.error.message); return /event_version_conflict/i.test(created.error.message) ? err("event_version_conflict",409,origin) : err("event_admin_action_failed",400,origin); }
        return j({ event: created.data?.event }, 201, origin);
      }
      if (path === "/admin/events/kill-switch" && req.method === "PATCH") {
        if (typeof b.enabled !== "boolean") return err("bad_event_config",400,origin);
        const current = await db.from("events").select("id").order("created_at",{ascending:false}).limit(1).maybeSingle();
        const switched = await db.rpc("mz_event_kill_switch",{p_enabled:b.enabled,p_actor:uid,p_event_id:current.data?.id||null});
        return switched.error ? err("server_error",500,origin) : j({featureEnabled:switched.data===true},200,origin);
      }
      if (adminEventMatch && req.method === "PATCH" && !adminEventMatch[2]) {
        const id=adminEventMatch[1], version=Number(b.version), config=b.config, avatars=b.avatars;
        if (!Number.isInteger(version) || version<1 || !config || typeof config!=="object" || Array.isArray(config) || !Array.isArray(avatars) || avatars.length!==12) return err("bad_event_config",400,origin);
        const textObject=value=>value&&typeof value==="object"&&!Array.isArray(value)&&typeof value.ar==="string"&&typeof value.en==="string";
        const validTime=value=>typeof value==="string"&&/\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(value)&&Number.isFinite(Date.parse(value));
        if (!textObject(config.name)||!textObject(config.description)||!textObject(config.banner_text)||!validTime(config.start_at)||!validTime(config.end_at)||Date.parse(config.end_at)<=Date.parse(config.start_at)
          || !Number.isInteger(config.min_session_minutes)||config.min_session_minutes<1||config.min_session_minutes>240
          || !Number.isInteger(config.daily_counted_sessions_cap)||config.daily_counted_sessions_cap<1||config.daily_counted_sessions_cap>24
          || !Number.isInteger(config.streak_interval_days)||config.streak_interval_days<2||config.streak_interval_days>30
          || typeof config.streak_bonus_enabled!=="boolean"||typeof config.banner_enabled!=="boolean"||typeof config.preview_mode!=="boolean"
          || config.name.ar.length<1||config.name.ar.length>100||config.name.en.length<1||config.name.en.length>100
          || config.description.ar.length>1000||config.description.en.length>1000||config.banner_text.ar.length>240||config.banner_text.en.length>240) return err("bad_event_config",400,origin);
        const seen=new Set();
        for(const avatar of avatars){if(!avatar||typeof avatar.id!=="string"||! /^(cat|fox|rabbit)_(0[1-4])$/.test(avatar.id)||seen.has(avatar.id)||!Number.isInteger(avatar.unlock_threshold)||avatar.unlock_threshold<1||avatar.unlock_threshold>1000||typeof avatar.enabled!=="boolean")return err("bad_event_config",400,origin);seen.add(avatar.id);}
        if(seen.size!==12)return err("bad_event_config",400,origin);
        const saved=await db.rpc("mz_event_admin_save",{p_event_id:id,p_expected_version:version,p_actor:uid,p_config:config,p_avatars:avatars});
        if(saved.error){console.error("event save failed",saved.error.message);return /event_version_conflict/i.test(saved.error.message)?err("event_version_conflict",409,origin):/active_event_start_locked/i.test(saved.error.message)?err("active_event_start_locked",409,origin):/active_event_end_requires_end_now/i.test(saved.error.message)?err("active_event_end_requires_end_now",409,origin):err("bad_event_config",400,origin);}
        return j(saved.data,200,origin);
      }
      if (adminEventMatch && adminEventMatch[2] === "action" && req.method === "POST") {
        const action=String(b.action||""), version=Number(b.version);
        if(!Number.isInteger(version)||! ["schedule","activate","pause","resume","end_now","duplicate","archive"].includes(action))return err("bad_event_config",400,origin);
        const acted=await db.rpc("mz_event_admin_action",{p_event_id:adminEventMatch[1],p_expected_version:version,p_actor:uid,p_action:action});
        if(acted.error){console.error("event action failed",acted.error.message);return /event_version_conflict/i.test(acted.error.message)?err("event_version_conflict",409,origin):/events_public_window_no_overlap|events_single_stored_active/i.test(acted.error.message)?err("event_overlap",409,origin):err("event_admin_action_failed",400,origin);}
        return j(acted.data,200,origin);
      }
      if (path === "/admin/board/hide" && req.method === "POST") {
        const ref = String(b.boardRef || "");
        if (!UUID_RE.test(ref)) return err("bad_board_ref", 400, origin);
        const hid = await db.rpc("mz_board_hide", { p_board_ref: ref, p_hidden: b.hidden !== false });
        if (hid.error) { console.error("board hide failed", hid.error.message); return err("server_error", 500, origin); }
        boardCacheClear();
        return hid.data ? j({ ok: true }, 200, origin) : err("member_not_found", 404, origin);
      }
      if (path === "/admin/ai-audit" && req.method === "GET") {
        const params = new URL(req.url).searchParams;
        const limit = Math.max(1, Math.min(100, Number(params.get("limit")) || 50));
        let query = db.from("app_ai_audit_events").select("audit_id,created_at,task_key,task_class,high_risk,prompt_version,prompt_version_hash,provider,model,provider_attempts,decision_log,verification,claims,limitations").order("created_at", { ascending: false }).limit(limit);
        const taskKeyFilter = params.get("task_key");
        const providerFilter = params.get("provider");
        if (taskKeyFilter && /^[a-z_]{2,40}$/.test(taskKeyFilter)) query = query.eq("task_key", taskKeyFilter);
        if (providerFilter && ["cloudflare", "groq", "openrouter", "cohere"].includes(providerFilter)) query = query.eq("provider", providerFilter);
        const rows = await query;
        if (rows.error) { console.error("admin AI audit lookup failed", rows.error.message); return err("server_error", 500, origin); }
        return j({ events: rows.data || [], note: "يحتوي السجل على بصمات الادعاءات وبيانات القرار والتحقق، ولا يحتوي نص السؤال أو الإجابة." }, 200, origin);
      }
      if (path === "/admin/ai-metrics" && req.method === "GET") {
        // Real counts from app_ai_metrics plus this isolate's live provider health. No secrets, no question or answer text.
        const days = Math.max(1, Math.min(90, Number(new URL(req.url).searchParams.get("days")) || 7));
        const summary = await db.rpc("mz_ai_metrics_summary", { p_days: days });
        if (summary.error) { console.error("admin AI metrics lookup failed", summary.error.message); return err("server_error", 500, origin); }
        return j({ summary: summary.data, liveHealth: sharedHealth.snapshot(), note: "liveHealth is per Edge isolate and resets on cold start; the database summary is the durable record." }, 200, origin);
      }
      if (path === "/admin/ai-models" && req.method === "GET") {
        const rows = await db.from("app_ai_provider_models").select("provider,model_id,enabled,updated_at").order("provider");
        if (rows.error) { console.error("admin AI model lookup failed", rows.error.message); return err("server_error", 500, origin); }
        return j({ providers: ["cloudflare","groq","openrouter","cohere"].map(provider => {
          const row = (rows.data || []).find(item => item.provider === provider);
          const configured = provider === "cloudflare"
            ? !!(Deno.env.get("CLOUDFLARE_API_TOKEN") && Deno.env.get("CLOUDFLARE_ACCOUNT_ID"))
            : provider === "groq" ? !!(Deno.env.get("GROQ_API_KEY") || Deno.env.get("GROQ_API_KEY_2"))
            : provider === "cohere" ? !!Deno.env.get("COHERE_API_KEY") : !!Deno.env.get("OPENROUTER_API_KEY");
          return { provider, modelId: row?.model_id || "", enabled: row?.enabled !== false, configured };
        }) }, 200, origin);
      }
      if (path === "/admin/ai-models" && req.method === "PATCH") {
        const provider = String(b.provider || "");
        const modelId = String(b.modelId || "").trim();
        if (!["cloudflare","groq","openrouter","cohere"].includes(provider) || !/^[A-Za-z0-9@._/-]{2,120}$/.test(modelId)) return err("bad_ai_model", 400, origin);
        const updated = await db.from("app_ai_provider_models").upsert({
          provider, model_id: modelId, enabled: true, updated_at: new Date().toISOString()
        }, { onConflict: "provider" }).select("provider,model_id,enabled,updated_at").single();
        if (updated.error) { console.error("admin AI model update failed", updated.error.message); return err("server_error", 500, origin); }
        return j({ provider: updated.data.provider, modelId: updated.data.model_id, enabled: updated.data.enabled }, 200, origin);
      }
      if (path === "/admin/ai-test" && req.method === "POST") {
        const provider = String(b.provider || "");
        if (!["cloudflare","groq","openrouter","cohere"].includes(provider)) return err("bad_ai_provider", 400, origin);
        const rows = await db.from("app_ai_provider_models").select("provider,model_id").eq("provider", provider).maybeSingle();
        if (rows.error) return err("server_error", 500, origin);
        const modelId = String(rows.data?.model_id || (provider === "cohere" ? "command-r7b-12-2024" : provider === "groq" || provider === "openrouter" ? "openai/gpt-oss-120b" : "@cf/meta/llama-3.1-8b-instruct-fast"));
        let credentialSlot = "";
        try {
          let response, payload, ok = false;
          if (provider === "cloudflare") {
            const token = Deno.env.get("CLOUDFLARE_API_TOKEN") || "";
            const account = Deno.env.get("CLOUDFLARE_ACCOUNT_ID") || "";
            if (!token || !account) return j({ ok: false, provider, modelId, reason: "not_configured" }, 200, origin);
            const safeModel = modelId.startsWith("@cf/") && /^[A-Za-z0-9@._/-]+$/.test(modelId) ? modelId : "@cf/meta/llama-3.1-8b-instruct-fast";
            response = await fetch("https://api.cloudflare.com/client/v4/accounts/" + encodeURIComponent(account) + "/ai/run/" + safeModel, {
              method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
              body: JSON.stringify({ messages: [{ role: "user", content: "Reply with exactly OK." }], max_tokens: 128, temperature: 0 }),
              signal: AbortSignal.timeout(12000)
            });
            payload = await response.json().catch(() => null);
            ok = response.ok && payload?.success !== false && !!(payload?.result?.response || payload?.result?.choices?.[0]?.message?.content);
          } else if (provider === "groq") {
            const primaryKey = Deno.env.get("GROQ_API_KEY") || "";
            const backupKey = Deno.env.get("GROQ_API_KEY_2") || "";
            const requestedSlot = b.keySlot === "primary" || b.keySlot === "secondary" ? b.keySlot : "auto";
            const key = requestedSlot === "primary" ? primaryKey : requestedSlot === "secondary" ? backupKey : primaryKey || backupKey;
            credentialSlot = key ? (requestedSlot === "auto" ? (primaryKey ? "primary" : "secondary") : requestedSlot) : requestedSlot === "auto" ? "none" : requestedSlot;
            if (!key) return j({ ok: false, provider, modelId, reason: "not_configured", credentialSlot }, 200, origin);
            response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
              method: "POST", headers: { authorization: "Bearer " + key, "content-type": "application/json" },
              body: JSON.stringify({ model: modelId, messages: [{ role: "user", content: "Reply with exactly OK." }], max_completion_tokens: 128, temperature: 0 }),
              signal: AbortSignal.timeout(15000)
            });
            payload = await response.json().catch(() => null);
            ok = response.ok && !!String(payload?.choices?.[0]?.message?.content || "").trim();
          } else if (provider === "cohere") {
            const key = Deno.env.get("COHERE_API_KEY") || "";
            if (!key) return j({ ok: false, provider, modelId, reason: "not_configured" }, 200, origin);
            response = await fetch("https://api.cohere.com/v2/chat", {
              method: "POST", headers: { authorization: "Bearer " + key, "content-type": "application/json" },
              body: JSON.stringify({ model: modelId, messages: [{ role: "user", content: "Reply with exactly OK." }], max_tokens: 8, temperature: 0 }),
              signal: AbortSignal.timeout(15000)
            });
            payload = await response.json().catch(() => null);
            const content = payload?.message?.content;
            ok = response.ok && Array.isArray(content) && content.some(part => part?.type === "text" && String(part.text || "").trim());
          } else {
            const key = Deno.env.get("OPENROUTER_API_KEY") || "";
            if (!key) return j({ ok: false, provider, modelId, reason: "not_configured" }, 200, origin);
            response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
              method: "POST", headers: { authorization: "Bearer " + key, "content-type": "application/json", "HTTP-Referer": SITE, "X-OpenRouter-Title": "Mozaker" },
              body: JSON.stringify({ model: modelId, messages: [{ role: "user", content: "Reply with exactly OK." }], max_tokens: 512, temperature: 0, reasoning: { effort: "low" } }),
              signal: AbortSignal.timeout(15000)
            });
            payload = await response.json().catch(() => null);
            ok = response.ok && !!String(payload?.choices?.[0]?.message?.content || "").trim();
          }
          const providerError = payload?.error?.message || payload?.error?.type || payload?.error?.code || "";
          const finishReason = payload?.choices?.[0]?.finish_reason || "";
          return j({ ok, provider, modelId, providerStatus: response.status, finishReason, reason: ok ? "connected" : response.ok ? "empty_response" : "provider_error", ...(provider === "groq" ? { credentialSlot } : {}), detail: provider === "groq" ? "" : String(providerError || "").slice(0, 240) }, 200, origin);
        } catch (e) {
          console.error("AI provider diagnostic failed", provider, provider === "groq" ? "network_or_timeout" : String(e));
          return j({ ok: false, provider, modelId, reason: "network_or_timeout", ...(provider === "groq" ? { credentialSlot } : {}) }, 200, origin);
        }
      }
      if (path === "/admin/ai-routing" && req.method === "GET") {
        const routes = await db.from("app_ai_task_routes").select("task_key,label,primary_provider,fallback_provider,enabled,updated_at").order("task_key");
        if (routes.error) { console.error("admin AI routes lookup failed", routes.error.message); return err("server_error", 500, origin); }
        const defaults = {
          greeting: ["cloudflare", "groq"], explain: ["groq", "openrouter"], summarize: ["openrouter", "cohere"],
          quiz: ["groq", "openrouter"], complex_problem: ["groq", "openrouter"], answer_review: ["groq", "cohere"],
          classify: ["cloudflare", "groq"], long_text: ["openrouter", "cohere"]
        };
        const safeRoutes = (routes.data || []).map(route => {
          const fallback = defaults[route.task_key] || defaults.classify;
          const allowed = ["cloudflare", "groq", "openrouter", "cohere"];
          if (!allowed.includes(route.primary_provider) || !allowed.includes(route.fallback_provider)) {
            return { ...route, primary_provider: fallback[0], fallback_provider: fallback[1] };
          }
          return { ...route };
        });
        return j({ routes: safeRoutes }, 200, origin);
      }
      if (path === "/admin/ai-routing" && req.method === "PATCH") {
        const taskKey = String(b.taskKey || "");
        const providers = ["cloudflare","groq","openrouter","cohere"];
        if (!["greeting","explain","summarize","quiz","complex_problem","answer_review","classify","long_text"].includes(taskKey)
          || !providers.includes(b.primaryProvider) || !providers.includes(b.fallbackProvider)
          || b.primaryProvider === b.fallbackProvider) return err("bad_ai_route", 400, origin);
        const updated = await db.from("app_ai_task_routes")
          .update({ primary_provider: b.primaryProvider, fallback_provider: b.fallbackProvider, updated_at: new Date().toISOString() })
          .eq("task_key", taskKey)
          .select("task_key,label,primary_provider,fallback_provider,enabled,updated_at").maybeSingle();
        if (updated.error || !updated.data) { console.error("admin AI route update failed", updated.error?.message); return err("server_error", 500, origin); }
        return j({ route: updated.data }, 200, origin);
      }
      if (path === "/admin/features" && req.method === "GET") {
        const feature = await db.from("app_feature_flags").select("enabled").eq("key", "ai_enabled").maybeSingle();
        if (feature.error) { console.error("admin AI feature lookup failed", feature.error.message); return err("server_error", 500, origin); }
        return j({ aiEnabled: feature.data?.enabled !== false }, 200, origin);
      }
      if (path === "/admin/features" && req.method === "PATCH") {
        if (typeof b.aiEnabled !== "boolean") return err("bad_ai_feature_state", 400, origin);
        const updated = await db.from("app_feature_flags").upsert({ key: "ai_enabled", enabled: b.aiEnabled, updated_at: new Date().toISOString() }, { onConflict: "key" }).select("enabled").single();
        return updated.error ? err("server_error", 500, origin) : j({ aiEnabled: updated.data.enabled }, 200, origin);
      }
      if (path === "/admin/forum" && req.method === "GET") {
        let isOpen; try { isOpen = await getForumState(); } catch (e) { console.error("forum state lookup failed", e); return err("server_error", 500, origin); }
        return j({ isOpen }, 200, origin);
      }
      if (path === "/admin/forum" && req.method === "PATCH") {
        if (typeof b.isOpen !== "boolean") return err("bad_forum_state", 400, origin);
        const updated = await db.from("forum_settings").upsert({ id: 1, is_open: b.isOpen, updated_at: new Date().toISOString() }, { onConflict: "id" }).select("is_open").single();
        return updated.error ? err("server_error", 500, origin) : j({ isOpen: updated.data.is_open }, 200, origin);
      }
      if (path === "/admin/rooms" && req.method === "GET") {
        const rooms = await db.from("rooms").select("id,name,invite_code_encrypted,created_at").order("created_at", { ascending: false });
        if (rooms.error) { console.error("admin rooms lookup failed", rooms.error.message); return err("server_error", 500, origin); }
        const members = await db.from("room_members").select("room_id,user_id");
        if (members.error) return err("server_error", 500, origin);
        const presence = await db.from("room_call_presence").select("room_id,user_id").gte("last_seen_at", new Date(Date.now() - 30000).toISOString());
        if (presence.error) return err("server_error", 500, origin);
        const memberCounts = new Map(), liveCounts = new Map();
        for (const m of members.data || []) memberCounts.set(m.room_id, (memberCounts.get(m.room_id) || 0) + 1);
        for (const p of presence.data || []) liveCounts.set(p.room_id, (liveCounts.get(p.room_id) || 0) + 1);
        const out = [];
        for (const room of rooms.data || []) {
          let encrypted = room.invite_code_encrypted, code;
          if (!encrypted) {
            // Legacy hashes cannot be reversed; rotate the invite code without touching room membership.
            code = newRoomCode();
            encrypted = await encryptRoomCode(code);
            const updated = await db.from("rooms").update({ invite_code_hash: await codeHash(code), invite_code_encrypted: encrypted }).eq("id", room.id);
            if (updated.error) { console.error("legacy room code rotation failed", updated.error.message); return err("server_error", 500, origin); }
          } else {
            try { code = await decryptRoomCode(encrypted); }
            catch (e) { console.error("room code decrypt failed", String(e)); return err("room_code_unavailable", 500, origin); }
          }
          const liveMembers = liveCounts.get(room.id) || 0;
          out.push({ id: room.id, name: room.name, code, members: memberCounts.get(room.id) || 0, liveMembers, createdAt: room.created_at });
        }
        return j({ rooms: out }, 200, origin);
      }
      if (path === "/admin/announcements" && req.method === "GET") {
        const rows = await db.from("announcements").select("id,title,message,is_active,created_at").order("created_at", { ascending: false }).limit(20);
        return rows.error ? err("server_error", 500, origin) : j({ announcements: rows.data || [] }, 200, origin);
      }
      if (path === "/admin/announcements" && req.method === "POST") {
        const title = clean(b.title || "رسالة من الإدارة", 80);
        const message = String(b.message || "").normalize("NFC").trim();
        if (!message || message.length > 2000) return err("bad_announcement", 400, origin);
        const inserted = await db.from("announcements").insert({ title: title || "رسالة من الإدارة", message, is_active: true }).select("id,title,message,is_active,created_at").single();
        return inserted.error ? err("server_error", 500, origin) : j({ announcement: inserted.data }, 201, origin);
      }
      const announcementMatch = path.match(/^\/admin\/announcements\/(\d+)$/);
      if (announcementMatch && req.method === "PATCH") {
        const updated = await db.from("announcements").update({ is_active: b.isActive === true }).eq("id", Number(announcementMatch[1])).select("id,is_active").maybeSingle();
        return updated.error || !updated.data ? err("server_error", 500, origin) : j({ announcement: updated.data }, 200, origin);
      }
      if (path === "/admin/users" && req.method === "GET") {
        const profiles = await db.from("profiles").select("id,legacy_id,username,display_name").order("legacy_id", { ascending: true });
        if (profiles.error) { console.error("admin user list failed", profiles.error.message); return err("server_error", 500, origin); }
        const admins = await db.from("app_admins").select("user_id");
        if (admins.error) { console.error("admin list lookup failed", admins.error.message); return err("server_error", 500, origin); }
        const adminIds = new Set((admins.data || []).map(x => x.user_id));
        return j({ users: (profiles.data || []).map(x => ({ id: Number(x.legacy_id), username: x.username, displayName: x.display_name || x.username, isAdmin: adminIds.has(x.id) })) }, 200, origin);
      }
      const target = await legacy(adminUserMatch[1]);
      if (!target) return err("member_not_found", 404, origin);
      const currentRole = await db.from("app_admins").select("user_id").eq("user_id", target.id).maybeSingle();
      if (currentRole.error) {
        console.error("admin role lookup failed", currentRole.error.message);
        return err("server_error", 500, origin);
      }
      if (req.method === "GET") return j({ isAdmin: !!currentRole.data }, 200, origin);
      if (typeof b.isAdmin !== "boolean") return err("bad_admin_value", 400, origin);
      if (b.isAdmin) {
        const granted = await db.from("app_admins").upsert({ user_id: target.id }, { onConflict: "user_id" });
        if (granted.error) {
          console.error("admin grant failed", granted.error.message);
          return err("server_error", 500, origin);
        }
        return j({ isAdmin: true }, 200, origin);
      }
      if (currentRole.data) {
        const admins = await db.from("app_admins").select("user_id", { count: "exact", head: true });
        if (admins.error) {
          console.error("admin count failed", admins.error.message);
          return err("server_error", 500, origin);
        }
        if ((admins.count || 0) <= 1) return err("last_admin", 409, origin);
        const revoked = await db.from("app_admins").delete().eq("user_id", target.id);
        if (revoked.error) {
          console.error("admin revoke failed", revoked.error.message);
          return err("server_error", 500, origin);
        }
      }
      return j({ isAdmin: false }, 200, origin);
    }
    if (req.method === "POST" && /^\/rooms\/[^/]+\/exams$/i.test(path) && await overLimit("exam-new", uid, 30, 3600)) return tooMany(3600, origin);
    { const exRes=await examRoute({db,method:req.method,path,b,uid,origin,j,err,clean,member}); if(exRes)return exRes; }
    if(req.method==="GET"&&path==="/me")return j({user:safe(p,auth.google)},200,origin);
    if(req.method==="PATCH"&&path==="/me"){
      const patch={};
      if(b.displayName!==undefined){const n=clean(b.displayName,30);if(!n)return err("bad_display_name",400,origin);patch.display_name=n;}
      // Board publishing must go through the consent/name validator; direct public_board updates violate the DB constraint.
      if(b.publicBoard!==undefined||b.boardName!==undefined){
        if(await overLimit("board-set",uid,20,3600))return tooMany(3600,origin);
        const enable=b.publicBoard!==undefined?b.publicBoard===true:!!p.public_board;
        if(b.publicBoard===undefined&&!p.public_board)return err("bad_board_name",400,origin);
        const sb=await db.rpc("mz_set_board",{p_user:uid,p_enabled:enable,p_name:enable?String(b.boardName??p.board_name??""):null});
        if(sb.error){const m=String(sb.error.message||"");if(/bad_board_name/.test(m))return err("bad_board_name",400,origin);if(/board_hidden/.test(m))return err("board_hidden",403,origin);console.error("board update failed",m);return err("server_error",500,origin);}
        boardCacheClear();
      }
      if(Object.keys(patch).length){const up=await db.from("profiles").update(patch).eq("id",uid);if(up.error)return err("server_error",500,origin);}
      const r=await db.from("profiles").select("id,legacy_id,username,display_name,public_board,board_name").eq("id",uid).single();
      return r.error?err("server_error",500,origin):j({user:safe(r.data,auth.google)},200,origin);
    }
    if(req.method==="POST"&&path==="/me/password"&&await overLimit("pw", uid, 10, 3600))return tooMany(3600,origin);
    if(req.method==="POST"&&path==="/me/password"){
      const next=String(b.next||"");{ const pw = await passwordProblem(next, p.username); if (pw) return err(pw, 400, origin); }
      const v=await createClient(SUPABASE_URL,pub,{auth:{persistSession:false,autoRefreshToken:false}}).auth.signInWithPassword({email:auth.email||mail(p.username),password:String(b.current||"")});
      if(v.error)return err("bad_credentials",401,origin);
      const r=await db.auth.admin.updateUserById(uid,{password:next});return r.error?err("bad_password",400,origin):j({token:v.data.session?.access_token||auth.token},200,origin);
    }
    if(req.method==="DELETE"&&path==="/me"){
      const v=await createClient(SUPABASE_URL,pub,{auth:{persistSession:false,autoRefreshToken:false}}).auth.signInWithPassword({email:auth.email||mail(p.username),password:String(b.password||"")});
      if(v.error)return err("bad_credentials",401,origin);
      const removedStudy=await db.from("study_snapshots").delete().eq("user_id",uid);
      if(removedStudy.error){console.error("study snapshot deletion failed",removedStudy.error.message);return err("server_error",500,origin);}
      const r=await db.auth.admin.deleteUser(uid);return r.error?err("server_error",500,origin):j({ok:true},200,origin);
    }
    if(req.method==="POST"&&path==="/me/google/start"){
      if(auth.google)return err("google_already_linked",409,origin);
      const to=SUPABASE_URL+"/auth/v1/user/identities/authorize?provider=google&skip_http_redirect=true&redirect_to="+encodeURIComponent(returnUrl(b.returnTo));
      let r,d={};
      try{r=await fetch(to,{headers:{apikey:pub,Authorization:"Bearer "+auth.token}});d=await r.json().catch(()=>({}));}catch(e){console.error("google start fetch failed",String(e));return err("google_failed",502,origin);}
      if(!r.ok||typeof d.url!=="string"||!d.url.startsWith("https://")){
        const m=String(d.msg||d.message||d.error_description||"");console.error("google start failed",r.status,d.error_code||"",m);
        return err(/manual linking|provider is not enabled|unsupported provider/i.test(m)?"google_not_enabled":"google_failed",502,origin);
      }
      return j({url:d.url},200,origin);
    }
    if(req.method==="POST"&&path==="/me/google/confirm"){
      const fresh=await db.auth.admin.getUserById(uid),user=fresh.data?.user;
      const g=(user?.identities||[]).find(i=>i.provider==="google");
      if(!g)return err("google_not_linked",409,origin);
      // Adopt the Google address as the account email (so password reset can reach the person) only when Google says it is verified
      // and the account still has the placeholder address. If another account owns that email, keep the placeholder.
      const gm=String(g.identity_data?.email||"").trim().toLowerCase();
      let emailAdopted=false;
      if(g.identity_data?.email_verified===true&&/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(gm)&&gm.length<=254&&String(user.email||"").toLowerCase().endsWith(SYNTH)){
        const upd=await db.auth.admin.updateUserById(uid,{email:gm,email_confirm:true});
        emailAdopted=!upd.error;if(upd.error)console.error("google email adopt skipped",upd.error.message);
      }
      return j({user:safe(p,true),emailAdopted},200,origin);
    }
    if(req.method==="POST"&&path==="/logout")return j({ok:true},200,origin);
    if(path==="/event/notification/claim"&&req.method==="POST"){
      const eventId=String(b.eventId||"");if(!UUID_RE.test(eventId))return err("bad_event_config",400,origin);
      const claimed=await db.rpc("mz_event_claim_daily_notification",{p_user_id:uid,p_event_id:eventId});
      return claimed.error?err("server_error",500,origin):j({claimed:claimed.data===true},200,origin);
    }
    if(path==="/event"&&req.method==="GET"){
      const flag=await db.from("app_feature_flags").select("enabled").eq("key","study_buddies_collection").maybeSingle();
      const admin=await db.from("app_admins").select("user_id").eq("user_id",uid).maybeSingle();
      if(flag.error||admin.error)return err("server_error",500,origin);
      const featureEnabled=flag.data?.enabled===true;
      const owned=await db.rpc("mz_event_owned_avatars",{p_user_id:uid});
      if(owned.error)return err("server_error",500,origin);
      if(!featureEnabled&&!admin.data)return j({available:false,featureEnabled:false,ownedAvatars:owned.data?.avatars||[],equipped:owned.data?.equipped||null},200,origin);
      const snapshot=await db.rpc("mz_event_user_snapshot",{p_user_id:uid,p_is_admin:!!admin.data});
      if(snapshot.error){console.error("event snapshot failed",snapshot.error.message);return err("server_error",500,origin);}
      if(snapshot.data?.available){await db.from("event_analytics").insert({event_id:snapshot.data.event.id,user_id:uid,event_name:"event_viewed",payload:{}});}
      return j({...snapshot.data,featureEnabled,ownedAvatars:owned.data?.avatars||[],equipped:owned.data?.equipped||null},200,origin);
    }
    if(path==="/event/session/start"&&req.method==="POST"){
      if(!UUID_RE.test(String(b.clientRef||"")))return err("bad_event_session",400,origin);
      const admin=await db.from("app_admins").select("user_id").eq("user_id",uid).maybeSingle();
      const started=await db.rpc("mz_event_session_start",{p_user_id:uid,p_client_ref:b.clientRef,p_is_admin:!!admin.data});
      if(started.error){console.error("event session start failed",started.error.message);return /event_focus_one_open_per_user/i.test(started.error.message)?err("event_session_already_open",409,origin):err("server_error",500,origin);}
      return j(started.data,started.data?.ok?201:200,origin);
    }
    const eventSessionMatch=path.match(/^\/event\/session\/(heartbeat|pause|resume|complete|cancel)$/);
    if(eventSessionMatch&&req.method==="POST"){
      const sessionId=String(b.sessionId||"");if(!UUID_RE.test(sessionId))return err("bad_event_session",400,origin);
      const owner=await db.from("event_focus_sessions").select("session_id,event_id").eq("session_id",sessionId).eq("user_id",uid).maybeSingle();
      if(owner.error||!owner.data)return err("event_session_not_found",404,origin);
      const kind=eventSessionMatch[1];
      if(kind==="heartbeat"){
        const pulse=await db.rpc("mz_event_session_heartbeat",{p_session_id:sessionId,p_user_id:uid});
        return pulse.error?err("server_error",500,origin):j(pulse.data,200,origin);
      }
      if(kind==="pause"||kind==="resume"){
        if(kind==="pause") await db.rpc("mz_event_session_heartbeat",{p_session_id:sessionId,p_user_id:uid});
        const changed=await db.rpc("mz_event_session_pause",{p_session_id:sessionId,p_user_id:uid,p_pause:kind==="pause"});
        return changed.error?err("server_error",500,origin):j({ok:changed.data===true},200,origin);
      }
      if(kind==="cancel"){
        const canceled=await db.rpc("mz_event_session_cancel",{p_session_id:sessionId,p_user_id:uid});
        return canceled.error?err("server_error",500,origin):j({ok:canceled.data===true},200,origin);
      }
      await db.rpc("mz_event_session_heartbeat",{p_session_id:sessionId,p_user_id:uid});
      const awarded=await db.rpc("mz_event_award_session_progress",{p_session_id:sessionId});
      if(awarded.error){console.error("event award failed",awarded.error.message);return err("server_error",500,origin);}
      return j(awarded.data,200,origin);
    }
    if(path==="/event/equip"&&req.method==="POST"){
      const eventId=String(b.eventId||""),avatarId=String(b.avatarId||"");
      if(!UUID_RE.test(eventId)||! /^(cat|fox|rabbit)_(0[1-4])$/.test(avatarId))return err("bad_event_avatar",400,origin);
      const equipped=await db.rpc("mz_event_record_equip",{p_user_id:uid,p_event_id:eventId,p_avatar_id:avatarId});
      if(equipped.error)return err("server_error",500,origin);
      return equipped.data?j({ok:true,avatarId},200,origin):err("event_avatar_locked",403,origin);
    }
    if(req.method==="GET"&&path==="/study-data"){
      const saved=await db.from("study_snapshots").select("payload,revision,updated_at").eq("user_id",uid).maybeSingle();
      if(saved.error){console.error("study snapshot read failed",saved.error.message);return err("server_error",500,origin);}
      return j({payload:saved.data?.payload||null,revision:saved.data?.revision||0,updatedAt:saved.data?.updated_at||null},200,origin);
    }
    if(req.method==="PUT"&&path==="/study-data"){
      const pld=b.payload;
      if(!pld||typeof pld!=="object"||Array.isArray(pld))return err("bad_study_data",400,origin);
      const limits={subjects:300,sessions:20000,exams:3000,tasks:10000,timetable:3000,buddyAnswers:10000,roomExamResults:10000};
      for(const [key,limit] of Object.entries(limits)){
        if(!Array.isArray(pld[key]??[])||(pld[key]??[]).length>limit)return err("bad_study_data",400,origin);
      }
      if(!pld.settings||typeof pld.settings!=="object"||Array.isArray(pld.settings))return err("bad_study_data",400,origin);
      const payload={version:1,subjects:pld.subjects||[],sessions:pld.sessions||[],exams:pld.exams||[],tasks:pld.tasks||[],timetable:pld.timetable||[],buddyAnswers:pld.buddyAnswers||[],roomExamResults:pld.roomExamResults||[],settings:pld.settings};
      if(JSON.stringify(payload).length>1800000)return err("study_data_too_large",413,origin);
      const previous=await db.from("study_snapshots").select("revision").eq("user_id",uid).maybeSingle();
      if(previous.error)return err("server_error",500,origin);
      const saved=await db.from("study_snapshots").upsert({user_id:uid,payload,revision:(Number(previous.data?.revision)||0)+1,updated_at:new Date().toISOString()},{onConflict:"user_id"}).select("revision,updated_at").single();
      if(saved.error){console.error("study snapshot write failed",saved.error.message);return err("server_error",500,origin);}
      return j({ok:true,revision:saved.data.revision,updatedAt:saved.data.updated_at},200,origin);
    }
    if(req.method==="PUT"&&path==="/minutes"){
      const device=String(b.device||""),since=String(b.since||""),days=b.days&&typeof b.days==="object"&&!Array.isArray(b.days)?b.days:{};
      if(!/^[a-z0-9]{8,32}$/.test(device)||!/^\d{4}-\d{2}-\d{2}$/.test(since)||Object.keys(days).length>400)return err("bad_days",400,origin);
      const newest=new Date(Date.now()+86400000).toISOString().slice(0,10),rows=[];
      for(const [day,val] of Object.entries(days)){const n=Number(val);if(!/^\d{4}-\d{2}-\d{2}$/.test(day)||day<since||day>newest||!Number.isFinite(n)||n<0)return err("bad_days",400,origin);if(n>0)rows.push({user_id:uid,device:device,study_day:day,minutes:Math.min(960,Math.floor(n)),updated_at:new Date().toISOString()});}
      const del=await db.from("daily_minutes").delete().eq("user_id",uid).eq("device",device).gte("study_day",since);if(del.error)return err("server_error",500,origin);
      if(rows.length){const up=await db.from("daily_minutes").upsert(rows,{onConflict:"user_id,device,study_day"});if(up.error)return err(/too_many_devices/i.test(up.error.message)?"too_many_devices":"server_error",500,origin);}
      return j({ok:true,saved:rows.length},200,origin);
    }
    if(req.method==="GET"&&(path==="/board"||path==="/board/top")){
      const top=path==="/board/top";
      const period=u.searchParams.get("period")||(top?"all":"week");if(!["week","month","all"].includes(period))return err("bad_period",400,origin);
      const q=top?"":String(u.searchParams.get("q")||"").trim().slice(0,40);
      if(q&&await overLimit("board-search",uid,30,60))return tooMany(60,origin);
      let rows;
      try{
        if(q){const r=await db.rpc("mz_board_rows",{p_period:period,p_limit:100,p_query:q});if(r.error)throw r.error;rows=Array.isArray(r.data)?r.data:[];}
        else rows=await stillOnBoard(await boardRowsCached(period));
      }catch(e){console.error("board failed",String(e&&e.message||e));return err("server_error",500,origin);}
      let blocked;try{blocked=await blockedWith(uid);}catch(e){console.error("board blocks failed",String(e&&e.message||e));return err("server_error",500,origin);}
      const mine=await db.rpc("mz_board_me",{p_user:uid,p_period:period});
      if(mine.error){console.error("board me failed",mine.error.message);return err("server_error",500,origin);}
      const m=Array.isArray(mine.data)&&mine.data[0]?mine.data[0]:null,meRef=m?String(m.board_ref):"";
      const limit=top?Math.max(1,Math.min(10,Number(u.searchParams.get("limit"))||3)):100;
      const entries=rows.filter(x=>String(x.board_ref)===meRef||!blocked.has(x.user_id)).slice(0,limit).map(x=>boardEntry(x,meRef));
      return j({entries,me:m?boardEntry(m,meRef):null},200,origin);
    }
    if(path==="/presence/count"&&req.method==="GET"){
      if(presenceCache&&presenceCache.exp>Date.now())return j({count:presenceCache.count},200,origin);
      const r=await db.rpc("mz_presence_count");
      if(r.error)return err("server_error",500,origin);
      presenceCache={count:Number(r.data)||0,exp:Date.now()+PRESENCE_TTL_MS};
      return j({count:presenceCache.count},200,origin);
    }
    if(path==="/presence/beat"&&req.method==="POST"){
      if(await overLimit("presence",uid,12,60))return tooMany(60,origin);
      const r=await db.rpc("mz_presence_beat",{p_user:uid});
      if(r.error)return /not_on_board/.test(String(r.error.message))?err("not_on_board",409,origin):err("server_error",500,origin);
      return j({ok:true},200,origin);
    }
    // The web app sends DELETE /presence; the /presence/beat spelling is kept for older clients.
    if((path==="/presence"||path==="/presence/beat")&&req.method==="DELETE"){
      const r=await db.rpc("mz_presence_stop",{p_user:uid});
      if(r.error)return err("server_error",500,origin);
      boardCacheClear(); // a finished session changes minutes and the studying-now count
      return j({ok:true},200,origin);
    }

    if(req.method==="GET"&&path==="/rooms/public"){
      const listed=await db.from("rooms").select("id,name,created_at,max_members,created_by").eq("is_public",true).order("created_at",{ascending:false}).limit(60);
      if(listed.error)return err("server_error",500,origin);
      const blocks=await db.from("user_blocks").select("blocker_id,blocked_id").or("blocker_id.eq."+uid+",blocked_id.eq."+uid);
      if(blocks.error)return err("server_error",500,origin);
      const hidden=new Set((blocks.data||[]).map(x=>x.blocker_id===uid?x.blocked_id:x.blocker_id));
      const visible=(listed.data||[]).filter(x=>x.created_by===uid||!hidden.has(x.created_by)),ids=visible.map(x=>x.id);
      const memberships=ids.length?await db.from("room_members").select("room_id,user_id,role").in("room_id",ids).limit(1800):{data:[],error:null};
      if(memberships.error)return err("server_error",500,origin);
      const counts=new Map(),joined=new Set();
      for(const m of memberships.data||[]){counts.set(m.room_id,(counts.get(m.room_id)||0)+1);if(m.user_id===uid)joined.add(m.room_id);}
      return j({rooms:visible.map(x=>({id:x.id,name:x.name,createdAt:x.created_at,members:counts.get(x.id)||0,maxMembers:x.max_members,isPublic:true,joined:joined.has(x.id)}))},200,origin);
    }
    if(req.method==="POST"&&path==="/rooms/public/join"){
      const rid=String(b.roomId||"");
      if(!/^[0-9a-f-]{36}$/i.test(rid))return err("bad_public_room",400,origin);
      const found=await db.from("rooms").select("id,name,max_members,created_at,created_by,is_public").eq("id",rid).eq("is_public",true).maybeSingle();
      if(!found.data||!await notBlocked(uid,found.data.created_by))return err("room_not_found",404,origin);
      const ban=await db.from("room_bans").select("room_id").eq("room_id",rid).eq("user_id",uid).maybeSingle();
      if(ban.data)return err("banned",403,origin);
      const old=await member(rid,uid);
      if(old)return j({room:{id:rid,name:found.data.name,role:old.role}},200,origin);
      const n=await db.from("room_members").select("user_id",{count:"exact",head:true}).eq("room_id",rid);
      const total=await db.from("room_members").select("room_id",{count:"exact",head:true}).eq("user_id",uid);
      if((n.count||0)>=found.data.max_members)return err("room_full",409,origin);
      if((total.count||0)>=10)return err("too_many_rooms",409,origin);
      const ins=await db.from("room_members").insert({room_id:rid,user_id:uid,role:"member"});
      return ins.error?err("server_error",500,origin):j({room:{id:rid,name:found.data.name,role:"member",members:(n.count||0)+1}},200,origin);
    }
    if(req.method==="GET"&&path==="/rooms"){
      const ms=await db.from("room_members").select("room_id,role,joined_at").eq("user_id",uid).order("joined_at");if(ms.error)return err("server_error",500,origin);
      const ids=(ms.data||[]).map(x=>x.room_id),rs=ids.length?await db.from("rooms").select("id,name,created_at").in("id",ids):{data:[],error:null};
      if(rs.error)return err("server_error",500,origin);
      const out=[];for(const m of ms.data||[]){const r=(rs.data||[]).find(x=>x.id===m.room_id);if(!r)continue;const count=await db.from("room_members").select("user_id",{count:"exact",head:true}).eq("room_id",r.id);out.push({id:r.id,name:r.name,createdAt:r.created_at,role:m.role,members:count.count||1});}
      return j({rooms:out},200,origin);
    }
    if(req.method==="POST"&&path==="/rooms"&&await overLimit("room-new", uid, 10, 3600))return tooMany(3600,origin);
    if(req.method==="POST"&&path==="/rooms"){
      const name=clean(b.name,40),isPublic=b.isPublic===true,rawCode=String(b.code||"").trim(),code=normalizeCode(rawCode||(isPublic?newRoomCode():"")),problem=badCode(code);if(!name)return err("bad_room_name",400,origin);if(problem)return err(problem,400,origin);
      const h=await codeHash(code),owned=await db.from("room_members").select("room_id",{count:"exact",head:true}).eq("user_id",uid).eq("role","owner"),joined=await db.from("room_members").select("room_id",{count:"exact",head:true}).eq("user_id",uid);
      if((owned.count||0)>=5)return err("too_many_owned",409,origin);if((joined.count||0)>=10)return err("too_many_rooms",409,origin);
      const r=await db.from("rooms").insert({name:name,invite_code_hash:h,invite_code_encrypted:await encryptRoomCode(code),max_members:30,created_by:uid,is_public:isPublic}).select("id,name,created_at,max_members,is_public").single();
      if(r.error)return err(/duplicate key/i.test(r.error.message)?"room_code_taken":"server_error",409,origin);
      const m=await db.from("room_members").insert({room_id:r.data.id,user_id:uid,role:"owner"});if(m.error){await db.from("rooms").delete().eq("id",r.data.id);return err("server_error",500,origin);}
      return j({room:{id:r.data.id,name:r.data.name,createdAt:r.data.created_at,maxMembers:r.data.max_members,isPublic:!!r.data.is_public,role:"owner",members:1}},201,origin);
    }
    if(req.method==="POST"&&path==="/rooms/join"&&(await overLimit("join-u", uid, 20, 600)||await overLimit("join-ip", clientIp(req), 60, 600)))return tooMany(600,origin);
    if(req.method==="POST"&&path==="/rooms/join"){
      const code=normalizeCode(b.code);if(badCode(code))return err("room_not_found",404,origin);const h=await codeHash(code),r=await db.from("rooms").select("id,name,max_members,created_at").eq("invite_code_hash",h).maybeSingle();if(!r.data)return err("room_not_found",404,origin);
      const ban=await db.from("room_bans").select("room_id").eq("room_id",r.data.id).eq("user_id",uid).maybeSingle();if(ban.data)return err("banned",403,origin);
      const old=await member(r.data.id,uid);if(old)return j({room:{id:r.data.id,name:r.data.name,role:old.role}},200,origin);
      const n=await db.from("room_members").select("user_id",{count:"exact",head:true}).eq("room_id",r.data.id),total=await db.from("room_members").select("room_id",{count:"exact",head:true}).eq("user_id",uid);
      if((n.count||0)>=r.data.max_members)return err("room_full",409,origin);if((total.count||0)>=10)return err("too_many_rooms",409,origin);
      const ins=await db.from("room_members").insert({room_id:r.data.id,user_id:uid,role:"member"});return ins.error?err("server_error",500,origin):j({room:{id:r.data.id,name:r.data.name,role:"member",members:(n.count||0)+1}},200,origin);
    }
    const rm=path.match(/^\/rooms\/([0-9a-f-]{36})(?:\/(.*))?$/i);
    if(rm){
      const rid=rm[1],sub=rm[2]||"";
      if(req.method==="GET"&&sub==="call/poll"){
        await requireRoom(rid,uid);await db.from("room_call_presence").upsert({room_id:rid,user_id:uid,last_seen_at:new Date().toISOString()},{onConflict:"room_id,user_id"});await db.from("room_call_presence").delete().eq("room_id",rid).lt("last_seen_at",new Date(Date.now()-25000).toISOString());
        const pres=await db.from("room_call_presence").select("user_id").eq("room_id",rid).neq("user_id",uid).gte("last_seen_at",new Date(Date.now()-25000).toISOString()),pids=(pres.data||[]).map(x=>x.user_id),profiles=pids.length?await db.from("profiles").select("id,legacy_id,username,display_name").in("id",pids):{data:[]};
        const bl=await db.from("user_blocks").select("blocker_id,blocked_id").or("blocker_id.eq."+uid+",blocked_id.eq."+uid),blocked=new Set((bl.data||[]).map(x=>x.blocker_id===uid?x.blocked_id:x.blocker_id));
        const peers=(profiles.data||[]).filter(x=>!blocked.has(x.id)).map(x=>({id:Number(x.legacy_id),name:x.display_name||x.username,initiator:Number(p.legacy_id)<Number(x.legacy_id)}));
        const after=Math.max(0,Number(u.searchParams.get("after")||0)),sig=await db.from("call_signals").select("id,sender_id,payload").eq("room_id",rid).eq("recipient_id",uid).gt("id",after).order("id").limit(100),senderIds=[...new Set((sig.data||[]).map(x=>x.sender_id))],senders=senderIds.length?await db.from("profiles").select("id,legacy_id").in("id",senderIds):{data:[]},sm=new Map((senders.data||[]).map(x=>[x.id,Number(x.legacy_id)]));
        const signals=(sig.data||[]).filter(x=>!blocked.has(x.sender_id)).map(x=>({id:Number(x.id),from:sm.get(x.sender_id),data:x.payload}));if((sig.data||[]).length)await db.from("call_signals").delete().in("id",sig.data.map(x=>x.id));
        return j({peers:peers,signals:signals,cursor:signals.reduce((n,x)=>Math.max(n,x.id),after),iceServers:[{urls:["stun:stun.l.google.com:19302"]}]},200,origin);
      }
      if(req.method==="POST"&&sub==="call/leave"){await db.from("room_call_presence").delete().eq("room_id",rid).eq("user_id",uid);await db.from("call_signals").delete().eq("room_id",rid).or("sender_id.eq."+uid+",recipient_id.eq."+uid);return j({ok:true},200,origin);}
      if(req.method==="POST"&&sub==="call/signal"){await requireRoom(rid,uid);const to=await legacy(b.to);if(!to||to.id===uid||!b.data||JSON.stringify(b.data).length>65000)return err("bad_signal",400,origin);if(!await member(rid,to.id)||!await notBlocked(uid,to.id))return err("member_not_found",404,origin);const ins=await db.from("call_signals").insert({room_id:rid,sender_id:uid,recipient_id:to.id,payload:b.data});return ins.error?err("server_error",500,origin):j({ok:true},200,origin);}
      const info=await requireRoom(rid,uid),room=info.room,me=info.member;
      if(req.method==="GET"&&!sub){const ms=await members(rid,uid);return j({room:{id:room.id,name:room.name,maxMembers:room.max_members,createdAt:room.created_at,role:me.role,members:ms.length},members:ms},200,origin);}
      if(req.method==="GET"&&sub==="board"){const period=u.searchParams.get("period")||"week";if(!["week","month","all"].includes(period))return err("bad_period",400,origin);const ms=await db.from("room_members").select("user_id,role").eq("room_id",rid),ids=(ms.data||[]).map(x=>x.user_id),sum=await totals(period,ids),ps=ids.length?await db.from("profiles").select("id,legacy_id,username,display_name").in("id",ids):{data:[]},pres=await db.from("room_call_presence").select("user_id").eq("room_id",rid).gte("last_seen_at",new Date(Date.now()-25000).toISOString()),online=new Set((pres.data||[]).map(x=>x.user_id)),bl=await db.from("user_blocks").select("blocker_id,blocked_id").or("blocker_id.eq."+uid+",blocked_id.eq."+uid),blocked=new Set((bl.data||[]).map(x=>x.blocker_id===uid?x.blocked_id:x.blocker_id)),roles=new Map((ms.data||[]).map(x=>[x.user_id,x.role]));
        const entries=(ps.data||[]).filter(x=>x.id===uid||!blocked.has(x.id)).map(x=>({id:Number(x.legacy_id),name:x.display_name||x.username,role:roles.get(x.id)||"member",online:online.has(x.id),minutes:sum.get(x.id)||0,isMe:x.id===uid})).sort((a,b)=>b.minutes-a.minutes||a.name.localeCompare(b.name)).map((x,i,a)=>({...x,rank:i&&a[i-1].minutes===x.minutes?a[i-1].rank:i+1}));
        return j({room:{id:room.id,name:room.name},entries:entries},200,origin);}
      if(req.method==="PATCH"&&!sub){if(me.role!=="owner")return err("not_owner",403,origin);const patch={};if(b.name!==undefined){const n=clean(b.name,40);if(!n)return err("bad_room_name",400,origin);patch.name=n;}if(b.code!==undefined){const c=normalizeCode(b.code),problem=badCode(c);if(problem)return err(problem,400,origin);patch.invite_code_hash=await codeHash(c);patch.invite_code_encrypted=await encryptRoomCode(c);}const up=await db.from("rooms").update(patch).eq("id",rid);return up.error?err("room_code_taken",409,origin):j({room:{id:rid,name:patch.name||room.name,role:"owner"}},200,origin);}
      if(req.method==="POST"&&sub==="leave"){if(me.role==="owner"){const nx=await db.from("room_members").select("user_id").eq("room_id",rid).neq("user_id",uid).order("joined_at").limit(1).maybeSingle();if(nx.data){await db.from("room_members").update({role:"member"}).eq("room_id",rid).eq("user_id",uid);await db.from("rooms").update({created_by:nx.data.user_id}).eq("id",rid);await db.from("room_members").update({role:"owner"}).eq("room_id",rid).eq("user_id",nx.data.user_id);}else{await db.from("rooms").delete().eq("id",rid);return j({ok:true},200,origin);}}await db.from("room_members").delete().eq("room_id",rid).eq("user_id",uid);await db.from("room_call_presence").delete().eq("room_id",rid).eq("user_id",uid);await deleteRoomIfEmpty(rid);return j({ok:true},200,origin);}
      if(req.method==="DELETE"&&!sub){if(me.role!=="owner")return err("not_owner",403,origin);const d=await db.from("rooms").delete().eq("id",rid);return d.error?err("server_error",500,origin):j({ok:true},200,origin);}
      const kick=sub.match(/^members\/(\d+)$/);if(req.method==="DELETE"&&kick){if(me.role!=="owner")return err("not_owner",403,origin);const target=await legacy(kick[1]);if(!target||target.id===uid||!await member(rid,target.id))return err("member_not_found",404,origin);await db.from("room_bans").upsert({room_id:rid,user_id:target.id,banned_at:new Date().toISOString()},{onConflict:"room_id,user_id"});await db.from("room_members").delete().eq("room_id",rid).eq("user_id",target.id);await db.from("room_call_presence").delete().eq("room_id",rid).eq("user_id",target.id);await deleteRoomIfEmpty(rid);return j({ok:true},200,origin);}
    }
    if(path==="/blocks"&&req.method==="GET"){const r=await db.from("user_blocks").select("blocked_id").eq("blocker_id",uid),ids=(r.data||[]).map(x=>x.blocked_id),ps=ids.length?await db.from("profiles").select("id,legacy_id,username,display_name").in("id",ids):{data:[]};return j({blocked:(ps.data||[]).map(x=>({userId:Number(x.legacy_id),name:x.display_name||x.username}))},200,origin);}
    if(path==="/blocks"&&req.method==="POST"){const target=await legacy(b.userId);if(!target||target.id===uid)return err("bad_block",400,origin);const r=await db.from("user_blocks").upsert({blocker_id:uid,blocked_id:target.id},{onConflict:"blocker_id,blocked_id"});return r.error?err("bad_block",400,origin):j({ok:true},200,origin);}
    const ub=path.match(/^\/blocks\/(\d+)$/);if(ub&&req.method==="DELETE"){const target=await legacy(ub[1]);if(target)await db.from("user_blocks").delete().eq("blocker_id",uid).eq("blocked_id",target.id);return j({ok:true},200,origin);}
    if(path==="/reports"&&req.method==="POST"){let target=null;if(b.boardRef!==undefined&&b.boardRef!==null){const ref=String(b.boardRef);if(!UUID_RE.test(ref))return err("bad_report",400,origin);const t=await db.from("profiles").select("id,legacy_id,username,display_name,public_board").eq("board_ref",ref).eq("public_board",true).eq("board_hidden",false).maybeSingle();target=t.data||null;}else target=await legacy(b.userId);const reason=clean(b.reason,300);if(!target||target.id===uid||reason.length<3)return err("bad_report",400,origin);let rid=null;if(b.roomId){rid=String(b.roomId);if(!await member(rid,uid)||!await member(rid,target.id))return err("member_not_found",404,origin);}else if(!target.public_board)return err("member_not_found",404,origin);const r=await db.from("reports").insert({reporter_id:uid,reported_id:target.id,room_id:rid,reason:reason,status:"open"});return r.error?err("server_error",500,origin):j({ok:true},201,origin);}
    return err("not_found",404,origin);
  } catch(e) {
    const m=e instanceof Error?e.message:String(e);
    if(m==="room_not_found")return err(m,404,origin);
    if(/banned/.test(m))return err("banned",403,origin);
    if(/room_full/.test(m))return err("room_full",409,origin);
    if(/too_many_rooms/.test(m))return err("too_many_rooms",409,origin);
    if(/not_owner/.test(m))return err("not_owner",403,origin);
    if(m==="bad_days")return err(m,400,origin);
    return err("server_error",500,origin);
  }
}

