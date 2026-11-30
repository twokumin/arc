const SESSION_DAYS = 90;
const INVITE_HOURS = 1;
const MAX_GROUPS_PER_USER = 50;
const MAX_MEMBERS_PER_GROUP = 100;
const jsonHeaders = {
  'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
  'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
};

function json(data, status = 200, cors = {}) {
  return new Response(JSON.stringify(data), { status, headers: { ...jsonHeaders, ...cors } });
}
function uuid() { return crypto.randomUUID(); }
function randomCode(bytes = 24) {
  const data = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...data)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}
async function digest(value) {
  const bytes = new TextEncoder().encode(value);
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(hash)].map((v) => v.toString(16).padStart(2, '0')).join('');
}
function cleanName(value, max = 40) { return String(value || '').trim().slice(0, max); }
function safeDate(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}
function dateKey(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || '')) return null;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value ? value : null;
}
function timezoneOffset(value) {
  const offset = Number(value ?? 0);
  return Number.isInteger(offset) && Math.abs(offset) <= 840 ? offset : null;
}
async function rateLimit(env, bindingName, key, cors) {
  const limiter = env[bindingName];
  if (!limiter || typeof limiter.limit !== 'function') return json({ error: 'rate_limit_unavailable' }, 503, cors);
  const { success } = await limiter.limit({ key });
  return success ? null : json({ error: 'rate_limited' }, 429, { ...cors, 'retry-after': '60' });
}
function clientIp(request) { return request.headers.get('cf-connecting-ip') || 'unknown'; }

async function auth(request, env) {
  const raw = request.headers.get('authorization') || '';
  const token = raw.startsWith('Bearer ') ? raw.slice(7) : '';
  if (!token) return null;
  return env.DB.prepare(`SELECT users.id, users.display_name FROM sessions
    JOIN users ON users.id = sessions.user_id
    WHERE sessions.token_hash = ? AND sessions.expires_at > ?`)
    .bind(await digest(token), new Date().toISOString()).first();
}
async function member(env, groupId, userId) {
  return env.DB.prepare('SELECT group_id FROM group_members WHERE group_id = ? AND user_id = ?').bind(groupId, userId).first();
}
function pathId(path, prefix) {
  const parts = path.split('/').filter(Boolean);
  return parts[0] === 'v1' && parts[1] === prefix ? parts[2] : null;
}

async function handle(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/$/, '') || '/';
  const origin = request.headers.get('origin') || '';
  const allowed = env.ALLOWED_ORIGIN || 'https://twokumin.github.io';
  const cors = origin === allowed ? {
    'access-control-allow-origin': allowed,
    'access-control-allow-methods': 'GET,POST,PATCH,PUT,DELETE,OPTIONS',
    'access-control-allow-headers': 'content-type,authorization',
    'access-control-max-age': '86400',
    'vary': 'Origin',
  } : {};
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (origin && origin !== allowed) return json({ error: 'origin_not_allowed' }, 403);
  if (path === '/health') return json({ ok: true, service: 'ARC API' }, 200, cors);
  const method = request.method;
  const body = async () => {
    try { return await request.json(); } catch { return null; }
  };

  if (path === '/v1/accounts' && method === 'POST') {
    const limited = await rateLimit(env, 'ACCOUNT_CREATE_LIMITER', `ip:${clientIp(request)}`, cors);
    if (limited) return limited;
    const data = await body();
    const displayName = cleanName(data?.display_name, 24) || 'あなた';
    const userId = uuid();
    const recoveryCode = randomCode(24);
    const sessionToken = randomCode(32);
    const sessionExpiry = new Date(Date.now() + SESSION_DAYS * 86400000).toISOString();
    await env.DB.batch([
      env.DB.prepare('INSERT INTO users (id, display_name, recovery_hash) VALUES (?, ?, ?)').bind(userId, displayName, await digest(recoveryCode)),
      env.DB.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)').bind(await digest(sessionToken), userId, sessionExpiry),
    ]);
    return json({ session_token: sessionToken, recovery_code: recoveryCode, user: { id: userId, display_name: displayName } }, 201, cors);
  }
  if (path === '/v1/recover' && method === 'POST') {
    const limited = await rateLimit(env, 'RECOVERY_LIMITER', `ip:${clientIp(request)}`, cors);
    if (limited) return limited;
    const data = await body();
    const recoveryCode = String(data?.recovery_code || '').trim();
    if (recoveryCode.length < 24) return json({ error: 'invalid_recovery_code' }, 400, cors);
    const existing = await env.DB.prepare('SELECT id, display_name FROM users WHERE recovery_hash = ?').bind(await digest(recoveryCode)).first();
    if (!existing) return json({ error: 'invalid_recovery_code' }, 401, cors);
    const newRecoveryCode = randomCode(24);
    const sessionToken = randomCode(32);
    const expiry = new Date(Date.now() + SESSION_DAYS * 86400000).toISOString();
    await env.DB.batch([
      env.DB.prepare('UPDATE users SET recovery_hash = ? WHERE id = ?').bind(await digest(newRecoveryCode), existing.id),
      env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(existing.id),
      env.DB.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)').bind(await digest(sessionToken), existing.id, expiry),
    ]);
    return json({ session_token: sessionToken, recovery_code: newRecoveryCode, user: existing }, 200, cors);
  }

  const user = await auth(request, env);
  if (!user) return json({ error: 'authentication_required' }, 401, cors);
  if (path === '/v1/session' && method === 'DELETE') {
    const authorization = request.headers.get('authorization') || '';
    const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
    await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ? AND user_id = ?').bind(await digest(token), user.id).run();
    return json({ ok: true }, 200, cors);
  }
  if (path === '/v1/me' && method === 'GET') {
    const groups = await env.DB.prepare(`SELECT g.id, g.name, g.host_user_id, COALESCE(s.enabled, 0) AS sharing_enabled
      FROM groups g JOIN group_members m ON m.group_id = g.id LEFT JOIN member_sharing s ON s.group_id = g.id AND s.user_id = ?
      WHERE m.user_id = ? ORDER BY g.created_at`).bind(user.id, user.id).all();
    return json({ user, groups: groups.results.map((g) => ({ ...g, is_host: g.host_user_id === user.id, sharing_enabled: Boolean(g.sharing_enabled) })) }, 200, cors);
  }
  if (path === '/v1/me' && method === 'PATCH') {
    const data = await body(); const displayName = cleanName(data?.display_name, 24);
    if (!displayName) return json({ error: 'display_name_required' }, 400, cors);
    await env.DB.prepare('UPDATE users SET display_name = ? WHERE id = ?').bind(displayName, user.id).run();
    return json({ user: { id: user.id, display_name: displayName } }, 200, cors);
  }
  if (path === '/v1/groups' && method === 'GET') {
    const result = await env.DB.prepare(`SELECT g.id, g.name, g.host_user_id, g.created_at,
        COALESCE(own_sharing.enabled, 0) AS sharing_enabled,
        members.user_id AS member_id, u.display_name AS member_display_name,
        COALESCE(member_sharing.enabled, 0) AS member_sharing_enabled
      FROM groups g
      JOIN group_members own_members ON own_members.group_id = g.id AND own_members.user_id = ?
      LEFT JOIN member_sharing own_sharing ON own_sharing.group_id = g.id AND own_sharing.user_id = ?
      JOIN group_members members ON members.group_id = g.id
      JOIN users u ON u.id = members.user_id
      LEFT JOIN member_sharing ON member_sharing.group_id = members.group_id AND member_sharing.user_id = members.user_id
      ORDER BY g.created_at, members.joined_at`).bind(user.id, user.id).all();
    const groups = new Map();
    for (const row of result.results) {
      let group = groups.get(row.id);
      if (!group) {
        group = {
          id: row.id, name: row.name, host_user_id: row.host_user_id, created_at: row.created_at,
          sharing_enabled: Boolean(row.sharing_enabled), is_host: row.host_user_id === user.id, members: [],
        };
        groups.set(row.id, group);
      }
      group.members.push({
        id: row.member_id, display_name: row.member_display_name,
        sharing_enabled: Boolean(row.member_sharing_enabled),
      });
    }
    return json({ groups: [...groups.values()] }, 200, cors);
  }
  if (path === '/v1/groups' && method === 'POST') {
    const limited = await rateLimit(env, 'GROUP_CREATE_LIMITER', `user:${user.id}`, cors);
    if (limited) return limited;
    const groups = await env.DB.prepare('SELECT COUNT(*) AS count FROM group_members WHERE user_id = ?').bind(user.id).first();
    if ((groups?.count || 0) >= MAX_GROUPS_PER_USER) return json({ error: 'group_limit_reached' }, 409, cors);
    const data = await body(); const name = cleanName(data?.name, 48);
    if (!name) return json({ error: 'group_name_required' }, 400, cors);
    const id = uuid();
    await env.DB.batch([
      env.DB.prepare('INSERT INTO groups (id, name, host_user_id) VALUES (?, ?, ?)').bind(id, name, user.id),
      env.DB.prepare('INSERT INTO group_members (group_id, user_id) VALUES (?, ?)').bind(id, user.id),
      env.DB.prepare('INSERT INTO member_sharing (group_id, user_id, enabled) VALUES (?, ?, 0)').bind(id, user.id),
    ]);
    return json({ group: { id, name, host_user_id: user.id, sharing_enabled: false, is_host: true, members: [{ id: user.id, display_name: user.display_name, sharing_enabled: false }] } }, 201, cors);
  }
  const groupId = pathId(path, 'groups');
  if (groupId && path === `/v1/groups/${groupId}/invites` && method === 'POST') {
    const group = await env.DB.prepare('SELECT id FROM groups WHERE id = ? AND host_user_id = ?').bind(groupId, user.id).first();
    if (!group) return json({ error: 'host_only' }, 403, cors);
    const code = randomCode(12).toUpperCase();
    const expiresAt = new Date(Date.now() + INVITE_HOURS * 3600000).toISOString();
    await env.DB.prepare('INSERT INTO invites (code_hash, group_id, created_by, expires_at) VALUES (?, ?, ?, ?)').bind(await digest(code), groupId, user.id, expiresAt).run();
    return json({ code, expires_at: expiresAt, uses: 1 }, 201, cors);
  }
  if (groupId && path === `/v1/groups/${groupId}/sharing` && method === 'PATCH') {
    if (!(await member(env, groupId, user.id))) return json({ error: 'not_a_member' }, 403, cors);
    const data = await body(); const enabled = Boolean(data?.enabled);
    await env.DB.prepare(`INSERT INTO member_sharing (group_id, user_id, enabled) VALUES (?, ?, ?)
      ON CONFLICT(group_id, user_id) DO UPDATE SET enabled = excluded.enabled, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`)
      .bind(groupId, user.id, enabled ? 1 : 0).run();
    return json({ sharing_enabled: enabled }, 200, cors);
  }
  if (groupId && path === `/v1/groups/${groupId}/members` && method === 'DELETE') {
    const group = await env.DB.prepare('SELECT host_user_id FROM groups WHERE id = ?').bind(groupId).first();
    if (!group || !(await member(env, groupId, user.id))) return json({ error: 'not_a_member' }, 404, cors);
    if (group.host_user_id === user.id) return json({ error: 'host_cannot_leave' }, 409, cors);
    await env.DB.prepare('DELETE FROM group_members WHERE group_id = ? AND user_id = ?').bind(groupId, user.id).run();
    return json({ ok: true }, 200, cors);
  }
  const memberMatch = path.match(/^\/v1\/groups\/([^/]+)\/members\/([^/]+)$/);
  if (memberMatch && method === 'DELETE') {
    const [, targetGroupId, targetUserId] = memberMatch;
    const group = await env.DB.prepare('SELECT host_user_id FROM groups WHERE id = ?').bind(targetGroupId).first();
    if (!group || group.host_user_id !== user.id) return json({ error: 'host_only' }, 403, cors);
    if (targetUserId === user.id) return json({ error: 'cannot_remove_host' }, 409, cors);
    await env.DB.prepare('DELETE FROM group_members WHERE group_id = ? AND user_id = ?').bind(targetGroupId, targetUserId).run();
    return json({ ok: true }, 200, cors);
  }
  if (groupId && path === `/v1/groups/${groupId}/day` && method === 'GET') {
    if (!(await member(env, groupId, user.id))) return json({ error: 'not_a_member' }, 403, cors);
    const date = dateKey(url.searchParams.get('date')) || new Date().toISOString().slice(0, 10);
    const members = await env.DB.prepare(`SELECT u.id, u.display_name, COALESCE(s.enabled, 0) AS sharing_enabled
      FROM group_members m JOIN users u ON u.id = m.user_id LEFT JOIN member_sharing s ON s.group_id = m.group_id AND s.user_id = m.user_id
      WHERE m.group_id = ? ORDER BY m.joined_at`).bind(groupId).all();
    const offset = timezoneOffset(url.searchParams.get('tz_offset'));
    if (offset === null) return json({ error: 'invalid_timezone_offset' }, 400, cors);
    const localMidnight = new Date(`${date}T00:00:00.000Z`).getTime() + offset * 60000;
    const start = new Date(localMidnight).toISOString();
    const end = new Date(localMidnight + 86400000).toISOString();
    const weekKey = cleanName(url.searchParams.get('week_key'), 10);
    const monthKey = cleanName(url.searchParams.get('month_key'), 7);
    const goals = await env.DB.prepare(`SELECT u.id AS user_id, u.display_name, g.period, g.text FROM group_members m
      JOIN users u ON u.id = m.user_id LEFT JOIN daily_goals g ON g.user_id = u.id AND (
        (g.period = 'day' AND g.period_key = ?) OR (g.period = 'week' AND g.period_key = ?) OR (g.period = 'month' AND g.period_key = ?))
      WHERE m.group_id = ?`).bind(date, weekKey, monthKey, groupId).all();
    let records = [];
    {
      const result = await env.DB.prepare(`SELECT r.id, r.user_id, u.display_name, r.activity_name, r.starts_at, r.ends_at, r.effective, r.edited
        FROM timeline_records r JOIN users u ON u.id = r.user_id JOIN group_members m ON m.user_id = r.user_id AND m.group_id = ?
        JOIN member_sharing s ON s.group_id = m.group_id AND s.user_id = m.user_id AND s.enabled = 1
        WHERE r.starts_at < ? AND r.ends_at > ? ORDER BY r.starts_at`).bind(groupId, end, start).all();
      records = result.results;
    }
    return json({ members: members.results.map((m) => ({ ...m, sharing_enabled: Boolean(m.sharing_enabled) })), goals: goals.results, records }, 200, cors);
  }
  if (path === '/v1/invites/redeem' && method === 'POST') {
    const limited = await rateLimit(env, 'INVITE_REDEEM_LIMITER', `user:${user.id}`, cors);
    if (limited) return limited;
    const data = await body(); const code = String(data?.code || '').trim().toUpperCase();
    if (!code || code.length < 8) return json({ error: 'invalid_invite' }, 400, cors);
    const invite = await env.DB.prepare('SELECT code_hash, group_id, expires_at, used_at FROM invites WHERE code_hash = ?').bind(await digest(code)).first();
    if (!invite || invite.used_at || new Date(invite.expires_at).getTime() <= Date.now()) return json({ error: 'invite_expired_or_used' }, 410, cors);
    if (!(await member(env, invite.group_id, user.id))) {
      const groups = await env.DB.prepare('SELECT COUNT(*) AS count FROM group_members WHERE user_id = ?').bind(user.id).first();
      if ((groups?.count || 0) >= MAX_GROUPS_PER_USER) return json({ error: 'group_limit_reached' }, 409, cors);
      const members = await env.DB.prepare('SELECT COUNT(*) AS count FROM group_members WHERE group_id = ?').bind(invite.group_id).first();
      if ((members?.count || 0) >= MAX_MEMBERS_PER_GROUP) return json({ error: 'group_full' }, 409, cors);
    }
    const result = await env.DB.prepare('UPDATE invites SET used_at = ?, used_by = ? WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?').bind(new Date().toISOString(), user.id, invite.code_hash, new Date().toISOString()).run();
    if (!result.meta.changes) return json({ error: 'invite_expired_or_used' }, 410, cors);
    await env.DB.prepare('INSERT OR IGNORE INTO group_members (group_id, user_id) VALUES (?, ?)').bind(invite.group_id, user.id).run();
    const group = await env.DB.prepare('SELECT id, name, host_user_id FROM groups WHERE id = ?').bind(invite.group_id).first();
    await env.DB.prepare('INSERT OR IGNORE INTO member_sharing (group_id, user_id, enabled) VALUES (?, ?, 0)').bind(group.id, user.id).run();
    return json({ group: { ...group, sharing_enabled: false, is_host: group.host_user_id === user.id } }, 200, cors);
  }
  if (path === '/v1/goals' && method === 'PUT') {
    const data = await body(); const period = ['day', 'week', 'month'].includes(data?.period) ? data.period : null;
    const periodKey = cleanName(data?.period_key, 10); const text = cleanName(data?.text, 120);
    if (!period || !periodKey || !text) return json({ error: 'invalid_goal' }, 400, cors);
    await env.DB.prepare(`INSERT INTO daily_goals (user_id, period, period_key, text) VALUES (?, ?, ?, ?)
      ON CONFLICT(user_id, period, period_key) DO UPDATE SET text = excluded.text, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
      WHERE daily_goals.text IS NOT excluded.text`).bind(user.id, period, periodKey, text).run();
    return json({ ok: true }, 200, cors);
  }
  if (path === '/v1/goals' && method === 'GET') {
    const period = ['day', 'week', 'month'].includes(url.searchParams.get('period')) ? url.searchParams.get('period') : null;
    const periodKey = cleanName(url.searchParams.get('period_key'), 10);
    if (!period || !periodKey) return json({ error: 'invalid_goal_key' }, 400, cors);
    const result = await env.DB.prepare('SELECT text FROM daily_goals WHERE user_id = ? AND period = ? AND period_key = ?').bind(user.id, period, periodKey).first();
    return json({ text: result?.text || '' }, 200, cors);
  }
  if (path === '/v1/records' && method === 'GET') {
    const date = dateKey(url.searchParams.get('date'));
    const from = dateKey(url.searchParams.get('from'));
    const to = dateKey(url.searchParams.get('to'));
    if (!date && (!from || !to)) return json({ error: 'invalid_date' }, 400, cors);
    const offset = timezoneOffset(url.searchParams.get('tz_offset'));
    if (offset === null) return json({ error: 'invalid_timezone_offset' }, 400, cors);
    const firstDay = date || from;
    const lastDay = date || to;
    if ((new Date(`${lastDay}T00:00:00Z`) - new Date(`${firstDay}T00:00:00Z`)) > 366 * 86400000) return json({ error: 'range_too_large' }, 400, cors);
    const localMidnight = new Date(`${firstDay}T00:00:00.000Z`).getTime() + offset * 60000;
    const rangeEnd = new Date(`${lastDay}T00:00:00.000Z`).getTime() + offset * 60000 + 86400000;
    const result = await env.DB.prepare(`SELECT id, activity_name AS name, starts_at AS start, ends_at AS end, effective, edited FROM timeline_records
      WHERE user_id = ? AND starts_at >= ? AND starts_at < ? ORDER BY starts_at`).bind(user.id, new Date(localMidnight).toISOString(), new Date(rangeEnd).toISOString()).all();
    return json({ records: result.results }, 200, cors);
  }
  if (path === '/v1/records' && method === 'PUT') {
    const data = await body(); const start = safeDate(data?.start); const end = safeDate(data?.end); const name = cleanName(data?.name, 80);
    if (!start || !end || end <= start || !name) return json({ error: 'invalid_record' }, 400, cors);
    const id = cleanName(data?.id, 64) || uuid();
    await env.DB.prepare(`INSERT INTO timeline_records (id, user_id, activity_name, starts_at, ends_at, effective, edited)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET activity_name=excluded.activity_name, starts_at=excluded.starts_at,
      ends_at=excluded.ends_at, effective=excluded.effective, edited=excluded.edited, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
      WHERE timeline_records.user_id = ? AND (timeline_records.activity_name IS NOT excluded.activity_name
        OR timeline_records.starts_at IS NOT excluded.starts_at OR timeline_records.ends_at IS NOT excluded.ends_at
        OR timeline_records.effective IS NOT excluded.effective OR timeline_records.edited IS NOT excluded.edited)`)
      .bind(id, user.id, name, start, end, data?.effective === false ? 0 : 1, data?.edited ? 1 : 0, user.id).run();
    return json({ id }, 200, cors);
  }
  if (path === '/v1/likes' && method === 'POST') {
    const data = await body(); const sharing = await env.DB.prepare('SELECT enabled FROM member_sharing WHERE group_id = ? AND user_id = ?').bind(data?.group_id, data?.receiver_id).first();
    if (!sharing?.enabled || !(await member(env, data.group_id, user.id)) || !(await member(env, data.group_id, data.receiver_id))) return json({ error: 'not_allowed' }, 403, cors);
    if (user.id === data.receiver_id) return json({ error: 'self_like' }, 400, cors);
    const today = new Date().toISOString().slice(0, 10);
    const result = await env.DB.prepare(`INSERT OR IGNORE INTO likes (group_id, giver_id, receiver_id, day)
      SELECT ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM likes WHERE receiver_id = ? AND day = ?) < 5`)
      .bind(data.group_id, user.id, data.receiver_id, today, data.receiver_id, today).run();
    if (!result.meta.changes) return json({ error: 'daily_like_limit_or_duplicate' }, 409, cors);
    return json({ ok: true }, 201, cors);
  }
  if (path === '/v1/likes' && method === 'GET') {
    const date = dateKey(url.searchParams.get('date')) || new Date().toISOString().slice(0, 10);
    const result = await env.DB.prepare(`SELECT COUNT(*) AS count FROM likes l JOIN group_members m ON m.group_id = l.group_id AND m.user_id = ?
      WHERE l.receiver_id = ? AND l.day = ?`).bind(user.id, user.id, date).first();
    return json({ count: Math.min(5, result?.count || 0) }, 200, cors);
  }
  return json({ error: 'not_found' }, 404, cors);
}

export default {
  async fetch(request, env) {
    try { return await handle(request, env); }
    catch (error) {
      console.error('ARC API failure', error);
      const origin = request.headers.get('origin') || '';
      const cors = origin === env.ALLOWED_ORIGIN ? { 'access-control-allow-origin': origin, 'vary': 'Origin' } : {};
      return json({ error: 'internal_error' }, 500, cors);
    }
  },
};
