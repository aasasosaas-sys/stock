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
const NIGHT_RUN_STORE = 'girikatsu.nightrun.v1';
const NIGHT_FIRED_STORE = 'girikatsu.nightfired.v1';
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
    night: {
      startTime: '21:30',
      bedMode: 'auto',
      sleepHours: 7,
      bedTime: '23:30',
      tasks: [
        { id: uid(), name: 'お風呂', min: 30, stars: 1, floor: '' },
        { id: uid(), name: '明日の準備（服・持ち物）', min: 10, stars: 0, floor: '' },
        { id: uid(), name: 'スマホ・動画', min: 30, stars: 3, floor: 0 },
        { id: uid(), name: 'ストレッチ', min: 10, stars: 2, floor: '' },
        { id: uid(), name: '歯みがき・スキンケア', min: 10, stars: 1, floor: '' },
        { id: uid(), name: '布団に入る', min: 5, stars: 0, floor: '' }
      ]
    },
    notify: { wake: true, next: true, leave: true, night: true },
    alarmSound: true,
    vibrate: true
  };
}

function normalize(x) {
  const d = defaults();
  const s = Object.assign(d, x || {});
  s.night = Object.assign(defaults().night, (x && x.night) || {});
  s.notify = Object.assign(defaults().notify, (x && x.notify) || {});
  return s;
}
let S = normalize(load(STORE, {}));
/** 変更を保存（ログイン中ならクラウドにも同期） */
function persist() {
  S._updatedAt = Date.now();
  save(STORE, S);
  schedulePush();
}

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

// 朝・夜どちらの実行状態を操作するか（今日タブの表示モードに従う）
const activeRun = () => (todayMode === 'night' ? nrun : run);
const saveActive = () => (todayMode === 'night' ? saveNightRun() : saveRun());
const deadlineOf = (r) => (r.kind === 'night' ? r.bedAt : r.leaveAt);

function completeTask(skipped = false) {
  const r = activeRun();
  if (!r || r.idx >= r.tasks.length) return;
  const now = Date.now();
  const t = r.tasks[r.idx];
  r.done.push({ name: t.name, start: r.curStart, ms: now - r.curStart, skipped });
  r.idx++;
  r.curStart = now;
  saveActive();
  const dl = deadlineOf(r);
  if (r.idx < r.tasks.length) {
    const sch = computeSchedule(r.tasks, r.idx, now, now, dl);
    announceNext(r.tasks[r.idx], sch.items[0]);
  } else {
    toast(r.kind === 'night' ? `全タスク完了！ 寝る時間まで ${fmtClock(dl - now)}` : `全タスク完了！ 家を出るまで ${fmtClock(dl - now)}`);
  }
  vibrate([60]);
  renderToday(true);
}

function undoTask() {
  const r = activeRun();
  if (!r || !r.done.length) return;
  const last = r.done.pop();
  r.idx--;
  r.curStart = last.start;
  delete r.fired['over-' + r.idx];
  saveActive();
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
  if (v === 'tasks') { taskMode = todayMode; renderTasks(); }
  if (v === 'settings') { renderSettings(); renderAccount(); }
  window.scrollTo(0, 0);
}

/* ---------- UI: 今日 ---------- */
function ensureTodayLayout() {
  const v = $('#view-today');
  if (v.__built) return;
  v.innerHTML = `
    <div class="seg" id="t-mode"><button data-mode="morning">☀️ 朝</button><button data-mode="night">🌙 夜</button></div>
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
  if (opts.endRows) {
    for (const [t, label] of opts.endRows) html += `<li class="leave"><span class="t-time">${fmtHM(t)}</span><span>${label}</span><span class="t-dur"></span></li>`;
    return html;
  }
  html += `<li class="leave"><span class="t-time">${fmtHM(leaveAt)}</span><span>🏠 家を出る</span><span class="t-dur"></span></li>`;
  if (route) html += `<li class="leave"><span class="t-time">${fmtHM(depAt)}</span><span>${TYPE_ICON[route.type]} ${esc(route.name)}</span><span class="t-dur">発車</span></li>`;
  return html;
}

function statusHTML(pairs) {
  return `<div class="status-row">${pairs.map(([k, v]) => `<div class="stat"><div class="k">${k}</div><div class="v">${v}</div></div>`).join('')}</div>`;
}

function alertHTML(sch, now) {
  if (sch.deficit <= 30000) {
    return `<div class="alert ok"><strong>間に合う</strong>余裕 ${fmtDur(sch.slack)}。このペースなら発車に間に合います。</div>`;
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

let todayMode = 'morning', modeManual = false;
function autoMode(now) {
  if (nrun && !nrun.endedAt) return 'night';
  if (run && !run.endedAt) return 'morning';
  const np = currentNightPlan(now);
  if (now >= np.startAt - 60 * MIN && now < np.bedAt + 3 * 60 * MIN) return 'night';
  return 'morning';
}
function renderToday(force) {
  ensureTodayLayout();
  const now = Date.now();
  const mode = modeManual ? todayMode : autoMode(now);
  if (mode !== todayMode) { todayMode = mode; force = true; }
  document.body.classList.toggle('night-mode', todayMode === 'night');
  document.querySelectorAll('#t-mode button').forEach((b) => b.classList.toggle('active', b.dataset.mode === todayMode));
  if (todayMode === 'night') renderNight(force); else renderMorning(force);
}

function renderMorning(force) {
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

/* ---------- 夜：寝る時刻に合わせるスケジュール ---------- */
/** 寝る時刻（夜の日付の0時からの分。24時以降は 1440 以上） */
function bedMinutes() {
  const n = S.night;
  let m = n.bedMode === 'fixed'
    ? hmToMin(n.bedTime)
    : hmToMin(S.wakeTime) + 1440 - Math.round((+n.sleepHours || 7) * 60);
  if (m < 12 * 60) m += 1440;
  if (m >= 2880) m -= 1440;
  return m;
}
function nightPlanFor(day) {
  let startM = hmToMin(S.night.startTime);
  if (startM < 12 * 60) startM += 1440;
  const bedM = bedMinutes();
  if (startM > bedM) startM = bedM;
  return {
    day: startOfDay(day), dayKey: dayKey(day),
    startAt: atMin(day, startM), bedAt: atMin(day, bedM),
    wakeNext: atMin(day, hmToMin(S.wakeTime) + 1440)
  };
}
function currentNightPlan(now) {
  const y = nightPlanFor(startOfDay(now) - 12 * 3600 * 1000);
  if (now < y.bedAt + 3 * 3600 * 1000) return y;
  return nightPlanFor(now);
}
const sleepText = (bedAt, wakeAt) => {
  const m = Math.max(0, Math.round((wakeAt - bedAt) / MIN));
  return `${Math.floor(m / 60)}時間${m % 60 ? (m % 60) + '分' : ''}`;
};

let nrun = load(NIGHT_RUN_STORE, null);
function saveNightRun() { save(NIGHT_RUN_STORE, nrun); }
function dropStaleNight(now) {
  if (nrun && now > nrun.bedAt + 6 * 3600 * 1000) { nrun = null; saveNightRun(); }
}

function startNight(now = Date.now()) {
  const p = currentNightPlan(now);
  const tasks = S.night.tasks.filter((t) => (+t.min || 0) > 0).map((t) => ({ ...t }));
  nrun = {
    kind: 'night', dayKey: p.dayKey, startedAt: now, idx: 0, curStart: now, tasks, done: [],
    startAt: p.startAt, bedAt: p.bedAt, wakeNext: p.wakeNext, fired: {}, overSince: {}, endedAt: null
  };
  saveNightRun();
  todayMode = 'night';
  const late = now - p.startAt;
  toast(late > MIN ? `夜のルーティン開始。予定より${Math.round(late / MIN)}分遅れなので圧縮して調整します` : '夜のルーティン開始！');
  if (tasks[0]) announceNext(tasks[0], computeSchedule(tasks, 0, now, now, nrun.bedAt).items[0]);
  renderToday(true);
}

function nightAlertHTML(sch, bedAt, wakeNext) {
  if (sch.deficit <= 30000) {
    return `<div class="alert ok"><strong>間に合う</strong>余裕 ${fmtDur(sch.slack)}。このペースなら ${fmtHM(bedAt)} に寝られます（睡眠 ${sleepText(bedAt, wakeNext)}）。</div>`;
  }
  const cut = sch.items.filter((i) => i.rem - i.alloc > 15000);
  const list = cut.map((i) => `「${esc(i.t.name)}」${fmtDur(i.d)}→${fmtDur(i.e + i.alloc)}`).join('、');
  if (sch.late <= 0) {
    return `<div class="alert warn"><strong>${fmtDur(sch.deficit)} 遅れを圧縮中</strong>${list}</div>`;
  }
  return `<div class="alert bad"><strong>このままだと寝るのが ${Math.ceil(sch.late / MIN)}分 遅れます</strong>
    すべてのタスクを限度まで縮めても間に合いません。睡眠が ${sleepText(bedAt + sch.late, wakeNext)} に減ります。${list ? '圧縮中：' + list + '。' : ''}
    スキップできるタスクはスキップしましょう。</div>`;
}

function renderNight(force) {
  const now = Date.now();
  dropStaleNight(now);
  const hero = $('#t-hero'), actions = $('#t-actions'), status = $('#t-status'), alert = $('#t-alert'),
    alertAct = $('#t-alert-actions'), tl = $('#t-timeline'), dep = $('#t-dep'), tlTitle = $('#t-tl-title');
  if (force) [hero, actions, status, alert, alertAct, tl, dep].forEach((el) => { el.__html = null; });
  setHTML(alertAct, '');
  setHTML(dep, '');

  if (nrun && !nrun.endedAt) {
    const endRows = [[nrun.bedAt, '🛏 寝る'], [nrun.wakeNext, '⏰ 起床（翌朝）']];
    if (nrun.idx < nrun.tasks.length) {
      const sch = computeSchedule(nrun.tasks, nrun.idx, nrun.curStart, now, nrun.bedAt);
      const cur = sch.items[0];
      const remain = cur.end - now;
      const over = remain <= 500;
      const overMs = over ? now - (nrun.overSince[nrun.idx] || now) : 0;
      const total = cur.e + cur.alloc;
      setHTML(hero, ringHTML(total ? remain / total : 0, over, cur.t.name,
        over ? '+' + fmtClock(overMs) : fmtClock(remain),
        over ? '時間切れ！次へ進もう' : `${fmtHM(cur.end)} までに終わらせる`));
      const next = nrun.tasks[nrun.idx + 1];
      setHTML(actions, `<div class="btn-row"><button class="btn big" data-act="done">完了 → ${next ? '次へ' : '寝る準備'}</button></div>
        <div class="btn-row"><button class="btn ghost small" data-act="skip">スキップ</button>
        ${nrun.done.length ? '<button class="btn ghost small" data-act="undo">↩ 1つ戻す</button>' : ''}</div>`);
      const plannedFinish = nrun.startAt + totalMin(nrun.tasks) * MIN;
      const diff = now + sch.required - plannedFinish;
      setHTML(status, statusHTML([
        ['寝る時間まで', fmtClock(nrun.bedAt - now)],
        ['予定との差', diff > 30000 ? `<span style="color:var(--bad)">${fmtMinSigned(diff)}</span> <small>遅れ</small>` : `${fmtMinSigned(diff)} <small>${diff < -30000 ? '先行' : '定刻'}</small>`]
      ]));
      setHTML(alert, nightAlertHTML(sch, nrun.bedAt, nrun.wakeNext));
      tlTitle.textContent = 'タイムライン';
      setHTML(tl, timelineHTML(sch, { done: nrun.done, currentIdx: nrun.idx, endRows }));
    } else {
      const left = nrun.bedAt - now;
      setHTML(hero, `<div class="label">${left > 0 ? '全タスク完了！寝る時間まで' : '寝る時間を過ぎています'}</div>
        <div class="big-time" style="${left <= 0 ? 'color:var(--bad)' : ''}">${fmtClock(left)}</div>
        <div class="sub">今寝れば睡眠 ${sleepText(now, nrun.wakeNext)}（${fmtHM(nrun.wakeNext)} 起床）</div>`);
      setHTML(actions, `<div class="btn-row"><button class="btn big" data-act="goodnight">😴 おやすみ</button></div>
        <div class="btn-row"><button class="btn ghost small" data-act="undo">↩ 1つ戻す</button></div>`);
      setHTML(status, '');
      setHTML(alert, '<div class="alert ok"><strong>あとは寝るだけ</strong>「おやすみ」を押すと、画面をつけたまま起床時刻まで待つおやすみモードになります。</div>');
      tlTitle.textContent = '今夜の記録';
      setHTML(tl, timelineHTML({ items: [] }, { done: nrun.done, endRows }));
    }
    return;
  }

  const p = currentNightPlan(now);
  const endRows = [[p.bedAt, '🛏 寝る'], [p.wakeNext, '⏰ 起床（翌朝）']];
  if (nrun && nrun.endedAt && nrun.dayKey === p.dayKey) {
    const late = nrun.endedAt - nrun.bedAt;
    setHTML(hero, `<div class="label">おやすみなさい</div><div class="big-time">${late <= 0 ? '間に合った！' : fmtMinSigned(late)}</div>
      <div class="sub">${fmtHM(nrun.endedAt)} に就寝 → 睡眠 ${sleepText(nrun.endedAt, nrun.wakeNext)}（${fmtHM(nrun.wakeNext)} 起床）</div>`);
    setHTML(actions, '<button class="btn wide ghost" data-act="sleep">😴 おやすみモード</button>');
    setHTML(status, ''); setHTML(alert, '');
    tlTitle.textContent = '今夜の記録';
    setHTML(tl, timelineHTML({ items: [] }, { done: nrun.done, endRows: [[nrun.endedAt, '🛏 寝た']] }));
    return;
  }

  const tasks = S.night.tasks.filter((t) => (+t.min || 0) > 0);
  const bedLine = `🛏 ${fmtHM(p.bedAt)} に寝る → ⏰ ${fmtHM(p.wakeNext)} 起床（睡眠 ${sleepText(p.bedAt, p.wakeNext)}）`;
  if (now < p.startAt) {
    const sch = computeSchedule(tasks, 0, p.startAt, p.startAt, p.bedAt);
    setHTML(hero, `<div class="label">${fmtHM(p.startAt)} 夜のルーティン開始まで</div>
      <div class="big-time">${fmtClock(p.startAt - now)}</div>
      <div class="sub">${bedLine}</div>`);
    setHTML(actions, '<button class="btn wide" data-act="nstart">今から始める</button>');
    setHTML(status, '');
    setHTML(alert, sch.deficit > 0
      ? `<div class="alert ${sch.late > 0 ? 'bad' : 'warn'}"><strong>計画の時点で ${fmtDur(sch.deficit)} オーバー</strong>${sch.late > 0 ? '限度まで圧縮しても寝る時刻に間に合いません。開始時刻か寝る時刻を見直してください。' : '★のタスクを圧縮すれば間に合う計画です。'}</div>`
      : `<div class="alert ok"><strong>計画OK</strong>余裕 ${fmtDur(sch.slack)}</div>`);
    tlTitle.textContent = '予定';
    setHTML(tl, timelineHTML(sch, { endRows }));
  } else {
    const sch = computeSchedule(tasks, 0, now, now, p.bedAt);
    setHTML(hero, `<div class="label">夜のルーティンを始めましょう</div>
      <div class="big-time" style="color:var(--bad)">+${fmtClock(now - p.startAt)}</div>
      <div class="sub">開始予定 ${fmtHM(p.startAt)} から経過　/　寝る時間まで ${fmtClock(p.bedAt - now)}</div>`);
    setHTML(actions, '<button class="btn big" data-act="nstart">夜のルーティンをスタート</button>');
    setHTML(status, '');
    setHTML(alert, nightAlertHTML(sch, p.bedAt, p.wakeNext));
    tlTitle.textContent = '今スタートした場合';
    setHTML(tl, timelineHTML(sch, { endRows }));
  }
}

function renderNightSummary() {
  const p = nightPlanFor(Date.now());
  const tasks = S.night.tasks.filter((t) => (+t.min || 0) > 0);
  const sch = computeSchedule(tasks, 0, p.startAt, p.startAt, p.bedAt);
  const finish = p.startAt + totalMin(tasks) * MIN;
  const maxCut = tasks.reduce((a, t) => a + ((+t.min || 0) - floorMin(t)), 0);
  const verdict = sch.deficit <= 0
    ? `<span style="color:var(--ok)">余裕 ${fmtDur(sch.slack)}</span>`
    : sch.late <= 0
      ? `<span style="color:var(--warn)">${fmtDur(sch.deficit)} オーバー（★圧縮で間に合う）</span>`
      : `<span style="color:var(--bad)">${fmtDur(sch.deficit)} オーバー（圧縮しても ${Math.ceil(sch.late / MIN)}分 足りない）</span>`;
  const how = S.night.bedMode === 'auto'
    ? `起床 ${S.wakeTime.replace(/^0/, '')} − 睡眠 ${+S.night.sleepHours}時間`
    : '時刻を指定';
  $('#plan-summary').innerHTML = `<div class="hint small" style="margin:0 0 4px">夜の計画（寝る時刻：${how}）</div>
    <div class="flow"><span>開始</span><b>${fmtHM(p.startAt)}</b><span class="arrow">→</span><span>完了</span><b>${fmtHM(finish)}</b>
    <span class="arrow">→</span><span>寝る</span><b>${fmtHM(p.bedAt)}</b><span class="arrow">→</span><span>起床</span><b>${fmtHM(p.wakeNext)}</b></div>
    <div style="margin-top:6px">${verdict}　睡眠 ${sleepText(p.bedAt, p.wakeNext)}</div>
    <div class="hint small" style="margin:4px 0 0">合計 ${totalMin(tasks)}分 ／ 最大 ${fmtDur(maxCut * MIN)} まで圧縮できます</div>`;
}

function checkNightEvents(now) {
  const p = currentNightPlan(now);
  if (!(nrun && nrun.dayKey === p.dayKey)) {
    const fired = load(NIGHT_FIRED_STORE, {});
    if (fired.dayKey !== p.dayKey) { fired.dayKey = p.dayKey; fired.keys = {}; }
    const once = (key, at) => {
      if (now >= at && now < at + 2 * MIN && !fired.keys[key]) { fired.keys[key] = 1; save(NIGHT_FIRED_STORE, fired); return true; }
      return false;
    };
    if (once('start', p.startAt)) {
      const first = S.night.tasks.find((t) => (+t.min || 0) > 0);
      notify('night', '🌙 夜のルーティンの時間です', `${fmtHM(p.bedAt)} に寝るために、まずは「${first ? first.name : 'タスク'}」から。`, { tag: 'night' });
    }
    if (once('bed', p.bedAt)) notify('night', '🛏 寝る時間です', `明日は ${fmtHM(p.wakeNext)} 起床。おやすみなさい。`, { tag: 'night', sticky: true });
  }
  if (!nrun || nrun.endedAt) return;
  const fire = (key) => { if (nrun.fired[key]) return false; nrun.fired[key] = 1; saveNightRun(); return true; };
  if (nrun.idx < nrun.tasks.length) {
    const sch = computeSchedule(nrun.tasks, nrun.idx, nrun.curStart, now, nrun.bedAt);
    const cur = sch.items[0];
    if (cur && cur.alloc <= 500) {
      if (!nrun.overSince[nrun.idx]) { nrun.overSince[nrun.idx] = now; saveNightRun(); }
      if (fire('over-' + nrun.idx)) {
        const next = nrun.tasks[nrun.idx + 1];
        notify('night', `⏰「${cur.t.name}」は時間切れ`,
          next ? `次のタスクはこれです →「${next.name}」（${fmtDur(sch.items[1] ? sch.items[1].alloc : 0)}）` : 'これで最後のタスクです。寝る準備を！', { tag: 'task' });
      }
    }
    if (sch.late > 0 && fire('late')) {
      notify('night', '⚠ このままだと寝るのが遅れます', `限度まで縮めても${Math.ceil(sch.late / MIN)}分足りません。睡眠が ${sleepText(nrun.bedAt + sch.late, nrun.wakeNext)} に減ります。`, { tag: 'late' });
    }
  }
  if (now >= nrun.bedAt - 15 * MIN && now < nrun.bedAt && fire('bed15')) {
    notify('night', 'あと15分で寝る時間', `${fmtHM(nrun.bedAt)} に寝れば睡眠 ${sleepText(nrun.bedAt, nrun.wakeNext)}。`, { tag: 'night' });
  }
  if (now >= nrun.bedAt && now < nrun.bedAt + 5 * MIN && fire('bed')) {
    notify('night', '🛏 寝る時間です', `明日は ${fmtHM(nrun.wakeNext)} 起床。スマホを置いておやすみなさい。`, { tag: 'night', sticky: true });
  }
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
let taskMode = 'morning';
const TL = () => (taskMode === 'night' ? S.night.tasks : S.tasks);
function renderTasks() {
  const night = taskMode === 'night';
  document.querySelectorAll('#task-mode button').forEach((b) => b.classList.toggle('active', b.dataset.tmode === taskMode));
  $('#tasks-title').textContent = night ? '夜のタスク' : '朝のタスク';
  $('#morning-fields').hidden = night;
  $('#night-fields').hidden = !night;
  $('#wake-time').value = S.wakeTime;
  $('#buffer').value = S.buffer;
  $('#night-start').value = S.night.startTime;
  $('#bed-mode').value = S.night.bedMode;
  $('#sleep-hours').value = S.night.sleepHours;
  $('#bed-time').value = S.night.bedTime;
  $('#wake-time-2').value = S.wakeTime;
  $('#sleep-hours-field').hidden = S.night.bedMode !== 'auto';
  $('#bed-time-field').hidden = S.night.bedMode === 'auto';
  $('#task-list').innerHTML = TL().map((t, i) => `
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
          <button class="icon-btn" data-move="1" aria-label="下へ" ${i === TL().length - 1 ? 'disabled' : ''}>▼</button>
          <button class="icon-btn" data-del-task aria-label="削除">🗑</button>
        </span>
      </div>
    </li>`).join('');
  renderSummary();
}

function renderSummary() {
  if (taskMode === 'night') { renderNightSummary(); return; }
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
    <label class="switch-row"><input type="checkbox" data-notify="night" ${S.notify.night ? 'checked' : ''} ${perm !== 'granted' ? 'disabled' : ''}> 夜：ルーティン開始・寝る15分前・寝る時刻</label>
    ${perm === 'granted' ? '<button class="btn ghost wide" data-act="test-notify">テスト通知を送る</button>' : ''}
    <p class="hint small">Webアプリの制限で、アプリを完全に終了していると通知は届きません。夜は「おやすみモード」で画面をつけたまま充電しておくのが確実です。</p>`;
}

/* ---------- イベント ---------- */
document.querySelector('.tabbar').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-view]');
  if (b) showView(b.dataset.view);
});

document.body.addEventListener('click', async (e) => {
  const modeBtn = e.target.closest('#t-mode [data-mode]');
  if (modeBtn) { todayMode = modeBtn.dataset.mode; modeManual = true; renderToday(true); return; }
  const goto = e.target.closest('[data-goto]');
  if (goto) { showView(goto.dataset.goto); return; }
  const el = e.target.closest('[data-act]');
  if (!el || el.tagName === 'SELECT') return;
  const act = el.dataset.act;
  if (act === 'start') { unlockAudio(); startRun(); }
  else if (act === 'nstart') startNight();
  else if (act === 'goodnight') { nrun.endedAt = Date.now(); saveNightRun(); toast('おやすみなさい'); openSleep(); renderToday(true); }
  else if (act === 'login') doAuth('login');
  else if (act === 'signup') doAuth('signup');
  else if (act === 'logout') doLogout();
  else if (act === 'sync') syncNow();
  else if (act === 'done') completeTask(false);
  else if (act === 'skip') completeTask(true);
  else if (act === 'undo') undoTask();
  else if (act === 'leave' && run) { run.endedAt = Date.now(); saveRun(); toast('いってらっしゃい！'); renderToday(true); }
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
  const t = TL()[+li.dataset.i];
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
    TL()[i].stars = TL()[i].stars === n ? n - 1 : n;
  } else if (move) {
    const j = i + +move.dataset.move;
    if (j < 0 || j >= TL().length) return;
    [TL()[i], TL()[j]] = [TL()[j], TL()[i]];
  } else if (e.target.closest('[data-del-task]')) {
    TL().splice(i, 1);
  } else return;
  persist();
  renderTasks();
});
$('#add-task').addEventListener('click', () => {
  TL().push({ id: uid(), name: '', min: 5, stars: 1, floor: '' });
  persist();
  renderTasks();
  const inputs = document.querySelectorAll('#task-list input[data-k="name"]');
  inputs[inputs.length - 1]?.focus();
});
$('#wake-time').addEventListener('change', (e) => { S.wakeTime = e.target.value || '06:30'; persist(); renderSummary(); });
$('#wake-time-2').addEventListener('change', (e) => { S.wakeTime = e.target.value || '06:30'; persist(); renderSummary(); });
$('#night-start').addEventListener('change', (e) => { S.night.startTime = e.target.value || '21:30'; persist(); renderSummary(); });
$('#bed-time').addEventListener('change', (e) => { S.night.bedTime = e.target.value || '23:30'; persist(); renderSummary(); });
$('#sleep-hours').addEventListener('input', (e) => { const v = +e.target.value; if (v >= 1 && v <= 14) { S.night.sleepHours = v; persist(); renderSummary(); } });
$('#bed-mode').addEventListener('change', (e) => { S.night.bedMode = e.target.value; persist(); renderTasks(); });
$('#task-mode').addEventListener('click', (e) => {
  const b = e.target.closest('[data-tmode]');
  if (!b) return;
  taskMode = b.dataset.tmode;
  renderTasks();
});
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
  if (!confirm('今日の朝・夜の進行状況をリセットしますか？')) return;
  run = null; saveRun(); save(OVERRIDE_STORE, null); save(FIRED_STORE, null);
  nrun = null; saveNightRun(); save(NIGHT_FIRED_STORE, null);
  toast('リセットしました');
  showView('today');
});
$('#reset-all').addEventListener('click', () => {
  if (!confirm('時刻表・タスク・記録をすべて初期化しますか？')) return;
  for (const k of [STORE, RUN_STORE, FIRED_STORE, OVERRIDE_STORE, NIGHT_RUN_STORE, NIGHT_FIRED_STORE]) save(k, null);
  S = normalize({}); run = null; nrun = null;
  persist();
  toast('初期化しました');
  showView('today');
});

window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); deferredInstall = e; if (currentView === 'settings') renderSettings(); });
window.addEventListener('appinstalled', () => { deferredInstall = null; toast('インストールしました！アイコンから開いてください'); });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') { modeManual = false; if (sleepOn) requestWakeLock(); pullRemote(); tick(); }
});

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (e.data && e.data.type === 'notification-action' && e.data.action === 'awake' && !(run && !run.endedAt)) startRun();
  });
}

/* ---------- アカウント（Supabase：IDとパスワードでログイン・設定を同期） ---------- */
const SB_URL = 'https://vjragitztbvjctakkojv.supabase.co';
const SB_KEY = 'sb_publishable_8uFxzZW5H216HNsNex7C4w_8JkK9j-0';
const ID_DOMAIN = 'users.girikatsu.app';
let sb = null, session = null, lastSync = 0, pushTimer = null, syncing = false;
try {
  if (window.supabase) sb = window.supabase.createClient(SB_URL, SB_KEY, { auth: { persistSession: true, autoRefreshToken: true, storageKey: 'girikatsu-auth' } });
} catch { sb = null; }
const accountId = () => (session && session.user && session.user.email ? session.user.email.split('@')[0] : '');

function accMsg(text, cls = '') {
  const m = $('#acc-msg');
  if (m) { m.textContent = text; m.className = 'hint small ' + cls; }
}

function renderAccount() {
  const box = $('#account-box');
  if (!box) return;
  if (!sb) {
    box.innerHTML = '<strong>ログインできません</strong><p class="hint">ログイン機能を読み込めませんでした。通信できる状態でアプリを開き直してください。</p>';
    return;
  }
  if (session) {
    box.innerHTML = `<div class="acc-status">✅ ID「<b>${esc(accountId())}</b>」でログイン中</div>
      <p class="hint">時刻表・タスク・設定は自動でクラウドに保存されます。別の端末でも同じIDでログインすると同じ設定を使えます。</p>
      <div class="hint small" id="sync-status">${lastSync ? '最終同期 ' + fmtHM(lastSync) : '同期待ち'}</div>
      <div class="btn-row"><button class="btn ghost" data-act="sync">今すぐ同期</button><button class="btn ghost" data-act="logout">ログアウト</button></div>
      <div id="acc-msg" class="hint small"></div>`;
    return;
  }
  box.innerHTML = `<strong>ログインして同期</strong>
    <p class="hint">IDとパスワードでログインすると、時刻表とタスクがクラウドに保存され、機種変更や別の端末でも同じ設定を使えます（ログインしなくても使えます）。</p>
    <label class="field">ID（半角英数字と _ 、3〜20文字）<input id="acc-id" autocomplete="username" autocapitalize="off" autocorrect="off" spellcheck="false" maxlength="20"></label>
    <label class="field">パスワード（6文字以上）<input id="acc-pw" type="password" autocomplete="current-password"></label>
    <div class="btn-row"><button class="btn" data-act="login">ログイン</button><button class="btn ghost" data-act="signup">新規登録</button></div>
    <div id="acc-msg" class="hint small"></div>`;
}

function authErrorText(err) {
  const m = (err && err.message) || '';
  if (/invalid login credentials/i.test(m)) return 'IDかパスワードが違います。';
  if (/invalid_username/.test(m)) return 'IDは半角英数字と _ で3〜20文字にしてください。';
  if (/weak_password/.test(m)) return 'パスワードは6〜72文字にしてください。';
  if (/already registered|already exists|user_already_exists/i.test(m)) return 'このIDはすでに使われています。別のIDにするか、ログインしてください。';
  if (/password/i.test(m) && /least|short|weak/i.test(m)) return 'パスワードが短すぎるか、簡単すぎます。';
  if (/rate limit|too many/i.test(m)) return '試行回数が多すぎます。少し待ってからもう一度どうぞ。';
  if (/fetch|network/i.test(m)) return '通信できませんでした。電波の良いところでもう一度どうぞ。';
  return 'エラー：' + m;
}

async function doAuth(kind) {
  if (!sb) return;
  const id = ($('#acc-id').value || '').trim().toLowerCase();
  const pw = $('#acc-pw').value || '';
  if (!/^[a-z0-9_]{3,20}$/.test(id)) { accMsg('IDは半角英数字と _ で3〜20文字にしてください。', 'bad'); return; }
  if (pw.length < 6) { accMsg('パスワードは6文字以上にしてください。', 'bad'); return; }
  const email = `${id}@${ID_DOMAIN}`;
  accMsg('通信中…');
  let res;
  try {
    if (kind === 'signup') {
      // このプロジェクトはメール確認が有効なため、確認済みアカウントをDB関数で作ってからログインする
      const r = await sb.rpc('girikatsu_create_account', { p_username: id, p_password: pw });
      if (r.error) { accMsg(authErrorText(r.error), 'bad'); return; }
    }
    res = await sb.auth.signInWithPassword({ email, password: pw });
  } catch (e) { accMsg(authErrorText(e), 'bad'); return; }
  if (res.error) { accMsg(authErrorText(res.error), 'bad'); return; }
  if (!res.data.session) { accMsg('ログインできませんでした。もう一度「ログイン」を押してください。', 'bad'); return; }
  session = res.data.session;
  renderAccount();
  await pullRemote(kind === 'login' ? 'preferRemote' : 'preferLocal');
  toast(kind === 'signup' ? `ID「${id}」を登録しました。設定をクラウドに保存しました` : `ID「${id}」でログインしました`);
}

async function doLogout() {
  if (!sb) return;
  await sb.auth.signOut().catch(() => {});
  session = null; lastSync = 0;
  renderAccount();
  toast('ログアウトしました（この端末の設定はそのまま残ります）');
}

function schedulePush() {
  if (!sb || !session) return;
  clearTimeout(pushTimer);
  pushTimer = setTimeout(pushRemote, 1500);
}

async function pushRemote() {
  if (!sb || !session) return;
  const { error } = await sb.from('girikatsu_data').upsert({
    user_id: session.user.id, settings: S, updated_at: new Date(S._updatedAt || Date.now()).toISOString()
  });
  if (error) { accMsg('クラウドへの保存に失敗しました：' + error.message, 'bad'); return; }
  lastSync = Date.now();
  const st = $('#sync-status');
  if (st) st.textContent = '最終同期 ' + fmtHM(lastSync);
}

/**
 * クラウドの設定と突き合わせる。
 * preferRemote: ログイン直後。クラウドに設定があればそれを使う
 * preferLocal: 新規登録直後。この端末の設定をアップロード
 * それ以外: 新しいほうを採用
 */
async function pullRemote(mode = 'newer') {
  if (!sb || !session || syncing) return;
  syncing = true;
  try {
    const { data, error } = await sb.from('girikatsu_data').select('settings, updated_at').eq('user_id', session.user.id).maybeSingle();
    if (error) { accMsg('同期に失敗しました：' + error.message, 'bad'); return; }
    if (!data || mode === 'preferLocal') { await pushRemote(); return; }
    const remoteTs = (data.settings && data.settings._updatedAt) || Date.parse(data.updated_at) || 0;
    const localTs = S._updatedAt || 0;
    if (mode === 'preferRemote' || remoteTs > localTs) {
      S = normalize(data.settings);
      S._updatedAt = remoteTs;
      save(STORE, S);
      lastSync = Date.now();
      rerenderCurrent();
    } else if (localTs > remoteTs) {
      await pushRemote();
    } else {
      lastSync = Date.now();
    }
    const st = $('#sync-status');
    if (st) st.textContent = '最終同期 ' + fmtHM(lastSync);
  } catch (e) {
    accMsg(authErrorText(e), 'bad');
  } finally {
    syncing = false;
  }
}

async function syncNow() {
  accMsg('同期中…');
  await pullRemote();
  accMsg(lastSync ? '同期しました。' : '', lastSync ? 'ok' : '');
}

function rerenderCurrent() {
  if (currentView === 'today') renderToday(true);
  if (currentView === 'timetable') renderTimetable();
  if (currentView === 'tasks') renderTasks();
  if (currentView === 'settings') renderSettings();
}

async function initAuth() {
  if (!sb) { renderAccount(); return; }
  try {
    const { data } = await sb.auth.getSession();
    session = data.session;
  } catch { session = null; }
  sb.auth.onAuthStateChange((_event, s) => {
    const changed = !!s !== !!session;
    session = s;
    if (changed) renderAccount();
  });
  renderAccount();
  if (session) pullRemote();
}

/* ---------- ループ ---------- */
function tick() {
  const now = Date.now();
  const d = new Date(now);
  $('#clock').textContent = `${d.getMonth() + 1}/${d.getDate()}（${'日月火水木金土'[d.getDay()]}） ${fmtHM(now)}:${String(d.getSeconds()).padStart(2, '0')}`;
  $('#mode-badge').textContent = isStandalone() ? 'アプリ' : 'ブラウザ';
  checkEvents(now);
  checkNightEvents(now);
  updateSleep(now);
  if (currentView === 'today') renderToday(false);
}

const params = new URLSearchParams(location.search);
if (params.get('action') === 'awake' && !(run && !run.endedAt)) startRun();
if (params.has('action')) history.replaceState(null, '', location.pathname);
showView('today');
initAuth();
tick();
setInterval(tick, 1000);
