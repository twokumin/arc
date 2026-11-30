document.addEventListener('DOMContentLoaded', () => {
  const $ = (s, root = document) => root.querySelector(s);
  const $$ = (s, root = document) => [...root.querySelectorAll(s)];
  const STORE = 'arc-prototype-v2';
  const dayKey = (date = new Date()) => {
    const d = new Date(date);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  const defaults = {
    activities: [
      { id: 'study', name: '勉強', icon: '▤', effective: true },
      { id: 'exercise', name: '運動', icon: '↗', effective: true },
      { id: 'meditation', name: '瞑想', icon: '◉', effective: true },
    ],
    records: [], current: null, goals: {}, profile: 'あなた', groups: [], selectedGroup: '',
    reminder: { enabled: false, time: '08:00' }, likes: 0, shared: {},
  };
  let state;
  try { state = { ...defaults, ...JSON.parse(localStorage.getItem(STORE) || '{}') }; }
  catch { state = { ...defaults }; }
  let selectedDate = dayKey();
  let toastTimer;

  function save() { localStorage.setItem(STORE, JSON.stringify(state)); }
  function escapeHtml(value = '') {
    return String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function notify(message) {
    const toast = $('#toast');
    toast.textContent = message;
    toast.classList.add('is-visible');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove('is-visible'), 2400);
  }
  function openModal(title, subtitle, formHtml, onSubmit) {
    $('#modal-content').innerHTML = `<h2 class="modal-title" id="modal-title">${escapeHtml(title)}</h2>${subtitle ? `<p class="modal-subtitle">${escapeHtml(subtitle)}</p>` : ''}<form class="modal-form" id="active-modal-form">${formHtml}<div class="modal-actions"><button class="button button-outline" type="button" data-close-modal>キャンセル</button><button class="button button-primary" type="submit">保存</button></div></form>`;
    $('#modal-backdrop').hidden = false;
    const first = $('#active-modal-form input, #active-modal-form textarea, #active-modal-form select');
    first?.focus();
    $('#active-modal-form').addEventListener('submit', (event) => {
      event.preventDefault();
      if (onSubmit(new FormData(event.currentTarget)) !== false) closeModal();
    });
  }
  function closeModal() { $('#modal-backdrop').hidden = true; $('#modal-content').replaceChildren(); }
  function textField(label, name, value = '', placeholder = '') {
    return `<label class="field-label" for="field-${name}">${escapeHtml(label)}</label><input class="text-input" id="field-${name}" name="${name}" value="${escapeHtml(value)}" placeholder="${escapeHtml(placeholder)}" maxlength="80" required>`;
  }
  function goalKey(period) { return period === 'day' ? `day:${selectedDate}` : `${period}:${dayKey()}`; }
  function setGoal(period) {
    const labels = { day: '今日の目標', week: '今週の目標', month: '今月の目標' };
    openModal(labels[period], '続けやすいように、一言だけ決めておこう。', textField('目標', 'goal', state.goals[goalKey(period)] || '', '例：論文を1ページ読む'), (data) => {
      const value = data.get('goal').trim();
      if (!value) return false;
      state.goals[goalKey(period)] = value;
      save(); renderGoals(); notify('目標を保存したよ');
    });
  }
  function renderGoals() {
    const today = state.goals[`day:${selectedDate}`] || '';
    const goalContent = $('#goal-content');
    goalContent.innerHTML = today
      ? `<p>${escapeHtml(today)}</p><button class="text-button" id="goal-create-button">編集</button>`
      : `<span class="goal-empty-mark" aria-hidden="true">＋</span><p>今日の目標を一言で決める</p><button class="text-button" id="goal-create-button">目標を入力</button>`;
    $('#goal-create-button').addEventListener('click', () => setGoal('day'));
    $('#goal-edit-button').setAttribute('aria-label', today ? '今日の目標を編集' : '今日の目標を入力');
    $('#goal-nudge').classList.toggle('is-hidden', Boolean(today));
    $('#week-goal-short').textContent = state.goals[goalKey('week')] || '目標を設定';
    $('#month-goal-short').textContent = state.goals[goalKey('month')] || '目標を設定';
  }
  function displayDate() {
    const date = new Date(`${selectedDate}T12:00:00`);
    $('#date-day').textContent = date.toLocaleDateString('en', { weekday: 'short' }).toUpperCase();
    $('#date-label').textContent = date.toLocaleDateString('en', { month: 'short', day: 'numeric' }).toUpperCase();
    $('#today-heading').textContent = selectedDate === dayKey() ? '今日の24時間' : `${date.getMonth() + 1}月${date.getDate()}日の記録`;
    $('#date-picker').value = selectedDate;
  }
  function effective(activity) { return state.activities.find((a) => a.name === activity)?.effective ?? true; }
  function endCurrent(at = new Date()) {
    if (!state.current) return;
    const start = new Date(state.current.start).getTime();
    const end = Math.max(start + 60000, at.getTime());
    state.records.push({ id: crypto.randomUUID(), name: state.current.name, start: state.current.start, end: new Date(end).toISOString(), date: dayKey(new Date(start)), effective: state.current.effective, edited: false });
    state.current = null;
  }
  function startActivity(name, isEffective = true) {
    if (selectedDate !== dayKey()) { notify('過去の記録を表示中です。今日に戻してから始めてね'); return; }
    endCurrent();
    state.current = { name, start: new Date().toISOString(), effective: isEffective };
    save(); renderAll(); notify(`${name}を記録中`);
  }
  function updateActivityClock() {
    const current = state.current;
    const card = $('#current-card');
    card.classList.toggle('is-running', Boolean(current));
    const liveLabel = $('.live-label');
    liveLabel.classList.toggle('is-idle', !current);
    $('#current-since').textContent = current ? `開始 ${new Date(current.start).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })}` : '記録中の活動はありません';
    $('#current-name').textContent = current?.name || '次の一歩を始めよう';
    $('#current-detail').textContent = current ? '活動中。別の活動を押すと切り替わります。' : '活動ボタンを押すと、開始時刻から記録します。';
    $('#stop-button').disabled = !current;
    if (current) {
      const elapsed = Math.max(0, Math.floor((Date.now() - new Date(current.start).getTime()) / 1000));
      $('#current-elapsed').textContent = `${String(Math.floor(elapsed / 3600)).padStart(2, '0')}:${String(Math.floor(elapsed % 3600 / 60)).padStart(2, '0')}`;
    } else $('#current-elapsed').textContent = '--:--';
  }
  function renderActivities() {
    $('#activity-grid').innerHTML = state.activities.map((activity) => `<button class="activity-button ${state.current?.name === activity.name ? 'is-active' : ''}" data-start-activity="${escapeHtml(activity.name)}" data-effective="${activity.effective}"><span class="activity-icon">${escapeHtml(activity.icon || '•')}</span><strong>${escapeHtml(activity.name)}</strong><span class="activity-sub">${activity.effective ? '有効な時間' : 'その他'}</span></button>`).join('');
    $('#settings-activity-list').innerHTML = state.activities.map((activity) => `<div class="settings-activity-row"><span class="activity-mini-icon">${escapeHtml(activity.icon || '•')}</span><strong>${escapeHtml(activity.name)}</strong><small>${activity.effective ? 'ARC対象' : 'その他'}</small><button class="activity-row-edit" aria-label="${escapeHtml(activity.name)}を編集" data-edit-activity="${activity.id}">編集</button><button class="activity-row-delete" aria-label="${escapeHtml(activity.name)}を削除" data-delete-activity="${activity.id}">削除</button></div>`).join('');
  }
  function recordsForDate() {
    const list = state.records.filter((r) => r.date === selectedDate).map((r) => ({ ...r, live: false }));
    if (state.current && dayKey(new Date(state.current.start)) === selectedDate) list.push({ ...state.current, end: new Date().toISOString(), date: selectedDate, live: true });
    return list.sort((a, b) => new Date(a.start) - new Date(b.start));
  }
  function renderTimeline() {
    const records = recordsForDate();
    const dayStart = new Date(`${selectedDate}T00:00:00`).getTime();
    const hourH = 54;
    $('#timeline-hours').innerHTML = Array.from({ length: 25 }, (_, h) => `<span class="hour-label" style="top:${h * hourH}px">${String(h % 24).padStart(2, '0')}:00</span>`).join('');
    $('#timeline-track').style.height = `${24 * hourH}px`;
    $('#timeline-now-line').style.top = `${Math.min(23.99, Math.max(0, (Date.now() - dayStart) / 3600000)) * hourH}px`;
    $('#timeline-now-line').style.display = selectedDate === dayKey() ? '' : 'none';
    $('#timeline-blocks').innerHTML = records.map((r) => {
      const start = new Date(r.start).getTime();
      const end = new Date(r.end).getTime();
      const top = Math.max(0, (start - dayStart) / 3600000 * hourH);
      const height = Math.max(27, Math.min(24 * hourH - top, (end - start) / 3600000 * hourH));
      const time = `${new Date(start).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })}–${r.live ? '進行中' : new Date(end).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })}`;
      return `<button class="timeline-block ${r.effective ? '' : 'is-other'} ${r.live ? 'is-live' : ''}" style="top:${top}px;height:${height}px" data-edit-record="${r.id || ''}" ${r.live ? 'data-live-record="true"' : ''}><span class="timeline-block-name">${escapeHtml(r.name)}${r.edited ? ' · 修正' : ''}</span><span class="timeline-block-time">${time}</span></button>`;
    }).join('');
    $('#timeline-empty').classList.toggle('is-visible', records.length === 0);
    const completed = records.filter((r) => r.effective);
    const minutes = completed.reduce((sum, r) => sum + Math.max(0, (new Date(r.end) - new Date(r.start)) / 60000), 0);
    const arc = Math.floor(minutes / 5);
    $('#arc-score').textContent = String(arc);
    $('#effective-time').innerHTML = `${Math.floor(minutes)}<span>分</span>`;
    $('#block-count').innerHTML = `${records.length}<span>件</span>`;
    $('#arc-base-label').textContent = `有効な活動 ${Math.floor(minutes)}分`;
    $('#arc-bonus-label').textContent = `ボーナス +${state.likes || 0}`;
  }
  function openActivityModal(activity = null) {
    const isEdit = Boolean(activity);
    const html = `${textField('活動名', 'name', activity?.name || '', '例：研究')}
      <label class="field-label" for="activity-kind">ARCに含める</label><select class="select-input" id="activity-kind" name="effective"><option value="true" ${activity?.effective !== false ? 'selected' : ''}>含める</option><option value="false" ${activity?.effective === false ? 'selected' : ''}>含めない</option></select>`;
    openModal(isEdit ? '活動を編集' : '活動を追加', '自分が続けたい活動をシンプルに登録。', html, (data) => {
      const name = data.get('name').trim();
      if (!name) return false;
      if (isEdit) activity.name = name, activity.effective = data.get('effective') === 'true';
      else state.activities.push({ id: crypto.randomUUID(), name, icon: '•', effective: data.get('effective') === 'true' });
      save(); renderActivities(); notify(isEdit ? '活動を更新したよ' : '活動を追加したよ');
    });
  }
  function openRecordModal(record = null) {
    const startDate = record?.start ? new Date(record.start) : new Date();
    const endDate = record?.end && !record.live ? new Date(record.end) : new Date(startDate.getTime() + 30 * 60000);
    const html = `${textField('活動名', 'name', record?.name || '', '例：読書')}
      <label class="field-label" for="record-start">開始</label><input class="time-input" type="time" id="record-start" name="start" value="${startDate.toTimeString().slice(0, 5)}" required>
      <label class="field-label" for="record-end">終了</label><input class="time-input" type="time" id="record-end" name="end" value="${endDate.toTimeString().slice(0, 5)}" required>
      <label class="field-label" for="record-effective">ARC</label><select class="select-input" id="record-effective" name="effective"><option value="true" ${(record?.effective ?? true) ? 'selected' : ''}>対象</option><option value="false" ${record?.effective === false ? 'selected' : ''}>対象外</option></select>`;
    openModal(record ? '記録を修正' : '記録を追加', '時刻を入力してタイムラインに反映します。', html, (data) => {
      const [sh, sm] = data.get('start').split(':').map(Number);
      const [eh, em] = data.get('end').split(':').map(Number);
      const start = new Date(`${selectedDate}T00:00:00`); start.setHours(sh, sm, 0, 0);
      const end = new Date(`${selectedDate}T00:00:00`); end.setHours(eh, em, 0, 0);
      if (end <= start) { notify('終了時刻は開始時刻より後にしてね'); return false; }
      const item = { id: record?.id || crypto.randomUUID(), name: data.get('name').trim(), start: start.toISOString(), end: end.toISOString(), date: selectedDate, effective: data.get('effective') === 'true', edited: Boolean(record) };
      if (record) state.records = state.records.filter((r) => r.id !== record.id);
      state.records.push(item); save(); renderTimeline(); notify(record ? '修正を記録したよ' : '記録を追加したよ');
    });
  }
  function renderGroups() {
    const switcher = $('#group-switcher');
    switcher.innerHTML = state.groups.map((g) => `<button class="group-pill ${g.id === state.selectedGroup ? 'is-active' : ''}" data-select-group="${g.id}">${escapeHtml(g.name)}</button>`).join('');
    const group = state.groups.find((g) => g.id === state.selectedGroup) || state.groups[0];
    if (group) state.selectedGroup = group.id;
    $('#group-empty-card').classList.toggle('is-hidden', Boolean(group));
    const content = $('#group-content');
    content.classList.toggle('is-visible', Boolean(group));
    if (!group) { content.replaceChildren(); return; }
    content.innerHTML = `<div class="group-banner"><div><h2>${escapeHtml(group.name)}</h2><p>${group.host ? 'あなたがホスト' : '参加メンバー'} · ${group.code}</p></div><button class="button button-outline button-small" data-group-invite="${group.id}">招待</button></div>
      <div class="member-card"><div class="member-top"><span class="member-avatar self">${escapeHtml((state.profile || 'A').slice(0, 1))}</span><div class="member-meta"><span class="member-name">${escapeHtml(state.profile)}</span><span class="member-state">自分の記録はこの端末に保存中</span></div><strong class="member-arc">${$('#arc-score').textContent} ARC</strong></div><div class="member-card-actions"><span>共有設定：${state.shared[group.id] === false ? 'オフ' : 'オン'}</span><button class="like-button" data-like="${group.id}">♥ いいね</button></div></div>
      <section class="group-section"><div class="group-section-heading"><h3>予定</h3><button class="button button-outline button-small" data-create-event="${group.id}">＋ 作成</button></div><p class="empty-event">予定を作成して、仲間を誘おう。</p></section>
      <div class="group-join-row"><button class="button button-outline button-small" data-group-share="${group.id}">共有を${state.shared[group.id] === false ? 'オン' : 'オフ'}にする</button><button class="button button-outline button-small" data-group-leave="${group.id}">グループを退出</button></div>
      <p class="group-policy">試作版：招待コード・グループ共有はこのブラウザ内の表示のみです。</p>`;
    save(); renderSharingSettings();
  }
  function renderSharingSettings() {
    $('#sharing-settings').innerHTML = state.groups.length ? state.groups.map((g) => `<label class="sharing-row"><span><strong>${escapeHtml(g.name)}</strong><small>過去のタイムラインとARCを共有</small></span><input type="checkbox" data-share-toggle="${g.id}" ${state.shared[g.id] === false ? '' : 'checked'}></label>`).join('') : '<p class="field-help">グループを作るとここに表示されます。</p>';
  }
  function createGroup() {
    openModal('グループを作成', '仲間を招待して24時間を共有しよう。', textField('グループ名', 'name', '', '例：朝活チーム'), (data) => {
      const group = { id: crypto.randomUUID(), name: data.get('name').trim(), code: Math.random().toString(36).slice(2, 8).toUpperCase(), host: true };
      state.groups.push(group); state.selectedGroup = group.id; save(); renderGroups(); notify('グループを作成したよ');
    });
  }
  function joinGroup() {
    openModal('招待コードで参加', 'この試作版では同じブラウザ内で作成したグループのみ参加できます。', textField('招待コード', 'code', '', '例：A1BC2D'), (data) => {
      const group = state.groups.find((g) => g.code.toUpperCase() === data.get('code').trim().toUpperCase());
      if (!group) { notify('この端末に該当するグループがありません'); return false; }
      state.selectedGroup = group.id; save(); renderGroups(); notify('グループを開いたよ');
    });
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
  }));
  $('#goal-create-button').addEventListener('click', () => setGoal('day'));
  $('#goal-edit-button').addEventListener('click', () => setGoal('day'));
  $$('.period-goal').forEach((button) => button.addEventListener('click', () => setGoal(button.dataset.period)));
  $('#date-button').addEventListener('click', () => $('#date-picker').showPicker?.());
  $('#date-picker').addEventListener('change', (event) => { selectedDate = event.target.value || dayKey(); renderAll(); });
  $('#stop-button').addEventListener('click', () => { endCurrent(); save(); renderAll(); notify('活動を記録したよ'); });
  $('#other-activity-button').addEventListener('click', () => openModal('別の行動', '今日だけの活動として記録します。', textField('活動名', 'name', '', '例：移動'), (data) => startActivity(data.get('name').trim(), false)));
  $('#add-activity-button').addEventListener('click', () => openActivityModal());
  $('#settings-add-activity').addEventListener('click', () => openActivityModal());
  $('#add-log-button').addEventListener('click', () => openRecordModal());
  $('#create-group-button').addEventListener('click', createGroup);
  $('#empty-create-group').addEventListener('click', createGroup);
  $('#join-group-button').addEventListener('click', joinGroup);
  $('#save-name-button').addEventListener('click', () => { state.profile = $('#display-name').value.trim() || 'あなた'; save(); renderGroups(); notify('表示名を保存したよ'); });
  $('#display-name').value = state.profile;
  $('#notifications-enabled').checked = Boolean(state.reminder.enabled);
  $('#reminder-time').value = state.reminder.time || '08:00';
  $('#save-reminder-button').addEventListener('click', () => { state.reminder = { enabled: $('#notifications-enabled').checked, time: $('#reminder-time').value }; save(); notify('通知設定を保存したよ'); });
  $('#profile-button').addEventListener('click', () => { document.querySelector('[data-screen="settings"]').click(); $('#display-name').focus({ preventScroll: true }); });
  $('#modal-close').addEventListener('click', closeModal);
  $('#modal-backdrop').addEventListener('click', (event) => { if (event.target.id === 'modal-backdrop' || event.target.closest('[data-close-modal]')) closeModal(); });
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape' && !$('#modal-backdrop').hidden) closeModal(); });

  document.addEventListener('click', (event) => {
    const start = event.target.closest('[data-start-activity]');
    if (start) return startActivity(start.dataset.startActivity, start.dataset.effective === 'true');
    const edit = event.target.closest('[data-edit-activity]');
    if (edit) return openActivityModal(state.activities.find((a) => a.id === edit.dataset.editActivity));
    const del = event.target.closest('[data-delete-activity]');
    if (del) { state.activities = state.activities.filter((a) => a.id !== del.dataset.deleteActivity); save(); renderActivities(); notify('活動項目を削除したよ'); return; }
    const editRecord = event.target.closest('[data-edit-record]');
    if (editRecord && !editRecord.dataset.liveRecord) return openRecordModal(state.records.find((r) => r.id === editRecord.dataset.editRecord));
    const selectGroup = event.target.closest('[data-select-group]');
    if (selectGroup) { state.selectedGroup = selectGroup.dataset.selectGroup; renderGroups(); return; }
    const invite = event.target.closest('[data-group-invite]');
    if (invite) { const group = state.groups.find((g) => g.id === invite.dataset.groupInvite); navigator.clipboard?.writeText(group.code).then(() => notify(`招待コード ${group.code} をコピーしたよ`)).catch(() => notify(`招待コード：${group.code}`)); return; }
    const share = event.target.closest('[data-group-share]');
    if (share) { const id = share.dataset.groupShare; state.shared[id] = state.shared[id] === false; save(); renderGroups(); notify(`グループ共有を${state.shared[id] ? 'オン' : 'オフ'}にしたよ`); return; }
    const leave = event.target.closest('[data-group-leave]');
    if (leave) { state.groups = state.groups.filter((g) => g.id !== leave.dataset.groupLeave); state.selectedGroup = state.groups[0]?.id || ''; save(); renderGroups(); notify('グループを退出したよ'); return; }
    const like = event.target.closest('[data-like]');
    if (like) { state.likes = Math.min(5, (state.likes || 0) + 1); save(); renderTimeline(); renderGroups(); notify('いいねを記録したよ'); return; }
    const eventButton = event.target.closest('[data-create-event]');
    if (eventButton) openModal('予定を作成', '勉強会・合トレ・作業会など。', `${textField('予定名', 'name', '', '例：朝の作業会')}<label class="field-label" for="event-start">日時</label><input class="text-input" type="datetime-local" id="event-start" name="start" required>`, (data) => { notify(`「${data.get('name')}」を予定に追加したよ（端末内の試作）`); });
  });
  $('#sharing-settings').addEventListener('change', (event) => {
    const id = event.target.dataset.shareToggle; if (!id) return;
    state.shared[id] = event.target.checked; save(); renderGroups(); notify('共有設定を更新したよ');
  });

  renderAll();
  setInterval(() => { updateActivityClock(); if (selectedDate === dayKey()) renderTimeline(); }, 15000);
});
