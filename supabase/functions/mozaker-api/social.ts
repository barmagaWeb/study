// F3: ask-to-join, invite links, persistent chat. Returns null when the path is not ours.
const STATUS: Record<string, number> = { banned: 403, not_owner: 403, not_member: 403, room_not_found: 404, request_not_found: 404, invite_invalid: 404, message_not_found: 404, room_full: 409, too_many_rooms: 409, too_many_requests: 409, too_many_invites: 409, already_member: 409, slow_down: 429, bad_message: 400, message_too_long: 400, bad_action: 400 };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Membership cache for the chat poll only (the open chat asks every 2 s, about 30 times a minute per tab).
// Only a positive answer is kept, for a few seconds, per isolate. It never decides anything that changes data
// (posting, deleting, owner actions all read the table), and mz_room_messages_for re-checks membership inside the
// database on every poll, so a member who was just removed can see nothing new even while the entry is still warm.
export const MEMBER_CACHE_TTL_MS = 10000, MEMBER_CACHE_MAX = 5000;
const memberCache = new Map<string, { role: string; exp: number }>();
export const memberCacheClear = () => memberCache.clear();

export async function social({ req, u, path, b, uid, origin, db, j, err, hash, random, overLimit, tooMany, clientIp, site }: any): Promise<Response | null> {
  const M = req.method;
  const fail = (c: string) => err(Object.hasOwn(STATUS, c) ? c : "server_error", STATUS[c] || 500, origin);
  const must = (r: any) => { if (r.error) throw new Error(r.error.message); return r.data; };
  const role = async (room: string, user = uid) => must(await db.from("room_members").select("role").eq("room_id", room).eq("user_id", user).maybeSingle())?.role;
  const roleCached = async (room: string) => {
    const key = room + ":" + uid, now = Date.now(), hit = memberCache.get(key);
    if (hit && hit.exp > now) return hit.role;
    const found = await role(room);
    if (found) {
      if (memberCache.size >= MEMBER_CACHE_MAX) memberCache.clear();
      memberCache.set(key, { role: found, exp: now + MEMBER_CACHE_TTL_MS });
    } else memberCache.delete(key);
    return found;
  };
  const blocked = async () => new Set((must(await db.from("user_blocks").select("blocker_id,blocked_id").or(`blocker_id.eq.${uid},blocked_id.eq.${uid}`)) || []).map((x: any) => x.blocker_id === uid ? x.blocked_id : x.blocker_id));
  const ask = async (room: string) => {
    if (await overLimit("req-u", uid, 20, 600)) return tooMany(600, origin);
    const r = await db.from("room_join_requests").insert({ room_id: room, user_id: uid, message: String(b.message || "").normalize("NFC").trim().slice(0, 200) || null });
    return r.error && r.error.code !== "23505" ? fail(r.error.message) : j({ status: "requested" }, 202, origin);
  };

  if (M === "POST" && path === "/rooms/public/join") {
    const id = String(b.roomId || "");
    if (!UUID.test(id)) return null;
    const room = must(await db.from("rooms").select("created_by,join_mode").eq("id", id).eq("is_public", true).maybeSingle());
    if (room?.join_mode !== "approval" || await role(id)) return null;
    return (await blocked()).has(room.created_by) ? fail("room_not_found") : ask(id);
  }
  if (M === "GET" && path === "/rooms/requests/mine") {
    const rows = must(await db.from("room_join_requests").select("id,room_id,created_at").eq("user_id", uid).eq("status", "pending")) || [];
    return j({ requests: rows.map((x: any) => ({ id: x.id, roomId: x.room_id, createdAt: x.created_at })) }, 200, origin);
  }
  if (M === "POST" && path === "/rooms/invites/redeem") {
    if (await overLimit("redeem-u", uid, 20, 600) || await overLimit("redeem-ip", clientIp(req), 60, 600)) return tooMany(600, origin);
    const r = await db.rpc("mz_redeem_room_invite", { p_token_hash: await hash(String(b.token || "")), p_user: uid });
    if (r.error) return fail(r.error.message);
    const room = must(await db.from("rooms").select("id,name").eq("id", r.data).single());
    return j({ room: { ...room, role: await role(room.id) } }, 200, origin);
  }

  const m = path.match(/^\/rooms\/([0-9a-f-]{36})(?:\/(.*))?$/i);
  if (!m || !UUID.test(m[1])) return null;
  const id = m[1], sub = m[2] || "";

  if (M === "POST" && sub === "requests") {
    const room = must(await db.from("rooms").select("is_public,join_mode").eq("id", id).maybeSingle());
    if (!room?.is_public) return fail("room_not_found");
    return room.join_mode === "approval" ? ask(id) : fail("bad_action");
  }
  if (M === "DELETE" && sub === "requests/mine") {
    const rows = must(await db.from("room_join_requests").update({ status: "cancelled", decided_at: new Date().toISOString() }).eq("room_id", id).eq("user_id", uid).eq("status", "pending").select("id"));
    return rows?.length ? j({ ok: true }, 200, origin) : fail("request_not_found");
  }

  const decide = sub.match(/^requests\/([^/]+)$/), revoke = sub.match(/^invites\/([^/]+)$/), remove = sub.match(/^messages\/(\d+)$/);
  const mode = M === "PATCH" && !sub && b.joinMode !== undefined;
  if (!(mode || decide || remove || revoke || ["requests", "invites", "messages"].includes(sub))) return null;
  const mine = sub === "messages" && M === "GET" ? await roleCached(id) : await role(id);
  if (!mine) return fail("room_not_found");
  const owner = mine === "owner";

  if (sub === "messages" && M === "GET") {
    // The open chat polls every 2 s (about 30 a minute per tab); this leaves room for several tabs and blocks scripted floods.
    if (await overLimit("msg-read", uid, 150, 60)) return tooMany(60, origin);
    const after = Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.trunc(Number(u.searchParams.get("after")) || 0)));
    const rows = must(await db.rpc("mz_room_messages_for", { p_room: id, p_viewer: uid, p_after: after, p_limit: Math.trunc(Number(u.searchParams.get("limit")) || 50) })) || [];
    return j({ messages: rows.map((x: any) => ({ id: Number(x.id), userId: Number(x.user_legacy_id), name: x.author_name, body: x.body, createdAt: x.created_at })) }, 200, origin);
  }
  if (sub === "messages" && M === "POST") {
    const text = String(b.text || "");
    // The database allows 500 characters after cleaning and 20 a minute per room; this bounds the payload and all rooms together.
    if (text.length > 2000) return fail("message_too_long");
    if (await overLimit("msg-post", uid, 40, 60)) return tooMany(60, origin);
    const r = await db.rpc("mz_post_room_message", { p_room: id, p_user: uid, p_body: text });
    if (r.error?.message === "slow_down") return j({ error: "slow_down", retryAfterSeconds: 60 }, 429, origin);
    return r.error ? fail(r.error.message) : j({ id: Number(r.data) }, 201, origin);
  }
  if (remove && M === "DELETE") {
    let q = db.from("room_messages").update({ deleted_at: new Date().toISOString(), deleted_by: uid }).eq("room_id", id).eq("id", remove[1]).is("deleted_at", null);
    if (!owner) q = q.eq("user_id", uid);
    return must(await q.select("id"))?.length ? j({ ok: true }, 200, origin) : fail("message_not_found");
  }

  if (!owner) return fail("not_owner");
  if (mode) {
    if (!["open", "approval"].includes(b.joinMode)) return fail("bad_action");
    const rows = must(await db.from("rooms").update({ join_mode: b.joinMode }).eq("id", id).eq("is_public", true).select("id"));
    if (!rows?.length) return fail("bad_action");
    return b.name === undefined && b.code === undefined ? j({ ok: true, joinMode: b.joinMode }, 200, origin) : null;
  }
  if (sub === "requests" && M === "GET") {
    const hide = await blocked();
    const rows = (must(await db.from("room_join_requests").select("id,user_id,message,created_at").eq("room_id", id).eq("status", "pending").order("created_at")) || []).filter((x: any) => !hide.has(x.user_id));
    const people = rows.length ? must(await db.from("profiles").select("id,username,display_name").in("id", rows.map((x: any) => x.user_id))) : [];
    const names = new Map(people.map((x: any) => [x.id, x.display_name || x.username]));
    return j({ requests: rows.map((x: any) => ({ id: x.id, name: names.get(x.user_id), message: x.message, createdAt: x.created_at })) }, 200, origin);
  }
  if (decide && M === "POST") {
    if (!["approve", "decline"].includes(b.action)) return fail("bad_action");
    const row = UUID.test(decide[1]) && must(await db.from("room_join_requests").select("id").eq("id", decide[1]).eq("room_id", id).maybeSingle());
    if (!row) return fail("request_not_found");
    const r = await db.rpc("mz_decide_join_request", { p_request: decide[1], p_actor: uid, p_approve: b.action === "approve" });
    return r.error ? fail(r.error.message) : j({ status: r.data }, 200, origin);
  }
  if (sub === "invites" && M === "POST") {
    const hours = Number(b.expiresInHours ?? 48), max = b.maxUses ?? null;
    if (!Number.isInteger(hours) || hours < 1 || hours > 168 || (max !== null && (!Number.isInteger(max) || max < 1 || max > 30))) return fail("bad_action");
    if (await overLimit("inv-u", uid, 20, 600)) return tooMany(600, origin);
    const token = random(), expiresAt = new Date(Date.now() + hours * 3600000 - 60000).toISOString();
    const r = await db.from("room_invites").insert({ room_id: id, created_by: uid, token_hash: await hash(token), expires_at: expiresAt, max_uses: max }).select("id").single();
    return r.error ? fail(r.error.message) : j({ id: r.data.id, token, link: `${site}/?invite=${token}`, expiresAt }, 201, origin);
  }
  if (sub === "invites" && M === "GET") {
    const rows = must(await db.from("room_invites").select("id,expires_at,uses,max_uses,revoked_at").eq("room_id", id).order("created_at", { ascending: false }).limit(50)) || [];
    return j({ invites: rows.map((x: any) => ({ id: x.id, expiresAt: x.expires_at, uses: x.uses, maxUses: x.max_uses, revoked: !!x.revoked_at })) }, 200, origin);
  }
  if (revoke && M === "DELETE") {
    if (!UUID.test(revoke[1])) return fail("invite_invalid");
    const rows = must(await db.from("room_invites").update({ revoked_at: new Date().toISOString() }).eq("room_id", id).eq("id", revoke[1]).select("id"));
    return rows?.length ? j({ ok: true }, 200, origin) : fail("invite_invalid");
  }
  return null;
}
