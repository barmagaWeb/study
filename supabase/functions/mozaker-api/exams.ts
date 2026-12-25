// Room exams. Every permission check and all grading happen here, on the server.
// The client never receives a correct answer before it is allowed to see it.
//
// Plain JavaScript on purpose (same style as index.ts), so the same file can be
// exercised by the Node test suite with an in-memory database.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHOW = ["never", "after_submit", "after_close"];
const VISIBILITY = ["own_only", "all_after_close"];

export const LIMITS = {
  maxQuestions: 100,
  minOptions: 2,
  maxOptions: 6,
  maxExamsPerRoom: 30,
  maxBody: 262144,
  graceMs: 5000, // answers saved this long after the deadline still count (network delay)
};

const round2 = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const iso = ms => new Date(ms).toISOString();

// Validates an exam payload (create and update). Returns { error, status? } or { value }.
export function validateExam(b, clean) {
  if (JSON.stringify(b).length > LIMITS.maxBody) return { error: "too_large", status: 413 };
  const title = typeof b.title === "string" ? clean(b.title, 80) : "";
  const subject = typeof b.subject === "string" ? clean(b.subject, 60) : "";
  if (!title) return { error: "bad_exam_title" };
  const durationMinutes = Number(b.durationMinutes);
  if (!Number.isInteger(durationMinutes) || durationMinutes < 1 || durationMinutes > 600) return { error: "bad_duration" };
  const totalPoints = round2(b.totalPoints);
  if (!Number.isFinite(totalPoints) || totalPoints <= 0 || totalPoints > 10000) return { error: "bad_total" };
  const showAnswers = b.showAnswers === undefined ? "after_close" : b.showAnswers;
  if (!SHOW.includes(showAnswers)) return { error: "bad_show_answers" };
  const resultsVisibility = b.resultsVisibility === undefined ? "own_only" : b.resultsVisibility;
  if (!VISIBILITY.includes(resultsVisibility)) return { error: "bad_visibility" };
  if (!Array.isArray(b.questions) || b.questions.length < 1 || b.questions.length > LIMITS.maxQuestions) return { error: "bad_questions" };
  const questions = [];
  let sum = 0;
  for (const q of b.questions) {
    if (!q || typeof q !== "object" || typeof q.prompt !== "string") return { error: "bad_questions" };
    const prompt = clean(q.prompt, 1000);
    if (!prompt) return { error: "bad_questions" };
    if (!Array.isArray(q.options) || q.options.length < LIMITS.minOptions || q.options.length > LIMITS.maxOptions) return { error: "bad_options" };
    if (q.options.some(o => typeof o !== "string")) return { error: "bad_options" };
    const options = q.options.map(o => clean(o, 300));
    if (options.some(o => !o) || new Set(options.map(o => o.toLowerCase())).size !== options.length) return { error: "bad_options" };
    const correctIndex = Number(q.correctIndex);
    if (!Number.isInteger(correctIndex) || correctIndex < 0 || correctIndex >= options.length) return { error: "bad_correct" };
    const points = round2(q.points);
    if (!Number.isFinite(points) || points <= 0 || points > 1000) return { error: "bad_points" };
    sum += points;
    questions.push({ prompt, options, correctIndex, points });
  }
  if (Math.abs(round2(sum) - totalPoints) > 0.001) return { error: "points_mismatch" };
  return { value: { title, subject, durationMinutes, totalPoints, showAnswers, resultsVisibility, questions } };
}

export async function examRoute(c) {
  const { db, method, path, b, uid, origin, j, err, clean, member } = c;
  const now = c.now || Date.now;
  const E = (code, status) => err(code, status, origin);
  const R = (x, status) => j(x, status, origin);
  const must = r => { if (r && r.error) throw new Error("server_error"); return r; };

  const roomMatch = path.match(/^\/rooms\/([^/]+)\/exams$/i);
  const examMatch = path.match(/^\/exams\/([^/]+)(?:\/(attempt\/answers|attempt\/submit|attempt|publish|close|results))?$/i);
  if (!roomMatch && !examMatch) return null;

  /* ----- shared helpers ----- */

  const questionsOf = async examId => must(await db.from("room_exam_questions").select("id,position,prompt,options,points").eq("exam_id", examId).order("position")).data || [];
  const keysOf = async ids => {
    const map = new Map();
    if (!ids.length) return map;
    for (const k of must(await db.from("room_exam_keys").select("question_id,correct_index").in("question_id", ids)).data || []) map.set(k.question_id, k.correct_index);
    return map;
  };
  const answersOf = async attemptId => {
    const map = new Map();
    for (const a of must(await db.from("room_exam_answers").select("question_id,chosen_index").eq("attempt_id", attemptId)).data || []) map.set(a.question_id, a.chosen_index);
    return map;
  };
  const attemptOf = async (examId, userId) => must(await db.from("room_exam_attempts").select("*").eq("exam_id", examId).eq("user_id", userId).maybeSingle()).data;
  const publicQuestion = q => ({ id: q.id, position: q.position, prompt: q.prompt, options: q.options, points: Number(q.points) });
  const attemptView = a => a ? {
    id: a.id, status: a.status, startedAt: a.started_at, deadlineAt: a.deadline_at, submittedAt: a.submitted_at,
    score: a.score === null || a.score === undefined ? null : Number(a.score),
    maxScore: a.max_score === null || a.max_score === undefined ? null : Number(a.max_score),
  } : null;
  const examView = (ex, qCount, owner) => ({
    id: ex.id, roomId: ex.room_id, title: ex.title, subject: ex.subject, durationMinutes: ex.duration_minutes,
    totalPoints: Number(ex.total_points), status: ex.status, questionCount: qCount,
    showAnswers: ex.show_answers, resultsVisibility: ex.results_visibility,
    publishedAt: ex.published_at, closedAt: ex.closed_at, createdAt: ex.created_at, canManage: owner,
  });

  // Grades the saved answers. Only the server ever reads the keys table.
  const grade = async (exam, attemptId) => {
    const qs = await questionsOf(exam.id), keys = await keysOf(qs.map(q => q.id)), ans = await answersOf(attemptId);
    let score = 0;
    for (const q of qs) if (ans.has(q.id) && ans.get(q.id) === keys.get(q.id)) score += Number(q.points);
    return round2(score);
  };

  // Moves an in-progress attempt to a final state. Safe to call twice: only one call can win.
  const finalize = async (exam, attempt, status) => {
    if (attempt.status !== "in_progress") return attempt;
    const score = await grade(exam, attempt.id);
    const at = Math.min(now(), new Date(attempt.deadline_at).getTime());
    must(await db.from("room_exam_attempts")
      .update({ status, submitted_at: iso(at), score, max_score: Number(exam.total_points) })
      .eq("id", attempt.id).eq("status", "in_progress"));
    return must(await db.from("room_exam_attempts").select("*").eq("id", attempt.id).maybeSingle()).data;
  };

  // An attempt whose time ran out is finalized the first time anyone touches it afterwards.
  const settle = async (exam, attempt) => {
    if (attempt && attempt.status === "in_progress" && now() > new Date(attempt.deadline_at).getTime()) return finalize(exam, attempt, "expired");
    return attempt;
  };

  const canReveal = (exam, attempt) => !!attempt && attempt.status !== "in_progress"
    && (exam.show_answers === "after_submit" || (exam.show_answers === "after_close" && exam.status === "closed"));

  const loadAccess = async examId => {
    if (!UUID.test(examId)) return null;
    const ex = must(await db.from("room_exams").select("*").eq("id", examId).maybeSingle()).data;
    if (!ex) return null;
    const mem = await member(ex.room_id, uid);
    if (!mem) return null; // not in the room: the exam does not exist for this person
    const owner = mem.role === "owner";
    if (ex.status === "draft" && !owner) return null;
    return { exam: ex, owner };
  };

  const saveAnswers = async (exam, attempt, map) => {
    if (!map || typeof map !== "object" || Array.isArray(map)) return { error: "bad_answers" };
    const entries = Object.entries(map);
    if (entries.length > LIMITS.maxQuestions) return { error: "bad_answers" };
    const qs = await questionsOf(exam.id), byId = new Map(qs.map(q => [q.id, q]));
    const rows = [], clear = [];
    for (const [qid, val] of entries) {
      const q = byId.get(qid);
      if (!q) return { error: "bad_answers" };
      if (val === null) { clear.push(qid); continue; }
      if (!Number.isInteger(val) || val < 0 || val >= q.options.length) return { error: "bad_answers" };
      rows.push({ attempt_id: attempt.id, question_id: qid, chosen_index: val, saved_at: iso(now()) });
    }
    if (rows.length) must(await db.from("room_exam_answers").upsert(rows, { onConflict: "attempt_id,question_id" }));
    if (clear.length) must(await db.from("room_exam_answers").delete().eq("attempt_id", attempt.id).in("question_id", clear));
    return { saved: rows.length + clear.length };
  };

  const insertQuestions = async (examId, questions) => {
    const qRows = questions.map((q, i) => ({ id: crypto.randomUUID(), exam_id: examId, position: i + 1, prompt: q.prompt, options: q.options, points: q.points }));
    must(await db.from("room_exam_questions").insert(qRows));
    must(await db.from("room_exam_keys").insert(qRows.map((r, i) => ({ question_id: r.id, correct_index: questions[i].correctIndex }))));
  };

  /* ----- /rooms/:id/exams ----- */

  if (roomMatch) {
    const rid = roomMatch[1];
    if (!UUID.test(rid)) return E("room_not_found", 404);
    const mem = await member(rid, uid);
    if (!mem) return E("room_not_found", 404);
    const owner = mem.role === "owner";

    if (method === "GET") {
      let rows = must(await db.from("room_exams").select("*").eq("room_id", rid).order("created_at", { ascending: false })).data || [];
      if (!owner) rows = rows.filter(x => x.status !== "draft");
      const ids = rows.map(x => x.id), counts = new Map(), mine = new Map();
      if (ids.length) {
        for (const q of must(await db.from("room_exam_questions").select("exam_id").in("exam_id", ids)).data || []) counts.set(q.exam_id, (counts.get(q.exam_id) || 0) + 1);
        for (const a of must(await db.from("room_exam_attempts").select("*").in("exam_id", ids).eq("user_id", uid)).data || []) mine.set(a.exam_id, a);
      }
      const out = [];
      for (const ex of rows) {
        const attempt = await settle(ex, mine.get(ex.id));
        out.push({ ...examView(ex, counts.get(ex.id) || 0, owner), myAttempt: attemptView(attempt) });
      }
      return R({ exams: out, serverNow: iso(now()) });
    }

    if (method === "POST") {
      if (!owner) return E("not_owner", 403);
      const v = validateExam(b, clean);
      if (v.error) return E(v.error, v.status || 400);
      const clientId = b.clientId === undefined ? null : String(b.clientId);
      if (clientId !== null && !UUID.test(clientId)) return E("bad_client_id", 400);
      if (clientId) { // a retried request returns the exam that the first one created
        const again = must(await db.from("room_exams").select("*").eq("room_id", rid).eq("client_id", clientId).maybeSingle()).data;
        if (again) return R({ exam: examView(again, v.value.questions.length, true) }, 200);
      }
      const total = must(await db.from("room_exams").select("id", { count: "exact", head: true }).eq("room_id", rid));
      if ((total.count || 0) >= LIMITS.maxExamsPerRoom) return E("too_many_exams", 409);
      const created = await db.from("room_exams").insert({
        room_id: rid, created_by: uid, client_id: clientId, title: v.value.title, subject: v.value.subject,
        duration_minutes: v.value.durationMinutes, total_points: v.value.totalPoints, status: "draft",
        show_answers: v.value.showAnswers, results_visibility: v.value.resultsVisibility,
      }).select("*").single();
      if (created.error || !created.data) return E("server_error", 500);
      try { await insertQuestions(created.data.id, v.value.questions); }
      catch { await db.from("room_exams").delete().eq("id", created.data.id); return E("server_error", 500); }
      return R({ exam: examView(created.data, v.value.questions.length, true) }, 201);
    }
    return E("not_found", 404);
  }

  /* ----- /exams/:id[/...] ----- */

  const access = await loadAccess(examMatch[1]);
  if (!access) return E("exam_not_found", 404);
  const { exam, owner } = access, sub = examMatch[2] || "";

  if (!sub && method === "GET") {
    const qs = await questionsOf(exam.id);
    if (owner) { // the owner reviews the key
      const keys = await keysOf(qs.map(q => q.id));
      return R({ exam: examView(exam, qs.length, true), questions: qs.map(q => ({ ...publicQuestion(q), correctIndex: keys.get(q.id) ?? null })), serverNow: iso(now()) });
    }
    const attempt = await settle(exam, await attemptOf(exam.id, uid));
    if (!attempt) return R({ exam: examView(exam, qs.length, false), attempt: null, questions: null, answers: {}, serverNow: iso(now()) });
    const ans = await answersOf(attempt.id), answers = Object.fromEntries(ans);
    if (attempt.status === "in_progress") {
      return R({ exam: examView(exam, qs.length, false), attempt: attemptView(attempt), questions: qs.map(publicQuestion), answers, serverNow: iso(now()) });
    }
    const reveal = canReveal(exam, attempt), keys = reveal ? await keysOf(qs.map(q => q.id)) : null;
    return R({
      exam: examView(exam, qs.length, false), attempt: attemptView(attempt), answers, serverNow: iso(now()), answersShown: reveal,
      questions: qs.map(q => reveal ? { ...publicQuestion(q), correctIndex: keys.get(q.id) ?? null } : publicQuestion(q)),
    });
  }

  if (!sub && method === "PUT") {
    if (!owner) return E("not_owner", 403);
    if (exam.status !== "draft") return E("exam_locked", 409);
    const v = validateExam(b, clean);
    if (v.error) return E(v.error, v.status || 400);
    must(await db.from("room_exams").update({
      title: v.value.title, subject: v.value.subject, duration_minutes: v.value.durationMinutes, total_points: v.value.totalPoints,
      show_answers: v.value.showAnswers, results_visibility: v.value.resultsVisibility, updated_at: iso(now()),
    }).eq("id", exam.id).eq("status", "draft"));
    must(await db.from("room_exam_questions").delete().eq("exam_id", exam.id)); // keys go with them
    await insertQuestions(exam.id, v.value.questions);
    const fresh = must(await db.from("room_exams").select("*").eq("id", exam.id).maybeSingle()).data;
    return R({ exam: examView(fresh, v.value.questions.length, true) });
  }

  if (!sub && method === "DELETE") {
    if (!owner) return E("not_owner", 403);
    must(await db.from("room_exams").delete().eq("id", exam.id));
    return R({ ok: true });
  }

  if (sub === "publish" && method === "POST") {
    if (!owner) return E("not_owner", 403);
    if (exam.status === "published") return R({ exam: examView(exam, (await questionsOf(exam.id)).length, true) }); // retry-safe
    if (exam.status !== "draft") return E("exam_locked", 409);
    const qs = await questionsOf(exam.id);
    if (!qs.length) return E("bad_questions", 400);
    const sum = round2(qs.reduce((n, q) => n + Number(q.points), 0));
    if (Math.abs(sum - Number(exam.total_points)) > 0.001) return E("points_mismatch", 400);
    must(await db.from("room_exams").update({ status: "published", published_at: iso(now()), updated_at: iso(now()) }).eq("id", exam.id).eq("status", "draft"));
    const fresh = must(await db.from("room_exams").select("*").eq("id", exam.id).maybeSingle()).data;
    return R({ exam: examView(fresh, qs.length, true) });
  }

  if (sub === "close" && method === "POST") {
    if (!owner) return E("not_owner", 403);
    if (exam.status === "draft") return E("exam_not_published", 409);
    if (exam.status === "published") {
      must(await db.from("room_exams").update({ status: "closed", closed_at: iso(now()), updated_at: iso(now()) }).eq("id", exam.id).eq("status", "published"));
      const open = must(await db.from("room_exam_attempts").select("*").eq("exam_id", exam.id).eq("status", "in_progress")).data || [];
      for (const a of open) await finalize({ ...exam, status: "closed" }, a, "expired");
    }
    const fresh = must(await db.from("room_exams").select("*").eq("id", exam.id).maybeSingle()).data;
    return R({ exam: examView(fresh, (await questionsOf(exam.id)).length, true) });
  }

  if (sub === "attempt" && method === "POST") {
    if (owner) return E("owner_cannot_attempt", 403);
    let attempt = await settle(exam, await attemptOf(exam.id, uid));
    if (!attempt) {
      if (exam.status !== "published") return E("exam_closed", 409);
      const start = now();
      const ins = await db.from("room_exam_attempts").insert({
        exam_id: exam.id, user_id: uid, started_at: iso(start), deadline_at: iso(start + exam.duration_minutes * 60000), status: "in_progress",
      }).select("*").single();
      attempt = ins.error ? await attemptOf(exam.id, uid) : ins.data; // lost a race with a double tap: use the winner
      if (!attempt) return E("server_error", 500);
    }
    const qs = await questionsOf(exam.id);
    if (attempt.status !== "in_progress") return R({ attempt: attemptView(attempt), questions: null, answers: {}, serverNow: iso(now()) });
    return R({ attempt: attemptView(attempt), questions: qs.map(publicQuestion), answers: Object.fromEntries(await answersOf(attempt.id)), serverNow: iso(now()) });
  }

  if (sub === "attempt/answers" && method === "PUT") {
    if (owner) return E("owner_cannot_attempt", 403);
    let attempt = await attemptOf(exam.id, uid);
    if (!attempt) return E("no_attempt", 404);
    if (attempt.status !== "in_progress") return E("attempt_over", 409);
    if (now() > new Date(attempt.deadline_at).getTime() + LIMITS.graceMs) {
      attempt = await finalize(exam, attempt, "expired");
      return j({ error: "attempt_over", attempt: attemptView(attempt) }, 409, origin);
    }
    const r = await saveAnswers(exam, attempt, b.answers);
    if (r.error) return E(r.error, 400);
    return R({ ok: true, saved: r.saved, serverNow: iso(now()) });
  }

  if (sub === "attempt/submit" && method === "POST") {
    if (owner) return E("owner_cannot_attempt", 403);
    let attempt = await attemptOf(exam.id, uid);
    if (!attempt) return E("no_attempt", 404);
    if (attempt.status === "in_progress") {
      const inTime = now() <= new Date(attempt.deadline_at).getTime() + LIMITS.graceMs;
      if (inTime && b.answers !== undefined) { // answers that were still queued on the device
        const r = await saveAnswers(exam, attempt, b.answers);
        if (r.error) return E(r.error, 400);
      }
      attempt = await finalize(exam, attempt, inTime ? "submitted" : "expired"); // the auto-submit at 0:00 arrives a moment late: still on time
    }
    return R({ attempt: attemptView(attempt), answersShown: canReveal(exam, attempt) });
  }

  if (sub === "results" && method === "GET") {
    const mine = await settle(exam, await attemptOf(exam.id, uid));
    const wide = owner || (exam.results_visibility === "all_after_close" && exam.status === "closed");
    const base = { exam: examView(exam, 0, owner), mine: attemptView(mine), serverNow: iso(now()) };
    if (!wide) return R({ ...base, results: null });
    if (exam.status === "published") { // finalize anyone whose time is up so the numbers are final
      const open = must(await db.from("room_exam_attempts").select("*").eq("exam_id", exam.id).eq("status", "in_progress")).data || [];
      for (const a of open) await settle(exam, a);
    }
    const attempts = (must(await db.from("room_exam_attempts").select("*").eq("exam_id", exam.id)).data || []);
    const ids = attempts.map(a => a.user_id);
    const people = new Map();
    if (ids.length) for (const p of must(await db.from("profiles").select("id,legacy_id,username,display_name").in("id", ids)).data || []) people.set(p.id, p);
    const members = must(await db.from("room_members").select("user_id", { count: "exact", head: true }).eq("room_id", exam.room_id));
    const rows = attempts.map(a => {
      const p = people.get(a.user_id) || {};
      return { userId: Number(p.legacy_id) || 0, name: p.display_name || p.username || "", isMe: a.user_id === uid, ...attemptView(a) };
    }).filter(r => owner || r.status !== "in_progress").sort((x, y) => (y.score ?? -1) - (x.score ?? -1));
    const done = rows.filter(r => r.status !== "in_progress" && r.score !== null);
    const results = {
      participants: rows.length, finished: done.length, membersCount: members.count || 0,
      average: done.length ? round2(done.reduce((n, r) => n + r.score, 0) / done.length) : null,
      rows: rows.map(r => owner ? r : { userId: r.userId, name: r.name, isMe: r.isMe, status: r.status, score: r.score, maxScore: r.maxScore }),
    };
    return R({ ...base, results });
  }

  return E("not_found", 404);
}
