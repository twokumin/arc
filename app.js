import { scoreArc } from './arc-scoring.js?v=1';

if (window.top !== window.self) {
  try { window.top.location = window.self.location.href; }
  catch { document.documentElement.style.display = 'none'; }
}

document.addEventListener('DOMContentLoaded', () => {
  const $ = (s, root = document) => root.querySelector(s);
  const $$ = (s, root = document) => [...root.querySelectorAll(s)];
  const activityGrid = $('#activity-grid');
  const ACTIVITY_PAGE_SIZE = 7;
  const STORE = 'arc-prototype-v2';
  const SYNC_STORE_PREFIX = `${STORE}:sync:`;
  const FIRST_SETUP_KEY = 'arc-first-setup-v1';
  const API_ROOT = String(window.ARC_API_URL || '').replace(/\/$/, '');
  const TOKEN_KEY = 'arc-session-token';
  const PUSH_DEVICE_KEY = 'arc-push-device-token';
  let sessionToken = localStorage.getItem(TOKEN_KEY) || '';
  let pendingAccountAction = null;
  let groupDay = null;
  let groupEventData = null;
  let likesForDay = { date: '', token: '', count: 0 };
  let groupPresence = { groupId: '', token: '', activities: [] };
  let presenceRead = 0;
  let presenceWrites = Promise.resolve();
  let lastPresence = null;
  const dayKey = (date = new Date()) => {
    const d = new Date(date);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  const defaults = {
    activities: [
      { id: 'study', name: '勉強', icon: 'book-open', effective: true },
      { id: 'exercise', name: '運動', icon: 'dumbbell', effective: true },
      { id: 'meditation', name: '瞑想', icon: 'circle-dot', effective: true },
    ],
    records: [], current: null, goals: {}, profile: 'あなた', groups: [], selectedGroup: '',
    reminder: { enabled: false, time: '08:00' }, activityNotifications: false, likes: 0, shared: {}, presenceStops: [],
  };
  function freshState() {
    return {
      ...defaults,
      activities: defaults.activities.map((activity) => ({ ...activity })),
      records: [], current: null, goals: {}, groups: [], selectedGroup: '',
      reminder: { ...defaults.reminder }, shared: {}, remoteUser: null,
      arcContext: { goals: {}, likes: {}, events: [] },
    };
  }
  function readStoredState(key) {
    try { return { ...freshState(), ...JSON.parse(localStorage.getItem(key) || '{}') }; }
    catch { return freshState(); }
  }
  let state = readStoredState(STORE);
  let selectedDate = dayKey();
  let activityPage = 0;
  let activityPagesMarkup = '';
  let recordDayRequest = 0;
  let recordDayStatus = '';
  let statsView = 'week';
  let statsOffset = 0;
  let statsRequest = 0;
  let statsStatus = '';
  let statsChartMarkup = '';
  let datePickerTrigger = null;
  let toastTimer;
  let firstSetupDialogActive = false;
  let lastReportedMilestone = { day: '', arc: 0 };

  function syncStoreKey(userId) { return `${SYNC_STORE_PREFIX}${userId}`; }
  function loadSyncState(userId) {
    const sync = { records: {}, goals: {}, deletedRecordIds: [] };
    try { return { ...sync, ...JSON.parse(localStorage.getItem(syncStoreKey(userId)) || '{}') }; }
    catch { return sync; }
  }
  function save() {
    localStorage.setItem(STORE, JSON.stringify(state));
  }
  function activateAccount(user) {
    const oldUserId = state.remoteUser?.id || '';
    if (oldUserId && oldUserId !== user.id) {
      for (const key of Object.keys(localStorage)) {
        if (key === STORE || key.startsWith(`${STORE}:`)) localStorage.removeItem(key);
      }
      state = freshState();
      groupDay = null;
      groupEventData = null;
    }
    state.remoteUser = { id: user.id, display_name: user.display_name };
    state.profile = user.display_name;
    save();
    return oldUserId && oldUserId !== user.id ? 'switched' : oldUserId === user.id ? 'same' : 'first';
  }
  function clearDeviceState() {
    for (const key of Object.keys(localStorage)) {
      if (key === STORE || key.startsWith(`${STORE}:`)) localStorage.removeItem(key);
    }
    localStorage.removeItem(TOKEN_KEY);
    sessionToken = '';
    state = freshState();
    groupDay = null;
    groupEventData = null;
    recordDayStatus = '';
    save();
    renderAll();
    setConnection(false);
  }
  function recordPayload(record) {
    return {
      id: record.id, name: record.name, start: record.start, end: record.end,
      effective: record.effective !== false, edited: Boolean(record.edited),
    };
  }
  function recordSignature(record) { return JSON.stringify(recordPayload(record)); }
  function goalSignature(period, key, text) { return JSON.stringify([period, key, String(text)]); }
  function markRecordSynced(userId, record) {
    const sync = loadSyncState(userId);
    if (sync.deletedRecordIds.includes(record.id)) return;
    sync.records[record.id] = recordSignature(record);
    localStorage.setItem(syncStoreKey(userId), JSON.stringify(sync));
  }
  function markGoalSynced(userId, period, key, text) {
    const sync = loadSyncState(userId);
    sync.goals[`${period}:${key}`] = goalSignature(period, key, text);
    localStorage.setItem(syncStoreKey(userId), JSON.stringify(sync));
  }
  async function api(path, options = {}) {
    if (!API_ROOT) throw new Error('共有APIがまだ接続されていません');
    const response = await fetch(`${API_ROOT}${path}`, {
      ...options,
      headers: { 'content-type': 'application/json', ...(sessionToken ? { authorization: `Bearer ${sessionToken}` } : {}), ...(options.headers || {}) },
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const messages = {
        rate_limited: '操作が多すぎます。1分ほど待ってからもう一度試してください。',
        rate_limit_unavailable: '保護機能の準備中です。時間をおいて試してください。',
        group_limit_reached: '参加できるグループ数の上限（50）に達しています。',
        group_full: 'このグループはメンバー上限（100人）に達しています。',
        event_limit_reached: 'このグループに登録できる予定は最大40件です。',
        invalid_event: '予定の日時は今から180日以内、24時間以内で設定してください。',
        event_join_closed: 'この予定への参加受付は終了しました。',
        event_started: '開始後の予定は削除・参加取消できません。',
        event_not_found: '予定が見つかりません。更新してもう一度確認してください。',
        host_only: 'この操作はグループのホストだけが行えます。',
      };
      const error = new Error(messages[data.error] || data.error || `API error (${response.status})`);
      error.code = data.error;
      throw error;
    }
    return data;
  }
  function accountReady() { return Boolean(sessionToken && API_ROOT); }
  function isIOSDevice() {
    return /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  }
  function isInstalledApp() {
    return window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  }
  function pushDeviceToken() {
    let token = localStorage.getItem(PUSH_DEVICE_KEY);
    if (!token) {
      token = [...crypto.getRandomValues(new Uint8Array(32))].map((value) => value.toString(16).padStart(2, '0')).join('');
      localStorage.setItem(PUSH_DEVICE_KEY, token);
    }
    return token;
  }
  function decodeVapidKey(value) {
    const base64 = value.replaceAll('-', '+').replaceAll('_', '/');
    const binary = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '='));
    return Uint8Array.from(binary, (character) => character.charCodeAt(0));
  }
  function notificationStatus(message) { $('#notification-status').textContent = message; }
  async function sendTestNotifications(event) {
    const button = event.currentTarget;
    const status = $('#test-notification-status');
    if (isIOSDevice() && !isInstalledApp()) {
      status.textContent = 'iPhoneのホーム画面からARCを開いてください。';
      return;
    }
    const deviceToken = localStorage.getItem(PUSH_DEVICE_KEY);
    if (!accountReady() || !deviceToken || !('Notification' in window) || Notification.permission !== 'granted') {
      status.textContent = '共有アカウントに接続して、この端末の通知をオンにしてください。';
      return;
    }
    button.disabled = true;
    status.textContent = 'この端末に通知を送信中…';
    try {
      const { results } = await api('/v1/notifications/test', { method: 'POST', body: JSON.stringify({ device_token: deviceToken }) });
      const accepted = results.filter((result) => result.accepted).length;
      const total = results.length;
      if (total && accepted === total) status.textContent = `${total}種類とも通知サーバーに受け付けられました。通知センターで確認してください。`;
      else if (results.some(({ status }) => [404, 410].includes(status))) status.textContent = '通知登録が期限切れです。通知をオンにし直してからお試しください。';
      else status.textContent = `通知サーバー受付 ${accepted}/${total}件。受け付けられなかった通知があります。`;
    } catch (error) {
      status.textContent = error.code === 'test_device_not_registered'
        ? 'このアカウントの通知登録が見つかりません。通知設定をオンにし直してください。'
        : `テスト通知を送れませんでした。 ${error.message}`;
    } finally {
      button.disabled = false;
    }
  }
  async function savePushSubscription(subscription) {
    await api('/v1/notifications/register', {
      method: 'POST',
      body: JSON.stringify({
        device_token: pushDeviceToken(),
        subscription: subscription.toJSON(),
        reminder_time: $('#reminder-time').value || '08:00',
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
        reminder_enabled: Boolean(state.reminder.enabled),
        activity_enabled: Boolean(state.activityNotifications),
      }),
    });
  }
  async function getOrCreatePushSubscription() {
    if (!window.isSecureContext) throw new Error('通知にはHTTPS接続が必要です。');
    if (isIOSDevice() && !isInstalledApp()) throw new Error('iPhoneではSafariの共有メニューからホーム画面に追加し、ARCのアイコンを開いてください。');
    if (!API_ROOT) throw new Error('通知サーバーがまだ接続されていません。Cloudflare Workerの設定後に利用できます。');
    if (!('Notification' in window) || !('serviceWorker' in navigator) || !('PushManager' in window)) throw new Error('このブラウザはWeb Pushに対応していません。');
    // Start the permission request directly from the user's tap; iOS requires this gesture.
    const permissionPromise = Notification.permission === 'default'
      ? Notification.requestPermission()
      : Promise.resolve(Notification.permission);
    const configPromise = api('/v1/notifications/public-key');
    const [config, permission] = await Promise.all([configPromise, permissionPromise]);
    if (permission !== 'granted') throw new Error('通知が許可されていません。端末の通知設定からARCを許可してください。');
    const registration = await navigator.serviceWorker.register('./service-worker.js', { scope: './' });
    await navigator.serviceWorker.ready;
    const applicationServerKey = decodeVapidKey(config.public_key);
    const existing = await registration.pushManager.getSubscription();
    if (existing) {
      const currentKey = existing.options.applicationServerKey;
      const keyMatches = currentKey
        && currentKey.byteLength === applicationServerKey.byteLength
        && new Uint8Array(currentKey).every((byte, index) => byte === applicationServerKey[index]);
      if (keyMatches) return existing;
      await existing.unsubscribe();
    }
    return registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey,
    });
  }
  async function enableNotifications() {
    const checkbox = $('#notifications-enabled');
    try {
      state.reminder.enabled = true;
      const subscription = await getOrCreatePushSubscription();
      await savePushSubscription(subscription);
      state.reminder = { enabled: true, time: $('#reminder-time').value || '08:00' };
      save();
      checkbox.checked = true;
      notificationStatus(`通知オン · 毎日 ${state.reminder.time}（${Intl.DateTimeFormat().resolvedOptions().timeZone || '端末の時刻'}）`);
      notify('朝の目標通知をオンにしたよ');
    } catch (error) {
      state.reminder.enabled = false;
      save();
      checkbox.checked = false;
      notificationStatus(error.message || '通知を設定できませんでした。');
    }
  }
  async function enableActivityNotifications() {
    const checkbox = $('#activity-notifications-enabled');
    try {
      if (!accountReady()) throw new Error('グループ通知には共有アカウントが必要です。先に復旧コードでアカウントを作成してください。');
      state.activityNotifications = true;
      const subscription = await getOrCreatePushSubscription();
      await savePushSubscription(subscription);
      save();
      checkbox.checked = true;
      $('#activity-notification-status').textContent = '活動開始・10 ARC到達・いいねを通知します。';
    } catch (error) {
      state.activityNotifications = false;
      save();
      checkbox.checked = false;
      $('#activity-notification-status').textContent = error.message || 'グループ通知を設定できませんでした。';
    }
  }
  async function disablePushDevice() {
    try {
      const registration = await navigator.serviceWorker?.getRegistration('./');
      const subscription = await registration?.pushManager?.getSubscription();
      if (API_ROOT) await api('/v1/notifications/register', { method: 'DELETE', body: JSON.stringify({ device_token: pushDeviceToken() }) });
      if (subscription) await subscription.unsubscribe();
    } catch { /* Local opt-out stays effective if the API is offline. */ }
  }
  async function disableNotifications() {
    state.reminder = { enabled: false, time: $('#reminder-time').value || '08:00' };
    save();
    notificationStatus('通知はオフです。');
    if (state.activityNotifications) {
      try {
        const registration = await navigator.serviceWorker.ready;
        const subscription = await registration.pushManager.getSubscription();
        if (subscription) await savePushSubscription(subscription);
      } catch { /* Activity alerts remain enabled locally and can sync next time. */ }
    } else await disablePushDevice();
  }
  async function disableActivityNotifications() {
    state.activityNotifications = false;
    save();
    $('#activity-notification-status').textContent = 'グループ通知はオフです。';
    if (state.reminder.enabled) {
      try {
        const registration = await navigator.serviceWorker.ready;
        const subscription = await registration.pushManager.getSubscription();
        if (subscription) await savePushSubscription(subscription);
      } catch { /* Reminder remains enabled locally and can sync next time. */ }
    } else await disablePushDevice();
  }
  async function refreshNotificationSetting() {
    $('#activity-notifications-enabled').checked = Boolean(state.activityNotifications);
    if (!state.reminder.enabled && !state.activityNotifications) {
      notificationStatus('通知はオフです。');
      $('#activity-notification-status').textContent = 'グループ通知はオフです。';
      return;
    }
    try {
      if (!('Notification' in window) || Notification.permission !== 'granted') throw new Error('通知の許可を確認してください。');
      const registration = await navigator.serviceWorker.ready;
      const subscription = await registration.pushManager.getSubscription();
      if (!subscription) throw new Error('この端末の通知登録が見つかりません。オンにし直してください。');
      await savePushSubscription(subscription);
      notificationStatus(state.reminder.enabled ? `通知オン · 毎日 ${state.reminder.time || '08:00'}` : '朝の目標通知はオフです。');
      $('#activity-notification-status').textContent = state.activityNotifications ? '活動開始・10 ARC到達・いいねを通知します。' : 'グループ通知はオフです。';
    } catch (error) {
      state.reminder.enabled = false;
      state.activityNotifications = false;
      save();
      $('#notifications-enabled').checked = false;
      $('#activity-notifications-enabled').checked = false;
      notificationStatus(error.message || '通知はオフです。');
      $('#activity-notification-status').textContent = error.message || 'グループ通知はオフです。';
    }
  }
  function setConnection(connected) {
    $('#connection-label').textContent = connected ? 'グループ同期中' : (API_ROOT ? '端末内保存 · 未接続' : '端末内保存');
    $('#account-status').textContent = connected ? '同期アカウント接続中' : '未接続';
    $('#account-action').textContent = connected ? '復旧コードを使って別端末へ移行' : '共有アカウントを作成 / 復旧';
    $('#account-logout').hidden = !connected;
  }
  async function syncRecord(record) {
    const userId = state.remoteUser?.id;
    if (!accountReady() || !userId) return;
    const token = sessionToken;
    try {
      const result = await api('/v1/records', { method: 'PUT', body: JSON.stringify(recordPayload(record)) });
      if (token !== sessionToken || userId !== state.remoteUser?.id) return;
      if (result.deleted) {
        applyRecordDeletion(record.id, userId);
        notify('この記録は別の端末で削除済みです。');
      } else {
        markRecordSynced(userId, record);
        const group = state.groups.find((item) => item.id === state.selectedGroup);
        if (group) refreshGroupDay(group);
        if ($('#screen-stats').classList.contains('is-active')) refreshStats();
      }
    }
    catch (error) { notify(`記録は端末に保存済み。同期できません: ${error.message}`); }
  }
  async function syncGoal(period, key, text) {
    if (!accountReady()) return;
    const userId = state.remoteUser?.id;
    try {
      await api('/v1/goals', { method: 'PUT', body: JSON.stringify({ period, period_key: key, text }) });
      if (userId) markGoalSynced(userId, period, key, text);
      const group = state.groups.find((item) => item.id === state.selectedGroup);
      if (group) refreshGroupDay(group);
    }
    catch (error) { notify(`目標は端末に保存済み。同期できません: ${error.message}`); }
  }
  function syncActivityPresence() {
    const userId = state.remoteUser?.id;
    if (!accountReady() || !userId) return Promise.resolve();
    const token = sessionToken;
    const isCurrent = () => token === sessionToken && userId === state.remoteUser?.id;
    presenceWrites = presenceWrites.then(async () => {
      if (!isCurrent()) return;
      for (const id of state.presenceStops) {
        if (!isCurrent()) return;
        await api('/v1/activity-presence', { method: 'DELETE', body: JSON.stringify({ id }) });
        if (!isCurrent()) return;
        state.presenceStops = state.presenceStops.filter((pending) => pending !== id);
        save();
      }
      const current = state.current;
      if (!current || !state.groups.some((group) => group.sharing_enabled)) return;
      if (!current.id) {
        current.id = crypto.randomUUID();
        save();
      }
      if (lastPresence?.token === token && lastPresence.id === current.id && Date.now() - lastPresence.at < 15 * 60 * 1000) return;
      const { id, name, start, effective } = current;
      await api('/v1/activity-presence', { method: 'PUT', body: JSON.stringify({ id, name, start, effective: effective !== false }) });
      if (isCurrent()) lastPresence = { token, id, at: Date.now() };
    }).catch(() => { /* Pending stops remain on this device for the next sync. */ });
    return presenceWrites;
  }
  function notifyActivityStart({ id, name, start }) {
    if (!accountReady()) return;
    const body = JSON.stringify({ activity: name, activity_id: id, started_at: start, tz_offset: new Date(start).getTimezoneOffset() });
    api('/v1/activity-starts', { method: 'POST', body }).catch(() => {});
  }
  function periodKey(period) {
    if (period === 'day') return selectedDate;
    const d = new Date(`${selectedDate}T12:00:00`);
    if (period === 'month') return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    const thursday = new Date(d); thursday.setDate(d.getDate() + 3 - ((d.getDay() + 6) % 7));
    const year = thursday.getFullYear();
    const jan4 = new Date(year, 0, 4);
    const mondayOfWeek1 = new Date(jan4); mondayOfWeek1.setDate(jan4.getDate() - ((jan4.getDay() + 6) % 7));
    const monday = new Date(thursday); monday.setDate(thursday.getDate() - ((thursday.getDay() + 6) % 7));
    const week = 1 + Math.round((monday - mondayOfWeek1) / 604800000);
    return `${year}-W${String(week).padStart(2, '0')}`;
  }
  async function pullRemoteData() {
    if (!accountReady()) return;
    const userId = state.remoteUser?.id;
    const token = sessionToken;
    const isCurrent = () => token === sessionToken && userId === state.remoteUser?.id;
    const recordsAtRequest = new Map(state.records.map((record) => [record.id, record]));
    const today = new Date(); const from = new Date(today); from.setDate(today.getDate() - 364);
    const query = new URLSearchParams({ from: dayKey(from), to: dayKey(today), tz_offset: String(today.getTimezoneOffset()) });
    const result = await api(`/v1/records?${query}`);
    if (!isCurrent()) return;
    mergeRemoteRecords(result, userId, recordsAtRequest);
    save();
    for (const period of ['day', 'week', 'month']) {
      const key = periodKey(period); const value = await api(`/v1/goals?${new URLSearchParams({ period, period_key: key })}`);
      if (!isCurrent()) return;
      if (value.text) {
        state.goals[`${period}:${key}`] = value.text;
        if (userId) markGoalSynced(userId, period, key, value.text);
      }
    }
    save(); renderAll();
  }
  function mergeArcContext(context) {
    if (!context?.from || !context?.to) return;
    const from = new Date(`${context.from}T00:00:00`).getTime();
    const afterTo = new Date(`${context.to}T00:00:00`);
    afterTo.setDate(afterTo.getDate() + 1);
    const until = afterTo.getTime();
    const current = state.arcContext || { goals: {}, likes: {}, events: [] };
    const goals = { ...current.goals };
    const likes = { ...current.likes };
    for (const item of context.goals || []) goals[item.date] = item.text;
    for (const item of context.likes || []) likes[item.date] = item.count;
    const outside = (current.events || []).filter((item) => Date.parse(item.end) <= from || Date.parse(item.start) >= until);
    state.arcContext = { goals, likes, events: [...outside, ...(context.events || [])] };
  }
  function mergeRemoteRecords({ records = [], deleted_record_ids: deleted = [], arc_context: arcContext }, userId, recordsAtRequest = null) {
    mergeArcContext(arcContext);
    const sync = userId ? loadSyncState(userId) : null;
    const deletedIds = new Set(sync?.deletedRecordIds);
    for (const id of deleted) {
      deletedIds.add(id);
      if (sync) delete sync.records[id];
    }
    const byId = new Map(state.records.filter((record) => !deletedIds.has(record.id)).map((record) => [record.id, record]));
    for (const row of records) {
      if (deletedIds.has(row.id)) continue;
      const local = byId.get(row.id);
      if (recordsAtRequest && local
        && (local !== recordsAtRequest.get(row.id) || recordSignature(local) !== sync?.records[row.id])) continue;
      const record = { ...local, ...row, date: dayKey(new Date(row.start)), effective: Boolean(row.effective), edited: Boolean(row.edited) };
      byId.set(row.id, record);
      if (sync) sync.records[row.id] = recordSignature(record);
    }
    state.records = [...byId.values()];
    if (sync) {
      sync.deletedRecordIds = [...deletedIds];
      localStorage.setItem(syncStoreKey(userId), JSON.stringify(sync));
    }
  }
  function applyRecordDeletion(id, userId) {
    mergeRemoteRecords({ deleted_record_ids: [id] }, userId);
    save();
    renderTimeline();
    renderGroups();
    if ($('#screen-stats').classList.contains('is-active')) renderStats();
    if (accountReady()) {
      refreshRecordDay(selectedDate, ++recordDayRequest);
      const group = state.groups.find((item) => item.id === state.selectedGroup);
      if (group) refreshGroupDay(group);
    }
  }
  async function refreshRecordDay(date, request) {
    const token = sessionToken;
    const userId = state.remoteUser?.id;
    const recordsAtRequest = new Map(state.records.map((record) => [record.id, record]));
    const isCurrent = () => request === recordDayRequest && token === sessionToken && userId === state.remoteUser?.id;
    const offset = new Date(`${date}T00:00:00`).getTimezoneOffset();
    const query = new URLSearchParams({ date, tz_offset: String(offset) });
    try {
      const result = await api(`/v1/records?${query}`);
      if (!isCurrent()) return;
      mergeRemoteRecords(result, userId, recordsAtRequest);
      save();
      recordDayStatus = '';
    } catch {
      if (!isCurrent()) return;
      recordDayStatus = '同期済みの記録を読み込めませんでした。日付を選び直して再試行できます。';
    }
    renderTimeline();
    renderGroups();
  }
  function refreshSelectedRecordDay() {
    if (accountReady() && state.remoteUser?.id) return refreshRecordDay(selectedDate, ++recordDayRequest);
  }
  async function uploadLocalData() {
    const userId = state.remoteUser?.id;
    if (!accountReady() || !userId) return;
    const token = sessionToken;
    const isCurrent = () => token === sessionToken && userId === state.remoteUser?.id;
    const sync = loadSyncState(userId);
    const deletedIds = new Set(sync.deletedRecordIds);
    for (const record of state.records) {
      const signature = recordSignature(record);
      if (deletedIds.has(record.id) || sync.records[record.id] === signature) continue;
      const result = await api('/v1/records', { method: 'PUT', body: JSON.stringify(recordPayload(record)) });
      if (!isCurrent()) return;
      if (result.deleted) applyRecordDeletion(record.id, userId);
      else markRecordSynced(userId, record);
    }
    for (const [key, text] of Object.entries(state.goals)) {
      const [period, ...parts] = key.split(':');
      const periodKeyValue = parts.join(':');
      const signature = goalSignature(period, periodKeyValue, text);
      if (!['day', 'week', 'month'].includes(period) || !text || sync.goals[key] === signature) continue;
      await api('/v1/goals', { method: 'PUT', body: JSON.stringify({ period, period_key: periodKeyValue, text }) });
      if (!isCurrent()) return;
      markGoalSynced(userId, period, periodKeyValue, text);
    }
  }
  function showRecoveryCode(code) {
    closeModal();
    $('#modal-content').innerHTML = `<h2 class="modal-title" id="modal-title">復旧コードを保存</h2><p class="modal-subtitle">このコードは今回だけ表示。別端末で復元すると、新しいコードに更新されます。</p><div class="code-box" id="recovery-code-value">${escapeHtml(code)}</div><p class="modal-alert">紙やパスワード管理アプリに保存してください。閉じた後は再表示できません。</p><div class="modal-actions"><button class="button button-outline" type="button" id="copy-recovery-code">コードをコピー</button><button class="button button-primary" type="button" id="confirm-recovery-saved">保存した</button></div>`;
    $('#modal-backdrop').hidden = false;
    $('#copy-recovery-code').addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(code); notify('復旧コードをコピーしたよ'); }
      catch { notify('復旧コードを選択してコピーしてね'); }
    });
    $('#confirm-recovery-saved').addEventListener('click', () => {
      closeModal();
      const action = pendingAccountAction; pendingAccountAction = null;
      uploadLocalData().then(() => pullRemoteData()).then(() => refreshGroups(false)).then(() => action?.()).catch((error) => notify(`同期に失敗しました。端末の記録は残っています: ${error.message}`));
    });
  }
  function openAccountModal() {
    if (!API_ROOT) { notify('同期APIの接続設定がまだです'); return; }
    openModal('共有アカウント', 'メールアドレスは不要。復旧コードを安全な場所に保存してね。', `${textField('表示名', 'display_name', state.profile || 'あなた', 'グループで表示する名前')}<label class="field-label" for="field-recovery">復旧コード（新規作成なら空欄）</label><input class="text-input" id="field-recovery" name="recovery_code" autocomplete="off" placeholder="以前のコードを入力">`, async (data) => {
      const recovery = String(data.get('recovery_code') || '').trim();
      const displayName = String(data.get('display_name') || '').trim() || 'あなた';
      try {
        if (accountReady() && state.remoteUser?.id) await uploadLocalData();
        const result = recovery
          ? await api('/v1/recover', { method: 'POST', body: JSON.stringify({ recovery_code: recovery }) })
          : await api('/v1/accounts', { method: 'POST', body: JSON.stringify({ display_name: displayName }) });
        sessionToken = result.session_token; localStorage.setItem(TOKEN_KEY, sessionToken);
        activateAccount(result.user); $('#display-name').value = state.profile; setConnection(true);
        showRecoveryCode(result.recovery_code);
        return false;
      } catch (error) { notify(`接続できません: ${error.message}`); return false; }
    });
  }
  async function refreshGroups(announce = true) {
    if (!accountReady()) { renderGroups(); return; }
    try {
      const result = await api('/v1/groups');
      state.groups = result.groups; state.selectedGroup = state.groups.some((g) => g.id === state.selectedGroup) ? state.selectedGroup : (state.groups[0]?.id || '');
      setConnection(true); save(); renderGroups();
      const active = state.groups.find((g) => g.id === state.selectedGroup);
      syncActivityPresence();
      if (active) await refreshGroupDay(active);
      await refreshReceivedLikes();
      if (announce) notify('グループを同期したよ');
    } catch (error) { setConnection(false); if (announce) notify(`同期できません: ${error.message}`); }
  }
  async function refreshReceivedLikes(date = selectedDate) {
    if (!accountReady()) return;
    const token = sessionToken;
    try {
      const { count } = await api(`/v1/likes?date=${encodeURIComponent(date)}`);
      if (token !== sessionToken || date !== selectedDate) return;
      likesForDay = { date, token, count };
      state.arcContext.likes = { ...(state.arcContext?.likes || {}), [date]: count };
      save();
      renderTimeline();
    } catch { /* Activity records still render if reactions are unavailable. */ }
  }
  async function refreshGroupDay(group) {
    if (!accountReady() || !group) { groupDay = null; groupEventData = null; renderGroups(); return; }
    refreshGroupPresence(group.id);
    const date = selectedDate;
    const token = sessionToken;
    const isCurrent = () => date === selectedDate && group.id === state.selectedGroup && token === sessionToken;
    const offset = new Date(`${date}T00:00:00`).getTimezoneOffset();
    const query = new URLSearchParams({ date, tz_offset: String(offset), week_key: periodKey('week'), month_key: periodKey('month') });
    try {
      const [result, events] = await Promise.all([
        api(`/v1/groups/${encodeURIComponent(group.id)}/day?${query}`),
        api(`/v1/groups/${encodeURIComponent(group.id)}/events`),
      ]);
      if (!isCurrent()) return;
      groupDay = result;
      groupEventData = { groupId: group.id, events: events.events || [], goalPenaltyEnabled: events.goal_penalty_enabled !== false };
      renderGroups();
    } catch (error) {
      if (!isCurrent()) return;
      groupDay = null;
      groupEventData = { groupId: group.id, events: [], goalPenaltyEnabled: true };
      renderGroups();
      notify(`グループを読み込めません: ${error.message}`);
    }
  }
  function renderGroupPresence() {
    const current = groupPresence.groupId === state.selectedGroup && groupPresence.token === sessionToken;
    const activities = new Map((current ? groupPresence.activities : [])
      .filter((activity) => Date.parse(activity.expires_at) > Date.now())
      .map((activity) => [activity.user_id, activity]));
    $$('#group-content [data-presence-member]').forEach((card) => {
      const userId = card.dataset.presenceMember;
      const activity = userId === state.remoteUser?.id ? state.current : activities.get(userId);
      const flame = $('.member-flame', card);
      const label = $('.member-presence', card);
      const effective = Boolean(activity && activity.effective !== false);
      const message = activity ? `${effective ? 'ARC中' : '活動中'} · ${activity.name}` : '';
      if (label.textContent !== message) label.textContent = message;
      label.hidden = !activity;
      flame.hidden = !effective;
    });
  }
  async function refreshGroupPresence(groupId = state.selectedGroup) {
    if (!accountReady() || !groupId || document.hidden || !$('#screen-groups').classList.contains('is-active')) return;
    const request = ++presenceRead;
    const token = sessionToken;
    const isCurrent = () => request === presenceRead && groupId === state.selectedGroup && token === sessionToken;
    try {
      const { activities } = await api(`/v1/groups/${encodeURIComponent(groupId)}/presence`);
      if (!isCurrent()) return;
      groupPresence = { groupId, token, activities };
    } catch {
      if (!isCurrent()) return;
      groupPresence = { groupId, token, activities: [] };
    }
    renderGroupPresence();
  }
  function refreshForegroundPresence() {
    if (document.hidden) return;
    syncActivityPresence();
    refreshGroupPresence();
    refreshReceivedLikes();
    if ($('#screen-today').classList.contains('is-active')) refreshSelectedRecordDay();
  }
  function escapeHtml(value = '') {
    return String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function inlineIcon(name) {
    const paths = {
      'book-open': '<path d="M12 7v14"/><path d="M3 18V5a1 1 0 0 1 1-1h3a5 5 0 0 1 5 5v12a4 4 0 0 0-4-3H4a1 1 0 0 1-1-1Z"/><path d="M21 18V5a1 1 0 0 0-1-1h-3a5 5 0 0 0-5 5v12a4 4 0 0 1 4-3h4a1 1 0 0 0 1-1Z"/>',
      dumbbell: '<path d="m6.5 6.5 11 11"/><path d="m21 21-1-1"/><path d="m3 3 1 1"/><path d="m18 22 4-4"/><path d="m2 6 4-4"/><path d="m3 10 7-7"/><path d="m14 21 7-7"/>',
      'circle-dot': '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="2"/>',
      car: '<path d="m5 11 1.5-5h11l1.5 5m-15 0h18v7H3v-7Zm3 7v2m12-2v2M6 14h2m8 0h2"/>',
      footsteps: '<path d="M7 13c-2 0-3 2-3 4s1 3 3 3 4-2 4-4-2-3-4-3Zm9-9c-2 0-3 2-3 4s1 3 3 3 4-2 4-4-2-3-4-3ZM5 10l1-2m2 1 1-2m5 11 1-2m2 1 1-2"/>',
      smartphone: '<rect x="6" y="2" width="12" height="20" rx="2"/><path d="M11 18h2"/>',
      bath: '<path d="M4 12V6a3 3 0 0 1 6 0v1m10 5v4a4 4 0 0 1-4 4H8a4 4 0 0 1-4-4v-4h16ZM7 20v2m10-2v2"/>',
      bed: '<path d="M3 4v16m18-8V8a2 2 0 0 0-2-2h-5v6H3m18 0H3v6h18v-6ZM7 9h.01M10 9h.01"/>',
      'shopping-bag': '<path d="M5 8h14l1 13H4L5 8Zm4 0V6a3 3 0 0 1 6 0v2"/>',
      house: '<path d="m3 10 9-7 9 7v10a1 1 0 0 1-1 1h-6v-7h-4v7H4a1 1 0 0 1-1-1V10Z"/>',
      pencil: '<path d="m4 16.5-.8 4.3 4.3-.8L20 7.5 16.5 4 4 16.5ZM14.5 6l3.5 3.5"/>',
      gamepad: '<path d="M6 8h12a4 4 0 0 1 3.8 5l-1 4a2 2 0 0 1-3.2 1l-3-2H9l-3 2a2 2 0 0 1-3.2-1l-1-4A4 4 0 0 1 6 8Zm1 3v4m-2-2h4m7-1h.01M18 14h.01"/>',
      wrench: '<path d="M14 6a5 5 0 0 0-6.5 6.5L3 17a2 2 0 1 0 3 3l4.5-4.5A5 5 0 0 0 17 9l-3 3-3-3 3-3Z"/>',
      alarm: '<circle cx="12" cy="13" r="8"/><path d="M12 9v4l3 2M5 3 2 6m17-3 3 3M9 21h6"/>',
      water: '<path d="M12 3s7 8 7 12a7 7 0 0 1-14 0c0-4 7-12 7-12Z"/><path d="M9 16a3 3 0 0 0 3 3"/>',
      laptop: '<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M2 21h20M8 17l-1 4m9-4 1 4"/>',
      coffee: '<path d="M10 2v2m4-2v2M4 7h14l-1 13H6L4 7Zm14 2h2a2 2 0 0 1 0 4h-2"/>',
      utensils: '<path d="M3 2v7a3 3 0 0 0 6 0V2M6 2v20m12-20v20m0-20c4 4 4 10 0 12"/>',
      moon: '<path d="M20.9 13A9 9 0 0 1 11 3.1 9 9 0 1 0 20.9 13Z"/>',
      music: '<path d="M9 18V5l12-2v13M9 18a3 3 0 1 1-3-3c1.7 0 3 1.3 3 3Zm12-2a3 3 0 1 1-3-3c1.7 0 3 1.3 3 3Z"/>',
      leaf: '<path d="M20 4c-8 0-14 3-14 10a6 6 0 0 0 6 6c7 0 10-7 8-16ZM4 21c2-5 6-8 12-11"/>',
      briefcase: '<rect x="3" y="7" width="18" height="14" rx="2"/><path d="M8 7V4h8v3m-13 5h18m-11 0v2h4v-2"/>',
      book: '<path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v17H6.5A2.5 2.5 0 0 0 4 22V5.5Zm0 0V22"/>',
      plus: '<path d="M12 5v14M5 12h14"/>',
      heart: '<path d="M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.7l-1.1-1.1a5.5 5.5 0 0 0-7.8 7.8l1.1 1.1L12 21l7.8-7.5 1.1-1.1a5.5 5.5 0 0 0-.1-7.8Z"/>',
    };
    return `<svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${paths[name] || paths['circle-dot']}</svg>`;
  }
  function activityIcon(activity) {
    return inlineIcon(activity.icon);
  }
  function notify(message) {
    const toast = $('#toast');
    toast.textContent = message;
    toast.classList.add('is-visible');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove('is-visible'), 2400);
  }
  function openModal(title, subtitle, formHtml, onSubmit, submitLabel = '保存') {
    $('#modal-content').innerHTML = `<h2 class="modal-title" id="modal-title">${escapeHtml(title)}</h2>${subtitle ? `<p class="modal-subtitle">${escapeHtml(subtitle)}</p>` : ''}<form class="modal-form" id="active-modal-form">${formHtml}<div class="modal-actions"><button class="button button-outline" type="button" data-close-modal>キャンセル</button><button class="button button-primary" type="submit">${escapeHtml(submitLabel)}</button></div></form>`;
    $('#modal-backdrop').hidden = false;
    const first = $('#active-modal-form [autofocus]') || $('#active-modal-form input, #active-modal-form textarea, #active-modal-form select');
    first?.focus();
    const form = $('#active-modal-form');
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const submit = $('[type="submit"]', form);
      if (submit.disabled) return;
      submit.disabled = true;
      try {
        const result = await onSubmit(new FormData(form));
        if (result !== false && form.isConnected) closeModal();
      } finally {
        submit.disabled = false;
      }
    });
  }
  function confirmDestructive(title, description, actionLabel, action) {
    openModal(title, description,
      '<p class="modal-alert">この操作を実行しますか？</p>',
      async () => {
        try { await action(); }
        catch (error) { notify(`操作できませんでした: ${error.message}`); return false; }
      }, actionLabel);
  }
  function closeModal() {
    if (firstSetupDialogActive) {
      localStorage.setItem(FIRST_SETUP_KEY, 'skipped');
      firstSetupDialogActive = false;
    }
    $('#modal-backdrop').hidden = true;
    $('#modal-content').replaceChildren();
    datePickerTrigger?.focus({ preventScroll: true });
    datePickerTrigger = null;
  }
  function finishFirstSetup(status) {
    localStorage.setItem(FIRST_SETUP_KEY, status);
    firstSetupDialogActive = false;
    closeModal();
  }
  function showHomeScreenSetup() {
    firstSetupDialogActive = true;
    $('#modal-content').innerHTML = `<h2 class="modal-title" id="modal-title">まずARCをホーム画面に追加</h2>
      <p class="modal-subtitle">iPhoneで通知を使うには、ホーム画面からARCを開く必要があります。</p>
      <ol class="setup-steps">
        <li><span>01</span><div><strong>Safariの共有ボタン</strong><small>画面下の共有アイコンをタップ</small></div></li>
        <li><span>02</span><div><strong>「ホーム画面に追加」</strong><small>追加を確定します</small></div></li>
        <li><span>03</span><div><strong>ホーム画面のARCを開く</strong><small>次回起動時に通知を設定できます</small></div></li>
      </ol>
      <div class="modal-actions setup-actions">
        <button class="button button-outline" type="button" id="setup-later">あとで</button>
        <button class="button button-primary" type="button" id="setup-home-done">追加したらARCを開く</button>
      </div>`;
    $('#modal-backdrop').hidden = false;
    $('#setup-later').addEventListener('click', () => finishFirstSetup('skipped'));
    $('#setup-home-done').addEventListener('click', () => finishFirstSetup('waiting-home-screen'));
  }
  function showNotificationSetup() {
    const supported = window.isSecureContext && 'Notification' in window && 'serviceWorker' in navigator && 'PushManager' in window;
    const denied = supported && Notification.permission === 'denied';
    const permissionGranted = supported && Notification.permission === 'granted';
    const explanation = !supported
      ? 'このブラウザではWeb通知を利用できません。iPhoneではSafariでホーム画面に追加したARCを開いてください。'
      : denied
        ? '通知がブロックされています。端末またはブラウザの設定でARCの通知を許可してください。'
        : '通知を許可すると、受け取る通知の種類を設定画面から選べます。朝の目標通知は時刻も設定できます。';
    firstSetupDialogActive = true;
    $('#modal-content').innerHTML = `<h2 class="modal-title" id="modal-title">通知を設定</h2>
      <p class="modal-subtitle">${explanation}</p>
      <div class="setup-note"><strong>通知の内容はあとで選べます</strong><span>朝の目標通知とグループ通知を分けて設定できます。グループ通知では活動開始・10 ARC到達・いいねを受け取れます。</span></div>
      <p class="notification-status setup-status" id="setup-notification-status" role="status" aria-live="polite"></p>
      <div class="modal-actions setup-actions">
        <button class="button button-outline" type="button" id="setup-later">あとで</button>
        ${supported && !denied ? `<button class="button button-primary" type="button" id="setup-notifications">${permissionGranted ? '通知を準備する' : '通知を許可する'}</button>` : ''}
      </div>`;
    $('#modal-backdrop').hidden = false;
    $('#setup-later').addEventListener('click', () => finishFirstSetup('skipped'));
    $('#setup-notifications')?.addEventListener('click', async (event) => {
      const button = event.currentTarget;
      const status = $('#setup-notification-status');
      button.disabled = true;
      status.textContent = '通知を準備しています…';
      try {
        const subscription = await getOrCreatePushSubscription();
        await savePushSubscription(subscription);
        finishFirstSetup('complete');
        notify('通知の準備ができたよ。受け取る内容は設定から選べるよ');
      } catch (error) {
        status.textContent = error.message || '通知を設定できませんでした。';
        button.disabled = false;
      }
    });
  }
  function showFirstSetupIfNeeded() {
    const setupStatus = localStorage.getItem(FIRST_SETUP_KEY);
    if (setupStatus === 'complete' || setupStatus === 'skipped') return;
    if (state.reminder.enabled || state.activityNotifications) {
      localStorage.setItem(FIRST_SETUP_KEY, 'complete');
      return;
    }
    if (isIOSDevice() && !isInstalledApp()) {
      if (setupStatus !== 'waiting-home-screen') showHomeScreenSetup();
      return;
    }
    showNotificationSetup();
  }
  function openLogoutModal() {
    openModal('この端末からログアウト', 'ログアウトすると、この端末に保存された記録・目標・ログイン情報を消去します。同期済みの記録はアカウントに残ります。', '<p class="modal-alert">未同期の記録を先に同期します。同期できない場合はログアウトを中止します。</p>', async () => {
      try {
        endCurrent();
        save();
        await syncActivityPresence();
        await uploadLocalData();
        await disablePushDevice();
        try { await api('/v1/session', { method: 'DELETE' }); }
        catch (error) { if (error.code !== 'authentication_required') throw error; }
        clearDeviceState();
        notify('この端末からログアウトしました');
      } catch (error) {
        notify(`同期できず、ログアウトを中止しました: ${error.message}`);
        return false;
      }
    }, 'ログアウトして消去');
  }
  function textField(label, name, value = '', placeholder = '') {
    return `<label class="field-label" for="field-${name}">${escapeHtml(label)}</label><input class="text-input" id="field-${name}" name="${name}" value="${escapeHtml(value)}" placeholder="${escapeHtml(placeholder)}" maxlength="80" required>`;
  }
  function goalKey(period) { return `${period}:${periodKey(period)}`; }
  function setGoal(period) {
    const labels = { day: selectedDate === dayKey() ? '今日の目標' : 'この日の目標', week: '今週の目標', month: '今月の目標' };
    const currentGoal = state.goals[goalKey(period)] || (period === 'day' ? state.arcContext?.goals?.[selectedDate] : '') || '';
    openModal(labels[period], '続けやすいように、一言だけ決めておこう。', textField('目標', 'goal', currentGoal, '例：論文を1ページ読む'), (data) => {
      const value = data.get('goal').trim();
      if (!value) return false;
      state.goals[goalKey(period)] = value;
      if (period === 'day') state.arcContext.goals = { ...(state.arcContext?.goals || {}), [selectedDate]: value };
      save(); renderGoals(); renderTimeline();
      if ($('#screen-stats').classList.contains('is-active')) renderStats();
      syncGoal(period, periodKey(period), value); notify('目標を保存したよ');
    });
  }
  function renderGoals() {
    const today = state.goals[`day:${selectedDate}`] || state.arcContext?.goals?.[selectedDate] || '';
    const label = selectedDate === dayKey() ? '今日の目標' : 'この日の目標';
    const button = $('#day-goal-button');
    $('#day-goal-label').textContent = label;
    $('#day-goal-value').textContent = today || '一言書く';
    button.classList.toggle('has-goal', Boolean(today));
    button.setAttribute('aria-label', today ? `${label}を編集。現在の目標：${today}` : `${label}を書く`);
    for (const [period, label] of [['week', '今週'], ['month', '今月']]) {
      const goal = state.goals[goalKey(period)] || '';
      $(`.period-goal[data-period="${period}"]`).setAttribute('aria-label', goal ? `${label}の目標: ${goal}。編集` : `${label}の目標を設定`);
      $(`#${period}-goal-short`).textContent = goal || '目標を設定';
    }
  }
  function openDatePicker(event) {
    datePickerTrigger = event.currentTarget;
    const today = dayKey();
    const previous = new Date(`${selectedDate}T12:00:00`);
    previous.setDate(previous.getDate() - 1);
    openModal('記録の日付を選ぶ', '', `<div class="modal-actions">
        <button class="button button-outline" type="button" data-date-shortcut="${dayKey(previous)}" autofocus>${selectedDate === today ? '昨日' : '前の日'}</button>
        <button class="button button-outline" type="button" data-date-shortcut="${today}">今日</button>
      </div>
      <label class="field-label" for="display-date">日付</label>
      <input class="text-input" id="display-date" type="date" name="date" value="${escapeHtml(selectedDate)}" required>`,
    (data) => selectDate(data.get('date')), '記録を見る');
    $$('[data-date-shortcut]', $('#modal-content')).forEach((button) => button.addEventListener('click', () => {
      selectDate(button.dataset.dateShortcut);
      closeModal();
    }));
  }
  function displayDate() {
    const date = new Date(`${selectedDate}T12:00:00`);
    const isToday = selectedDate === dayKey();
    const weekday = date.toLocaleDateString('ja-JP', { weekday: 'long' });
    const dateLabel = `${date.getMonth() + 1}月${date.getDate()}日`;
    $('#date-day').textContent = weekday;
    $('#date-label').textContent = dateLabel;
    const groupDateLabel = isToday ? '今日' : dateLabel;
    $('#date-button').setAttribute('aria-label', `${dateLabel}（${weekday}）。表示日を変更`);
    $('#quick-start').hidden = !isToday;
    $('#go-to-today').hidden = isToday;
    $('#groups-date-label').textContent = groupDateLabel;
    $('#groups-date-button').setAttribute('aria-label', `${groupDateLabel}。共有記録の日付を選択`);
  }
  function effective(activity) { return state.activities.find((a) => a.name === activity)?.effective ?? true; }
  function endCurrent(at = new Date()) {
    if (!state.current) return;
    const start = new Date(state.current.start).getTime();
    const end = Math.max(start + 1, at.getTime());
    const record = { id: state.current.id || crypto.randomUUID(), name: state.current.name, start: state.current.start, end: new Date(end).toISOString(), date: dayKey(new Date(start)), effective: state.current.effective, edited: false };
    state.records.push(record); syncRecord(record);
    if (accountReady() && state.current.id && !state.presenceStops.includes(state.current.id)) {
      state.presenceStops = [...state.presenceStops, state.current.id];
    }
    state.current = null;
  }
  function startActivity(name, isEffective = true, activityId = null) {
    if (!name) { notify('活動名を入力してください'); return false; }
    if (selectedDate !== dayKey()) { notify('今日に戻してから活動を始めてください'); return false; }
    const current = state.current;
    if (current && current.name === name && current.effective === isEffective
      && (current.activityId === undefined || current.activityId === activityId)) return;
    const startedAt = new Date();
    endCurrent(startedAt);
    state.current = { id: crypto.randomUUID(), activityId, name, start: startedAt.toISOString(), effective: isEffective };
    save();
    renderAll();
    syncActivityPresence();
    notifyActivityStart(state.current);
    if (activityId) focusActivityButton(activityId);
  }
  function updateActivityClock() {
    const current = state.current;
    const heading = $('#activity-heading');
    const since = $('#current-since');
    const timer = $('#current-elapsed');
    const label = current ? `${current.name}を記録中` : '活動を始める';
    if (heading.textContent !== label) heading.textContent = label;
    since.hidden = timer.hidden = $('#stop-button').hidden = !current;
    if (current) {
      since.textContent = `${formatTime(current.start)} 開始`;
      const elapsed = Math.max(0, Math.floor((Date.now() - new Date(current.start).getTime()) / 1000));
      timer.textContent = [Math.floor(elapsed / 3600), Math.floor(elapsed % 3600 / 60), elapsed % 60]
        .map((part) => String(part).padStart(2, '0')).join(':');
    }
  }
  function focusActivityButton(activityId) {
    const button = $$('[data-start-activity]', activityGrid)
      .find((item) => item.dataset.activityId === activityId) || $('#other-activity-button');
    const page = button.closest('.activity-launcher-page');
    if (page) showActivityPage([...activityGrid.children].indexOf(page));
    button.focus({ preventScroll: true });
  }
  function updateActivityPager() {
    const pageCount = activityGrid.children.length;
    $('#activity-pager').hidden = pageCount < 2;
    $('#activity-prev').disabled = activityPage === 0;
    $('#activity-next').disabled = activityPage >= pageCount - 1;
    const status = $('#activity-page-status');
    const label = pageCount > 1 ? `${activityPage + 1} / ${pageCount}` : '';
    if (status.textContent !== label) status.textContent = label;
  }
  function showActivityPage(index, smooth = false) {
    const page = Math.max(0, Math.min(index, activityGrid.children.length - 1));
    const width = activityGrid.clientWidth;
    if (smooth && width && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      activityGrid.scrollTo({ left: page * width, behavior: 'smooth' });
      return;
    }
    activityPage = page;
    if (width) activityGrid.scrollLeft = page * width;
    updateActivityPager();
  }
  function renderActivities() {
    const current = state.current;
    const activeId = current?.activityId === undefined && current
      ? state.activities.find((activity) => activity.name === current.name)?.id
      : current?.activityId;
    const activityButtons = state.activities.map((activity) => {
      const active = activity.id === activeId;
      return `<button class="activity-button${active ? ' is-active' : ''}" type="button" data-start-activity="${escapeHtml(activity.name)}" data-activity-id="${escapeHtml(activity.id)}" data-effective="${activity.effective}" aria-pressed="${active}"><span class="activity-icon">${activityIcon(activity)}</span><strong class="activity-choice-name">${escapeHtml(activity.name)}</strong></button>`;
    });
    const pages = [];
    for (let start = 0; start < activityButtons.length; start += ACTIVITY_PAGE_SIZE) {
      const choices = activityButtons.slice(start, start + ACTIVITY_PAGE_SIZE);
      const rows = [choices.slice(0, 4), choices.slice(4)].filter((row) => row.length);
      pages.push(`<div class="activity-launcher-page">${rows.map((row) =>
        `<div class="activity-launcher-row">${row.join('')}</div>`).join('')}</div>`);
    }
    const markup = pages.join('');
    if (markup !== activityPagesMarkup) {
      activityPagesMarkup = markup;
      activityGrid.innerHTML = markup;
      showActivityPage(activityPage);
    }
    $('#settings-activity-list').innerHTML = state.activities.map((activity) => `<div class="settings-activity-row"><span class="activity-mini-icon">${activityIcon(activity)}</span><strong>${escapeHtml(activity.name)}</strong><small>${activity.effective ? 'ARC対象' : 'その他'}</small><button class="activity-row-edit" aria-label="${escapeHtml(activity.name)}を編集" data-edit-activity="${escapeHtml(activity.id)}">編集</button><button class="activity-row-delete" aria-label="${escapeHtml(activity.name)}を削除" data-delete-activity="${escapeHtml(activity.id)}">削除</button></div>`).join('');
  }
  function recordsForDate() {
    const list = state.records.filter((r) => r.date === selectedDate).map((r) => ({ ...r, live: false }));
    if (state.current && dayKey(new Date(state.current.start)) === selectedDate) list.push({ ...state.current, end: new Date().toISOString(), date: selectedDate, live: true });
    return list.sort((a, b) => new Date(a.start) - new Date(b.start));
  }
  function dateBounds(date) {
    const start = new Date(`${date}T00:00:00`);
    const end = new Date(start);
    end.setDate(end.getDate() + 1);
    return [start.getTime(), end.getTime()];
  }
  function scoreDateArc(date, records = state.records, extra = {}) {
    const [start, end] = dateBounds(date);
    const source = [...records];
    if (state.current) source.push({ ...state.current, end: new Date().toISOString() });
    const eventWindows = extra.eventWindows || state.arcContext?.events || [];
    const cachedLikes = date === likesForDay.date && likesForDay.token === sessionToken
      ? likesForDay.count : state.arcContext?.likes?.[date] || 0;
    return scoreArc({
      records: source,
      eventWindows,
      start,
      end,
      hasGoal: Boolean(state.goals[`day:${date}`] || state.arcContext?.goals?.[date]),
      goalPenaltyEnabled: extra.goalPenaltyEnabled !== false,
      likes: extra.likes ?? cachedLikes,
    });
  }
  function formatTime(value) {
    return new Date(value).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
  }
  function renderTimeline() {
    const records = recordsForDate();
    const isToday = selectedDate === dayKey();
    const coordinate = (value) => positionInDay(new Date(value), selectedDate);
    const bands = records.map((record) => {
      const left = coordinate(record.start);
      const width = Math.max(0, coordinate(record.end) - left);
      const kind = record.live ? 'is-live' : record.effective ? 'is-effective' : 'is-other';
      return `<span class="day-band ${kind}" style="left:${left}%;width:${width}%"></span>`;
    });
    if (isToday) bands.push(`<span class="day-now" style="left:${coordinate(Date.now())}%"></span>`);
    $('#day-track').innerHTML = bands.join('');

    const list = $('#timeline-blocks');
    const focusedRecord = list.contains(document.activeElement) ? document.activeElement.dataset.editRecord : null;
    const entries = records.map((record) => {
      const time = `${formatTime(record.start)} – ${record.live ? '記録中' : formatTime(record.end)}`;
      const note = record.live ? '' : record.edited ? '修正済み' : record.manual ? '手入力' : '';
      const row = `<span class="log-time">${time}</span><strong>${escapeHtml(record.name)}</strong>${note ? `<small>${note}</small>` : ''}`;
      if (record.live) return `<li><div class="log-row is-live">${row}</div></li>`;
      return `<li><button class="log-row" type="button" data-edit-record="${escapeHtml(record.id)}" aria-label="${escapeHtml(record.name)}、${time}${note ? `、${note}` : ''}を編集">${row}<span class="log-edit" aria-hidden="true">編集</span></button></li>`;
    }).join('');
    if (list.innerHTML !== entries) {
      list.innerHTML = entries;
      if (focusedRecord) $$('[data-edit-record]', list).find((button) => button.dataset.editRecord === focusedRecord)?.focus({ preventScroll: true });
    }
    const empty = $('#timeline-empty');
    const emptyText = recordDayStatus || 'この日の記録はありません。';
    if (empty.textContent !== emptyText) empty.textContent = emptyText;
    empty.classList.toggle('is-visible', records.length === 0);
    $('#arc-label').textContent = isToday ? '今日のARC' : 'この日のARC';
    const score = scoreDateArc(selectedDate);
    const arc = score.activityArc;
    const minutes = score.activityMs / 60000;
    const likes = likesForDay.date === selectedDate && likesForDay.token === sessionToken
      ? likesForDay.count : state.arcContext?.likes?.[selectedDate] || 0;
    $('#arc-score').textContent = String(score.total);
    $('#likes-count').textContent = String(likes);
    $('#daily-likes-card').classList.toggle('is-hidden', !isToday);
    if (isToday && accountReady()) {
      const day = dayKey();
      if (lastReportedMilestone.day !== day) lastReportedMilestone = { day, arc: 0 };
      const milestone = Math.floor(score.total / 10) * 10;
      if (milestone >= 10 && milestone > lastReportedMilestone.arc) {
        lastReportedMilestone.arc = milestone;
        api('/v1/arc-milestones', { method: 'POST', body: JSON.stringify({ day, arc: milestone, tz_offset: new Date().getTimezoneOffset() }) }).catch(() => {
          if (lastReportedMilestone.day === day && lastReportedMilestone.arc === milestone) lastReportedMilestone.arc = milestone - 10;
        });
      }
    }
    const wholeMinutes = Math.floor(minutes);
    const hours = Math.floor(wholeMinutes / 60);
    $('#effective-time').textContent = hours ? `${hours}時間${wholeMinutes % 60}分` : `${wholeMinutes}分`;
    const ruleNotes = [score.penalized ? '目標なし −10%' : '目標設定済み', 'イベント中 ×1.2'];
    if (likes) ruleNotes.push(`いいね +${likes}`);
    $('#arc-bonus-label').textContent = `5分で1 ARC · ${ruleNotes.join(' · ')}`;
  }
  function openActivityModal(activity = null) {
    const isEdit = Boolean(activity);
    const icons = ['book-open', 'dumbbell', 'circle-dot', 'laptop', 'coffee', 'utensils', 'moon', 'music', 'leaf', 'briefcase', 'book', 'car', 'footsteps', 'smartphone', 'bath', 'bed', 'shopping-bag', 'house', 'pencil', 'gamepad', 'wrench', 'alarm', 'water'];
    const selectedIcon = icons.includes(activity?.icon) ? activity.icon : (activity?.id === 'study' ? 'book-open' : activity?.id === 'exercise' ? 'dumbbell' : 'circle-dot');
    const iconPicker = `<span class="field-label">アイコン</span><input type="hidden" name="icon" value="${selectedIcon}"><div class="activity-icon-picker" role="group" aria-label="活動アイコン">${icons.map((icon) => `<button class="icon-choice ${icon === selectedIcon ? 'is-selected' : ''}" type="button" data-icon-choice="${icon}" aria-label="${icon}を選択" aria-pressed="${icon === selectedIcon}">${inlineIcon(icon)}</button>`).join('')}</div>`;
    const html = `${textField('活動名', 'name', activity?.name || '', '例：研究')}
      ${iconPicker}
      <label class="field-label" for="activity-kind">ARCに含める</label><select class="select-input" id="activity-kind" name="effective"><option value="true" ${activity?.effective !== false ? 'selected' : ''}>含める</option><option value="false" ${activity?.effective === false ? 'selected' : ''}>含めない</option></select>`;
    openModal(isEdit ? '活動を編集' : '活動を追加', 'アイコンと名前を選んで、自分の活動項目に。', html, (data) => {
      const name = data.get('name').trim();
      if (!name) return false;
      if (isEdit) activity.name = name, activity.icon = data.get('icon'), activity.effective = data.get('effective') === 'true';
      else state.activities.push({ id: crypto.randomUUID(), name, icon: data.get('icon'), effective: data.get('effective') === 'true' });
      save(); renderActivities(); notify(isEdit ? '活動を更新したよ' : '活動を追加したよ');
    });
  }
  function openRecordModal(record = null) {
    const startDate = record?.start ? new Date(record.start) : new Date();
    const endDate = record?.end && !record.live ? new Date(record.end) : new Date(startDate.getTime() + 30 * 60000);
    const html = `${textField('活動名', 'name', record?.name || '', '例：読書')}
      <label class="field-label" for="record-start">開始</label><input class="time-input" type="time" id="record-start" name="start" value="${startDate.toTimeString().slice(0, 5)}" required>
      <label class="field-label" for="record-end">終了</label><input class="time-input" type="time" id="record-end" name="end" value="${endDate.toTimeString().slice(0, 5)}" required>
      <label class="field-label" for="record-effective">ARC</label><select class="select-input" id="record-effective" name="effective"><option value="true" ${(record?.effective ?? true) ? 'selected' : ''}>対象</option><option value="false" ${record?.effective === false ? 'selected' : ''}>対象外</option></select>
      ${record ? '<button class="text-button record-delete-action" id="delete-record-button" type="button">記録を削除</button>' : ''}`;
    const recordDate = new Date(`${selectedDate}T12:00:00`);
    const dateLabel = selectedDate === dayKey() ? '今日' : `${recordDate.getMonth() + 1}月${recordDate.getDate()}日`;
    const description = record
      ? '活動名、開始・終了時刻、ARC対象を修正できます。'
      : `「${dateLabel}」に記録し忘れた活動を追加します。開始・終了時刻を入力してください。`;
    openModal(record ? '記録を修正' : '記録を追加', description, html, (data) => {
      if (record && !state.records.some((item) => item.id === record.id)) {
        notify('この記録は削除済みです。');
        return false;
      }
      const [sh, sm] = data.get('start').split(':').map(Number);
      const [eh, em] = data.get('end').split(':').map(Number);
      const start = new Date(`${selectedDate}T00:00:00`); start.setHours(sh, sm, 0, 0);
      const end = new Date(`${selectedDate}T00:00:00`); end.setHours(eh, em, 0, 0);
      if (end <= start) { notify('終了時刻は開始時刻より後にしてね'); return false; }
      const item = { id: record?.id || crypto.randomUUID(), name: data.get('name').trim(), start: start.toISOString(), end: end.toISOString(), date: selectedDate, effective: data.get('effective') === 'true', edited: Boolean(record), manual: record?.manual ?? !record };
      if (record) state.records = state.records.filter((r) => r.id !== record.id);
      state.records.push(item); save(); renderTimeline(); syncRecord(item); notify(record ? '修正を記録したよ' : '記録を追加したよ');
    });
    if (record) $('#delete-record-button').addEventListener('click', () => {
      const time = `${formatTime(record.start)}〜${formatTime(record.end)}`;
      confirmDestructive('記録を削除', `「${record.name}」（${dateLabel}の${time}）を削除します。共有している場合はグループの記録からも消えます。`, '削除する', () => deleteRecord(record.id));
    });
  }
  async function deleteRecord(id) {
    const userId = state.remoteUser?.id;
    const token = sessionToken;
    if (userId || token) {
      if (!accountReady() || !userId) throw new Error('共有アカウントに接続してから削除してください。');
      try {
        const result = await api('/v1/records', { method: 'DELETE', body: JSON.stringify({ id }) });
        if (result.ok !== true) throw new Error('削除結果を確認できませんでした。もう一度お試しください。');
      } catch (error) {
        if (error.code === 'authentication_required') throw new Error('共有アカウントに再接続してから削除してください。');
        if (error.code === 'not_found') throw new Error('共有サーバーの更新後に記録を削除できます。');
        throw error;
      }
      if (token !== sessionToken || userId !== state.remoteUser?.id) return;
    }
    applyRecordDeletion(id, userId);
    notify('記録を削除しました。');
  }
  function localDateTimeValue(timestamp) {
    const date = new Date(timestamp - new Date(timestamp).getTimezoneOffset() * 60000);
    return date.toISOString().slice(0, 16);
  }
  function openCreateEventModal(group) {
    if (!accountReady()) return requireAccount(() => openCreateEventModal(group));
    const start = new Date(Date.now() + 60 * 60000);
    start.setMinutes(Math.ceil(start.getMinutes() / 15) * 15, 0, 0);
    const end = new Date(start.getTime() + 60 * 60000);
    const fields = `${textField('イベント名', 'title', '', '例：朝の勉強会')}
      <label class="field-label" for="event-start">開始日時</label><input class="time-input event-time-input" type="datetime-local" id="event-start" name="start" value="${localDateTimeValue(start)}" required>
      <label class="field-label" for="event-end">終了日時</label><input class="time-input event-time-input" type="datetime-local" id="event-end" name="end" value="${localDateTimeValue(end)}" required>
      <p class="field-help">イベント中に記録したARC対象の時間が1.2倍になります。作成者は自動で参加します。</p>`;
    openModal('予定を作成', '勉強会・合トレ・作業会など、仲間が参加できる時間を決めます。', fields, async (data) => {
      const startDate = new Date(data.get('start'));
      const endDate = new Date(data.get('end'));
      if (!Number.isFinite(startDate.getTime()) || !Number.isFinite(endDate.getTime()) || endDate <= startDate) {
        notify('終了日時は開始日時より後にしてください。');
        return false;
      }
      try {
        await api(`/v1/groups/${encodeURIComponent(group.id)}/events`, {
          method: 'POST',
          body: JSON.stringify({ title: data.get('title').trim(), start: startDate.toISOString(), end: endDate.toISOString() }),
        });
        await afterEventChange(group);
        notify('予定を作成しました。');
      } catch (error) {
        notify(`予定を作成できません: ${error.message}`);
        return false;
      }
    }, '予定を作成');
  }
  async function afterEventChange(group) {
    await refreshGroupDay(group);
    await refreshRecordDay(selectedDate, ++recordDayRequest);
    if ($('#screen-stats').classList.contains('is-active')) await refreshStats();
  }
  function renderGroupEvents(group) {
    const data = groupEventData?.groupId === group.id ? groupEventData : null;
    const events = data?.events || [];
    const cards = events.map((item) => {
      const start = new Date(item.start);
      const end = new Date(item.end);
      const dateLabel = start.toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit' });
      const endLabel = end.toLocaleString('ja-JP', { hour: '2-digit', minute: '2-digit' });
      const actions = item.can_join
        ? `<button class="event-join" type="button" data-event-join="${escapeHtml(group.id)}" data-event-id="${escapeHtml(item.id)}">参加する</button>`
        : item.can_leave
          ? `<button class="event-join is-joined" type="button" data-event-leave="${escapeHtml(group.id)}" data-event-id="${escapeHtml(item.id)}">参加取消</button>`
          : item.joined ? '<span class="event-joined-label">参加予定</span>' : '';
      const cancel = item.can_cancel ? `<button class="text-button event-cancel" type="button" data-event-cancel="${escapeHtml(group.id)}" data-event-id="${escapeHtml(item.id)}">削除</button>` : '';
      return `<article class="event-card"><div class="event-date-box"><strong>${start.getDate()}</strong><span>${start.toLocaleDateString('ja-JP', { weekday: 'short' })}</span></div>
        <div class="event-main"><h4>${escapeHtml(item.title)}</h4><p>${dateLabel}–${endLabel}</p><p class="event-members">${item.participant_count}人参加</p></div>
        <div class="event-actions">${actions}${cancel}</div></article>`;
    }).join('');
    const penaltyEnabled = data?.goalPenaltyEnabled !== false;
    const rule = group.is_host
      ? `<label class="event-rule-toggle"><input type="checkbox" data-goal-penalty="${escapeHtml(group.id)}" ${penaltyEnabled ? 'checked' : ''}><span>このグループでは、今日の目標が空欄ならARCを10%減らす</span></label>`
      : `<p class="event-rule-status">このグループの目標未入力ペナルティ：${penaltyEnabled ? 'オン' : 'オフ'}</p>`;
    return `<section class="group-section"><div class="group-section-heading"><h3>予定</h3><button class="button button-outline button-small" data-create-event="${escapeHtml(group.id)}">${inlineIcon('plus')} 作成</button></div>
      <p class="event-rule-copy">参加したイベント中のARC対象活動は1.2倍。いいねは1件につき+1 ARC。</p>${rule}
      <div class="event-list">${cards || '<p class="empty-event">予定はまだありません。日時を決めて仲間を誘おう。</p>'}</div></section>`;
  }
  function renderGroups() {
    const switcher = $('#group-switcher');
    switcher.innerHTML = state.groups.map((g) => `<button class="group-pill ${g.id === state.selectedGroup ? 'is-active' : ''}" data-select-group="${escapeHtml(g.id)}">${escapeHtml(g.name)}</button>`).join('');
    const group = state.groups.find((g) => g.id === state.selectedGroup) || state.groups[0];
    if (group) state.selectedGroup = group.id;
    $('#group-empty-card').classList.toggle('is-hidden', Boolean(group));
    const content = $('#group-content');
    content.classList.toggle('is-visible', Boolean(group));
    const banner = $('#group-banner', content);
    const memberList = $('#group-member-list', content);
    const footer = $('#group-footer', content);
    if (!group) {
      banner.replaceChildren();
      memberList.replaceChildren();
      footer.replaceChildren();
      renderSharingSettings();
      return;
    }
    const members = group.members || [];
    const goals = groupDay?.goals || [];
    const dayRecords = groupDay?.records || [];
    const selfId = state.remoteUser?.id;
    const deletedIds = new Set(selfId ? loadSyncState(selfId).deletedRecordIds : []);
    const memberCards = members.map((m) => {
      const own = m.id === selfId;
      const shared = Boolean(m.sharing_enabled);
      const records = own && !shared ? state.records.filter((r) => r.date === selectedDate)
        : dayRecords.filter((r) => r.user_id === m.id && (!own || !deletedIds.has(r.id)));
      const dayMember = groupDay?.members?.find((member) => member.id === m.id);
      const arc = dayMember?.arc ?? (own && !shared ? scoreDateArc(selectedDate).total : null);
      const goalItems = goals.filter((g) => g.user_id === m.id && g.text).map((g) => `<small>${{ day: '今日', week: '今週', month: '今月' }[g.period]}：${escapeHtml(g.text)}</small>`).join('');
      const timeline = shared || own ? `<div class="member-timeline-preview" role="img" aria-label="${selectedDate === dayKey() ? '今日' : 'この日'}の活動時間">${records.map((r) => {
        const dayStart = new Date(`${selectedDate}T00:00:00`);
        const start = Math.max(new Date(r.starts_at || r.start).getTime(), dayStart.getTime());
        const end = Math.min(new Date(r.ends_at || r.end).getTime(), dayStart.getTime() + 86400000);
        if (end <= start) return '';
        const left = (start - dayStart.getTime()) / 864000;
        const width = Math.max(0.5, (end - start) / 864000);
        return `<span style="left:${left}%;width:${width}%" title="${escapeHtml(r.activity_name || r.name)}"></span>`;
      }).join('')}</div>` : `<p class="member-state">タイムラインは非共有</p>`;
      const like = !own && shared && selectedDate === dayKey() ? `<button class="like-button" data-like-group="${escapeHtml(group.id)}" data-like-user="${escapeHtml(m.id)}">${inlineIcon('heart')} いいね</button>` : '';
      const remove = group.is_host && !own ? `<button class="activity-row-delete" data-member-remove="${escapeHtml(group.id)}" data-user-id="${escapeHtml(m.id)}">メンバーを削除</button>` : '';
      return `<article class="member-card" data-presence-member="${escapeHtml(m.id)}"><div class="member-top"><span class="member-avatar ${own ? 'self' : ''}">${escapeHtml((m.display_name || '？').slice(0, 1))}<span class="member-flame" aria-hidden="true" hidden>🔥</span></span><div class="member-meta"><span class="member-name">${escapeHtml(m.display_name)}</span><span class="member-presence" hidden></span><span class="member-state">${own ? 'あなた' : shared ? 'タイムライン共有中' : '目標のみ共有中'}</span>${goalItems}</div><strong class="member-arc">${(shared || own) && Number.isInteger(arc) ? `${arc} ARC` : '—'}</strong></div>${timeline}<div class="member-card-actions"><span>${shared || own ? (selectedDate === dayKey() ? '今日の記録' : 'この日の記録') : '共有オフ'}</span>${like}${remove}</div></article>`;
    }).join('');
    const hostActions = group.is_host ? `<div class="group-banner-actions">
      <button class="button button-outline button-small" type="button" data-group-rename="${escapeHtml(group.id)}">名前変更</button>
      <button class="button button-outline button-small" type="button" aria-label="メンバーを招待" data-group-invite="${escapeHtml(group.id)}">招待</button>
    </div>` : '';
    banner.innerHTML = `<div><h2>${escapeHtml(group.name)}</h2><p>${group.is_host ? 'あなたがホスト' : '参加メンバー'} · ${members.length}人</p></div>${hostActions}`;
    $('#refresh-group-button', content).dataset.refreshGroup = group.id;
    const hasSharedMember = members.some((m) => m.id !== selfId && m.sharing_enabled);
    memberList.innerHTML = memberCards || '<p class="empty-event">メンバーはいません。</p>';
    if (!hasSharedMember) memberList.insertAdjacentHTML('beforeend', '<button class="button button-outline button-small" type="button" data-preview-like>いいねを試す</button>');
    footer.innerHTML = `${renderGroupEvents(group)}
      <div class="group-join-row">${group.is_host ? `<button class="button button-outline button-small" data-group-delete="${escapeHtml(group.id)}">グループを削除</button>` : `<button class="button button-outline button-small" data-group-leave="${escapeHtml(group.id)}">グループを退出</button>`}</div>
      <p class="group-policy">目標はメンバーに共有されます。いまの活動・過去の記録・ARCは、共有をオンにしたメンバー分だけ表示されます。</p>`;
    renderGroupPresence();
    save(); renderSharingSettings();
  }
  function openLikePreview() {
    openModal('いいねを試す', 'サンプルです。タップすると、相手に届く反応を確認できます。',
      `<div class="member-card"><div class="member-top"><span class="member-avatar" aria-hidden="true">例</span>
        <div class="member-meta"><span class="member-name">サンプルメンバー</span><span class="member-state">今日の記録</span></div></div>
        <div class="member-card-actions"><span id="demo-like-status" role="status">いいね 0件</span>
        <button class="like-button" type="button" id="demo-like-button" aria-pressed="false" autofocus>${inlineIcon('heart')} いいね</button></div></div>`,
      () => {}, '閉じる');
    $('#demo-like-button').addEventListener('click', (event) => {
      const button = event.currentTarget;
      if (button.getAttribute('aria-pressed') === 'true') return;
      button.setAttribute('aria-pressed', 'true');
      button.classList.add('is-liked');
      $('#demo-like-status').textContent = 'いいね 1件 · +1 ARC';
    });
  }
  function renderSharingSettings() {
    $('#sharing-settings').innerHTML = state.groups.length ? state.groups.map((g) => `<label class="sharing-row"><span><strong>${escapeHtml(g.name)}</strong><small>いまの活動・過去のタイムライン・ARCを共有</small></span><input type="checkbox" data-share-toggle="${escapeHtml(g.id)}" ${g.sharing_enabled ? 'checked' : ''}></label>`).join('') : '<p class="field-help">グループを作るとここに表示されます。</p>';
  }
  function createGroup() {
    if (!accountReady()) return requireAccount(createGroup);
    openModal('グループを作成', 'メール不要。メンバーは一人で複数のグループに参加できます。', textField('グループ名', 'name', '', '例：朝活チーム'), async (data) => {
      try {
        const result = await api('/v1/groups', { method: 'POST', body: JSON.stringify({ name: data.get('name').trim() }) });
        state.selectedGroup = result.group.id; await refreshGroups(false); notify('グループを作成したよ');
      } catch (error) { notify(`作成できません: ${error.message}`); return false; }
    });
  }
  function renameGroup(groupId) {
    const group = state.groups.find((item) => item.id === groupId);
    if (!group?.is_host) return;
    openModal('グループ名を変更', 'ホストが変更できます。', `<label class="field-label" for="group-name">グループ名</label><input class="text-input" id="group-name" name="name" maxlength="48" value="${escapeHtml(group.name)}" required>`, async (data) => {
      const name = data.get('name').trim();
      if (!name) { notify('グループ名を入力してください'); return false; }
      try {
        const result = await api(`/v1/groups/${encodeURIComponent(groupId)}`, { method: 'PATCH', body: JSON.stringify({ name }) });
        group.name = result.group.name;
        save(); renderGroups();
        notify('グループ名を変更したよ');
      } catch (error) { notify(`変更できません: ${error.message}`); return false; }
    }, '変更する');
  }
  function joinGroup() {
    if (!accountReady()) return requireAccount(joinGroup);
    openModal('招待コードで参加', '招待コードは1回だけ使えて、発行から1時間で期限切れになります。', textField('招待コード', 'code', '', 'ホストから受け取ったコード'), async (data) => {
      try {
        const result = await api('/v1/invites/redeem', { method: 'POST', body: JSON.stringify({ code: data.get('code').trim() }) });
        state.selectedGroup = result.group.id; await refreshGroups(false); notify('グループに参加したよ');
      } catch (error) { notify(error.code === 'invite_expired_or_used' ? '招待コードは期限切れか、使用済みです' : `参加できません: ${error.message}`); return false; }
    });
  }
  function requireAccount(action) {
    if (accountReady()) return action();
    if (!API_ROOT) { notify('共有APIの接続準備中です'); return; }
    pendingAccountAction = action; openAccountModal();
  }
  async function createInvite(groupId) {
    try {
      const result = await api(`/v1/groups/${encodeURIComponent(groupId)}/invites`, { method: 'POST', body: '{}' });
      const expires = new Date(result.expires_at).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
      $('#modal-content').innerHTML = `<h2 class="modal-title" id="modal-title">招待コード</h2><p class="modal-subtitle">1回だけ使えます。${expires}に期限切れになります。</p><div class="code-box" id="invite-code-value">${escapeHtml(result.code)}</div><div class="modal-actions"><button class="button button-primary" type="button" id="share-invite-code">共有</button><button class="button button-outline" type="button" id="copy-invite-code">コピー</button><button class="button button-outline" type="button" id="close-invite-code">閉じる</button></div>`;
      $('#modal-backdrop').hidden = false;
      $('#share-invite-code').addEventListener('click', async () => {
        const groupName = state.groups.find((group) => group.id === groupId)?.name || 'ARCグループ';
        const text = `${groupName}への招待です。\n招待コード：${result.code}\n有効期限：${expires}\n参加はこちら：`;
        const shareData = { title: `${groupName}への招待`, text, url: 'https://twokumin.github.io/arc/' };
        if (navigator.share) {
          try { await navigator.share(shareData); }
          catch (error) { if (error.name !== 'AbortError') notify('共有できませんでした。コピーを使ってください。'); }
          return;
        }
        try {
          await navigator.clipboard.writeText(`${text} https://twokumin.github.io/arc/`);
          notify('招待内容をコピーしたよ');
        } catch { notify(`招待コード: ${result.code}`); }
      });
      $('#copy-invite-code').addEventListener('click', async () => { try { await navigator.clipboard.writeText(result.code); notify('招待コードをコピーしたよ'); } catch { notify(`招待コード: ${result.code}`); } });
      $('#close-invite-code').addEventListener('click', closeModal);
    } catch (error) { notify(`招待コードを作れません: ${error.message}`); }
  }
  function statisticsDates(today) {
    const first = new Date(today);
    const last = new Date(today);
    if (statsView === 'year') {
      first.setDate(1);
      first.setMonth(0, 1);
      first.setFullYear(first.getFullYear() - statsOffset);
      last.setFullYear(first.getFullYear(), 11, 31);
    } else {
      last.setDate(last.getDate() - statsOffset * 7);
      first.setTime(last.getTime());
      first.setDate(first.getDate() - 6);
    }
    const dates = [];
    for (const date = new Date(first); date <= last; date.setDate(date.getDate() + 1)) {
      dates.push({ key: dayKey(date), date: new Date(date), minutes: 0, effectiveMinutes: 0, segments: [] });
    }
    return dates;
  }
  function collectStatistics(days, records, todayKey, includeTimeBands) {
    const activities = new Map();
    for (const record of records) {
      const startMs = Date.parse(record.start ?? record.starts_at);
      const endMs = Date.parse(record.end ?? record.ends_at);
      if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) continue;
      const effective = record.effective !== false;
      for (const chartDay of days) {
        if (chartDay.key > todayKey) continue;
        const [dayStart, dayEnd] = dateBounds(chartDay.key);
        const clippedStart = Math.max(startMs, dayStart);
        const clippedEnd = Math.min(endMs, dayEnd, chartDay.key === todayKey ? Date.now() : dayEnd);
        const duration = Math.max(0, clippedEnd - clippedStart);
        if (!duration) continue;
        const minutes = duration / 60000;
        chartDay.minutes += minutes;
        if (effective) chartDay.effectiveMinutes += minutes;
        activities.set(record.name || record.activity_name, (activities.get(record.name || record.activity_name) || 0) + minutes);
        if (includeTimeBands) {
          const left = (clippedStart - dayStart) / (dayEnd - dayStart) * 100;
          const width = (clippedEnd - clippedStart) / (dayEnd - dayStart) * 100;
          chartDay.segments.push({ left, width, effective });
        }
      }
    }
    for (const day of days) {
      if (day.key <= todayKey) day.arc = scoreDateArc(day.key, records).activityArc
        + Math.min(5, Number(state.arcContext?.likes?.[day.key] || 0));
    }
    return {
      minutes: days.reduce((sum, day) => sum + day.minutes, 0),
      arc: days.reduce((sum, day) => sum + statsDayArc(day), 0),
      activeDays: days.filter((day) => day.minutes > 0).length,
      activities: [...activities].sort((a, b) => b[1] - a[1]),
    };
  }
  function positionInDay(date, key) {
    const localDate = dayKey(date);
    if (localDate < key) return 0;
    if (localDate > key) return 100;
    return (date.getHours() * 60 + date.getMinutes() + date.getSeconds() / 60) / 14.4;
  }
  function statsDayArc(day) { return day.arc ?? Math.floor(day.effectiveMinutes / 5); }
  function statsDuration(minutes) {
    if (minutes > 0 && minutes < 1) return '1分未満';
    const whole = Math.floor(minutes);
    const hours = Math.floor(whole / 60);
    const remaining = whole % 60;
    if (!hours) return `${remaining}分`;
    return remaining ? `${hours}時間${remaining}分` : `${hours}時間`;
  }
  function heatLevel(arc) {
    if (arc >= 48) return 4;
    if (arc >= 24) return 3;
    if (arc >= 12) return 2;
    return arc > 0 ? 1 : 0;
  }
  function statsDayLabel(day) {
    return `${day.date.toLocaleDateString('ja-JP', { month: 'long', day: 'numeric', weekday: 'short' })}、${statsDayArc(day)} ARC、記録した時間 ${statsDuration(day.minutes)}`;
  }
  function renderStatsWeek(days, todayKey) {
    const rows = days.map((day) => {
      const segments = day.segments.map(({ left, width, effective }) =>
        `<span class="stats-segment ${effective ? '' : 'is-other'}" style="left:${left}%;width:${width}%"></span>`).join('');
      const date = `${day.date.getMonth() + 1}/${day.date.getDate()}`;
      const weekday = day.date.toLocaleDateString('ja-JP', { weekday: 'short' });
      return `<button class="stats-day-row" type="button" data-stats-date="${day.key}" aria-label="${escapeHtml(statsDayLabel(day))}" ${day.key === todayKey ? 'aria-current="date"' : ''}>
        <span class="stats-row-date">${date}<small>${weekday}</small></span>
        <span class="stats-track" aria-hidden="true">${segments}</span>
        <span class="stats-row-arc">${statsDayArc(day)} <small>ARC</small></span>
      </button>`;
    }).join('');
    return `<div class="stats-week-scale" aria-hidden="true"><div><span>0</span><span>6</span><span>12</span><span>18</span><span>24時</span></div></div>
      <div class="stats-week">${rows}</div>
      <div class="stats-legend"><span><i class="stats-key"></i>ARC対象</span><span><i class="stats-key is-other"></i>その他</span></div>`;
  }
  function renderStatsYear(days, todayKey) {
    const weekdays = ['月', '火', '水', '木', '金', '土', '日'];
    const byDate = new Map(days.map((day) => [day.key, day]));
    const first = new Date(days[0].date);
    first.setDate(first.getDate() - (first.getDay() + 6) % 7);
    const weeks = [];
    const last = days[days.length - 1].date;
    for (const monday = new Date(first); monday <= last; monday.setDate(monday.getDate() + 7)) {
      let monthStart = '';
      const cells = weekdays.map((_, weekday) => {
        const date = new Date(monday); date.setDate(monday.getDate() + weekday);
        const day = byDate.get(dayKey(date));
        if (!day) return '<span class="stats-cell is-outside-year" aria-hidden="true"></span>';
        if (date.getDate() === 1) monthStart = String(date.getMonth() + 1);
        if (day.key > todayKey) return '<span class="stats-cell is-future" aria-hidden="true"></span>';
        const label = escapeHtml(statsDayLabel(day));
        return `<button class="stats-cell" type="button" data-stats-date="${day.key}" data-level="${heatLevel(statsDayArc(day))}" aria-label="${label}" title="${label}"${day.key === todayKey ? ' aria-current="date"' : ''}></button>`;
      }).join('');
      const label = monthStart ? `<span class="stats-month-label">${monthStart}月</span>` : '<span></span>';
      weeks.push(`<div class="stats-week-column"${monthStart ? ` data-month-start="${monthStart}"` : ''}>${cells}${label}</div>`);
    }
    const levels = [0, 1, 2, 3, 4].map((level) => `<i class="stats-key heat-key" data-level="${level}"></i>`).join('');
    const months = Array.from({ length: 12 }, () => 0);
    for (const day of days) months[day.date.getMonth()] += statsDayArc(day);
    const maxArc = Math.max(1, ...months);
    const bars = months.map((arc, index) => {
      const month = index + 1;
      const label = `${month}月 ${arc} ARC`;
      return `<button type="button" class="stats-trend-month" data-stats-month="${month}" aria-label="${label}、ヒートマップの${month}月へ移動" title="${label}">
        <span class="stats-trend-track" aria-hidden="true"><span class="stats-trend-bar${arc ? '' : ' is-empty'}" style="--bar-height:${arc / maxArc * 100}%"></span></span>
        <span aria-hidden="true">${month}</span></button>`;
    }).join('');
    return `<div class="stats-year-scroll" data-stats-year="${last.getFullYear()}" role="region" aria-label="1年分のARCヒートマップ" tabindex="0">
      <div class="stats-year-grid"><div class="stats-weekday-labels" aria-hidden="true">${weekdays.map((d) => `<span>${d}</span>`).join('')}</div><div class="stats-year-weeks">${weeks.join('')}</div></div>
      </div><div class="stats-legend stats-heat-legend" aria-label="少ないARCから多いARC"><span>少</span><span class="stats-heat-scale" aria-hidden="true">${levels}</span><span>多</span></div>
      <div class="stats-trend"><h3>月ごとのARC</h3><div class="stats-trend-bars">${bars}</div></div>`;
  }
  function scrollToStatsColumn(scroller, column, alignRight = false) {
    const viewport = scroller.getBoundingClientRect();
    const target = column.getBoundingClientRect();
    const labelsWidth = $('.stats-weekday-labels', scroller).offsetWidth;
    const delta = alignRight
      ? target.right - viewport.right + labelsWidth
      : target.left - viewport.left - labelsWidth;
    scroller.scrollLeft += delta;
  }
  function renderStats() {
    const today = new Date();
    today.setHours(12, 0, 0, 0);
    const todayKey = dayKey(today);
    const days = statisticsDates(today);
    const year = statsView === 'year';
    const summaryRecords = [...state.records];
    if (state.current) summaryRecords.push({ ...state.current, end: new Date().toISOString() });
    const summary = collectStatistics(days, summaryRecords, todayKey, !year);
    const formatDate = (day) => `${day.date.getMonth() + 1}/${day.date.getDate()}`;
    const rangeLabel = year
      ? days[0].date.getFullYear() + '年'
      : `${formatDate(days[0])} – ${formatDate(days[days.length - 1])}`;
    if ($('#stats-range').textContent !== rangeLabel) $('#stats-range').textContent = rangeLabel;
    $('#stats-next').disabled = statsOffset === 0;
    $$('[data-stats-view]').forEach((button) => button.setAttribute('aria-pressed', String(button.dataset.statsView === statsView)));
    const chart = $('#stats-chart');
    const focusedDay = chart.contains(document.activeElement) ? document.activeElement.dataset.statsDate : null;
    const chartHtml = year ? renderStatsYear(days, todayKey) : renderStatsWeek(days, todayKey);
    if (statsChartMarkup !== chartHtml) {
      const previous = $('.stats-year-scroll', chart);
      const previousYear = previous?.dataset.statsYear;
      const previousScroll = previous?.scrollLeft;
      const focusedMonth = chart.contains(document.activeElement) ? document.activeElement.dataset.statsMonth : null;
      const focusedScroll = document.activeElement === previous;
      chart.innerHTML = chartHtml;
      statsChartMarkup = chartHtml;
      const scroller = $('.stats-year-scroll', chart);
      if (scroller && scroller.dataset.statsYear === previousYear) {
        scroller.scrollLeft = previousScroll;
      } else if (scroller) {
        const todayCell = $('[aria-current="date"]', scroller);
        if (todayCell) scrollToStatsColumn(scroller, todayCell.parentElement, true);
      }
      if (focusedScroll) scroller?.focus({ preventScroll: true });
      if (focusedMonth) $(`[data-stats-month="${focusedMonth}"]`, chart)?.focus({ preventScroll: true });
      if (focusedDay) $$('[data-stats-date]', chart).find((button) => button.dataset.statsDate === focusedDay)?.focus({ preventScroll: true });
    }
    $('#stats-time').textContent = statsDuration(summary.minutes);
    $('#stats-arc').textContent = String(summary.arc);
    $('#stats-active-days').textContent = `${summary.activeDays}日`;
    $('#stats-status').textContent = statsStatus || (summary.activeDays ? '' : 'この期間の活動記録はありません。');
    const activities = $('#stats-activities');
    activities.hidden = !summary.activities.length;
    $('.stats-activity-heading').hidden = !summary.activities.length;
    activities.innerHTML = summary.activities.map(([name, minutes]) =>
      `<li><strong>${escapeHtml(name)}</strong><span>${statsDuration(minutes)}</span>
        <span class="stats-activity-track" aria-hidden="true"><span style="width:${minutes / summary.minutes * 100}%"></span></span></li>`).join('');
    return days;
  }
  async function refreshStats() {
    const request = ++statsRequest;
    const token = sessionToken;
    statsStatus = accountReady() ? '記録を同期中…' : '';
    const days = renderStats();
    if (!accountReady()) return;
    const recordsAtRequest = new Map(state.records.map((record) => [record.id, record]));
    const from = new Date(days[0].date);
    from.setDate(from.getDate() - 1);
    const to = new Date(days[days.length - 1].date);
    if (to > new Date()) to.setTime(Date.now());
    const query = new URLSearchParams({ from: dayKey(from), to: dayKey(to), tz_offset: String(to.getTimezoneOffset()) });
    const isCurrent = () => request === statsRequest && token === sessionToken;
    try {
      const result = await api(`/v1/records?${query}`);
      if (!isCurrent()) return;
      mergeRemoteRecords(result, state.remoteUser?.id, recordsAtRequest);
      save();
      statsStatus = '';
    } catch {
      if (!isCurrent()) return;
      statsStatus = '同期できなかったため、この端末に保存された記録を表示しています。';
    }
    renderStats();
  }
  function renderAll() { displayDate(); renderGoals(); renderActivities(); renderTimeline(); updateActivityClock(); renderGroups(); }

  // Navigation is deliberately a delegated click so every screen switch has one touch target.
  $$('.nav-item[data-screen]').forEach((button) => button.addEventListener('click', () => {
    $$('.screen[id^="screen-"]').forEach((screen) => {
      const active = screen.id === `screen-${button.dataset.screen}`;
      screen.classList.toggle('is-active', active); screen.setAttribute('aria-hidden', String(!active));
    });
    $$('.nav-item').forEach((item) => { const active = item === button; item.classList.toggle('is-active', active); active ? item.setAttribute('aria-current', 'page') : item.removeAttribute('aria-current'); });
    window.scrollTo({ top: 0, behavior: 'smooth' });
    if (button.dataset.screen === 'today') {
      showActivityPage(activityPage);
      renderTimeline();
    }
    if (button.dataset.screen === 'groups') refreshGroups(false);
    if (button.dataset.screen === 'stats') refreshStats();
  }));
  $$('[data-stats-view]').forEach((button) => button.addEventListener('click', () => {
    if (statsView === button.dataset.statsView) return;
    statsView = button.dataset.statsView;
    statsOffset = 0;
    refreshStats();
  }));
  $('#stats-previous').addEventListener('click', () => {
    statsOffset += 1;
    refreshStats();
  });
  $('#stats-next').addEventListener('click', () => {
    if (!statsOffset) return;
    statsOffset -= 1;
    refreshStats();
  });
  $('#stats-chart').addEventListener('click', (event) => {
    const month = event.target.closest('[data-stats-month]');
    if (month) {
      const scroller = $('.stats-year-scroll');
      const column = $(`[data-month-start="${month.dataset.statsMonth}"]`, scroller);
      if (column) scrollToStatsColumn(scroller, column);
      return;
    }
    const day = event.target.closest('[data-stats-date]');
    if (!day) return;
    $('[data-screen="today"]').click();
    selectDate(day.dataset.statsDate);
    $('#date-button').focus({ preventScroll: true });
  });
  $('#day-goal-button').addEventListener('click', () => setGoal('day'));
  $('#goal-more').addEventListener('click', (event) => {
    const periods = $('#period-goals');
    periods.hidden = !periods.hidden;
    event.currentTarget.setAttribute('aria-expanded', String(!periods.hidden));
  });
  $$('.period-goal').forEach((button) => button.addEventListener('click', () => setGoal(button.dataset.period)));
  $('#date-button').addEventListener('click', openDatePicker);
  $('#groups-date-button').addEventListener('click', openDatePicker);
  $('#join-group-toolbar').addEventListener('click', joinGroup);
  function selectDate(date) {
    const nextDate = date || dayKey();
    if (selectedDate !== nextDate) groupDay = null;
    selectedDate = nextDate;
    const request = ++recordDayRequest;
    const shouldFetch = accountReady();
    recordDayStatus = shouldFetch ? 'この日の記録を読み込み中…' : '';
    renderAll();
    if (shouldFetch) {
      refreshRecordDay(nextDate, request);
      refreshReceivedLikes(nextDate);
    }
    const group = state.groups.find((g) => g.id === state.selectedGroup);
    if (group) refreshGroupDay(group);
  }
  $('#go-to-today').addEventListener('click', () => {
    selectDate(dayKey());
    $('#date-button').focus({ preventScroll: true });
  });
  $('#stop-button').addEventListener('click', () => {
    const activityId = state.current?.activityId;
    endCurrent();
    save();
    renderAll();
    syncActivityPresence();
    focusActivityButton(activityId);
    notify('活動を記録しました');
  });
  $('#other-activity-button').addEventListener('click', () => openModal('別の行動', '今日だけの活動として記録します。', textField('活動名', 'name', '', '例：移動'), (data) => startActivity(data.get('name').trim(), false)));
  $('#add-activity-button').addEventListener('click', () => openActivityModal());
  $('#settings-add-activity').addEventListener('click', () => openActivityModal());
  $('#add-log-button').addEventListener('click', () => openRecordModal());
  $('#create-group-button').addEventListener('click', createGroup);
  $('#empty-create-group').addEventListener('click', createGroup);
  $('#join-group-button').addEventListener('click', joinGroup);
  $('#save-name-button').addEventListener('click', async () => {
    state.profile = $('#display-name').value.trim() || 'あなた'; save(); renderGroups();
    if (accountReady()) { try { const result = await api('/v1/me', { method: 'PATCH', body: JSON.stringify({ display_name: state.profile }) }); state.remoteUser = result.user; save(); await refreshGroups(false); } catch (error) { notify(`表示名は端末に保存済み。同期できません: ${error.message}`); return; } }
    notify('表示名を保存したよ');
  });
  $('#display-name').value = state.profile;
  $('#notifications-enabled').checked = Boolean(state.reminder.enabled);
  $('#activity-notifications-enabled').checked = Boolean(state.activityNotifications);
  $('#reminder-time').value = state.reminder.time || '08:00';
  $('#notifications-enabled').addEventListener('change', (event) => {
    if (event.currentTarget.checked) enableNotifications();
    else disableNotifications();
  });
  $('#save-reminder-button').addEventListener('click', async () => {
    state.reminder.time = $('#reminder-time').value || '08:00';
    save();
    if (state.reminder.enabled) {
      try {
        const registration = await navigator.serviceWorker.ready;
        const subscription = await registration.pushManager.getSubscription();
        if (!subscription) throw new Error('通知登録がありません。通知をオンにし直してください。');
        await savePushSubscription(subscription);
        notificationStatus(`通知オン · 毎日 ${state.reminder.time}`);
      } catch (error) { notificationStatus(error.message || '時刻を保存できませんでした。'); }
    }
    notify(`通知時刻を ${state.reminder.time} に保存したよ`);
  });
  $('#send-test-notifications').addEventListener('click', sendTestNotifications);
  $('#activity-notifications-enabled').addEventListener('change', (event) => {
    if (event.currentTarget.checked) enableActivityNotifications();
    else disableActivityNotifications();
  });
  $('#profile-button').addEventListener('click', () => { document.querySelector('[data-screen="settings"]').click(); $('#display-name').focus({ preventScroll: true }); });
  $('#account-action').addEventListener('click', openAccountModal);
  $('#account-logout').addEventListener('click', openLogoutModal);
  $('#modal-close').addEventListener('click', closeModal);
  $('#modal-backdrop').addEventListener('click', (event) => { if (event.target.id === 'modal-backdrop' || event.target.closest('[data-close-modal]')) closeModal(); });
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape' && !$('#modal-backdrop').hidden) closeModal(); });

  $('#empty-preview-like').addEventListener('click', openLikePreview);
  $('#activity-prev').addEventListener('click', () => showActivityPage(activityPage - 1, true));
  $('#activity-next').addEventListener('click', () => showActivityPage(activityPage + 1, true));
  activityGrid.addEventListener('scroll', () => {
    const width = activityGrid.clientWidth;
    if (!width) return;
    const page = Math.max(0, Math.min(Math.round(activityGrid.scrollLeft / width), activityGrid.children.length - 1));
    if (activityPage === page) return;
    activityPage = page;
    updateActivityPager();
  }, { passive: true });
  activityGrid.addEventListener('click', (event) => {
    const button = event.target.closest('[data-start-activity]');
    if (button) startActivity(button.dataset.startActivity, button.dataset.effective === 'true', button.dataset.activityId);
  });
  document.addEventListener('click', (event) => {
    const iconChoice = event.target.closest('[data-icon-choice]');
    if (iconChoice) {
      const form = iconChoice.closest('form');
      form.elements.icon.value = iconChoice.dataset.iconChoice;
      form.querySelectorAll('[data-icon-choice]').forEach((button) => {
        const selected = button === iconChoice;
        button.classList.toggle('is-selected', selected);
        button.setAttribute('aria-pressed', String(selected));
      });
      return;
    }
    const edit = event.target.closest('[data-edit-activity]');
    if (edit) return openActivityModal(state.activities.find((a) => a.id === edit.dataset.editActivity));
    const del = event.target.closest('[data-delete-activity]');
    if (del) {
      const activity = state.activities.find((item) => item.id === del.dataset.deleteActivity);
      if (!activity) return;
      return confirmDestructive('活動項目を削除', `「${activity.name}」を活動一覧から削除します。`, '削除する', () => {
        state.activities = state.activities.filter((item) => item.id !== activity.id);
        save(); renderActivities(); notify('活動項目を削除したよ');
      });
    }
    const editRecord = event.target.closest('[data-edit-record]');
    if (editRecord && !editRecord.dataset.liveRecord) return openRecordModal(state.records.find((r) => r.id === editRecord.dataset.editRecord));
    const selectGroup = event.target.closest('[data-select-group]');
    if (selectGroup) { state.selectedGroup = selectGroup.dataset.selectGroup; groupDay = null; renderGroups(); const group = state.groups.find((g) => g.id === state.selectedGroup); refreshGroupDay(group); return; }
    const invite = event.target.closest('[data-group-invite]');
    if (invite) return createInvite(invite.dataset.groupInvite);
    const rename = event.target.closest('[data-group-rename]');
    if (rename) return renameGroup(rename.dataset.groupRename);
    const refresh = event.target.closest('[data-refresh-group]');
    if (refresh) { const group = state.groups.find((g) => g.id === refresh.dataset.refreshGroup); return refreshGroupDay(group); }
    const leave = event.target.closest('[data-group-leave]');
    if (leave) {
      const group = state.groups.find((item) => item.id === leave.dataset.groupLeave);
      if (!group) return;
      return confirmDestructive('グループを退出', `「${group.name}」から退出します。`, '退出する', async () => {
        await api(`/v1/groups/${encodeURIComponent(group.id)}/members`, { method: 'DELETE' });
        state.selectedGroup = '';
        await refreshGroups(false);
        notify('グループを退出したよ');
      });
    }
    const deleteGroup = event.target.closest('[data-group-delete]');
    if (deleteGroup) {
      const group = state.groups.find((item) => item.id === deleteGroup.dataset.groupDelete);
      if (!group?.is_host) return;
      return confirmDestructive('グループを削除', `「${group.name}」と招待コード、メンバーとの共有設定を削除します。メンバー各自の個人記録は残ります。`, 'グループを削除', async () => {
        await api(`/v1/groups/${encodeURIComponent(group.id)}`, { method: 'DELETE' });
        state.selectedGroup = '';
        groupDay = null;
        await refreshGroups(false);
        notify('グループを削除したよ');
      });
    }
    if (event.target.closest('[data-preview-like]')) return openLikePreview();
    const like = event.target.closest('[data-like-group]');
    if (like) {
      like.disabled = true;
      const { likeGroup, likeUser } = like.dataset;
      api('/v1/likes', { method: 'POST', body: JSON.stringify({ group_id: likeGroup, receiver_id: likeUser, tz_offset: new Date().getTimezoneOffset() }) })
        .then(async () => {
          like.classList.add('is-liked'); like.textContent = 'いいね済み';
          await refreshReceivedLikes();
          const group = state.groups.find((item) => item.id === likeGroup);
          if (group) refreshGroupDay(group);
          notify('いいねを送ったよ');
        })
        .catch((error) => {
          like.disabled = false;
          notify(error.code === 'daily_like_limit_or_duplicate' ? 'すでに送信済みか、相手が今日の上限に達しています。' : 'いいねを送信できませんでした。');
        });
      return;
    }
    const removeMember = event.target.closest('[data-member-remove]');
    if (removeMember) {
      const group = state.groups.find((item) => item.id === removeMember.dataset.memberRemove);
      const target = group?.members.find((item) => item.id === removeMember.dataset.userId);
      if (!group || !target) return;
      return confirmDestructive('メンバーを削除', `「${target.display_name}」を「${group.name}」から削除します。`, '削除する', async () => {
        await api(`/v1/groups/${encodeURIComponent(group.id)}/members/${encodeURIComponent(target.id)}`, { method: 'DELETE' });
        await refreshGroups(false);
        notify('メンバーを削除したよ');
      });
    }
    const eventButton = event.target.closest('[data-create-event]');
    if (eventButton) {
      const group = state.groups.find((item) => item.id === eventButton.dataset.createEvent);
      if (group) openCreateEventModal(group);
      return;
    }
    const eventJoin = event.target.closest('[data-event-join], [data-event-leave]');
    if (eventJoin) {
      const groupId = eventJoin.dataset.eventJoin || eventJoin.dataset.eventLeave;
      const group = state.groups.find((item) => item.id === groupId);
      if (!group) return;
      const joining = Boolean(eventJoin.dataset.eventJoin);
      eventJoin.disabled = true;
      api(`/v1/groups/${encodeURIComponent(groupId)}/events/${encodeURIComponent(eventJoin.dataset.eventId)}/participation`, { method: joining ? 'PUT' : 'DELETE' })
        .then(async () => { await afterEventChange(group); notify(joining ? 'イベントに参加しました。' : '参加を取り消しました。'); })
        .catch((error) => notify(`参加状態を変更できません: ${error.message}`));
      return;
    }
    const eventCancel = event.target.closest('[data-event-cancel]');
    if (eventCancel) {
      const group = state.groups.find((item) => item.id === eventCancel.dataset.eventCancel);
      const item = groupEventData?.events?.find((entry) => entry.id === eventCancel.dataset.eventId);
      if (!group || !item) return;
      return confirmDestructive('予定を削除', `「${item.title}」をグループの予定から削除します。`, '予定を削除', async () => {
        await api(`/v1/groups/${encodeURIComponent(group.id)}/events/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
        await afterEventChange(group);
        notify('予定を削除しました。');
      });
    }
  });
  $('#group-content').addEventListener('change', async (event) => {
    const groupId = event.target.dataset.goalPenalty;
    if (!groupId) return;
    try {
      const result = await api(`/v1/groups/${encodeURIComponent(groupId)}/arc-rules`, {
        method: 'PATCH', body: JSON.stringify({ goal_penalty_enabled: event.target.checked }),
      });
      groupEventData = { ...groupEventData, groupId, goalPenaltyEnabled: result.goal_penalty_enabled };
      const group = state.groups.find((item) => item.id === groupId);
      if (group) await afterEventChange(group);
      notify('グループのARCルールを更新しました。');
    } catch (error) {
      event.target.checked = !event.target.checked;
      notify(`ルールを変更できません: ${error.message}`);
    }
  });
  $('#sharing-settings').addEventListener('change', async (event) => {
    const id = event.target.dataset.shareToggle; if (!id) return;
    try { await api(`/v1/groups/${encodeURIComponent(id)}/sharing`, { method: 'PATCH', body: JSON.stringify({ enabled: event.target.checked }) }); await refreshGroups(false); notify('このグループへの共有設定を更新したよ'); }
    catch (error) { event.target.checked = !event.target.checked; notify(`共有を変更できません: ${error.message}`); }
  });

  renderAll();
  if ('serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register('./service-worker.js', { scope: './' }).catch(() => {});
  refreshNotificationSetting();
  setConnection(accountReady());
  showFirstSetupIfNeeded();
  if (accountReady()) {
    api('/v1/me').then((result) => { activateAccount(result.user); $('#display-name').value = state.profile; setConnection(true); return uploadLocalData(); }).then(() => {
      refreshSelectedRecordDay();
      return refreshGroups(false);
    }).catch((error) => {
      setConnection(false);
      if (error.code === 'authentication_required') { sessionToken = ''; localStorage.removeItem(TOKEN_KEY); }
      else notify(`同期できません: ${error.message}`);
    });
  }
  window.addEventListener('online', refreshForegroundPresence);
  document.addEventListener('visibilitychange', refreshForegroundPresence);
  setInterval(() => refreshGroupPresence(), 30000);
  setInterval(() => { if (!document.hidden) syncActivityPresence(); }, 60000);
  setInterval(() => { if (state.current) updateActivityClock(); }, 1000);
  setInterval(() => { if (selectedDate === dayKey()) renderTimeline(); }, 15000);
});
