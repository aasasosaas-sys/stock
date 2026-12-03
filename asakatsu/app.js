'use strict';
/* ギリ活 — 発車に間に合う朝活タイマー
 * 1. 時刻表（バス・地下鉄）と「いつも乗る便」から家を出る時刻を逆算
 * 2. 起床時刻とタスク（所要時間・★圧縮優先度・最低時間）を登録
 * 3. 起きたらスタート。現在のタスクの残り時間と出発までをカウントダウン
 * 4. 遅れたら ★3 → ★2 → ★1 の順に、各タスクの限度（最低時間）まで自動圧縮
 * 5. 通知はホーム画面に追加（アプリ化）したときだけ
 */

const $ = (s, r = document) => r.querySelector(s);
const MIN = 60000;
const STORE = 'girikatsu.settings.v1';
const RUN_STORE = 'girikatsu.run.v1';
const FIRED_STORE = 'girikatsu.fired.v1';
const OVERRIDE_STORE = 'girikatsu.override.v1';
const FLOOR_RATIO = { 0: 1, 1: 0.75, 2: 0.5, 3: 0.3 };
const TYPE_ICON = { bus: '🚌', subway: '🚇' };
const TYPE_NAME = { bus: 'バス', subway: '地下鉄' };

const uid = () => Math.random().toString(36).slice(2, 9);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function load(key, fallback) {
  try { const v = localStorage.getItem(key); return v ? JSON.parse(v) : fallback; } catch { return fallback; }
}
function save(key, value) {
  try { if (value == null) localStorage.removeItem(key); else localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage unavailable */ }
}

function defaults() {
  return {
    routes: [
      { id: 'r1', name: '市営バス（駅前行き）', type: 'bus', walk: 5,
        weekday: '6: 50\n7: 05 20 35 50\n8: 05 20 35', holiday: '7: 10 40\n8: 10 40\n9: 10' },
      { id: 'r2', name: '地下鉄（〇〇線）', type: 'subway', walk: 12,
        weekday: '6: 45 55\n7: 03 11 19 27 35 43 51 59\n8: 07 15 23', holiday: '7: 00 15 30 45\n8: 00 15 30' }
    ],
    target: { weekday: { routeId: 'r1', time: 455 }, holiday: { routeId: 'r1', time: 490 } },
    wakeTime: '06:30',
    buffer: 2,
    tasks: [
      { id: uid(), name: '布団から出る', min: 3, stars: 3, floor: '' },
      { id: uid(), name: '顔を洗う', min: 5, stars: 1, floor: '' },
      { id: uid(), name: '朝ごはん', min: 15, stars: 2, floor: 5 },
      { id: uid(), name: 'スマホでニュース', min: 10, stars: 3, floor: 0 },
      { id: uid(), name: '歯みがき', min: 3, stars: 0, floor: '' },
      { id: uid(), name: '着替え・身支度', min: 15, stars: 1, floor: '' },
      { id: uid(), name: '持ち物チェック', min: 3, stars: 0, floor: '' }
    ],
    notify: { wake: true, next: true, leave: true },
    alarmSound: true,
    vibrate: true
  };
}

let S = Object.assign(defaults(), load(STORE, {}));
const persist = () => save(STORE, S);

/* ---------- 時刻ユーティリティ ---------- */
const toHalfWidth = (s) => s.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0)).replace(/[：]/g, ':');

/** 「7:05, 7:20」や時刻表形式「7: 05 20 35」をパースして 0時からの分の配列にする */
function parseTimes(text) {
  const out = new Set();
  for (const raw of String(text || '').split(/\n/)) {
    const line = toHalfWidth(raw).trim();
    if (!line) continue;
    const hourLine = line.match(/^(\d{1,2})\s*(?:時|\||｜|:)\s*(.*)$/);
    if (hourLine) {
      const toks = hourLine[2].split(/[\s,、]+/).filter(Boolean);
      if (toks.length && toks.every((t) => /^\d{1,2}分?$/.test(t))) {
        const h = +hourLine[1];
        for (const t of toks) { const m = parseInt(t, 10); if (h < 30 && m < 60) out.add(h * 60 + m); }
        continue;
      }
    }
    const re = /(\d{1,2})\s*[:時]\s*(\d{1,2})/g;
    let m;
    while ((m = re.exec(line))) { const h = +m[1], mi = +m[2]; if (h < 30 && mi < 60) out.add(h * 60 + mi); }
  }
  return [...out].sort((a, b) => a - b);
}
const hmToMin = (s) => { const [h, m] = String(s || '0:0').split(':').map(Number); return (h || 0) * 60 + (m || 0); };
const minToHM = (m) => `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`;
const fmtHM = (t) => { const d = new Date(t); return `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`; };
function fmtClock(ms) {
  const neg = ms < 0;
  let s = Math.ceil(Math.abs(ms) / 1000);
  if (neg) s = Math.floor(Math.abs(ms) / 1000);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const body = h ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}` : `${m}:${String(sec).padStart(2, '0')}`;
  return (neg ? '-' : '') + body;
}
function fmtDur(ms) {
  const s = Math.max(0, Math.round(ms / 30000) * 30);
  const m = Math.floor(s / 60), sec = s % 60;
  if (!m) return sec ? `${sec}秒` : '0分';
  return sec ? `${m}分${sec}秒` : `${m}分`;
}
const fmtMinSigned = (ms) => { const m = Math.round(ms / MIN); return (m > 0 ? '+' : '') + m + '分'; };
const startOfDay = (t) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
const atMin = (day, m) => startOfDay(day) + m * MIN;
const dayKey = (t) => { const d = new Date(t); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`; };
const dayTypeOf = (t) => { const w = new Date(t).getDay(); return w === 0 || w === 6 ? 'holiday' : 'weekday'; };
const DAY_NAME = { weekday: '平日', holiday: '土日' };

/* ---------- 計画（便・起床） ---------- */
function departuresFor(day) {
  const dt = dayTypeOf(day);
  const list = [];
  for (const r of S.routes) {
    for (const m of parseTimes(r[dt])) {
      list.push({ routeId: r.id, route: r, m, dep: atMin(day, m), leave: atMin(day, m - (+r.walk || 0) - (+S.buffer || 0)) });
    }
  }
  return list.sort((a, b) => a.leave - b.leave || a.dep - b.dep);
}

function planFor(day) {
  const deps = departuresFor(day);
  if (!deps.length) return null;
  const dt = dayTypeOf(day);
  const ov = load(OVERRIDE_STORE, null);
  let pick = null;
  if (ov && ov.dayKey === dayKey(day)) pick = deps.find((d) => d.routeId === ov.routeId && d.m === ov.m);
  const tgt = S.target[dt];
  if (!pick && tgt) pick = deps.find((d) => d.routeId === tgt.routeId && d.m === +tgt.time);
  const wakeAt = atMin(day, hmToMin(S.wakeTime));
  if (!pick) {
    const need = wakeAt + totalMin(S.tasks) * MIN;
    pick = deps.find((d) => d.leave >= need) || deps[deps.length - 1];
  }
  return { ...pick, day, dayKey: dayKey(day), dayType: dt, wakeAt, overridden: !!(ov && ov.dayKey === dayKey(day)) };
}

function currentPlan(now) {
  const today = planFor(now);
  if (today && now < today.leave + 15 * MIN) return today;
  return planFor(startOfDay(now) + 36 * 3600 * 1000);
}

const totalMin = (tasks) => tasks.reduce((a, t) => a + (+t.min || 0), 0);
function floorMin(t) {
  const m = +t.min || 0;
  if (t.floor !== '' && t.floor != null && !isNaN(+t.floor)) return Math.max(0, Math.min(+t.floor, m));
  return m * FLOOR_RATIO[t.stars || 0];
}

/**
 * 圧縮スケジュール計算。
 * idx 番目のタスクを curStart に開始した状態で、now から leaveAt までに残りタスクを収める。
 * 足りなければ ★3 → ★2 → ★1 の順に、各段で「削れる量」に比例して限度（最低時間）まで縮める。
 */
function computeSchedule(tasks, idx, curStart, now, leaveAt) {
  const items = [];
  for (let j = idx; j < tasks.length; j++) {
    const t = tasks[j];
    const d = (+t.min || 0) * MIN, f = floorMin(t) * MIN;
    const e = j === idx ? Math.max(0, now - curStart) : 0;
    const rem = Math.max(d - e, 0), frem = Math.max(f - e, 0);
    items.push({ j, t, d, f, e, rem, frem, alloc: rem, stars: t.stars || 0, atFloor: false });
  }
  const available = leaveAt - now;
  const required = items.reduce((a, i) => a + i.rem, 0);
  const minRequired = items.reduce((a, i) => a + i.frem, 0);
  const deficit = required - available;
  let need = deficit;
  if (need > 0) {
    for (const s of [3, 2, 1]) {
      const tier = items.filter((i) => i.stars === s && i.rem > i.frem);
      const cap = tier.reduce((a, i) => a + (i.rem - i.frem), 0);
      if (cap <= 0) continue;
      const take = Math.min(need, cap);
      for (const i of tier) {
        i.alloc = i.rem - (i.rem - i.frem) * (take / cap);
        if (take >= cap - 1) i.atFloor = true;
      }
      need -= take;
      if (need <= 0) break;
    }
  }
  let cursor = now;
  for (const i of items) {
    i.start = i.j === idx ? curStart : cursor;
    i.end = cursor + i.alloc;
    cursor = i.end;
  }
  return { items, available, required, minRequired, deficit, late: Math.max(need, 0), slack: Math.max(-deficit, 0), finishAt: cursor };
}

/* ---------- 実行状態 ---------- */
let run = load(RUN_STORE, null);
const saveRun = () => save(RUN_STORE, run);
function dropStaleRun(now) {
  if (run && now > run.leaveAt + 90 * MIN) { run = null; saveRun(); }
}

function startRun(now = Date.now()) {
  const p = currentPlan(now);
  if (!p) { toast('先に時刻表を登録してください'); return; }
  const tasks = S.tasks.filter((t) => (+t.min || 0) > 0).map((t) => ({ ...t }));
  run = {
    dayKey: p.dayKey, startedAt: now, idx: 0, curStart: now, tasks, done: [],
    routeId: p.routeId, depM: p.m, depAt: p.dep, leaveAt: p.leave, wakeAt: p.wakeAt,
    fired: {}, overSince: {}, endedAt: null
  };
  saveRun();
  stopAlarm();
  closeSleep();
  const late = now - p.wakeAt;
  toast(late > MIN ? `おはようございます。起床予定より${Math.round(late / MIN)}分遅れ。圧縮して調整します` : 'おはようございます！スタート');
  if (tasks[0]) announceNext(tasks[0], computeSchedule(tasks, 0, now, now, run.leaveAt).items[0]);
  renderToday(true);
}

function completeTask(skipped = false) {
  if (!run || run.idx >= run.tasks.length) return;
  const now = Date.now();
  const t = run.tasks[run.idx];
  run.done.push({ name: t.name, start: run.curStart, ms: now - run.curStart, skipped });
  run.idx++;
  run.curStart = now;
  saveRun();
  if (run.idx < run.tasks.length) {
    const sch = computeSchedule(run.tasks, run.idx, now, now, run.leaveAt);
    announceNext(run.tasks[run.idx], sch.items[0]);
  } else {
    toast(`全タスク完了！ 家を出るまで ${fmtClock(run.leaveAt - now)}`);
  }
  vibrate([60]);
  renderToday(true);
}

function undoTask() {
  if (!run || !run.done.length) return;
  const last = run.done.pop();
  run.idx--;
  run.curStart = last.start;
  delete run.fired['over-' + run.idx];
  saveRun();
  renderToday(true);
}

function announceNext(task, item) {
  const msg = `次は「${task.name}」 ${item ? fmtDur(item.alloc) : ''}`;
  toast(msg);
}

function changeDeparture(routeId, m) {
  const now = Date.now();
  if (run && !run.endedAt) {
    const day = startOfDay(run.depAt);
    const d = departuresFor(day).find((x) => x.routeId === routeId && x.m === m);
    if (!d) return;
    Object.assign(run, { routeId, depM: m, depAt: d.dep, leaveAt: d.leave });
    for (const k of ['leave5', 'leave', 'late']) delete run.fired[k];
    saveRun();
    toast(`${minToHM(m)}発 ${d.route.name} に変更しました`);
  } else {
    const p = currentPlan(now);
    if (!p) return;
    save(OVERRIDE_STORE, { dayKey: p.dayKey, routeId, m });
    toast(`${minToHM(m)}発に変更（この日だけ）`);
  }
  renderToday(true);
}

/* ---------- 通知（アプリ化したときのみ） ---------- */
const isStandalone = () => window.matchMedia('(display-mode: standalone)').matches ||
  window.matchMedia('(display-mode: fullscreen)').matches || window.navigator.standalone === true;
const notifSupported = () => 'Notification' in window && 'serviceWorker' in navigator;
const canNotify = (kind) => isStandalone() && notifSupported() && Notification.permission === 'granted' && S.notify[kind];

async function notify(kind, title, body, opts = {}) {
  const visible = document.visibilityState === 'visible';
  if (visible || !canNotify(kind)) {
    toast(`${title} ${body}`);
    vibrate([200, 100, 200]);
    if (!(canNotify(kind) && !visible)) return;
  }
  try {
    const reg = await navigator.serviceWorker.ready;
    await reg.showNotification(title, {
      body, tag: opts.tag || kind, renotify: true, requireInteraction: !!opts.sticky,
      icon: 'icons/icon-192.png', badge: 'icons/favicon-64.png',
      vibrate: S.vibrate ? [200, 100, 200, 100, 400] : undefined,
      actions: opts.actions || [], data: { action: opts.action || '' }
    });
  } catch {
    try { new Notification(title, { body, icon: 'icons/icon-192.png' }); } catch { /* ignore */ }
  }
}

function vibrate(p) { if (S.vibrate && navigator.vibrate) try { navigator.vibrate(p); } catch { /* ignore */ } }

/** 毎秒呼ばれ、時刻に応じて通知を一度だけ出す */
function checkEvents(now) {
  const p = currentPlan(now);
  // 起床：「起きましたか？」を3分おきに最大5回
  if (p && !(run && run.dayKey === p.dayKey)) {
    const fired = load(FIRED_STORE, {});
    if (fired.dayKey !== p.dayKey) { fired.dayKey = p.dayKey; fired.keys = {}; }
    for (let i = 0; i < 5; i++) {
      const at = p.wakeAt + i * 3 * MIN;
      const key = 'wake' + i;
      if (now >= at && now < at + 2 * MIN && !fired.keys[key]) {
        fired.keys[key] = 1;
        save(FIRED_STORE, fired);
        const route = S.routes.find((r) => r.id === p.routeId);
        notify('wake', i === 0 ? '起きましたか？' : `起きましたか？（${i + 1}回目）`,
          `${minToHM(p.m)}発の${route ? TYPE_NAME[route.type] : '便'}まで、家を出るのはあと${Math.round((p.leave - now) / MIN)}分。`,
          { tag: 'wake', sticky: true, action: 'awake', actions: [{ action: 'awake', title: '起きた！スタート' }] });
        break;
      }
    }
  }
  if (!run || run.endedAt) return;
  const fire = (key) => { if (run.fired[key]) return false; run.fired[key] = 1; saveRun(); return true; };

  if (run.idx < run.tasks.length) {
    const sch = computeSchedule(run.tasks, run.idx, run.curStart, now, run.leaveAt);
    const cur = sch.items[0];
    if (cur && cur.alloc <= 500) {
      if (!run.overSince[run.idx]) { run.overSince[run.idx] = now; saveRun(); }
      if (fire('over-' + run.idx)) {
        const next = run.tasks[run.idx + 1];
        notify('next', `⏰「${cur.t.name}」は時間切れ`,
          next ? `次のタスクはこれです →「${next.name}」（${fmtDur(sch.items[1] ? sch.items[1].alloc : 0)}）` : 'これで最後のタスクです。家を出る準備を！',
          { tag: 'task' });
      }
    }
    if (sch.late > 0 && fire('late')) {
      const alt = suggestDeparture(sch, now);
      notify('next', '⚠ このままだと間に合いません',
        `全部限度まで縮めても${Math.ceil(sch.late / MIN)}分足りません。` + (alt ? `次の便は${minToHM(alt.m)}発です。` : ''), { tag: 'late' });
    }
  }
  if (now >= run.leaveAt - 5 * MIN && now < run.leaveAt && fire('leave5')) {
    notify('leave', 'あと5分で家を出る時間', `${minToHM(run.depM)}発に乗ります。持ち物チェック！`, { tag: 'leave' });
  }
  if (now >= run.leaveAt && now < run.leaveAt + 5 * MIN && fire('leave')) {
    const r = S.routes.find((x) => x.id === run.routeId);
    notify('leave', '🏃 家を出る時間です！', `${minToHM(run.depM)}発 ${r ? r.name : ''}`, { tag: 'leave', sticky: true });
  }
}

function suggestDeparture(sch, now) {
  const day = startOfDay(run ? run.depAt : now);
  const curLeave = run ? run.leaveAt : 0;
  return departuresFor(day).find((d) => d.leave > curLeave && d.leave >= now + sch.minRequired) || null;
}

/* ---------- おやすみモード & アラーム ---------- */
let audioCtx = null, wakeLock = null, sleepOn = false, alarmUntil = 0, lastBeep = 0;
function unlockAudio() {
  try { audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)(); audioCtx.resume(); } catch { /* ignore */ }
}
function beep() {
  if (!audioCtx) return;
  const t0 = audioCtx.currentTime;
  for (let i = 0; i < 4; i++) {
    const o = audioCtx.createOscillator(), g = audioCtx.createGain();
    o.type = 'square'; o.frequency.value = i % 2 ? 1046 : 880;
    const t = t0 + i * 0.22;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.25, t + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.18);
    o.connect(g).connect(audioCtx.destination);
    o.start(t); o.stop(t + 0.2);
  }
}
function stopAlarm() { alarmUntil = 0; }
async function requestWakeLock() {
  try { if ('wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen'); } catch { /* ignore */ }
}
function openSleep() {
  unlockAudio();
  sleepOn = true;
  $('#sleep-overlay').hidden = false;
  requestWakeLock();
  updateSleep(Date.now());
}
function closeSleep() {
  sleepOn = false;
  $('#sleep-overlay').hidden = true;
  stopAlarm();
  if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
}
function updateSleep(now) {
  if (!sleepOn) return;
  const p = currentPlan(now);
  $('#sleep-clock').textContent = fmtHM(now);
  const awakeBtn = $('#sleep-awake');
  if (!p) { $('#sleep-sub').textContent = ''; return; }
  if (now < p.wakeAt) {
    $('#sleep-sub').textContent = `${fmtHM(p.wakeAt)} 起床まで ${fmtClock(p.wakeAt - now)}　/　${minToHM(p.m)}発`;
    awakeBtn.hidden = true;
    $('#sleep-overlay').style.background = '#000';
  } else {
    $('#sleep-sub').textContent = `起きましたか？ 家を出るまで ${fmtClock(p.leave - now)}`;
    awakeBtn.hidden = false;
    $('#sleep-overlay').style.background = '#3a1d10';
    if (!alarmUntil && now < p.wakeAt + 60 * 1000) alarmUntil = p.wakeAt + 15 * MIN;
    if (S.alarmSound && alarmUntil && now < alarmUntil && now - lastBeep > 2000) { lastBeep = now; beep(); vibrate([300]); }
  }
}

/* ---------- UI: 共通 ---------- */
let toastTimer;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3500);
}
function setHTML(el, html) { if (el && el.__html !== html) { el.innerHTML = html; el.__html = html; } }
const starsText = (n) => '★'.repeat(n) + '☆'.repeat(3 - n);

let currentView = 'today';
function showView(v) {
  currentView = v;
  document.querySelectorAll('.view').forEach((el) => el.classList.toggle('active', el.id === 'view-' + v));
  document.querySelectorAll('.tabbar button').forEach((b) => b.classList.toggle('active', b.dataset.view === v));
  if (v === 'today') renderToday(true);
  if (v === 'timetable') renderTimetable();
  if (v === 'tasks') renderTasks();
  if (v === 'settings') renderSettings();
  window.scrollTo(0, 0);
}

/* ---------- UI: 今日 ---------- */
function ensureTodayLayout() {
  const v = $('#view-today');
  if (v.__built) return;
  v.innerHTML = `
    <div id="t-hero" class="card hero"></div>
    <div id="t-actions"></div>
    <div id="t-status"></div>
    <div id="t-alert"></div>
    <div id="t-alert-actions"></div>
    <h3 id="t-tl-title">タイムライン</h3>
    <ol id="t-timeline" class="timeline"></ol>
    <div id="t-dep"></div>`;
  v.__built = true;
}

function timelineHTML(sch, opts) {
  const { done = [], currentIdx = -1, leaveAt, depAt, route } = opts;
  let html = '';
  for (const d of done) {
    html += `<li class="done"><span class="t-time">${fmtHM(d.start)}</span><span><span class="t-name">${esc(d.name)}</span></span>
      <span class="t-dur">${d.skipped ? 'スキップ' : fmtDur(d.ms)}</span></li>`;
  }
  for (const i of sch.items) {
    const total = i.e + i.alloc;
    const cut = i.d - total > 15000;
    const dur = cut
      ? `<s>${fmtDur(i.d)}</s> <span class="cut">${fmtDur(total)}</span>${i.atFloor ? '<span class="floor">限度まで圧縮</span>' : ''}`
      : fmtDur(i.d);
    html += `<li class="${i.j === currentIdx ? 'current' : ''}"><span class="t-time">${fmtHM(i.start)}</span>
      <span><span class="t-name">${esc(i.t.name)}</span><br><span class="t-stars">${i.stars ? '★'.repeat(i.stars) : '圧縮しない'}</span></span>
      <span class="t-dur">${dur}</span></li>`;
  }
  html += `<li class="leave"><span class="t-time">${fmtHM(leaveAt)}</span><span>🏠 家を出る</span><span class="t-dur"></span></li>`;
  if (route) html += `<li class="leave"><span class="t-time">${fmtHM(depAt)}</span><span>${TYPE_ICON[route.type]} ${esc(route.name)}</span><span class="t-dur">発車</span></li>`;
  return html;
}

function statusHTML(pairs) {
  return `<div class="status-row">${pairs.map(([k, v]) => `<div class="stat"><div class="k">${k}</div><div class="v">${v}</div></div>`).join('')}</div>`;
}

function alertHTML(sch, now) {
  if (sch.deficit <= 0) {
    return `<div class="alert ok"><strong>予定どおり</strong>余裕 ${fmtDur(sch.slack)}。このペースならそのまま間に合います。</div>`;
  }
  const cut = sch.items.filter((i) => i.rem - i.alloc > 15000);
  const list = cut.map((i) => `「${esc(i.t.name)}」${fmtDur(i.d)}→${fmtDur(i.e + i.alloc)}`).join('、');
  if (sch.late <= 0) {
    return `<div class="alert warn"><strong>${fmtDur(sch.deficit)} 遅れを圧縮中</strong>${list}</div>`;
  }
  return `<div class="alert bad"><strong>このままだと ${Math.ceil(sch.late / MIN)}分 足りません</strong>
    すべてのタスクを限度まで縮めても間に合いません。${list ? '圧縮中：' + list + '。' : ''}
    タスクをスキップするか、便を変更してください。</div>`;
}

function depSelectHTML(day, routeId, m) {
  const deps = departuresFor(day);
  if (!deps.length) return '';
  const opts = deps.map((d) => `<option value="${d.routeId}|${d.m}" ${d.routeId === routeId && d.m === m ? 'selected' : ''}>
    ${minToHM(d.m)}発 ${TYPE_ICON[d.route.type]} ${esc(d.route.name)}（家を出る ${fmtHM(d.leave)}）</option>`).join('');
  return `<details class="card"><summary>乗る便を変更（${DAY_NAME[dayTypeOf(day)]}ダイヤ）</summary>
    <label class="field">この日だけ変更<select data-act="dep">${opts}</select></label></details>`;
}

function ringHTML(fraction, over, name, remainText, untilText) {
  const R = 54, C = 2 * Math.PI * R;
  const off = C * (1 - Math.max(0, Math.min(1, fraction)));
  return `<div class="ring-wrap ${over ? 'over' : ''}">
    <svg viewBox="0 0 120 120"><circle class="ring-bg" cx="60" cy="60" r="${R}" fill="none" stroke-width="10"/>
    <circle class="ring-fg" cx="60" cy="60" r="${R}" fill="none" stroke-width="10" stroke-linecap="round" stroke-dasharray="${C.toFixed(2)}" stroke-dashoffset="${off.toFixed(2)}"/></svg>
    <div class="ring-center"><div class="task-name">${esc(name)}</div><div class="remain">${remainText}</div><div class="until">${untilText}</div></div></div>`;
}

function renderToday(force) {
  ensureTodayLayout();
  const now = Date.now();
  dropStaleRun(now);
  const hero = $('#t-hero'), actions = $('#t-actions'), status = $('#t-status'), alert = $('#t-alert'),
    alertAct = $('#t-alert-actions'), tl = $('#t-timeline'), dep = $('#t-dep'), tlTitle = $('#t-tl-title');
  if (force) [hero, actions, status, alert, alertAct, tl, dep].forEach((el) => { el.__html = null; });

  // 実行中
  if (run && !run.endedAt) {
    const route = S.routes.find((r) => r.id === run.routeId);
    const plannedFinish = run.wakeAt + totalMin(run.tasks) * MIN;
    if (run.idx < run.tasks.length) {
      const sch = computeSchedule(run.tasks, run.idx, run.curStart, now, run.leaveAt);
      const cur = sch.items[0];
      const remain = cur.end - now;
      const over = remain <= 500;
      const overMs = over ? now - (run.overSince[run.idx] || now) : 0;
      const total = cur.e + cur.alloc;
      setHTML(hero, ringHTML(total ? remain / total : 0, over, cur.t.name,
        over ? '+' + fmtClock(overMs) : fmtClock(remain),
        over ? '時間切れ！次へ進もう' : `${fmtHM(cur.end)} までに終わらせる`));
      const next = run.tasks[run.idx + 1];
      setHTML(actions, `<div class="btn-row"><button class="btn big" data-act="done">完了 → ${next ? '次へ' : '出発準備'}</button></div>
        <div class="btn-row"><button class="btn ghost small" data-act="skip">スキップ</button>
        ${run.done.length ? '<button class="btn ghost small" data-act="undo">↩ 1つ戻す</button>' : ''}</div>`);
      const diff = now + sch.required - plannedFinish;
      setHTML(status, statusHTML([
        ['家を出るまで', `${fmtClock(run.leaveAt - now)}`],
        ['予定との差', diff > 30000 ? `<span style="color:var(--bad)">${fmtMinSigned(diff)}</span> <small>遅れ</small>` : `${fmtMinSigned(diff)} <small>${diff < -30000 ? '先行' : '定刻'}</small>`]
      ]));
      setHTML(alert, alertHTML(sch, now));
      const alt = sch.late > 0 ? suggestDeparture(sch, now) : null;
      setHTML(alertAct, alt ? `<button class="btn wide" data-act="switch" data-route="${alt.routeId}" data-m="${alt.m}">
        ${minToHM(alt.m)}発 ${TYPE_ICON[alt.route.type]} ${esc(alt.route.name)} に変更</button>` : '');
      tlTitle.textContent = 'タイムライン';
      setHTML(tl, timelineHTML(sch, { done: run.done, currentIdx: run.idx, leaveAt: run.leaveAt, depAt: run.depAt, route }));
    } else {
      const left = run.leaveAt - now;
      setHTML(hero, `<div class="label">${left > 0 ? '全タスク完了！家を出るまで' : '家を出る時間を過ぎています'}</div>
        <div class="big-time" style="${left <= 0 ? 'color:var(--bad)' : ''}">${fmtClock(left)}</div>
        <div class="sub">${route ? TYPE_ICON[route.type] + ' ' + esc(route.name) : ''} ${minToHM(run.depM)}発　発車まで ${fmtClock(run.depAt - now)}</div>`);
      setHTML(actions, `<div class="btn-row"><button class="btn big" data-act="leave">いってきます！</button></div>
        <div class="btn-row"><button class="btn ghost small" data-act="undo">↩ 1つ戻す</button></div>`);
      setHTML(status, '');
      setHTML(alert, left > 0 ? `<div class="alert ok"><strong>いってらっしゃい</strong>余裕 ${fmtDur(left)}。忘れ物はない？</div>` : '');
      setHTML(alertAct, '');
      tlTitle.textContent = '今朝の記録';
      setHTML(tl, timelineHTML({ items: [] }, { done: run.done, leaveAt: run.leaveAt, depAt: run.depAt, route }));
    }
    setHTML(dep, depSelectHTML(startOfDay(run.depAt), run.routeId, run.depM));
    return;
  }

  const p = currentPlan(now);
  if (!p) {
    setHTML(hero, `<div class="empty">まずは<strong>時刻表</strong>にバス・地下鉄の発車時刻を登録しましょう。</div>`);
    setHTML(actions, `<button class="btn wide" data-goto="timetable">時刻表を登録する</button>`);
    [status, alert, alertAct, tl, dep].forEach((el) => setHTML(el, ''));
    tlTitle.textContent = '';
    return;
  }
  const route = p.route;
  const routeLine = `${TYPE_ICON[route.type]} ${esc(route.name)} ${minToHM(p.m)}発${p.overridden ? '（変更済み）' : ''}`;

  // 出発済み（今朝の記録）
  if (run && run.endedAt) {
    const late = run.endedAt - run.leaveAt;
    setHTML(hero, `<div class="label">今朝の結果</div><div class="big-time">${late <= 0 ? '間に合った！' : fmtMinSigned(late)}</div>
      <div class="sub">${late <= 0 ? `余裕 ${fmtDur(-late)} で出発` : '家を出る時刻より遅れて出発'}。次の朝は ${fmtHM(p.wakeAt)} 起床・${routeLine}</div>`);
    setHTML(actions, '');
    setHTML(status, ''); setHTML(alert, ''); setHTML(alertAct, '');
    tlTitle.textContent = '今朝の記録';
    const r0 = S.routes.find((r) => r.id === run.routeId);
    setHTML(tl, timelineHTML({ items: [] }, { done: run.done, leaveAt: run.leaveAt, depAt: run.depAt, route: r0 }));
    setHTML(dep, '');
    return;
  }

  const tasks = S.tasks.filter((t) => (+t.min || 0) > 0);
  if (now < p.wakeAt) {
    // 起床前
    const sch = computeSchedule(tasks, 0, p.wakeAt, p.wakeAt, p.leave);
    setHTML(hero, `<div class="label">${DAY_NAME[p.dayType]}・${fmtHM(p.wakeAt)} 起床まで</div>
      <div class="big-time">${fmtClock(p.wakeAt - now)}</div>
      <div class="sub">${routeLine}　家を出る ${fmtHM(p.leave)}</div>`);
    setHTML(actions, `<div class="btn-row"><button class="btn ghost" data-act="sleep">😴 おやすみモード</button>
      <button class="btn" data-act="start">起きた！スタート</button></div>`);
    setHTML(status, '');
    setHTML(alert, sch.deficit > 0
      ? `<div class="alert ${sch.late > 0 ? 'bad' : 'warn'}"><strong>計画の時点で ${fmtDur(sch.deficit)} オーバー</strong>${sch.late > 0 ? '限度まで圧縮しても間に合いません。起床時刻か便を見直してください。' : '★のタスクを圧縮すれば間に合う計画です。'}</div>`
      : `<div class="alert ok"><strong>計画OK</strong>余裕 ${fmtDur(sch.slack)}</div>`);
    setHTML(alertAct, '');
    tlTitle.textContent = '予定';
    setHTML(tl, timelineHTML(sch, { leaveAt: p.leave, depAt: p.dep, route }));
  } else {
    // 起床時刻を過ぎたが未スタート
    const sch = computeSchedule(tasks, 0, now, now, p.leave);
    const late = now - p.wakeAt;
    setHTML(hero, `<div class="label">起きましたか？</div>
      <div class="big-time" style="color:var(--bad)">+${fmtClock(late)}</div>
      <div class="sub">起床予定 ${fmtHM(p.wakeAt)} から経過　/　家を出るまで ${fmtClock(p.leave - now)}</div>`);
    setHTML(actions, `<button class="btn big" data-act="start">起きた！スタート</button>`);
    setHTML(status, '');
    setHTML(alert, alertHTML(sch, now));
    setHTML(alertAct, '');
    tlTitle.textContent = '今スタートした場合';
    setHTML(tl, timelineHTML(sch, { leaveAt: p.leave, depAt: p.dep, route }));
  }
  setHTML(dep, depSelectHTML(p.day, p.routeId, p.m));
}

/* ---------- UI: 時刻表 ---------- */
function chipsHTML(text) {
  const ts = parseTimes(text);
  if (!ts.length) return '<span class="hint small">時刻が読み取れません</span>';
  return ts.map((m) => `<span class="chip">${minToHM(m)}</span>`).join('');
}

function renderTimetable() {
  const box = $('#routes');
  box.innerHTML = S.routes.map((r, i) => `
    <div class="card route-card" data-i="${i}">
      <div class="route-head">
        <label class="field">路線名<input data-k="name" value="${esc(r.name)}" placeholder="例：市営バス 12系統"></label>
        <label class="field">種類<select data-k="type">
          <option value="bus" ${r.type === 'bus' ? 'selected' : ''}>🚌 バス</option>
          <option value="subway" ${r.type === 'subway' ? 'selected' : ''}>🚇 地下鉄</option></select></label>
      </div>
      <label class="field">家から乗り場まで（徒歩・分）<input type="number" min="0" max="120" inputmode="numeric" data-k="walk" value="${esc(r.walk)}"></label>
      <label class="field">平日の発車時刻<textarea data-k="weekday" placeholder="7: 05 20 35 50&#10;8: 05 20">${esc(r.weekday)}</textarea></label>
      <div class="chips" data-chips="weekday">${chipsHTML(r.weekday)}</div>
      <label class="field">土日の発車時刻<textarea data-k="holiday" placeholder="7:10, 7:40, 8:10">${esc(r.holiday)}</textarea></label>
      <div class="chips" data-chips="holiday">${chipsHTML(r.holiday)}</div>
      <div class="btn-row"><button class="btn danger small" data-del-route="${i}">この路線を削除</button></div>
    </div>`).join('') || '<p class="empty">路線がありません</p>';
  renderTargets();
}

function renderTargets() {
  for (const dt of ['weekday', 'holiday']) {
    const sel = $('#target-' + dt);
    const tgt = S.target[dt] || {};
    const opts = [];
    for (const r of S.routes) {
      for (const m of parseTimes(r[dt])) {
        const leave = m - (+r.walk || 0) - (+S.buffer || 0);
        opts.push({ v: `${r.id}|${m}`, sort: leave, label: `${minToHM(m)}発 ${TYPE_ICON[r.type]} ${r.name}（家を出る ${minToHM(leave)}）`, sel: tgt.routeId === r.id && +tgt.time === m });
      }
    }
    opts.sort((a, b) => a.sort - b.sort);
    sel.innerHTML = `<option value="">（自動：間に合う最初の便）</option>` + opts.map((o) => `<option value="${o.v}" ${o.sel ? 'selected' : ''}>${esc(o.label)}</option>`).join('');
  }
}

/* ---------- UI: タスク ---------- */
function renderTasks() {
  $('#wake-time').value = S.wakeTime;
  $('#buffer').value = S.buffer;
  $('#task-list').innerHTML = S.tasks.map((t, i) => `
    <li data-i="${i}">
      <div class="te-main">
        <input data-k="name" value="${esc(t.name)}" placeholder="タスク名" aria-label="タスク名">
        <label class="te-min"><input data-k="min" type="number" min="0" max="180" inputmode="numeric" value="${esc(t.min)}" aria-label="所要時間（分）">分</label>
      </div>
      <div class="te-sub">
        <span class="stars" role="group" aria-label="圧縮優先度">${[1, 2, 3].map((n) => `<button data-star="${n}" class="${(t.stars || 0) >= n ? 'on' : ''}" aria-label="★${n}">★</button>`).join('')}</span>
        ${(t.stars || 0)
          ? `<label>最低<input data-k="floor" type="number" min="0" max="180" inputmode="numeric" value="${esc(t.floor)}" placeholder="${+(floorMin({ ...t, floor: '' })).toFixed(1)}">分</label>`
          : '<span class="hint small" style="margin:0">圧縮しない</span>'}
        <span class="te-ctrl">
          <button class="icon-btn" data-move="-1" aria-label="上へ" ${i === 0 ? 'disabled' : ''}>▲</button>
          <button class="icon-btn" data-move="1" aria-label="下へ" ${i === S.tasks.length - 1 ? 'disabled' : ''}>▼</button>
          <button class="icon-btn" data-del-task aria-label="削除">🗑</button>
        </span>
      </div>
    </li>`).join('');
  renderSummary();
}

function renderSummary() {
  const now = Date.now();
  const p = currentPlan(now);
  const box = $('#plan-summary');
  if (!p) { box.innerHTML = '<span class="hint">時刻表を登録すると、ここに計画が表示されます。</span>'; return; }
  const tasks = S.tasks.filter((t) => (+t.min || 0) > 0);
  const sch = computeSchedule(tasks, 0, p.wakeAt, p.wakeAt, p.leave);
  const finish = p.wakeAt + totalMin(tasks) * MIN;
  const maxCut = tasks.reduce((a, t) => a + ((+t.min || 0) - floorMin(t)), 0);
  const verdict = sch.deficit <= 0
    ? `<span style="color:var(--ok)">余裕 ${fmtDur(sch.slack)}</span>`
    : sch.late <= 0
      ? `<span style="color:var(--warn)">${fmtDur(sch.deficit)} オーバー（★圧縮で間に合う）</span>`
      : `<span style="color:var(--bad)">${fmtDur(sch.deficit)} オーバー（圧縮しても ${Math.ceil(sch.late / MIN)}分 足りない）</span>`;
  box.innerHTML = `<div class="hint small" style="margin:0 0 4px">${DAY_NAME[p.dayType]}の計画（${new Date(p.day).getMonth() + 1}/${new Date(p.day).getDate()}）</div>
    <div class="flow"><span>起床</span><b>${fmtHM(p.wakeAt)}</b><span class="arrow">→</span><span>完了</span><b>${fmtHM(finish)}</b>
    <span class="arrow">→</span><span>家を出る</span><b>${fmtHM(p.leave)}</b><span class="arrow">→</span><b>${minToHM(p.m)}</b><span>${TYPE_ICON[p.route.type]}発</span></div>
    <div style="margin-top:6px">${verdict}</div>
    <div class="hint small" style="margin:4px 0 0">合計 ${totalMin(tasks)}分 ／ 最大 ${fmtDur(maxCut * MIN)} まで圧縮できます</div>`;
}

/* ---------- UI: 通知設定 ---------- */
let deferredInstall = null;
function renderSettings() {
  $('#alarm-sound').checked = !!S.alarmSound;
  $('#vibrate').checked = !!S.vibrate;
  const box = $('#notify-box');
  const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent);
  if (!isStandalone()) {
    box.innerHTML = `<strong>通知はアプリ化したときだけ使えます</strong>
      <p class="hint">ホーム画面に追加して、アプリとして開くと「起きましたか？」「次のタスクはこれです」「家を出る時間です」などの通知が届くようになります。</p>
      ${deferredInstall ? '<button class="btn wide" data-act="install">📲 アプリとしてインストール</button>'
        : isIOS ? '<p class="hint">iPhone：Safari の <b>共有ボタン</b> →「<b>ホーム画面に追加</b>」。追加したアイコンから開いてください（iOS 16.4 以降）。</p>'
          : '<p class="hint">Android / PC：ブラウザのメニューから「<b>アプリをインストール</b>」または「<b>ホーム画面に追加</b>」。</p>'}`;
    return;
  }
  const perm = notifSupported() ? Notification.permission : 'unsupported';
  const permText = { granted: '✅ 許可されています', denied: '🚫 ブロックされています（端末の設定から許可してください）', default: '未設定', unsupported: 'この端末は通知に対応していません' }[perm];
  box.innerHTML = `<strong>通知</strong><p class="hint">状態：${permText}</p>
    ${perm === 'default' ? '<button class="btn wide" data-act="perm">通知を許可する</button>' : ''}
    <label class="switch-row"><input type="checkbox" data-notify="wake" ${S.notify.wake ? 'checked' : ''} ${perm !== 'granted' ? 'disabled' : ''}> 起床時刻に「起きましたか？」（3分おき・最大5回）</label>
    <label class="switch-row"><input type="checkbox" data-notify="next" ${S.notify.next ? 'checked' : ''} ${perm !== 'granted' ? 'disabled' : ''}> タスクの時間切れ・「次のタスクはこれです」・遅刻警告</label>
    <label class="switch-row"><input type="checkbox" data-notify="leave" ${S.notify.leave ? 'checked' : ''} ${perm !== 'granted' ? 'disabled' : ''}> 家を出る5分前・出発時刻</label>
    ${perm === 'granted' ? '<button class="btn ghost wide" data-act="test-notify">テスト通知を送る</button>' : ''}
    <p class="hint small">Webアプリの制限で、アプリを完全に終了していると通知は届きません。夜は「おやすみモード」で画面をつけたまま充電しておくのが確実です。</p>`;
}

/* ---------- イベント ---------- */
document.querySelector('.tabbar').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-view]');
  if (b) showView(b.dataset.view);
});

document.body.addEventListener('click', async (e) => {
  const goto = e.target.closest('[data-goto]');
  if (goto) { showView(goto.dataset.goto); return; }
  const el = e.target.closest('[data-act]');
  if (!el || el.tagName === 'SELECT') return;
  const act = el.dataset.act;
  if (act === 'start') { unlockAudio(); startRun(); }
  else if (act === 'done') completeTask(false);
  else if (act === 'skip') completeTask(true);
  else if (act === 'undo') undoTask();
  else if (act === 'leave') { run.endedAt = Date.now(); saveRun(); toast('いってらっしゃい！'); renderToday(true); }
  else if (act === 'switch') changeDeparture(el.dataset.route, +el.dataset.m);
  else if (act === 'sleep') openSleep();
  else if (act === 'install' && deferredInstall) { deferredInstall.prompt(); deferredInstall = null; }
  else if (act === 'perm') { try { await Notification.requestPermission(); } catch { /* ignore */ } renderSettings(); }
  else if (act === 'test-notify') {
    const reg = await navigator.serviceWorker.ready;
    reg.showNotification('起きましたか？', { body: 'これはテスト通知です。次のタスクはこれです →「顔を洗う」', icon: 'icons/icon-192.png', badge: 'icons/favicon-64.png', tag: 'test' });
  }
});

$('#view-today').addEventListener('change', (e) => {
  if (e.target.dataset.act === 'dep') {
    const [routeId, m] = e.target.value.split('|');
    changeDeparture(routeId, +m);
  }
});

$('#sleep-exit').addEventListener('click', closeSleep);
$('#sleep-awake').addEventListener('click', () => startRun());

// 時刻表編集
$('#routes').addEventListener('input', (e) => {
  const card = e.target.closest('.route-card');
  const k = e.target.dataset.k;
  if (!card || !k) return;
  const r = S.routes[+card.dataset.i];
  r[k] = k === 'walk' ? (e.target.value === '' ? 0 : +e.target.value) : e.target.value;
  persist();
  if (k === 'weekday' || k === 'holiday') card.querySelector(`[data-chips="${k}"]`).innerHTML = chipsHTML(r[k]);
  renderTargets();
});
$('#routes').addEventListener('click', (e) => {
  const del = e.target.closest('[data-del-route]');
  if (!del) return;
  const r = S.routes[+del.dataset.delRoute];
  if (!confirm(`「${r.name || '路線'}」を削除しますか？`)) return;
  S.routes.splice(+del.dataset.delRoute, 1);
  persist();
  renderTimetable();
});
$('#add-route').addEventListener('click', () => {
  S.routes.push({ id: uid(), name: '', type: 'bus', walk: 5, weekday: '', holiday: '' });
  persist();
  renderTimetable();
});
for (const dt of ['weekday', 'holiday']) {
  $('#target-' + dt).addEventListener('change', (e) => {
    if (!e.target.value) { S.target[dt] = null; }
    else { const [routeId, m] = e.target.value.split('|'); S.target[dt] = { routeId, time: +m }; }
    save(OVERRIDE_STORE, null);
    persist();
    toast('いつも乗る便を保存しました');
  });
}

// スクショ取り込み（AIに読み取らせた結果を貼り付け）
const IMPORT_PROMPT = `添付した時刻表の画像から、バス・地下鉄の発車時刻を読み取ってください。
次のJSON形式だけを、コードブロックで出力してください。説明文は不要です。

{"routes":[{"name":"路線名と行き先（例：市営バス12系統 駅前行き）","type":"bus","weekday":["6:50","7:05"],"holiday":["7:10"]}]}

ルール：
- type はバスなら "bus"、地下鉄・電車なら "subway"
- 時刻は24時間表記の "H:MM"（例 "7:05"、"13:40"）
- 平日ダイヤは weekday、土休日ダイヤは holiday。土曜と日祝が分かれている場合は日祝を holiday に
- 画像にないダイヤは空配列 []
- 路線や行き先が複数あれば routes に分けて入れる
- 読み取れない時刻は推測せずに省略する`;

function extractJSON(text) {
  const t = String(text || '').trim();
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fence ? fence[1] : t;
  const start = body.search(/[\[{]/);
  if (start < 0) return null;
  const end = Math.max(body.lastIndexOf('}'), body.lastIndexOf(']'));
  try { return JSON.parse(body.slice(start, end + 1).replace(/[“”]/g, '"')); } catch { return null; }
}

function toTimetableText(v) {
  const list = Array.isArray(v) ? v.join('\n') : String(v || '');
  const mins = parseTimes(list.replace(/,/g, '\n'));
  const byHour = new Map();
  for (const m of mins) {
    const h = Math.floor(m / 60);
    if (!byHour.has(h)) byHour.set(h, []);
    byHour.get(h).push(String(m % 60).padStart(2, '0'));
  }
  return [...byHour].map(([h, ms]) => `${h}: ${ms.join(' ')}`).join('\n');
}

function importRoutes(text) {
  const data = extractJSON(text);
  const routes = data && (Array.isArray(data) ? data : data.routes || (data.weekday || data.holiday ? [data] : null));
  if (!Array.isArray(routes) || !routes.length) return null;
  // 未編集のサンプル路線は、最初の取り込みで置き換える
  const sample = defaults().routes;
  const isSample = (x) => sample.some((d) => d.id === x.id && d.name === x.name && d.weekday === x.weekday && d.holiday === x.holiday);
  const valid = routes.filter((r) => parseTimes(toTimetableText(r.weekday)).length + parseTimes(toTimetableText(r.holiday)).length);
  if (valid.length) S.routes = S.routes.filter((x) => !isSample(x));
  let count = 0, added = 0, updated = 0;
  for (const r of routes) {
    const weekday = toTimetableText(r.weekday), holiday = toTimetableText(r.holiday);
    const n = parseTimes(weekday).length + parseTimes(holiday).length;
    if (!n) continue;
    const type = /subway|地下鉄|電車|train|metro/i.test(r.type || '') ? 'subway' : 'bus';
    const name = String(r.name || (type === 'bus' ? 'バス' : '地下鉄')).trim();
    const existing = S.routes.find((x) => x.name.trim() === name);
    if (existing) {
      Object.assign(existing, { type, weekday, holiday });
      updated++;
    } else {
      S.routes.push({ id: uid(), name, type, walk: type === 'bus' ? 5 : 10, weekday, holiday });
      added++;
    }
    count += n;
  }
  if (!added && !updated) return null;
  persist();
  return { added, updated, count };
}

function tryImport() {
  const box = $('#import-box'), msg = $('#import-msg');
  if (!box.value.trim()) { msg.textContent = ''; msg.className = 'hint small'; return; }
  const res = importRoutes(box.value);
  if (!res) {
    msg.textContent = '時刻を読み取れませんでした。AIの返答（{"routes": ...} の部分）をまるごと貼り付けてください。';
    msg.className = 'hint small bad';
    return;
  }
  box.value = '';
  renderTimetable();
  const m = $('#import-msg');
  m.textContent = `✅ 保存しました：${res.added ? `${res.added}路線を追加` : ''}${res.added && res.updated ? '、' : ''}${res.updated ? `${res.updated}路線を更新` : ''}（${res.count}本）。徒歩時間を確認してください。`;
  m.className = 'hint small ok';
  toast('時刻表を保存しました');
}

let importTimer;
$('#import-box').addEventListener('paste', (e) => {
  if (e.clipboardData && [...e.clipboardData.items].some((i) => i.type.startsWith('image/')) && !e.clipboardData.getData('text')) {
    e.preventDefault();
    const msg = $('#import-msg');
    msg.textContent = '画像はAIアプリのほうに貼り付けてください。ここにはAIの返答（文字）を貼り付けます。';
    msg.className = 'hint small bad';
    return;
  }
  setTimeout(tryImport, 0);
});
$('#import-box').addEventListener('input', () => { clearTimeout(importTimer); importTimer = setTimeout(tryImport, 800); });
$('#copy-prompt').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(IMPORT_PROMPT);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = IMPORT_PROMPT; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); } catch { /* ignore */ }
    ta.remove();
  }
  toast('指示文をコピーしました。AIアプリに貼り付けて、時刻表のスクショを添付してください');
});

// タスク編集
$('#task-list').addEventListener('input', (e) => {
  const li = e.target.closest('li');
  const k = e.target.dataset.k;
  if (!li || !k) return;
  const t = S.tasks[+li.dataset.i];
  if (k === 'name') t.name = e.target.value;
  else if (k === 'min') t.min = e.target.value === '' ? 0 : Math.max(0, +e.target.value);
  else if (k === 'floor') t.floor = e.target.value === '' ? '' : Math.max(0, +e.target.value);
  persist();
  const f = li.querySelector('[data-k="floor"]');
  if (k === 'min' && f) { f.placeholder = +(floorMin({ ...t, floor: '' })).toFixed(1); }
  renderSummary();
});
$('#task-list').addEventListener('click', (e) => {
  const li = e.target.closest('li');
  if (!li) return;
  const i = +li.dataset.i;
  const star = e.target.closest('[data-star]');
  const move = e.target.closest('[data-move]');
  if (star) {
    const n = +star.dataset.star;
    S.tasks[i].stars = S.tasks[i].stars === n ? n - 1 : n;
  } else if (move) {
    const j = i + +move.dataset.move;
    if (j < 0 || j >= S.tasks.length) return;
    [S.tasks[i], S.tasks[j]] = [S.tasks[j], S.tasks[i]];
  } else if (e.target.closest('[data-del-task]')) {
    S.tasks.splice(i, 1);
  } else return;
  persist();
  renderTasks();
});
$('#add-task').addEventListener('click', () => {
  S.tasks.push({ id: uid(), name: '', min: 5, stars: 1, floor: '' });
  persist();
  renderTasks();
  const inputs = document.querySelectorAll('#task-list input[data-k="name"]');
  inputs[inputs.length - 1]?.focus();
});
$('#wake-time').addEventListener('change', (e) => { S.wakeTime = e.target.value || '06:30'; persist(); renderSummary(); });
$('#buffer').addEventListener('input', (e) => { S.buffer = Math.max(0, +e.target.value || 0); persist(); renderSummary(); });

// 設定
$('#notify-box').addEventListener('change', (e) => {
  const k = e.target.dataset.notify;
  if (!k) return;
  S.notify[k] = e.target.checked;
  persist();
});
$('#alarm-sound').addEventListener('change', (e) => { S.alarmSound = e.target.checked; persist(); });
$('#vibrate').addEventListener('change', (e) => { S.vibrate = e.target.checked; persist(); });
$('#reset-run').addEventListener('click', () => {
  if (!confirm('今朝の進行状況をリセットしますか？')) return;
  run = null; saveRun(); save(OVERRIDE_STORE, null); save(FIRED_STORE, null);
  toast('リセットしました');
  showView('today');
});
$('#reset-all').addEventListener('click', () => {
  if (!confirm('時刻表・タスク・記録をすべて初期化しますか？')) return;
  for (const k of [STORE, RUN_STORE, FIRED_STORE, OVERRIDE_STORE]) save(k, null);
  S = defaults(); run = null;
  toast('初期化しました');
  showView('today');
});

window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); deferredInstall = e; if (currentView === 'settings') renderSettings(); });
window.addEventListener('appinstalled', () => { deferredInstall = null; toast('インストールしました！アイコンから開いてください'); });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') { if (sleepOn) requestWakeLock(); tick(); }
});

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (e.data && e.data.type === 'notification-action' && e.data.action === 'awake' && !(run && !run.endedAt)) startRun();
  });
}

/* ---------- ループ ---------- */
function tick() {
  const now = Date.now();
  const d = new Date(now);
  $('#clock').textContent = `${d.getMonth() + 1}/${d.getDate()}（${'日月火水木金土'[d.getDay()]}） ${fmtHM(now)}:${String(d.getSeconds()).padStart(2, '0')}`;
  $('#mode-badge').textContent = isStandalone() ? 'アプリ' : 'ブラウザ';
  checkEvents(now);
  updateSleep(now);
  if (currentView === 'today') renderToday(false);
}

const params = new URLSearchParams(location.search);
if (params.get('action') === 'awake' && !(run && !run.endedAt)) startRun();
if (params.has('action')) history.replaceState(null, '', location.pathname);
showView('today');
tick();
setInterval(tick, 1000);
