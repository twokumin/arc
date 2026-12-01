import { sendWebPush } from './web-push.js';
import { scoreArc } from '../../arc-scoring.js';

const SESSION_DAYS = 90;
const INVITE_HOURS = 1;
const PRESENCE_HOURS = 6;
const MAX_GROUPS_PER_USER = 50;
const MAX_MEMBERS_PER_GROUP = 100;
const MAX_PUSH_SUBSCRIPTIONS = 2000;
const MAX_GROUP_PUSH_RECIPIENTS = 50;
const jsonHeaders = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };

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
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value ? null : value;
}
function notificationText(value, max) {
  return String(value || '').normalize('NFKC')
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, ' ')
    .replace(/\b(?:https?:\/\/|www\.)\S+/giu, '(リンク省略)')
    .replace(/\s+/gu, ' ').trim().slice(0, max);
}
function activityStartMessage(displayName, activity, firstMorning = false) {
  if (firstMorning) return {
    title: `${displayName}が今日の活動を開始した！！`,
    body: '仲間の頑張りをのぞいてみよう',
  };
  return {
    title: `${displayName}が活動を開始`,
    body: `${displayName}が「${activity}」を始めました。`,
  };
}
async function rateLimit(env, bindingName, key, cors) {
  const limiter = env[bindingName];
  if (!limiter || typeof limiter.limit !== 'function') return json({ error: 'rate_limit_unavailable' }, 503, cors);
  const { success } = await limiter.limit({ key });
  return success ? null : json({ error: 'rate_limited' }, 429, { ...cors, 'retry-after': '60' });
}
function clientIp(request) { return request.headers.get('cf-connecting-ip') || 'unknown'; }
function validPushEndpoint(value) {
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    const allowedHosts = ['push.apple.com', 'push.services.mozilla.com', 'fcm.googleapis.com'];
    return url.protocol === 'https:' && allowedHosts.some((domain) => host === domain || host.endsWith(`.${domain}`));
  } catch { return false; }
}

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
async function notifySharingGroups(env, user, message) {
  const result = await env.DB.prepare(`SELECT DISTINCT ps.device_hash, ps.endpoint, ps.p256dh, ps.auth_secret
    FROM group_members source_member
    JOIN member_sharing source_share ON source_share.group_id = source_member.group_id AND source_share.user_id = source_member.user_id AND source_share.enabled = 1
    JOIN group_members target_member ON target_member.group_id = source_member.group_id AND target_member.user_id <> source_member.user_id
    JOIN push_subscriptions ps ON ps.user_id = target_member.user_id AND ps.activity_enabled = 1
    WHERE source_member.user_id = ? LIMIT ${MAX_GROUP_PUSH_RECIPIENTS}`).bind(user.id).all();
  let sent = 0;
  for (const subscription of result.results) {
    try {
      const response = await sendWebPush(subscription, JSON.stringify({
        title: message.title,
        body: message.body,
        tag: message.tag || 'arc-group-update',
        url: 'https://twokumin.github.io/arc/',
      }), env);
      if (response.status === 404 || response.status === 410) {
        await env.DB.prepare('DELETE FROM push_subscriptions WHERE device_hash = ?').bind(subscription.device_hash).run();
      } else if (response.ok) sent += 1;
      else console.warn('ARC group notification delivery failed', response.status);
    } catch (error) { console.warn('ARC group notification failed', error); }
  }
  return sent;
}
async function notifyUserDevices(env, userId, message) {
  const result = await env.DB.prepare(`SELECT device_hash, endpoint, p256dh, auth_secret
    FROM push_subscriptions WHERE user_id = ? AND activity_enabled = 1`).bind(userId).all();
  for (const subscription of result.results) {
    try {
      const response = await sendWebPush(subscription, JSON.stringify({
        title: message.title,
        body: message.body,
        tag: message.tag || 'arc-user-update',
        url: 'https://twokumin.github.io/arc/',
      }), env);
      if (response.status === 404 || response.status === 410) {
        await env.DB.prepare('DELETE FROM push_subscriptions WHERE device_hash = ?').bind(subscription.device_hash).run();
      } else if (!response.ok) console.warn('ARC user notification delivery failed', response.status);
    } catch (error) { console.warn('ARC user notification failed', error); }
  }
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

  if (path === '/v1/notifications/public-key' && method === 'GET') {
    if (!env.VAPID_PUBLIC_KEY) return json({ error: 'push_not_configured' }, 503, cors);
    return json({ public_key: env.VAPID_PUBLIC_KEY }, 200, cors);
  }
  if (path === '/v1/notifications/register' && (method === 'POST' || method === 'DELETE')) {
    if (method === 'POST') {
      const limited = await rateLimit(env, 'ACCOUNT_CREATE_LIMITER', `push-register:${clientIp(request)}`, cors);
      if (limited) return limited;
    }
    const data = await body();
    const deviceToken = String(data?.device_token || '');
    if (!/^[A-Za-z0-9_-]{40,100}$/.test(deviceToken)) return json({ error: 'invalid_device_token' }, 400, cors);
    const deviceHash = await digest(deviceToken);
    if (method === 'DELETE') {
      await env.DB.prepare('DELETE FROM push_subscriptions WHERE device_hash = ?').bind(deviceHash).run();
      return json({ ok: true }, 200, cors);
    }
    const subscription = data?.subscription;
    const endpoint = String(subscription?.endpoint || '');
    const p256dh = String(subscription?.keys?.p256dh || '');
    const authSecret = String(subscription?.keys?.auth || '');
    const reminderTime = String(data?.reminder_time || '');
    const timezone = String(data?.timezone || '');
    const reminderEnabled = data?.reminder_enabled === false ? 0 : 1;
    const activityEnabled = data?.activity_enabled === true ? 1 : 0;
    if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY) return json({ error: 'push_not_configured' }, 503, cors);
    if (!validPushEndpoint(endpoint) || endpoint.length > 2048 || !/^[A-Za-z0-9_-]{80,100}$/.test(p256dh) || !/^[A-Za-z0-9_-]{20,30}$/.test(authSecret)) {
      return json({ error: 'invalid_subscription' }, 400, cors);
    }
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(reminderTime)) return json({ error: 'invalid_reminder_time' }, 400, cors);
    if (timezone.length > 80) return json({ error: 'invalid_timezone' }, 400, cors);
    try { new Intl.DateTimeFormat('en', { timeZone: timezone }).format(new Date()); }
    catch { return json({ error: 'invalid_timezone' }, 400, cors); }
    const pushUser = await auth(request, env);
    if (activityEnabled && !pushUser) return json({ error: 'authentication_required' }, 401, cors);
    const existing = await env.DB.prepare('SELECT 1 FROM push_subscriptions WHERE device_hash = ?').bind(deviceHash).first();
    if (!existing) {
      const count = await env.DB.prepare('SELECT COUNT(*) AS count FROM push_subscriptions').first();
      if ((count?.count || 0) >= MAX_PUSH_SUBSCRIPTIONS) return json({ error: 'push_capacity_reached' }, 503, cors);
    }
    await env.DB.prepare('DELETE FROM push_subscriptions WHERE endpoint = ? AND device_hash <> ?').bind(endpoint, deviceHash).run();
    await env.DB.prepare(`INSERT INTO push_subscriptions (device_hash, user_id, endpoint, p256dh, auth_secret, reminder_time, timezone, reminder_enabled, activity_enabled)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(device_hash) DO UPDATE SET user_id = excluded.user_id, endpoint = excluded.endpoint, p256dh = excluded.p256dh,
        auth_secret = excluded.auth_secret, reminder_enabled = excluded.reminder_enabled, activity_enabled = excluded.activity_enabled,
        last_sent_local_date = CASE WHEN push_subscriptions.reminder_time = excluded.reminder_time AND push_subscriptions.timezone = excluded.timezone
          AND push_subscriptions.reminder_enabled = excluded.reminder_enabled
          THEN push_subscriptions.last_sent_local_date ELSE NULL END,
        reminder_time = excluded.reminder_time, timezone = excluded.timezone,
        updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`)
      .bind(deviceHash, pushUser?.id || null, endpoint, p256dh, authSecret, reminderTime, timezone, reminderEnabled, activityEnabled).run();
    return json({ ok: true }, 200, cors);
  }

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
  const eventListMatch = path.match(/^\/v1\/groups\/([^/]+)\/events$/);
  const eventItemMatch = path.match(/^\/v1\/groups\/([^/]+)\/events\/([^/]+)$/);
  const eventParticipationMatch = path.match(/^\/v1\/groups\/([^/]+)\/events\/([^/]+)\/participation$/);
  const arcRulesMatch = path.match(/^\/v1\/groups\/([^/]+)\/arc-rules$/);
  if (eventListMatch || eventItemMatch || eventParticipationMatch || arcRulesMatch) {
    const groupId = (eventListMatch || eventItemMatch || eventParticipationMatch || arcRulesMatch)[1];
    if (!(await member(env, groupId, user.id))) return json({ error: 'not_a_member' }, 403, cors);
    if (eventListMatch && method === 'GET') {
      const [events, rule, group] = await Promise.all([
        env.DB.prepare(`SELECT e.id, e.title, e.starts_at, e.ends_at, e.created_by, ep.joined_at, ep.left_at,
          (SELECT COUNT(*) FROM group_event_participants p JOIN group_members m ON m.group_id = e.group_id AND m.user_id = p.user_id
            WHERE p.event_id = e.id AND p.left_at IS NULL) AS participant_count
          FROM group_events e LEFT JOIN group_event_participants ep ON ep.event_id = e.id AND ep.user_id = ?
          WHERE e.group_id = ? AND e.ends_at >= datetime('now', '-7 days')
          ORDER BY CASE WHEN e.ends_at >= datetime('now') THEN 0 ELSE 1 END, e.starts_at LIMIT 80`).bind(user.id, groupId).all(),
        env.DB.prepare('SELECT goal_penalty_enabled FROM group_arc_rules WHERE group_id = ?').bind(groupId).first(),
        env.DB.prepare('SELECT host_user_id FROM groups WHERE id = ?').bind(groupId).first(),
      ]);
      const now = Date.now();
      return json({
        events: events.results.map((event) => ({
          id: event.id, title: event.title, start: event.starts_at, end: event.ends_at,
          joined: Boolean(event.joined_at && !event.left_at), participant_count: event.participant_count || 0,
          can_join: Date.parse(event.ends_at) > now && !(event.joined_at && !event.left_at),
          can_leave: Boolean(event.joined_at && !event.left_at && Date.parse(event.starts_at) > now),
          can_cancel: Date.parse(event.starts_at) > now && (event.created_by === user.id || group?.host_user_id === user.id),
        })),
        goal_penalty_enabled: rule ? Boolean(rule.goal_penalty_enabled) : true,
      }, 200, cors);
    }
    if (arcRulesMatch && method === 'PATCH') {
      const group = await env.DB.prepare('SELECT host_user_id FROM groups WHERE id = ?').bind(groupId).first();
      if (!group || group.host_user_id !== user.id) return json({ error: 'host_only' }, 403, cors);
      const data = await body();
      if (typeof data?.goal_penalty_enabled !== 'boolean') return json({ error: 'invalid_arc_rules' }, 400, cors);
      await env.DB.prepare(`INSERT INTO group_arc_rules (group_id, goal_penalty_enabled) VALUES (?, ?)
        ON CONFLICT(group_id) DO UPDATE SET goal_penalty_enabled = excluded.goal_penalty_enabled,
          updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`).bind(groupId, data.goal_penalty_enabled ? 1 : 0).run();
      return json({ goal_penalty_enabled: data.goal_penalty_enabled }, 200, cors);
    }
    if (eventListMatch && method === 'POST') {
      const limited = await rateLimit(env, 'ACCOUNT_CREATE_LIMITER', `group-event-create:${user.id}`, cors);
      if (limited) return limited;
      const data = await body();
      const title = cleanName(data?.title, 80);
      const start = safeDate(data?.start);
      const end = safeDate(data?.end);
      const duration = start && end ? Date.parse(end) - Date.parse(start) : 0;
      if (!title || !start || !end || duration <= 0 || duration > 86400000
        || Date.parse(start) < Date.now() - 60000 || Date.parse(start) > Date.now() + 180 * 86400000) {
        return json({ error: 'invalid_event' }, 400, cors);
      }
      const id = uuid();
      const created = await env.DB.batch([
        env.DB.prepare(`INSERT INTO group_events (id, group_id, created_by, title, starts_at, ends_at)
          SELECT ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM group_events WHERE group_id = ? AND ends_at > ?) < 40`)
          .bind(id, groupId, user.id, title, start, end, groupId, new Date().toISOString()),
        env.DB.prepare('INSERT INTO group_event_participants (event_id, user_id) SELECT ?, ? WHERE EXISTS (SELECT 1 FROM group_events WHERE id = ?)')
          .bind(id, user.id, id),
      ]);
      if (!created[0].meta.changes) return json({ error: 'event_limit_reached' }, 409, cors);
      return json({ id }, 201, cors);
    }
    if (eventItemMatch && method === 'DELETE') {
      const [, , eventId] = eventItemMatch;
      const event = await env.DB.prepare('SELECT created_by, starts_at FROM group_events WHERE id = ? AND group_id = ?').bind(eventId, groupId).first();
      if (!event) return json({ error: 'event_not_found' }, 404, cors);
      const group = await env.DB.prepare('SELECT host_user_id FROM groups WHERE id = ?').bind(groupId).first();
      if (Date.parse(event.starts_at) <= Date.now()) return json({ error: 'event_started' }, 409, cors);
      if (event.created_by !== user.id && group?.host_user_id !== user.id) return json({ error: 'host_only' }, 403, cors);
      await env.DB.prepare('DELETE FROM group_events WHERE id = ? AND group_id = ?').bind(eventId, groupId).run();
      return json({ ok: true }, 200, cors);
    }
    if (eventParticipationMatch && (method === 'PUT' || method === 'DELETE')) {
      const [, , eventId] = eventParticipationMatch;
      const event = await env.DB.prepare('SELECT starts_at, ends_at FROM group_events WHERE id = ? AND group_id = ?').bind(eventId, groupId).first();
      if (!event) return json({ error: 'event_not_found' }, 404, cors);
      if (method === 'PUT') {
        const limited = await rateLimit(env, 'ACCOUNT_CREATE_LIMITER', `group-event-join:${user.id}`, cors);
        if (limited) return limited;
        if (Date.parse(event.ends_at) <= Date.now()) return json({ error: 'event_join_closed' }, 409, cors);
        await env.DB.prepare(`INSERT INTO group_event_participants (event_id, user_id) VALUES (?, ?)
          ON CONFLICT(event_id, user_id) DO UPDATE SET joined_at = excluded.joined_at, left_at = NULL`)
          .bind(eventId, user.id).run();
        return json({ ok: true }, 200, cors);
      }
      if (Date.parse(event.starts_at) <= Date.now()) return json({ error: 'event_started' }, 409, cors);
      await env.DB.prepare('UPDATE group_event_participants SET left_at = ? WHERE event_id = ? AND user_id = ? AND left_at IS NULL')
        .bind(new Date().toISOString(), eventId, user.id).run();
      return json({ ok: true }, 200, cors);
    }
  }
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
  if (path === '/v1/notifications/test' && method === 'POST') {
    const data = await body();
    const deviceToken = data?.device_token;
    if (typeof deviceToken !== 'string' || !/^[A-Za-z0-9_-]{40,100}$/.test(deviceToken)) {
      return json({ error: 'invalid_device_token' }, 400, cors);
    }
    const subscription = await env.DB.prepare(`SELECT endpoint, p256dh, auth_secret, reminder_enabled, activity_enabled FROM push_subscriptions
      WHERE device_hash = ? AND user_id = ? AND (reminder_enabled = 1 OR activity_enabled = 1)`)
      .bind(await digest(deviceToken), user.id).first();
    if (!subscription) return json({ error: 'test_device_not_registered' }, 404, cors);
    if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY) return json({ error: 'push_not_configured' }, 503, cors);
    const limited = await rateLimit(env, 'ACCOUNT_CREATE_LIMITER', `notification-test:${user.id}`, cors);
    if (limited) return limited;

    const messages = [];
    if (subscription.reminder_enabled) messages.push(
      { kind: 'goal', title: '今日の目標を決めよう', body: '今日の目標を一言で決めて、ARCを始めよう。' },
    );
    const testName = notificationText(user.display_name, 24) || '仲間';
    if (subscription.activity_enabled) messages.push(
      { kind: 'activity', ...activityStartMessage(testName, '勉強') },
      { kind: 'first_morning', ...activityStartMessage(testName, '勉強', true) },
      { kind: 'milestone', title: '仲間のARC', body: '仲間が10 ARCに到達しました。' },
      { kind: 'like', title: 'いいねが届いたよ', body: '仲間があなたのタイムラインにいいねしました。' },
    );
    const results = [];
    for (const { kind, title, body: message } of messages) {
      try {
        const response = await sendWebPush(subscription, JSON.stringify({
          title: `【テスト】${title}`, body: message, tag: `arc-test-${kind}`, url: 'https://twokumin.github.io/arc/',
        }), env);
        results.push({ kind, accepted: response.ok, status: response.status });
      } catch {
        results.push({ kind, accepted: false });
      }
    }
    return json({ results }, 200, cors);
  }
  if (path === '/v1/activity-presence' && (method === 'PUT' || method === 'DELETE')) {
    if (method === 'PUT') {
      const limited = await rateLimit(env, 'ACCOUNT_CREATE_LIMITER', `activity-presence:${user.id}`, cors);
      if (limited) return limited;
    }
    const data = await body();
    const id = data?.id;
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
      return json({ error: 'invalid_activity_id' }, 400, cors);
    }
    const now = Date.now();
    if (method === 'DELETE') {
      await env.DB.prepare(`UPDATE activity_presence SET activity_name = NULL, expires_at = ?
        WHERE user_id = ? AND activity_id = ? AND activity_name IS NOT NULL`)
        .bind(new Date(now).toISOString(), user.id, id).run();
      return json({ ok: true }, 200, cors);
    }
    const name = typeof data.name === 'string' ? cleanName(data.name, 80) : '';
    const start = typeof data.start === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(data.start) ? safeDate(data.start) : null;
    if (!name || !start || Date.parse(start) > now + 60_000 || typeof data.effective !== 'boolean') {
      return json({ error: 'invalid_activity_presence' }, 400, cors);
    }
    const expiresAt = new Date(now + PRESENCE_HOURS * 3600000).toISOString();
    await env.DB.prepare(`INSERT INTO activity_presence (user_id, activity_id, activity_name, starts_at, effective, expires_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET activity_id = excluded.activity_id, activity_name = excluded.activity_name,
        starts_at = excluded.starts_at, effective = excluded.effective, expires_at = excluded.expires_at
      WHERE (excluded.activity_id <> activity_presence.activity_id AND excluded.starts_at > activity_presence.starts_at)
        OR (excluded.activity_id = activity_presence.activity_id AND excluded.starts_at = activity_presence.starts_at
          AND activity_presence.activity_name IS NOT NULL)`)
      .bind(user.id, id, name, start, data.effective ? 1 : 0, expiresAt).run();
    return json({ ok: true }, 200, cors);
  }
  if (path === '/v1/activity-starts' && method === 'POST') {
    const limited = await rateLimit(env, 'ACCOUNT_CREATE_LIMITER', `activity-start:${user.id}`, cors);
    if (limited) return limited;
    const data = await body();
    const activity = typeof data?.activity === 'string' ? notificationText(data.activity, 80) : '';
    if (!activity) return json({ error: 'activity_required' }, 400, cors);
    const activityId = data?.activity_id;
    const offset = data?.tz_offset;
    const start = data?.started_at;
    let morningDay = null;
    if (activityId !== undefined || offset !== undefined || start !== undefined) {
      const startedAt = typeof start === 'string' ? Date.parse(start) : NaN;
      if (typeof activityId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(activityId)
        || !Number.isFinite(startedAt) || !Number.isInteger(offset) || offset < -840 || offset > 720) {
        return json({ error: 'invalid_activity_start' }, 400, cors);
      }
      const now = Date.now();
      const localStart = new Date(startedAt - offset * 60_000);
      if (startedAt >= now - 5 * 60_000 && startedAt <= now + 60_000 && localStart.getUTCHours() < 12) {
        const day = localStart.toISOString().slice(0, 10);
        const claim = await env.DB.prepare(`INSERT INTO activity_mornings (user_id, day, activity_id)
          VALUES (?, ?, ?) ON CONFLICT(user_id, day) DO NOTHING`).bind(user.id, day, activityId).run();
        if (claim.meta.changes) {
          morningDay = day;
        } else {
          const first = await env.DB.prepare('SELECT activity_id FROM activity_mornings WHERE user_id = ? AND day = ?')
            .bind(user.id, day).first();
          if (first?.activity_id === activityId) return json({ ok: true, notified_devices: 0 }, 200, cors);
        }
      }
    }
    const displayName = notificationText(user.display_name, 24) || '仲間';
    const sent = await notifySharingGroups(env, user, {
      ...activityStartMessage(displayName, activity, Boolean(morningDay)),
      tag: morningDay ? `arc-morning-${user.id}-${morningDay}` : `arc-activity-${uuid()}`,
    });
    return json({ ok: true, notified_devices: sent }, 200, cors);
  }
  if (path === '/v1/arc-milestones' && method === 'POST') {
    const limited = await rateLimit(env, 'ACCOUNT_CREATE_LIMITER', `arc-milestone:${user.id}`, cors);
    if (limited) return limited;
    const data = await body();
    const day = dateKey(data?.day);
    const offset = data?.tz_offset;
    const arc = data?.arc;
    if (!day || !Number.isInteger(offset) || offset < -840 || offset > 720 || !Number.isInteger(arc) || arc < 10 || arc > 100000 || arc % 10 !== 0) {
      return json({ error: 'invalid_milestone' }, 400, cors);
    }
    const localToday = new Date(Date.now() - offset * 60000).toISOString().slice(0, 10);
    if (day !== localToday) return json({ error: 'milestone_must_be_today' }, 400, cors);
    const [year, month, date] = day.split('-').map(Number);
    const dayStart = Date.UTC(year, month - 1, date) + offset * 60000;
    const dayEnd = dayStart + 86400000;
    const now = Date.now();
    const [records, eventRows, goal, likes] = await env.DB.batch([
      env.DB.prepare(`SELECT starts_at AS start, ends_at AS end, effective FROM timeline_records
      WHERE user_id = ? AND effective = 1 AND starts_at < ? AND ends_at > ? AND starts_at < ?`)
        .bind(user.id, new Date(dayEnd).toISOString(), new Date(dayStart).toISOString(), new Date(now).toISOString()),
      env.DB.prepare(`SELECT e.starts_at, e.ends_at, p.joined_at, p.left_at FROM group_events e
        JOIN group_event_participants p ON p.event_id = e.id AND p.user_id = ?
        JOIN group_members m ON m.group_id = e.group_id AND m.user_id = p.user_id
        WHERE e.starts_at < ? AND e.ends_at > ? AND (p.left_at IS NULL OR p.left_at > ?)`)
        .bind(user.id, new Date(dayEnd).toISOString(), new Date(dayStart).toISOString(), new Date(dayStart).toISOString()),
      env.DB.prepare(`SELECT 1 AS has_goal FROM daily_goals WHERE user_id = ? AND period = 'day' AND period_key = ? AND length(trim(text)) > 0`).bind(user.id, day),
      env.DB.prepare('SELECT COUNT(*) AS count FROM likes WHERE receiver_id = ? AND day = ?').bind(user.id, day),
    ]);
    const eventWindows = eventRows.results.map((event) => ({
      start: new Date(Math.max(Date.parse(event.starts_at), Date.parse(event.joined_at))).toISOString(),
      end: new Date(Math.min(Date.parse(event.ends_at), event.left_at ? Date.parse(event.left_at) : Date.parse(event.ends_at), now)).toISOString(),
    }));
    const actualArc = scoreArc({
      records: records.results.map((record) => ({ ...record, end: new Date(Math.min(Date.parse(record.end), now)).toISOString() })),
      eventWindows, start: dayStart, end: Math.min(dayEnd, now),
      hasGoal: Boolean(goal.results[0]?.has_goal), goalPenaltyEnabled: true, likes: Math.min(5, likes.results[0]?.count || 0),
    }).total;
    if (arc > actualArc) return json({ error: 'milestone_not_reached' }, 409, cors);
    const milestone = arc;
    const updated = await env.DB.prepare(`INSERT INTO arc_milestones (user_id, day, milestone) VALUES (?, ?, ?)
      ON CONFLICT(user_id, day) DO UPDATE SET milestone = excluded.milestone, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
      WHERE excluded.milestone > arc_milestones.milestone`).bind(user.id, day, milestone).run();
    if (!updated.meta.changes) return json({ ok: true, notified_devices: 0 }, 200, cors);
    const sent = await notifySharingGroups(env, user, {
      title: `${notificationText(user.display_name, 24) || '仲間'}のARC`,
      body: `${milestone} ARCに到達しました。`,
      tag: `arc-milestone-${user.id}-${day}-${milestone}`,
    });
    return json({ ok: true, milestone, notified_devices: sent }, 200, cors);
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
      group.members.push({ id: row.member_id, display_name: row.member_display_name, sharing_enabled: Boolean(row.member_sharing_enabled) });
    }
    return json({ groups: [...groups.values()] }, 200, cors);
  }
  if (path === '/v1/groups' && method === 'POST') {
    const limited = await rateLimit(env, 'GROUP_CREATE_LIMITER', `user:${user.id}`, cors);
    if (limited) return limited;
    const count = await env.DB.prepare('SELECT COUNT(*) AS count FROM group_members WHERE user_id = ?').bind(user.id).first();
    if ((count?.count || 0) >= MAX_GROUPS_PER_USER) return json({ error: 'group_limit_reached' }, 409, cors);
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
  if (groupId && path === `/v1/groups/${groupId}` && method === 'PATCH') {
    const group = await env.DB.prepare('SELECT id, name, host_user_id FROM groups WHERE id = ? AND host_user_id = ?').bind(groupId, user.id).first();
    if (!group) return json({ error: 'host_only' }, 403, cors);
    const data = await body(); const name = cleanName(data?.name, 48);
    if (!name) return json({ error: 'group_name_required' }, 400, cors);
    await env.DB.prepare('UPDATE groups SET name = ? WHERE id = ? AND host_user_id = ?').bind(name, groupId, user.id).run();
    return json({ group: { id: group.id, name, host_user_id: user.id } }, 200, cors);
  }
  if (groupId && path === `/v1/groups/${groupId}` && method === 'DELETE') {
    const group = await env.DB.prepare('SELECT id FROM groups WHERE id = ? AND host_user_id = ?').bind(groupId, user.id).first();
    if (!group) return json({ error: 'host_only' }, 403, cors);
    await env.DB.prepare('DELETE FROM groups WHERE id = ? AND host_user_id = ?').bind(groupId, user.id).run();
    return json({ ok: true }, 200, cors);
  }
  if (groupId && path === `/v1/groups/${groupId}/presence` && method === 'GET') {
    if (!(await member(env, groupId, user.id))) return json({ error: 'not_a_member' }, 403, cors);
    const result = await env.DB.prepare(`SELECT p.user_id, p.activity_name AS name, p.starts_at AS start, p.effective, p.expires_at
      FROM group_members m
      JOIN group_members viewer ON viewer.group_id = m.group_id AND viewer.user_id = ?
      JOIN member_sharing s ON s.group_id = m.group_id AND s.user_id = m.user_id AND s.enabled = 1
      JOIN activity_presence p ON p.user_id = m.user_id
      WHERE m.group_id = ? AND p.activity_name IS NOT NULL AND p.expires_at > ?`)
      .bind(user.id, groupId, new Date().toISOString()).all();
    return json({ activities: result.results.map((row) => ({ ...row, effective: Boolean(row.effective) })) }, 200, cors);
  }
  if (groupId && path === `/v1/groups/${groupId}/invites` && method === 'POST') {
    const group = await env.DB.prepare('SELECT id FROM groups WHERE id = ? AND host_user_id = ?').bind(groupId, user.id).first();
    if (!group) return json({ error: 'host_only' }, 403, cors);
    const code = randomCode(9).toUpperCase();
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
    const rawDate = url.searchParams.get('date');
    const date = rawDate ? dateKey(rawDate) : new Date().toISOString().slice(0, 10);
    if (!date) return json({ error: 'invalid_date' }, 400, cors);
    const members = await env.DB.prepare(`SELECT u.id, u.display_name, COALESCE(s.enabled, 0) AS sharing_enabled
      FROM group_members m JOIN users u ON u.id = m.user_id LEFT JOIN member_sharing s ON s.group_id = m.group_id AND s.user_id = m.user_id
      WHERE m.group_id = ? ORDER BY m.joined_at`).bind(groupId).all();
    const rawOffset = url.searchParams.get('tz_offset');
    const offset = rawOffset === null || rawOffset === '' ? 0 : Number(rawOffset);
    if (!Number.isInteger(offset) || offset < -840 || offset > 840) return json({ error: 'invalid_timezone_offset' }, 400, cors);
    const localMidnight = new Date(`${date}T00:00:00.000Z`).getTime() + offset * 60000;
    const start = new Date(localMidnight).toISOString();
    const end = new Date(localMidnight + 86400000).toISOString();
    const dateObj = new Date(`${date}T00:00:00.000Z`);
    const isoThursday = new Date(dateObj);
    isoThursday.setUTCDate(isoThursday.getUTCDate() + 4 - (isoThursday.getUTCDay() || 7));
    const isoYear = isoThursday.getUTCFullYear();
    const isoWeek = Math.ceil((((isoThursday - new Date(Date.UTC(isoYear, 0, 1))) / 86400000) + 1) / 7);
    const weekKey = `${isoYear}-W${String(isoWeek).padStart(2, '0')}`;
    const monthKey = date.slice(0, 7);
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
    const ownMember = members.results.find((item) => item.id === user.id);
    let ownPrivateRecords = [];
    if (ownMember && !ownMember.sharing_enabled) {
      const result = await env.DB.prepare(`SELECT id, user_id, activity_name, starts_at, ends_at, effective, edited
        FROM timeline_records WHERE user_id = ? AND starts_at < ? AND ends_at > ? ORDER BY starts_at`)
        .bind(user.id, end, start).all();
      ownPrivateRecords = result.results;
    }
    const rule = await env.DB.prepare('SELECT goal_penalty_enabled FROM group_arc_rules WHERE group_id = ?').bind(groupId).first();
    const eventRows = await env.DB.prepare(`SELECT p.user_id, e.starts_at, e.ends_at, p.joined_at, p.left_at
      FROM group_events e JOIN group_event_participants p ON p.event_id = e.id
      JOIN group_members m ON m.group_id = e.group_id AND m.user_id = p.user_id
      WHERE e.group_id = ? AND e.starts_at < ? AND e.ends_at > ? AND (p.left_at IS NULL OR p.left_at > ?)`)
      .bind(groupId, end, start, start).all();
    const likeRows = await env.DB.prepare(`SELECT l.receiver_id AS user_id, COUNT(*) AS count
      FROM likes l JOIN group_members m ON m.group_id = ? AND m.user_id = l.receiver_id
      WHERE l.day = ? GROUP BY l.receiver_id`).bind(groupId, date).all();
    const goalsByUser = new Map();
    for (const goal of goals.results) {
      if (goal.period === 'day' && goal.text) goalsByUser.set(goal.user_id, true);
    }
    const eventsByUser = new Map();
    for (const event of eventRows.results) {
      const items = eventsByUser.get(event.user_id) || [];
      items.push({ start: new Date(Math.max(Date.parse(event.starts_at), Date.parse(event.joined_at))).toISOString(),
        end: new Date(Math.min(Date.parse(event.ends_at), event.left_at ? Date.parse(event.left_at) : Date.parse(event.ends_at))).toISOString() });
      eventsByUser.set(event.user_id, items);
    }
    const likesByUser = new Map(likeRows.results.map((row) => [row.user_id, Math.min(5, row.count || 0)]));
    const groupGoalPenaltyEnabled = rule ? Boolean(rule.goal_penalty_enabled) : true;
    const membersWithArc = members.results.map((m) => {
      const visible = Boolean(m.sharing_enabled);
      const own = m.id === user.id;
      const userRecords = visible ? records.filter((record) => record.user_id === m.id) : own ? ownPrivateRecords : [];
      const startMs = Date.parse(start); const endMs = Date.parse(end);
      const arc = visible || own ? scoreArc({ records: userRecords, eventWindows: eventsByUser.get(m.id) || [], start: startMs, end: endMs,
        hasGoal: goalsByUser.has(m.id), goalPenaltyEnabled: groupGoalPenaltyEnabled, likes: likesByUser.get(m.id) || 0 }).total : null;
      return { ...m, sharing_enabled: visible, arc };
    });
    return json({ members: membersWithArc, goals: goals.results, records, goal_penalty_enabled: groupGoalPenaltyEnabled }, 200, cors);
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
      ON CONFLICT(user_id, period, period_key) DO UPDATE SET text = excluded.text, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`).bind(user.id, period, periodKey, text).run();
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
    const rawOffset = url.searchParams.get('tz_offset');
    const offset = rawOffset === null || rawOffset === '' ? 0 : Number(rawOffset);
    if (!Number.isInteger(offset) || offset < -840 || offset > 840) return json({ error: 'invalid_timezone_offset' }, 400, cors);
    const firstDay = date || from;
    const lastDay = date || to;
    if ((new Date(`${lastDay}T00:00:00Z`) - new Date(`${firstDay}T00:00:00Z`)) > 366 * 86400000) return json({ error: 'range_too_large' }, 400, cors);
    const localMidnight = new Date(`${firstDay}T00:00:00.000Z`).getTime() + offset * 60000;
    const rangeEnd = new Date(`${lastDay}T00:00:00.000Z`).getTime() + offset * 60000 + 86400000;
    const [records, deletions] = await env.DB.batch([
      env.DB.prepare(`SELECT id, activity_name AS name, starts_at AS start, ends_at AS end, effective, edited FROM timeline_records
        WHERE user_id = ? AND starts_at < ? AND ends_at > ? ORDER BY starts_at`)
        .bind(user.id, new Date(rangeEnd).toISOString(), new Date(localMidnight).toISOString()),
      env.DB.prepare('SELECT record_id FROM deleted_timeline_records WHERE user_id = ?').bind(user.id),
    ]);
    const firstKey = date || from;
    const lastKey = date || to;
    const [goals, likes, eventRows] = await env.DB.batch([
      env.DB.prepare(`SELECT period_key, text FROM daily_goals WHERE user_id = ? AND period = 'day' AND period_key >= ? AND period_key <= ?`).bind(user.id, firstKey, lastKey),
      env.DB.prepare('SELECT day, COUNT(*) AS count FROM likes WHERE receiver_id = ? AND day >= ? AND day <= ? GROUP BY day').bind(user.id, firstKey, lastKey),
      env.DB.prepare(`SELECT e.starts_at, e.ends_at, p.joined_at, p.left_at FROM group_events e
        JOIN group_event_participants p ON p.event_id = e.id AND p.user_id = ?
        JOIN group_members m ON m.group_id = e.group_id AND m.user_id = p.user_id
        WHERE e.starts_at < ? AND e.ends_at > ? AND (p.left_at IS NULL OR p.left_at > ?)`)
        .bind(user.id, new Date(rangeEnd).toISOString(), new Date(localMidnight).toISOString(), new Date(localMidnight).toISOString()),
    ]);
    const eventWindows = eventRows.results.map((event) => ({
      start: new Date(Math.max(Date.parse(event.starts_at), Date.parse(event.joined_at))).toISOString(),
      end: new Date(Math.min(Date.parse(event.ends_at), event.left_at ? Date.parse(event.left_at) : Date.parse(event.ends_at))).toISOString(),
    }));
    return json({
      records: records.results, deleted_record_ids: deletions.results.map((row) => row.record_id),
      arc_context: {
        from: firstKey, to: lastKey,
        goals: goals.results.map((row) => ({ date: row.period_key, text: row.text })),
        likes: likes.results.map((row) => ({ date: row.day, count: Math.min(5, row.count || 0) })),
        events: eventWindows,
      },
    }, 200, cors);
  }
  if (path === '/v1/records' && method === 'DELETE') {
    const data = await body();
    const id = typeof data?.id === 'string' ? data.id.trim() : '';
    if (!id || id.length > 64) return json({ error: 'invalid_record_id' }, 400, cors);
    // Preserve the deletion even if the device that created the record uploads it later.
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO deleted_timeline_records (user_id, record_id)
        SELECT ?, ? WHERE NOT EXISTS (SELECT 1 FROM timeline_records WHERE id = ? AND user_id <> ?)
        ON CONFLICT(user_id, record_id) DO NOTHING`).bind(user.id, id, id, user.id),
      env.DB.prepare('DELETE FROM timeline_records WHERE user_id = ? AND id = ?').bind(user.id, id),
    ]);
    return json({ ok: true }, 200, cors);
  }
  if (path === '/v1/records' && method === 'PUT') {
    const data = await body(); const start = safeDate(data?.start); const end = safeDate(data?.end); const name = cleanName(data?.name, 80);
    if (!start || !end || end <= start || !name) return json({ error: 'invalid_record' }, 400, cors);
    const id = cleanName(data?.id, 64) || uuid();
    const result = await env.DB.prepare(`INSERT INTO timeline_records (id, user_id, activity_name, starts_at, ends_at, effective, edited)
      SELECT ?, ?, ?, ?, ?, ?, ?
      WHERE NOT EXISTS (SELECT 1 FROM deleted_timeline_records WHERE user_id = ? AND record_id = ?)
      ON CONFLICT(id) DO UPDATE SET activity_name=excluded.activity_name, starts_at=excluded.starts_at,
      ends_at=excluded.ends_at, effective=excluded.effective, edited=1, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
      WHERE timeline_records.user_id = ? AND (timeline_records.activity_name IS NOT excluded.activity_name
        OR timeline_records.starts_at IS NOT excluded.starts_at OR timeline_records.ends_at IS NOT excluded.ends_at
        OR timeline_records.effective IS NOT excluded.effective OR timeline_records.edited IS NOT excluded.edited)`)
      .bind(id, user.id, name, start, end, data?.effective === false ? 0 : 1, data?.edited ? 1 : 0, user.id, id, user.id).run();
    if (!result.meta.changes) {
      const deletion = await env.DB.prepare('SELECT 1 FROM deleted_timeline_records WHERE user_id = ? AND record_id = ?')
        .bind(user.id, id).first();
      if (deletion) return json({ id, deleted: true }, 200, cors);
    }
    return json({ id }, 200, cors);
  }
  if (path === '/v1/likes' && method === 'POST') {
    const data = await body(); const sharing = await env.DB.prepare('SELECT enabled FROM member_sharing WHERE group_id = ? AND user_id = ?').bind(data?.group_id, data?.receiver_id).first();
    if (!sharing?.enabled || !(await member(env, data.group_id, user.id)) || !(await member(env, data.group_id, data.receiver_id))) return json({ error: 'not_allowed' }, 403, cors);
    if (user.id === data.receiver_id) return json({ error: 'self_like' }, 400, cors);
    const offset = data?.tz_offset ?? 0;
    if (!Number.isInteger(offset) || offset < -840 || offset > 720) return json({ error: 'invalid_timezone_offset' }, 400, cors);
    const today = new Date(Date.now() - offset * 60000).toISOString().slice(0, 10);
    const result = await env.DB.prepare(`INSERT OR IGNORE INTO likes (group_id, giver_id, receiver_id, day)
      SELECT ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM likes WHERE receiver_id = ? AND day = ?) < 5`)
      .bind(data.group_id, user.id, data.receiver_id, today, data.receiver_id, today).run();
    if (!result.meta.changes) return json({ error: 'daily_like_limit_or_duplicate' }, 409, cors);
    await notifyUserDevices(env, data.receiver_id, {
      title: 'いいねが届いたよ',
      body: `${notificationText(user.display_name, 24) || '仲間'}さんがあなたのタイムラインにいいねしました。`,
      tag: `arc-like-${uuid()}`,
    });
    return json({ ok: true }, 201, cors);
  }
  if (path === '/v1/likes' && method === 'GET') {
    const rawDate = url.searchParams.get('date');
    const date = rawDate ? dateKey(rawDate) : new Date().toISOString().slice(0, 10);
    if (!date) return json({ error: 'invalid_date' }, 400, cors);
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
      const allowed = env.ALLOWED_ORIGIN || 'https://twokumin.github.io';
      const cors = origin === allowed ? { 'access-control-allow-origin': allowed, 'vary': 'Origin' } : {};
      return json({ error: 'internal_error' }, 500, cors);
    }
  },
  async scheduled(controller, env) {
    if (!env.DB || !env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY) {
      console.warn('ARC reminders skipped: D1 or VAPID keys are not configured');
      return;
    }
    const subscriptions = await env.DB.prepare(`SELECT device_hash, endpoint, p256dh, auth_secret, reminder_time, timezone, last_sent_local_date
      FROM push_subscriptions WHERE reminder_enabled = 1 LIMIT ${MAX_PUSH_SUBSCRIPTIONS}`).all();
    const now = new Date(controller.scheduledTime);
    for (const subscription of subscriptions.results) {
      try {
        const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
          timeZone: subscription.timezone, year: 'numeric', month: '2-digit', day: '2-digit',
          hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
        }).formatToParts(now).map(({ type, value }) => [type, value]));
        const localDate = `${parts.year}-${parts.month}-${parts.day}`;
        if (`${parts.hour}:${parts.minute}` !== subscription.reminder_time || subscription.last_sent_local_date === localDate) continue;
        const claimed = await env.DB.prepare(`UPDATE push_subscriptions SET last_sent_local_date = ?
          WHERE device_hash = ? AND (last_sent_local_date IS NULL OR last_sent_local_date <> ?)`)
          .bind(localDate, subscription.device_hash, localDate).run();
        if (!claimed.meta.changes) continue;
        const response = await sendWebPush(subscription, JSON.stringify({
          title: '今日の目標を決めよう',
          body: '今日の目標を一言で決めて、ARCを始めよう。',
          tag: 'arc-daily-goal',
          url: 'https://twokumin.github.io/arc/',
        }), env);
        if (response.status === 404 || response.status === 410) {
          await env.DB.prepare('DELETE FROM push_subscriptions WHERE device_hash = ?').bind(subscription.device_hash).run();
        } else if (!response.ok) {
          console.warn('ARC reminder delivery failed', response.status);
        }
      } catch (error) {
        console.error('ARC reminder failed', error);
      }
    }
  },
};
