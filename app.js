'use strict';

/* ───────────── Medication models ─────────────
   One-compartment model, first-order absorption and elimination (Bateman function).
   Values are approximations drawn from public prescribing information; edit them in
   Settings › Custom if your clinician gives you different numbers. */
const MEDS = {
  semaglutide: { name: 'Semaglutide', brands: 'Ozempic, Wegovy', F: 0.89, t12: 165, tmax: 48, interval: 7, doses: [0.25, 0.5, 1, 1.7, 2, 2.4] },
  tirzepatide: { name: 'Tirzepatide', brands: 'Mounjaro, Zepbound', F: 0.80, t12: 120, tmax: 24, interval: 7, doses: [2.5, 5, 7.5, 10, 12.5, 15] },
  retatrutide: { name: 'Retatrutide', brands: 'Investigational', F: 0.80, t12: 144, tmax: 24, interval: 7, doses: [1, 2, 4, 8, 12] },
  dulaglutide: { name: 'Dulaglutide', brands: 'Trulicity', F: 0.65, t12: 120, tmax: 48, interval: 7, doses: [0.75, 1.5, 3, 4.5] },
  liraglutide: { name: 'Liraglutide', brands: 'Victoza, Saxenda', F: 0.55, t12: 13, tmax: 11, interval: 1, doses: [0.6, 1.2, 1.8, 2.4, 3] },
  custom: { name: 'Custom', brands: 'Your own values', F: 0.8, t12: 120, tmax: 24, interval: 7, doses: [] },
};

const SITES = [
  ['abd-l', 'Abdomen, left'], ['abd-r', 'Abdomen, right'],
  ['thigh-l', 'Thigh, left'], ['thigh-r', 'Thigh, right'],
  ['arm-l', 'Arm, left'], ['arm-r', 'Arm, right'],
];
const SITE_NAME = Object.fromEntries(SITES);

const EFFECTS = ['Nausea', 'Vomiting', 'Constipation', 'Diarrhea', 'Heartburn', 'Burping', 'Bloating',
  'Fatigue', 'Headache', 'Dizziness', 'Low appetite', 'Site reaction', 'Hair shedding', 'Trouble sleeping'];
const SEV = ['', 'Mild', 'Moderate', 'Severe'];

const HOUR = 3600e3, DAY = 24 * HOUR;

function medModel(key) {
  const m = key === 'custom' ? { ...MEDS.custom, ...(state.settings.custom || {}) } : MEDS[key] || MEDS.tirzepatide;
  const ke = Math.LN2 / m.t12;
  return { ...m, ke, ka: kaFromTmax(ke, m.tmax) };
}

// tmax = ln(ka/ke)/(ka-ke) is decreasing in ka; solve by bisection.
function kaFromTmax(ke, tmax) {
  if (tmax >= 1 / ke) return ke * 1.01;
  let lo = ke * (1 + 1e-6), hi = ke * 1e4;
  for (let i = 0; i < 100; i++) {
    const mid = (lo + hi) / 2;
    const t = Math.log(mid / ke) / (mid - ke);
    if (t > tmax) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}

// Estimated drug amount (mg) in the body h hours after one dose.
function amount(dose, m, h) {
  if (h < 0) return 0;
  const { F, ke, ka } = m;
  if (Math.abs(ka - ke) < 1e-9) return dose * F * ke * h * Math.exp(-ke * h);
  return dose * F * ka / (ka - ke) * (Math.exp(-ke * h) - Math.exp(-ka * h));
}

function levelAt(t, shots, m) {
  let v = 0;
  for (const s of shots) if (s.t <= t) v += amount(s.dose, m, (t - s.t) / HOUR);
  return v;
}

/* ───────────── State ───────────── */
const KEY = 'cadence.v1';
const DEFAULTS = {
  settings: {
    onboarded: false, med: 'tirzepatide', dose: 2.5, interval: 7, units: 'us',
    heightCm: null, goalKg: null, proteinG: 100, waterMl: 2000, calories: 1600,
    reminderHour: 9, custom: { name: 'Custom', F: 0.8, t12: 120, tmax: 24 }, lastNotified: '',
    // Native (iOS app) only
    remindersOn: true, reminderTime: '', healthSync: false, lastHealthSync: 0,
  },
  shots: [], weights: [], days: {},
};
let state = load();
function load() {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY));
    if (raw) return { ...DEFAULTS, ...raw, settings: { ...DEFAULTS.settings, ...raw.settings } };
  } catch (e) { /* corrupt store falls back to defaults */ }
  return structuredClone(DEFAULTS);
}
function save() { localStorage.setItem(KEY, JSON.stringify(state)); }
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);

/* ───────────── Native bridge (iOS app via Capacitor) ─────────────
   In the browser none of this runs; window.capacitorExports only exists in the app bundle. */
const NATIVE = !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());
const nativePlugin = (name) => (NATIVE && window.capacitorExports ? window.capacitorExports.registerPlugin(name) : null);
const Notify = nativePlugin('LocalNotifications');
const Health = nativePlugin('Health');
const Files = nativePlugin('Filesystem');
const Sharer = nativePlugin('Share');

function reminderClock() {
  const s = state.settings;
  if (/^\d{1,2}:\d{2}$/.test(s.reminderTime || '')) return s.reminderTime.split(':').map(Number);
  const last = lastShot();
  if (last) { const d = new Date(last.t); return [d.getHours(), d.getMinutes()]; } // default: the time you usually inject
  return [s.reminderHour ?? 9, 0];
}

// Rebuilds every pending reminder from the current log, so logging a shot moves the schedule with it.
async function scheduleReminders() {
  if (!Notify) return;
  try {
    const pending = await Notify.getPending();
    if (pending.notifications.length) await Notify.cancel({ notifications: pending.notifications.map((n) => ({ id: n.id })) });
    const s = state.settings, due = nextDue();
    if (!s.remindersOn || !due) return;
    let perm = await Notify.checkPermissions();
    if (perm.display !== 'granted') perm = await Notify.requestPermissions();
    if (perm.display !== 'granted') return;
    const [hh, mm] = reminderClock();
    const base = new Date(due); base.setHours(hh, mm, 0, 0);
    const name = s.med === 'custom' ? s.custom.name : MEDS[s.med].name;
    const list = [];
    for (let i = 0; i < 8; i++) {
      const at = new Date(base); at.setDate(base.getDate() + i * s.interval);
      if (at.getTime() > Date.now() + 60e3) list.push({ id: 100 + i, title: 'Shot day', body: `Time for your ${name} shot, ${fmtDose(s.dose)}.`, schedule: { at } });
    }
    const follow = new Date(base); follow.setDate(base.getDate() + 1);
    if (follow.getTime() > Date.now() + 60e3) list.push({ id: 99, title: 'Shot still due', body: `You haven’t logged your ${name} shot yet.`, schedule: { at: follow } });
    if (list.length) await Notify.schedule({ notifications: list });
  } catch (e) { console.warn('reminders', e); }
}

async function syncHealth(interactive) {
  if (!Health) return;
  try {
    if (interactive) {
      const av = await Health.isAvailable();
      if (!av.available) { toast('Apple Health isn’t available'); return; }
      await Health.requestAuthorization({ read: ['weight'], write: ['weight'] });
    }
    const s = state.settings;
    const since = s.lastHealthSync ? s.lastHealthSync - 2 * DAY : Date.now() - 730 * DAY;
    const { samples } = await Health.readSamples({ dataType: 'weight', startDate: new Date(since).toISOString(), endDate: new Date().toISOString(), limit: 2000, ascending: true });
    let added = 0;
    for (const x of samples) {
      const t = new Date(x.startDate).getTime();
      const kg = x.unit === 'pound' ? x.value / 2.20462 : x.value;
      const dup = state.weights.some((w) => (x.platformId && w.hkId === x.platformId) || (Math.abs(w.t - t) < 30 * 60e3 && Math.abs(w.kg - kg) < 0.05));
      if (dup || !(kg > 0)) continue;
      state.weights.push({ id: uid(), t, kg, hkId: x.platformId || null, src: 'health' });
      added++;
    }
    s.lastHealthSync = Date.now(); save();
    if (added) render();
    if (interactive) toast(added ? `Imported ${plural(added, 'weigh-in')}` : 'No new weigh-ins in Health');
  } catch (e) {
    console.warn('health', e);
    if (interactive) toast('Couldn’t read Apple Health');
  }
}

async function saveWeightToHealth(w) {
  if (!Health || !state.settings.healthSync || w.src === 'health') return;
  try { await Health.saveSample({ dataType: 'weight', value: +w.kg.toFixed(2), startDate: new Date(w.t).toISOString() }); } catch (e) { console.warn('health save', e); }
}

/* ───────────── Formatting ───────────── */
const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const dayKey = (d) => { d = new Date(d); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const fromKey = (k) => { const [y, m, d] = k.split('-').map(Number); return new Date(y, m - 1, d); };
const startOfDay = (t) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
const fmtDate = (t, o = { month: 'short', day: 'numeric' }) => new Date(t).toLocaleDateString(undefined, o);
const fmtTime = (t) => new Date(t).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
const fmtMg = (v) => (v >= 10 ? v.toFixed(1) : v >= 1 ? v.toFixed(2) : v.toFixed(2));
const fmtDose = (d) => `${+d} mg`;
const isUS = () => state.settings.units === 'us';
const wUnit = () => (isUS() ? 'lb' : 'kg');
const toW = (kg) => (isUS() ? kg * 2.20462 : kg);
const fromW = (v) => (isUS() ? v / 2.20462 : v);
const fmtW = (kg, d = 1) => (kg == null ? '—' : toW(kg).toFixed(d));
const waterUnit = () => (isUS() ? 'oz' : 'ml');
const toWater = (ml) => (isUS() ? Math.round(ml / 29.5735) : Math.round(ml));
const waterStep = () => (isUS() ? 8 * 29.5735 : 250);
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const daysBetween = (a, b) => Math.round((startOfDay(b) - startOfDay(a)) / DAY);
const toLocalInput = (t) => { const d = new Date(t); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 16); };

function toast(msg) {
  const el = $('#toast');
  el.textContent = msg; el.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => (el.hidden = true), 1800);
}

/* ───────────── Derived data ───────────── */
const sortedShots = () => [...state.shots].sort((a, b) => b.t - a.t);
const sortedWeights = () => [...state.weights].sort((a, b) => a.t - b.t);
const lastShot = () => sortedShots()[0];

function nextDue() {
  const last = lastShot();
  if (!last) return null;
  return last.t + state.settings.interval * DAY;
}

function siteUsage() {
  const last = {};
  for (const s of sortedShots()) if (s.site && !(s.site in last)) last[s.site] = s.t;
  let next = SITES[0][0], oldest = Infinity;
  for (const [id] of SITES) {
    const t = last[id] ?? -Infinity;
    if (t < oldest) { oldest = t; next = id; }
  }
  return { last, next };
}

/* ───────────── Router ───────────── */
let tab = 'today';
let ui = { levelRange: 42, weightRange: 90, dailyDate: dayKey(Date.now()) };

document.querySelector('.tabbar').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-tab]');
  if (!b) return;
  tab = b.dataset.tab;
  document.querySelectorAll('.tabbar button').forEach((x) => x.classList.toggle('on', x === b));
  render(true);
  window.scrollTo({ top: 0 });
});

function render(animate) {
  const v = $('#view');
  v.innerHTML = { today: viewToday, shots: viewShots, progress: viewProgress, daily: viewDaily }[tab]();
  if (animate) { v.classList.remove('fade-in'); void v.offsetWidth; v.classList.add('fade-in'); }
  afterRender();
}

function header(title, sub, actions = '') {
  return `<header class="head"><div><div class="sub">${sub}</div><h1>${title}</h1></div><div class="head-actions">${actions}</div></header>`;
}
const gearBtn = `<button class="icon-btn" data-act="settings" aria-label="Settings"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg></button>`;
const plusBtn = (act, label) => `<button class="icon-btn" data-act="${act}" aria-label="${label}"><svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg></button>`;
const chev = `<svg class="chev" viewBox="0 0 8 14"><path d="M1 1l6 6-6 6"/></svg>`;

/* ───────────── Today ───────────── */
function viewToday() {
  const s = state.settings, m = medModel(s.med);
  const now = Date.now(), last = lastShot(), due = nextDue();
  const today = state.days[dayKey(now)] || {};

  // Dial
  let big, cap, cls = '', frac = 0;
  if (!last) { big = '—'; cap = 'Log your first shot'; }
  else {
    const dLeft = daysBetween(now, due);
    frac = Math.min(1, (now - last.t) / (s.interval * DAY));
    if (dLeft > 1) { big = `${dLeft}<small>days</small>`; cap = `until next shot · ${fmtDate(due, { weekday: 'short' })}`; }
    else if (dLeft === 1) { big = `1<small>day</small>`; cap = `Next shot tomorrow`; }
    else if (dLeft === 0) { big = 'Today'; cap = `Shot due · ${fmtDose(s.dose)}`; cls = 'due'; }
    else { big = `${-dLeft}<small>${-dLeft === 1 ? 'day' : 'days'}</small>`; cap = 'overdue'; cls = 'over'; }
  }
  const weights = sortedWeights();
  const wNow = weights.at(-1), wStart = weights[0];
  const lost = wNow && wStart ? wStart.kg - wNow.kg : null;
  const lvl = levelAt(now, state.shots.filter((x) => x.med === s.med), m);

  return `
  ${header('Today', fmtDate(now, { weekday: 'long', month: 'long', day: 'numeric' }), gearBtn)}
  <div class="card">
    <div class="dial-wrap">${dialSVG(frac, s.interval)}
      <div class="dial-center ${cls}"><div class="big num">${big}</div><div class="cap">${cap}</div></div>
    </div>
    <button class="btn" data-act="log-shot">${last && daysBetween(now, due) <= 0 ? 'Log today’s shot' : 'Log a shot'}</button>
  </div>

  <div class="stats">
    <div class="stat"><div class="k">Last shot</div><div class="v num">${last ? fmtDate(last.t) : '—'}</div><div class="s">${last ? fmtDose(last.dose) + (last.site ? ' · ' + SITE_NAME[last.site].split(',')[0] : '') : 'None yet'}</div></div>
    <div class="stat"><div class="k">Level now</div><div class="v num">${last ? fmtMg(lvl) : '—'}</div><div class="s">mg, estimated</div></div>
    <div class="stat"><div class="k">${lost != null && lost < 0 ? 'Gained' : 'Lost'}</div><div class="v num">${lost != null ? fmtW(Math.abs(lost)) : '—'}</div><div class="s">${lost != null ? wUnit() + ' since start' : 'Add a weigh-in'}</div></div>
  </div>

  <div class="card">
    <div class="card-title"><h2>Estimated level</h2>
      <div class="seg" data-seg="levelRange">${[[14, '2W'], [42, '6W'], [90, '3M']].map(([v, l]) => `<button data-v="${v}" class="${ui.levelRange == v ? 'on' : ''}">${l}</button>`).join('')}</div>
    </div>
    <div class="chart" id="level-chart"></div>
    <div class="hint">${esc(m.name)} in your body, from your logged shots. Dashed line projects forward with no new dose.</div>
  </div>

  <div class="card">
    <div class="card-title"><h2>Today’s check-in</h2><button class="link" data-act="go-daily">Open</button></div>
    <div class="goals">
      ${goalRow('Protein', today.protein || 0, s.proteinG, 'g')}
      ${goalRow('Water', toWater(today.water || 0), toWater(s.waterMl), waterUnit())}
      ${goalRow('Calories', today.calories || 0, s.calories, 'kcal')}
    </div>
    ${effectsSummary(today.effects)}
  </div>
  <p class="disclaimer">Cadence is a personal log. Level curves are rough estimates from published pharmacokinetics, not measurements, and not medical advice.</p>`;
}

function goalRow(label, v, goal, unit) {
  const pct = goal ? Math.min(100, (v / goal) * 100) : 0;
  return `<div class="goal-row"><div class="top"><span>${label}</span><span class="num">${v} / ${goal} ${unit}</span></div><div class="bar"><i style="width:${pct}%"></i></div></div>`;
}
function effectsSummary(eff = {}) {
  const on = Object.entries(eff).filter(([, v]) => v > 0);
  if (!on.length) return `<div class="hint">No side effects logged today.</div>`;
  return `<div class="chips" style="margin-top:14px">${on.map(([k, v]) => `<span class="chip s${v}">${esc(k)} · ${SEV[v]}</span>`).join('')}</div>`;
}

function dialSVG(frac, interval) {
  const W = 320, H = 208, cx = 160, cy = 160, r = 140;
  const a0 = Math.PI * 1.08, a1 = Math.PI * -0.08; // slightly past horizontal on each side
  const pt = (a, rr = r) => [cx + rr * Math.cos(a), cy - rr * Math.sin(a)];
  const [x0, y0] = pt(a0), [x1, y1] = pt(a1);
  const len = r * (a0 - a1);
  const ticks = [];
  const n = Math.min(interval, 14);
  for (let i = 0; i <= n; i++) {
    const a = a0 - (a0 - a1) * (i / n);
    const [tx, ty] = pt(a, r - 22);
    ticks.push(`<circle class="tick ${i / n <= frac + 1e-6 ? 'past' : ''}" cx="${tx.toFixed(1)}" cy="${ty.toFixed(1)}" r="${i === 0 || i === n ? 3.5 : 2.5}"/>`);
  }
  return `<svg class="dial" viewBox="0 0 ${W} ${H}" aria-hidden="true">
    <path class="track" d="M${x0} ${y0} A${r} ${r} 0 1 1 ${x1} ${y1}" fill="none" stroke-width="14" stroke-linecap="round"/>
    <path class="fill" d="M${x0} ${y0} A${r} ${r} 0 1 1 ${x1} ${y1}" fill="none" stroke-width="14" stroke-linecap="round"
      stroke-dasharray="${len}" stroke-dashoffset="${len * (1 - frac)}"/>
    ${ticks.join('')}
  </svg>`;
}

/* ───────────── Shots ───────────── */
function viewShots() {
  const shots = sortedShots();
  const { last, next } = siteUsage();
  const now = Date.now();
  const sites = SITES.map(([id, name]) => {
    const t = last[id];
    const d = t == null ? 'Not used yet' : daysBetween(t, now) === 0 ? 'Used today' : `${plural(daysBetween(t, now), 'day')} ago`;
    return `<div class="site ${id === next ? 'next' : ''}"><div class="n">${name}</div><div class="d">${id === next ? 'Suggested next' : d}</div></div>`;
  }).join('');

  let list = '';
  if (!shots.length) list = `<div class="list"><div class="empty">No shots logged yet.</div></div>`;
  else {
    const groups = {};
    for (const s of shots) (groups[fmtDate(s.t, { month: 'long', year: 'numeric' })] ||= []).push(s);
    list = Object.entries(groups).map(([g, arr]) => `<div class="section-label">${g}</div><div class="list">${arr.map((s) => `
      <button class="row" data-act="edit-shot" data-id="${s.id}">
        <div class="badge num">${+s.dose}</div>
        <div class="main"><div class="t1">${esc(MEDS[s.med]?.name || 'Medication')} · ${fmtDose(s.dose)}</div>
          <div class="t2">${fmtDate(s.t, { weekday: 'short', month: 'short', day: 'numeric' })}, ${fmtTime(s.t)}${s.site ? ' · ' + SITE_NAME[s.site] : ''}${s.pain != null ? ' · pain ' + s.pain : ''}</div></div>
        ${chev}
      </button>`).join('')}</div>`).join('');
  }
  return `
  ${header('Shots', `${plural(shots.length, 'shot')} logged`, plusBtn('log-shot', 'Log a shot') + gearBtn)}
  <div class="card"><div class="card-title"><h2>Site rotation</h2></div><div class="sites">${sites}</div></div>
  ${list}`;
}

/* ───────────── Progress ───────────── */
function viewProgress() {
  const s = state.settings;
  const ws = sortedWeights();
  const cur = ws.at(-1), start = ws[0];
  let heroBlock;
  if (!cur) heroBlock = `<div class="empty">Add your first weigh-in to start the trend.</div><button class="btn" data-act="log-weight">Add weight</button>`;
  else {
    const change = cur.kg - start.kg;
    const goalPct = s.goalKg && start.kg !== s.goalKg ? Math.max(0, Math.min(100, ((start.kg - cur.kg) / (start.kg - s.goalKg)) * 100)) : null;
    heroBlock = `
      <div class="hero num">${fmtW(cur.kg)}<small>${wUnit()}</small></div>
      <div class="meta">${fmtDate(cur.t, { month: 'long', day: 'numeric' })} · <span class="${change <= 0 ? 'delta-down' : 'delta-up'}">${change <= 0 ? '↓' : '↑'} ${fmtW(Math.abs(change))} ${wUnit()}</span> since ${fmtDate(start.t)}${goalPct != null ? ` · ${Math.round(goalPct)}% to goal` : ''}</div>`;
  }
  const bmi = cur && s.heightCm ? cur.kg / (s.heightCm / 100) ** 2 : null;
  const goalBmi = s.goalKg && s.heightCm ? s.goalKg / (s.heightCm / 100) ** 2 : null;
  const pct = cur && start && start.kg ? ((start.kg - cur.kg) / start.kg) * 100 : null;
  const rev = [...ws].reverse();
  const rows = rev.slice(0, ui.allWeights ? rev.length : 8).map((w, i) => {
    const prev = rev[i + 1];
    const d = prev ? w.kg - prev.kg : null;
    const flat = d != null && Math.abs(toW(d)) < 0.05;
    const cls = d == null || flat ? '' : d < 0 ? 'delta-down' : 'delta-up';
    const txt = d == null ? 'Start' : flat ? 'No change' : (d < 0 ? '↓ ' : '↑ ') + fmtW(Math.abs(d));
    return `<button class="row" data-act="edit-weight" data-id="${w.id}"><div class="main"><div class="t1 num">${fmtW(w.kg)} ${wUnit()}</div><div class="t2">${fmtDate(w.t, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })}</div></div>
      <div class="end num ${cls}">${txt}</div>${chev}</button>`;
  }).join('') + (rev.length > 8 ? `<button class="row" data-act="all-weights" style="justify-content:center"><span class="link">${ui.allWeights ? 'Show less' : `Show all ${rev.length}`}</span></button>` : '');

  return `
  ${header('Progress', ws.length ? plural(ws.length, 'weigh-in') : 'Weight & results', plusBtn('log-weight', 'Add weight') + gearBtn)}
  <div class="card">
    ${heroBlock}
    ${ws.length ? `<div style="display:flex;justify-content:flex-end;margin:16px 0 4px"><div class="seg" data-seg="weightRange">${[[30, '1M'], [90, '3M'], [180, '6M'], [365, '1Y'], [0, 'All']].map(([v, l]) => `<button data-v="${v}" class="${ui.weightRange == v ? 'on' : ''}">${l}</button>`).join('')}</div></div><div class="chart" id="weight-chart"></div>` : ''}
  </div>
  ${cur ? `<div class="stats">
    <div class="stat"><div class="k">Total</div><div class="v num">${pct != null ? pct.toFixed(1) + '%' : '—'}</div><div class="s">body weight</div></div>
    <div class="stat"><div class="k">BMI</div><div class="v num">${bmi ? bmi.toFixed(1) : '—'}</div><div class="s">${bmi ? (goalBmi ? 'goal ' + goalBmi.toFixed(1) : 'set a goal') : 'add height'}</div></div>
    <div class="stat"><div class="k">To goal</div><div class="v num">${s.goalKg ? fmtW(Math.max(0, cur.kg - s.goalKg)) : '—'}</div><div class="s">${s.goalKg ? wUnit() + ' left' : 'Set in settings'}</div></div>
  </div>` : ''}
  ${rows ? `<div class="section-label">History</div><div class="list">${rows}</div>` : ''}`;
}

/* ───────────── Daily ───────────── */
function viewDaily() {
  const s = state.settings;
  const sel = ui.dailyDate;
  const selD = fromKey(sel);
  const todayK = dayKey(Date.now());
  // week strip starting Sunday of the selected week
  const ws = new Date(selD); ws.setDate(ws.getDate() - ws.getDay());
  const days = [...Array(7)].map((_, i) => { const d = new Date(ws); d.setDate(ws.getDate() + i); return d; });
  const strip = days.map((d) => {
    const k = dayKey(d), rec = state.days[k];
    const has = rec && (rec.protein || rec.water || rec.calories || Object.values(rec.effects || {}).some((v) => v));
    const future = k > todayK;
    return `<button data-act="pick-day" data-k="${k}" ${future ? 'disabled style="opacity:.35"' : ''} class="${k === sel ? 'on' : ''} ${k === todayK ? 'today' : ''} ${has ? 'has' : ''}">
      <span class="dw">${d.toLocaleDateString(undefined, { weekday: 'narrow' })}</span><span class="dn num">${d.getDate()}</span></button>`;
  }).join('');
  const rec = state.days[sel] || {};
  const eff = rec.effects || {};
  const shotToday = state.shots.find((x) => dayKey(x.t) === sel);

  return `
  ${header(sel === todayK ? 'Daily' : fmtDate(selD, { weekday: 'long' }), fmtDate(selD, { month: 'long', day: 'numeric', year: 'numeric' }), gearBtn)}
  <div class="strip-nav"><button class="link" data-act="week" data-d="-7">‹ Prev</button><b>${fmtDate(days[0])} – ${fmtDate(days[6])}</b><button class="link" data-act="week" data-d="7" ${dayKey(days[6]) >= todayK ? 'disabled style="opacity:.3"' : ''}>Next ›</button></div>
  <div class="strip">${strip}</div>
  ${shotToday ? `<div class="card" style="display:flex;gap:12px;align-items:center"><div class="badge num">${+shotToday.dose}</div><div><div style="font-weight:600">Shot day</div><div class="meta" style="margin:0">${fmtDose(shotToday.dose)} at ${fmtTime(shotToday.t)}</div></div></div>` : ''}
  <div class="card">
    <div class="card-title"><h2>Food & water</h2></div>
    ${stepper('protein', 'Protein', `Goal ${s.proteinG} g`, rec.protein || 0, 'g')}
    ${stepper('water', 'Water', `Goal ${toWater(s.waterMl)} ${waterUnit()}`, toWater(rec.water || 0), waterUnit())}
    ${stepper('calories', 'Calories', `Goal ${s.calories} kcal`, rec.calories || 0, 'kcal')}
  </div>
  <div class="card">
    <div class="card-title"><h2>Side effects</h2>${Object.values(eff).some((v) => v) ? `<button class="link" data-act="clear-effects">Clear</button>` : ''}</div>
    <div class="chips">${EFFECTS.map((e) => { const v = eff[e] || 0; return `<button class="chip ${v ? 's' + v : ''}" data-act="effect" data-e="${esc(e)}">${esc(e)}${v ? `<span class="pips">${[1, 2, 3].map((i) => `<i class="${i <= v ? 'f' : ''}"></i>`).join('')}</span>` : ''}</button>`; }).join('')}</div>
    <div class="hint">Tap to cycle: mild, moderate, severe, off.</div>
  </div>
  <div class="card">
    <div class="card-title"><h2>Note</h2></div>
    <textarea id="day-note" placeholder="Anything worth remembering about today" style="width:100%;border:0;background:transparent;resize:none;outline:none;min-height:64px">${esc(rec.note || '')}</textarea>
  </div>`;
}
function stepper(field, label, sub, val, unit) {
  return `<div class="stepper"><div class="lbl"><div class="t1">${label}</div><div class="t2">${sub}</div></div>
    <button class="round" data-act="step" data-f="${field}" data-d="-1" aria-label="Less ${label}">−</button>
    <button class="val num" data-act="set-val" data-f="${field}">${val}<div style="font-size:12px;font-weight:500;color:var(--text-2)">${unit}</div></button>
    <button class="round" data-act="step" data-f="${field}" data-d="1" aria-label="More ${label}">+</button></div>`;
}
const STEP = { protein: 10, calories: 100 };
function dayRec(k) { return (state.days[k] ||= { effects: {} }); }

/* ───────────── Charts ───────────── */
function afterRender() {
  if (tab === 'today') drawLevelChart();
  if (tab === 'progress') drawWeightChart();
  const note = $('#day-note');
  if (note) note.addEventListener('input', () => { dayRec(ui.dailyDate).note = note.value; save(); });
}

function niceTicks(min, max, n = 4) {
  if (max - min < 1e-9) { max = min + 1; }
  const raw = (max - min) / n, mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((x) => x * mag).find((x) => x >= raw);
  const lo = Math.floor(min / step) * step, hi = Math.ceil(max / step) * step;
  const out = []; for (let v = lo; v <= hi + step / 2; v += step) out.push(+v.toFixed(6));
  return out;
}

function lineChart(el, o) {
  const W = el.clientWidth || 320, H = o.height || 190;
  const P = { l: 6, r: 40, t: 14, b: 24 };
  const pts = o.points;
  const x0 = o.xMin, x1 = o.xMax;
  let yMin = Math.min(...pts.map((p) => p.v), ...(o.extraY || [])), yMax = Math.max(...pts.map((p) => p.v), ...(o.extraY || []));
  if (o.zero) yMin = 0;
  const pad = (yMax - yMin) * 0.12 || 1;
  const ticks = niceTicks(o.zero ? 0 : yMin - pad, yMax + pad);
  const ty0 = ticks[0], ty1 = ticks.at(-1);
  const X = (t) => P.l + ((t - x0) / (x1 - x0)) * (W - P.l - P.r);
  const Y = (v) => P.t + (1 - (v - ty0) / (ty1 - ty0)) * (H - P.t - P.b);
  const path = (arr) => arr.map((p, i) => `${i ? 'L' : 'M'}${X(p.t).toFixed(1)} ${Y(p.v).toFixed(1)}`).join('');
  const split = o.splitAt ?? Infinity;
  const past = pts.filter((p) => p.t <= split), fut = pts.filter((p) => p.t >= split);

  const grid = ticks.map((v) => `<line class="grid" x1="${P.l}" x2="${W - P.r}" y1="${Y(v)}" y2="${Y(v)}"/><text class="axis num" x="${W - P.r + 6}" y="${Y(v) + 4}">${o.yFmt(v)}</text>`).join('');
  const xt = [];
  for (let i = 0; i < 4; i++) {
    const t = x0 + ((x1 - x0) * (i + 0.5)) / 4;
    xt.push(`<text class="axis" x="${X(t)}" y="${H - 6}" text-anchor="middle">${fmtDate(t)}</text>`);
  }
  const area = o.area && past.length > 1
    ? `<path d="${path(past)}L${X(past.at(-1).t)} ${Y(ty0)}L${X(past[0].t)} ${Y(ty0)}Z" fill="url(#g-${el.id})"/>` : '';
  const goal = o.goal != null ? `<line class="goal" x1="${P.l}" x2="${W - P.r}" y1="${Y(o.goal)}" y2="${Y(o.goal)}"/><text class="goal-label" x="${P.l + 2}" y="${Y(o.goal) - 6}">Goal ${o.yFmt(o.goal)}</text>` : '';
  const now = o.nowLine ? `<line class="now" x1="${X(o.nowLine)}" x2="${X(o.nowLine)}" y1="${P.t}" y2="${H - P.b}"/><text class="now-label" x="${X(o.nowLine)}" y="${P.t - 3}" text-anchor="middle">Now</text>` : '';
  const dots = o.markers ? pts.map((p) => `<circle class="dot" cx="${X(p.t)}" cy="${Y(p.v)}" r="4.5"/>`).join('') : '';
  const events = (o.events || []).filter((e) => e.t >= x0 && e.t <= x1).map((e) => `<circle class="shot" cx="${X(e.t)}" cy="${Y(ty0)}" r="4.5"/>`).join('');

  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" height="${H}" role="img" aria-label="${esc(o.label)}">
    <defs><linearGradient id="g-${el.id}" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="var(--accent)" stop-opacity=".22"/><stop offset="1" stop-color="var(--accent)" stop-opacity="0"/></linearGradient></defs>
    ${grid}${xt.join('')}${area}${goal}${now}
    ${past.length > 1 ? `<path class="line" d="${path(past)}"/>` : ''}
    ${fut.length > 1 ? `<path class="line future" d="${path(fut)}"/>` : ''}
    ${dots}${events}
    <g class="hover" visibility="hidden"><line class="cross" y1="${P.t}" y2="${H - P.b}"/><circle class="dot" r="5"/></g>
    <rect class="hit" x="${P.l}" y="0" width="${W - P.l - P.r}" height="${H}"/>
  </svg>`;

  const svg = el.querySelector('svg'), g = svg.querySelector('.hover'), tip = $('#tip');
  const move = (ev) => {
    const r = svg.getBoundingClientRect();
    const sx = ((ev.clientX - r.left) / r.width) * W;
    const t = x0 + ((sx - P.l) / (W - P.l - P.r)) * (x1 - x0);
    let best = pts[0];
    for (const p of pts) if (Math.abs(p.t - t) < Math.abs(best.t - t)) best = p;
    const px = X(best.t), py = Y(best.v);
    g.setAttribute('visibility', 'visible');
    g.querySelector('line').setAttribute('x1', px); g.querySelector('line').setAttribute('x2', px);
    g.querySelector('circle').setAttribute('cx', px); g.querySelector('circle').setAttribute('cy', py);
    tip.innerHTML = o.tip(best);
    tip.hidden = false;
    const scale = r.width / W;
    let left = r.left + px * scale + 12;
    if (left + tip.offsetWidth > innerWidth - 8) left = r.left + px * scale - tip.offsetWidth - 12;
    tip.style.left = left + 'px';
    tip.style.top = Math.max(8, r.top + py * scale - tip.offsetHeight - 10) + 'px';
  };
  const leave = () => { g.setAttribute('visibility', 'hidden'); tip.hidden = true; };
  svg.addEventListener('pointermove', move);
  svg.addEventListener('pointerdown', move);
  svg.addEventListener('pointerleave', leave);
  svg.addEventListener('pointercancel', leave);
}

function drawLevelChart() {
  const el = $('#level-chart'); if (!el) return;
  const s = state.settings, m = medModel(s.med);
  const shots = state.shots.filter((x) => x.med === s.med).sort((a, b) => a.t - b.t);
  if (!shots.length) { el.innerHTML = `<div class="empty">Your level curve appears after your first ${esc(m.name.toLowerCase())} shot.</div>`; return; }
  const now = Date.now(), range = ui.levelRange * DAY;
  const xMin = now - range * 0.72, xMax = now + range * 0.28;
  const step = Math.max(HOUR, Math.round(range / 260 / HOUR) * HOUR);
  const pts = [];
  for (let t = xMin; t <= xMax + 1; t += step) pts.push({ t, v: levelAt(t, shots, m) });
  pts.push({ t: now, v: levelAt(now, shots, m) });
  pts.sort((a, b) => a.t - b.t);
  lineChart(el, {
    label: 'Estimated medication level over time', points: pts, xMin, xMax, zero: true, area: true, splitAt: now, nowLine: now,
    events: shots, yFmt: (v) => +v.toFixed(2) + '', height: 190,
    tip: (p) => `<b class="num">${fmtMg(p.v)} mg</b><span>${fmtDate(p.t, { weekday: 'short', month: 'short', day: 'numeric' })}, ${fmtTime(p.t)}${p.t > now ? ' · projected' : ''}</span>`,
  });
}

function drawWeightChart() {
  const el = $('#weight-chart'); if (!el) return;
  const s = state.settings;
  const all = sortedWeights();
  const now = Date.now();
  const xMin = ui.weightRange ? now - ui.weightRange * DAY : Math.min(all[0].t, now - 7 * DAY);
  let pts = all.filter((w) => w.t >= xMin).map((w) => ({ t: w.t, v: toW(w.kg) }));
  if (!pts.length) { el.innerHTML = `<div class="empty">No weigh-ins in this range.</div>`; return; }
  const span = now - xMin;
  lineChart(el, {
    label: 'Weight over time', points: pts, xMin: xMin - span * 0.02, xMax: now + span * 0.03, markers: pts.length <= 16,
    goal: s.goalKg ? toW(s.goalKg) : null, extraY: s.goalKg ? [toW(s.goalKg)] : [],
    yFmt: (v) => (Number.isInteger(v) ? v : v.toFixed(1)) + '', height: 200,
    tip: (p) => `<b class="num">${p.v.toFixed(1)} ${wUnit()}</b><span>${fmtDate(p.t, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })}</span>`,
  });
}

/* ───────────── Sheets ───────────── */
let sheetSave = null;
function openSheet(html, onSave) {
  const fresh = document.createElement('div'); // new node each time so per-sheet listeners never stack
  fresh.id = 'sheet-body'; fresh.innerHTML = html;
  $('#sheet-body').replaceWith(fresh);
  sheetSave = onSave;
  const root = $('#sheet-root');
  root.hidden = false;
  requestAnimationFrame(() => requestAnimationFrame(() => root.classList.add('open')));
}
function closeSheet() {
  const root = $('#sheet-root');
  root.classList.remove('open');
  setTimeout(() => { root.hidden = true; $('#sheet-body').innerHTML = ''; }, 300);
}
const sheetHead = (title, saveLabel = 'Save') => `<div class="sheet-head"><button data-close>Cancel</button><h3>${title}</h3><button data-save>${saveLabel}</button></div>`;
$('#sheet-root').addEventListener('click', (e) => {
  if (e.target.closest('[data-close]')) return closeSheet();
  if (e.target.closest('[data-save]')) { if (sheetSave && sheetSave() !== false) { closeSheet(); render(); } }
});
addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#sheet-root').hidden) closeSheet(); });

function shotSheet(existing) {
  const s = state.settings;
  const shot = existing || { t: Date.now(), med: s.med, dose: s.dose, site: siteUsage().next, pain: null, notes: '' };
  const medOpts = Object.entries(MEDS).map(([k, m]) => `<option value="${k}" ${k === shot.med ? 'selected' : ''}>${m.name}</option>`).join('');
  const doseChips = (med) => (MEDS[med]?.doses || []).map((d) => `<button type="button" class="chip ${+d === +shot.dose ? 'on' : ''}" data-dose="${d}">${d} mg</button>`).join('');
  openSheet(`
    ${sheetHead(existing ? 'Edit shot' : 'Log shot')}
    <div class="form">
      <div class="field"><label for="f-med">Medication</label><select id="f-med">${medOpts}</select></div>
      <div class="field"><label for="f-dose">Dose (mg)</label><input id="f-dose" class="num" type="number" inputmode="decimal" step="0.05" min="0" value="${shot.dose}"></div>
      <div class="field"><label for="f-time">Date & time</label><input id="f-time" type="datetime-local" value="${toLocalInput(shot.t)}"></div>
    </div>
    <div class="dose-chips" id="dose-chips">${doseChips(shot.med)}</div>
    <div class="section-label" style="margin-top:4px">Injection site</div>
    <div class="sites" id="site-pick" style="margin-bottom:14px">${SITES.map(([id, n]) => `<button type="button" class="site ${id === shot.site ? 'on' : ''}" data-site="${id}"><div class="n">${n}</div><div class="d">${id === siteUsage().next ? 'Suggested' : '&nbsp;'}</div></button>`).join('')}</div>
    <div class="form"><div class="field" style="padding-bottom:6px"><label>Pain</label><span class="hint" style="margin:0">0 none · 10 worst</span></div>
      <div class="pain" id="pain">${[...Array(11)].map((_, i) => `<button type="button" class="${shot.pain === i ? 'on' : ''}" data-p="${i}">${i}</button>`).join('')}</div></div>
    <div class="form"><div class="field"><textarea id="f-notes" placeholder="Notes">${esc(shot.notes)}</textarea></div></div>
    ${existing ? `<button class="btn danger" data-act="delete-shot" data-id="${existing.id}">Delete shot</button>` : ''}
  `, () => {
    const dose = parseFloat($('#f-dose').value);
    const t = new Date($('#f-time').value).getTime();
    if (!(dose > 0) || !t) { toast('Enter a dose and time'); return false; }
    const rec = { ...shot, id: shot.id || uid(), med: $('#f-med').value, dose, t, notes: $('#f-notes').value.trim() };
    if (existing) Object.assign(existing, rec); else state.shots.push(rec);
    if (!existing) { s.med = rec.med; s.dose = dose; }
    save(); toast(existing ? 'Shot updated' : 'Shot logged');
    scheduleReminders();
  });
  const body = $('#sheet-body');
  body.addEventListener('click', (e) => {
    const d = e.target.closest('[data-dose]');
    if (d) { shot.dose = +d.dataset.dose; $('#f-dose').value = shot.dose; body.querySelectorAll('[data-dose]').forEach((x) => x.classList.toggle('on', x === d)); }
    const st = e.target.closest('[data-site]');
    if (st) { shot.site = shot.site === st.dataset.site ? null : st.dataset.site; body.querySelectorAll('[data-site]').forEach((x) => x.classList.toggle('on', x.dataset.site === shot.site)); }
    const p = e.target.closest('[data-p]');
    if (p) { shot.pain = shot.pain === +p.dataset.p ? null : +p.dataset.p; body.querySelectorAll('[data-p]').forEach((x) => x.classList.toggle('on', +x.dataset.p === shot.pain)); }
    const del = e.target.closest('[data-act="delete-shot"]');
    if (del) { state.shots = state.shots.filter((x) => x.id !== del.dataset.id); save(); closeSheet(); render(); toast('Shot deleted'); scheduleReminders(); }
  });
  $('#f-med').addEventListener('change', (e) => { shot.med = e.target.value; $('#dose-chips').innerHTML = doseChips(shot.med); });
}

function weightSheet(existing) {
  const last = sortedWeights().at(-1);
  const w = existing || { t: Date.now(), kg: last?.kg ?? null };
  openSheet(`
    ${sheetHead(existing ? 'Edit weight' : 'Add weight')}
    <div class="form">
      <div class="field"><label for="f-w">Weight (${wUnit()})</label><input id="f-w" class="num" type="number" inputmode="decimal" step="0.1" value="${w.kg != null ? fmtW(w.kg) : ''}" autofocus></div>
      <div class="field"><label for="f-wt">Date</label><input id="f-wt" type="date" value="${dayKey(w.t)}"></div>
    </div>
    ${existing ? `<button class="btn danger" data-act="delete-weight">Delete entry</button>` : ''}
  `, () => {
    const v = parseFloat($('#f-w').value);
    const d = $('#f-wt').value;
    if (!(v > 0) || !d) { toast('Enter a weight'); return false; }
    const day = fromKey(d); const nowD = new Date(); day.setHours(nowD.getHours(), nowD.getMinutes());
    const rec = { id: w.id || uid(), t: day.getTime(), kg: fromW(v) };
    if (existing) Object.assign(existing, rec); else { state.weights.push(rec); saveWeightToHealth(rec); }
    save(); toast('Weight saved');
  });
  const del = $('#sheet-body [data-act="delete-weight"]');
  if (del) del.addEventListener('click', () => { state.weights = state.weights.filter((x) => x.id !== existing.id); save(); closeSheet(); render(); toast('Entry deleted'); });
}

function settingsSheet(first = false) {
  const s = state.settings;
  const c = s.custom;
  const medOpts = Object.entries(MEDS).map(([k, m]) => `<option value="${k}" ${k === s.med ? 'selected' : ''}>${m.name}</option>`).join('');
  const lastW = sortedWeights().at(-1);
  const shownUS = isUS();
  openSheet(`
    ${first ? `<div class="sheet-head"><span></span><h3>Welcome to Cadence</h3><button data-save>Start</button></div>
      <p class="meta" style="margin:0 4px 16px">Set up your medication and goals. Everything stays on this device.</p>` : sheetHead('Settings', 'Done')}
    <div class="section-label" style="margin-top:0">Medication</div>
    <div class="form">
      <div class="field"><label for="s-med">Medication</label><select id="s-med">${medOpts}</select></div>
      <div class="field"><label for="s-dose">Current dose (mg)</label><input id="s-dose" class="num" type="number" step="0.05" inputmode="decimal" value="${s.dose}"></div>
      <div class="field"><label for="s-int">Every (days)</label><input id="s-int" class="num" type="number" min="1" max="30" inputmode="numeric" value="${s.interval}"></div>
    </div>
    <div id="custom-block" ${s.med === 'custom' ? '' : 'hidden'}>
      <div class="form">
        <div class="field"><label for="c-name">Name</label><input id="c-name" value="${esc(c.name)}"></div>
        <div class="field"><label for="c-f">Bioavailability (0–1)</label><input id="c-f" class="num" type="number" step="0.01" min="0.01" max="1" value="${c.F}"></div>
        <div class="field"><label for="c-t12">Half-life (hours)</label><input id="c-t12" class="num" type="number" step="1" min="1" value="${c.t12}"></div>
        <div class="field"><label for="c-tmax">Time to peak (hours)</label><input id="c-tmax" class="num" type="number" step="1" min="1" value="${c.tmax}"></div>
      </div>
    </div>
    <p class="form-note" id="med-note">${medNote(s.med)}</p>

    <div class="section-label">Body & goals</div>
    <div class="form">
      <div class="field"><label for="s-units">Units</label><select id="s-units"><option value="us" ${isUS() ? 'selected' : ''}>lb, oz</option><option value="metric" ${!isUS() ? 'selected' : ''}>kg, ml</option></select></div>
      <div class="field"><label for="s-h">Height (${isUS() ? 'in' : 'cm'})</label><input id="s-h" class="num" type="number" inputmode="decimal" value="${s.heightCm ? (isUS() ? (s.heightCm / 2.54).toFixed(1) : s.heightCm) : ''}"></div>
      ${first && !lastW ? `<div class="field"><label for="s-w0">Current weight (${wUnit()})</label><input id="s-w0" class="num" type="number" inputmode="decimal" step="0.1"></div>` : ''}
      <div class="field"><label for="s-goal">Goal weight (${wUnit()})</label><input id="s-goal" class="num" type="number" inputmode="decimal" step="0.1" value="${s.goalKg ? fmtW(s.goalKg) : ''}"></div>
      <div class="field"><label for="s-p">Protein goal (g)</label><input id="s-p" class="num" type="number" inputmode="numeric" value="${s.proteinG}"></div>
      <div class="field"><label for="s-water">Water goal (${waterUnit()})</label><input id="s-water" class="num" type="number" inputmode="numeric" value="${toWater(s.waterMl)}"></div>
      <div class="field"><label for="s-cal">Calorie goal</label><input id="s-cal" class="num" type="number" inputmode="numeric" value="${s.calories}"></div>
    </div>

    ${first ? '' : NATIVE ? `
    <div class="section-label">Reminders</div>
    <div class="form">
      <div class="field"><label for="s-ron">Shot reminders</label><select id="s-ron"><option value="1" ${s.remindersOn ? 'selected' : ''}>On</option><option value="0" ${!s.remindersOn ? 'selected' : ''}>Off</option></select></div>
      <div class="field"><label for="s-rt">Remind at</label><input id="s-rt" type="time" value="${(() => { const [h, m] = reminderClock(); return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0'); })()}"></div>
    </div>
    <p class="form-note">Notifies you on shot day, then again the next day if the shot isn’t logged. Defaults to the time of your last shot.</p>
    <div class="section-label">Apple Health</div>
    <div class="form">
      <div class="field"><label for="s-hk">Sync weight</label><select id="s-hk"><option value="1" ${s.healthSync ? 'selected' : ''}>On</option><option value="0" ${!s.healthSync ? 'selected' : ''}>Off</option></select></div>
    </div>
    <button class="btn secondary" data-act="health-import" style="margin-bottom:6px">Import weight from Health now</button>
    <p class="form-note" style="margin-top:6px">When on, new weigh-ins from your scale or the Health app appear here, and weights you log in Cadence are saved to Health.</p>
    ` : `
    <div class="section-label">Reminders</div>
    <div class="form">
      <div class="field"><label for="s-rh">Remind at</label><select id="s-rh">${[...Array(24)].map((_, h) => `<option value="${h}" ${h === s.reminderHour ? 'selected' : ''}>${new Date(2000, 0, 1, h).toLocaleTimeString(undefined, { hour: 'numeric' })}</option>`).join('')}</select></div>
    </div>
    <div class="btn-row" style="margin-bottom:6px"><button class="btn secondary" data-act="ics">Add to calendar</button><button class="btn secondary" data-act="notify">Allow alerts</button></div>
    <p class="form-note" style="margin-top:6px">Calendar reminders are the reliable option: they repeat on your schedule even when Cadence is closed. Alerts only fire when you open the app on a shot day.</p>
    `}
    ${first ? '' : `
    <div class="section-label">Data</div>
    <div class="btn-row" style="margin-bottom:10px"><button class="btn plain" data-act="export">Export backup</button><button class="btn plain" data-act="import">Import file</button></div>
    <button class="btn plain" data-act="csv" style="margin-bottom:10px">Export shots & weights (CSV)</button>
    <button class="btn danger" data-act="wipe">Erase all data</button>
    <input type="file" id="import-file" accept="application/json,.json" hidden>`}
    <p class="disclaimer">Level estimates use a one-compartment model with published half-life, time-to-peak and bioavailability values. They are approximations for personal tracking, not measurements and not medical advice.</p>
  `, () => {
    const num = (id) => { const el = $('#' + id); return el && el.value !== '' ? parseFloat(el.value) : null; };
    // Inputs were labelled in the units shown when the sheet opened; convert with those, then switch.
    const h = num('s-h'); s.heightCm = h ? (shownUS ? h * 2.54 : h) : null;
    const g = num('s-goal'); s.goalKg = g ? (shownUS ? g / 2.20462 : g) : null;
    const wa = num('s-water'); if (wa) s.waterMl = shownUS ? wa * 29.5735 : wa;
    const w0 = num('s-w0'); if (w0) state.weights.push({ id: uid(), t: Date.now(), kg: shownUS ? w0 / 2.20462 : w0 });
    s.units = $('#s-units').value;
    s.med = $('#s-med').value;
    s.dose = num('s-dose') || s.dose;
    s.interval = Math.max(1, Math.round(num('s-int') || s.interval));
    s.proteinG = num('s-p') ?? s.proteinG;
    s.calories = num('s-cal') ?? s.calories;
    if ($('#s-rh')) s.reminderHour = +$('#s-rh').value;
    if ($('#s-ron')) s.remindersOn = $('#s-ron').value === '1';
    if ($('#s-rt')) {
      const [h0, m0] = reminderClock();
      const shown = String(h0).padStart(2, '0') + ':' + String(m0).padStart(2, '0');
      if ($('#s-rt').value && $('#s-rt').value !== shown) s.reminderTime = $('#s-rt').value; // only pin a time the user changed
    }
    let turnedOnHealth = false;
    if ($('#s-hk')) { const on = $('#s-hk').value === '1'; turnedOnHealth = on && !s.healthSync; s.healthSync = on; }
    if (s.med === 'custom') {
      s.custom = { name: $('#c-name').value || 'Custom', F: Math.min(1, Math.max(0.01, num('c-f') || 0.8)), t12: Math.max(1, num('c-t12') || 120), tmax: Math.max(1, num('c-tmax') || 24) };
    }
    s.onboarded = true;
    save();
    if (!first) toast('Settings saved');
    scheduleReminders();
    if (turnedOnHealth) syncHealth(true);
  });
  const body = $('#sheet-body');
  $('#s-med').addEventListener('change', (e) => {
    const k = e.target.value;
    $('#custom-block').hidden = k !== 'custom';
    $('#med-note').innerHTML = medNote(k);
    if (MEDS[k].doses.length) $('#s-dose').value = MEDS[k].doses[0];
    $('#s-int').value = MEDS[k].interval;
  });
  body.addEventListener('click', (e) => {
    const a = e.target.closest('[data-act]')?.dataset.act;
    if (a === 'ics') downloadICS();
    if (a === 'health-import') syncHealth(true);
    if (a === 'notify') askNotify();
    if (a === 'export') download(`cadence-backup-${dayKey(Date.now())}.json`, JSON.stringify(state, null, 2), 'application/json');
    if (a === 'csv') exportCSV();
    if (a === 'import') $('#import-file').click();
    if (a === 'wipe' && confirm('Erase every shot, weight and daily log on this device?')) { localStorage.removeItem(KEY); state = structuredClone(DEFAULTS); closeSheet(); render(); settingsSheet(true); }
  });
  const file = $('#import-file');
  if (file) file.addEventListener('change', async () => {
    try {
      const data = JSON.parse(await file.files[0].text());
      if (data.type === 'cadence-shots' && Array.isArray(data.shots)) {
        // Partial file: add shots to the existing log, using current medication/dose where unspecified.
        let added = 0;
        for (const x of data.shots) {
          const t = new Date(x.time).getTime(); // "YYYY-MM-DDTHH:mm" parses as local time
          if (!t || state.shots.some((s0) => Math.abs(s0.t - t) < HOUR)) continue;
          state.shots.push({ id: uid(), t, med: x.med || s.med, dose: x.dose ?? s.dose, site: x.site || null, pain: x.pain ?? null, notes: x.notes || '' });
          added++;
        }
        save(); closeSheet(); render(); toast(added ? `Added ${plural(added, 'shot')}` : 'Those shots are already logged');
        scheduleReminders();
        return;
      }
      if (!Array.isArray(data.shots) || !Array.isArray(data.weights)) throw new Error('bad');
      state = { ...structuredClone(DEFAULTS), ...data, settings: { ...DEFAULTS.settings, ...data.settings } };
      save(); closeSheet(); render(); toast('Backup restored');
    } catch { toast('That file is not a Cadence backup'); }
  });
}
function medNote(k) {
  const m = MEDS[k];
  if (k === 'custom') return 'Enter the values your clinician or the label gives you.';
  return `${m.brands}. Model: half-life ${m.t12 >= 48 ? (m.t12 / 24).toFixed(1) + ' days' : m.t12 + ' h'}, peak ~${m.tmax} h, bioavailability ${Math.round(m.F * 100)}%.${k === 'retatrutide' ? ' Not FDA-approved; values are provisional.' : ''}`;
}

/* ───────────── Export / reminders ───────────── */
async function download(name, text, type) {
  if (Files && Sharer) {
    // WKWebView ignores <a download>; write to the cache and hand the file to the iOS share sheet.
    try {
      const { uri } = await Files.writeFile({ path: name, data: text, directory: 'CACHE', encoding: 'utf8' });
      await Sharer.share({ title: name, files: [uri] });
    } catch (e) { if (!/cancel/i.test(String(e && e.message))) toast('Couldn’t share the file'); }
    return;
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
function exportCSV() {
  const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = ['type,date,time,medication,dose_mg,site,pain,weight,weight_unit,notes'];
  for (const s of [...state.shots].sort((a, b) => a.t - b.t)) lines.push(['shot', dayKey(s.t), fmtTime(s.t), MEDS[s.med]?.name, s.dose, SITE_NAME[s.site] || '', s.pain ?? '', '', '', s.notes].map(q).join(','));
  for (const w of sortedWeights()) lines.push(['weight', dayKey(w.t), fmtTime(w.t), '', '', '', '', toW(w.kg).toFixed(1), wUnit(), ''].map(q).join(','));
  download(`cadence-export-${dayKey(Date.now())}.csv`, lines.join('\n'), 'text/csv');
}
function downloadICS() {
  const s = state.settings;
  const due = nextDue() ?? Date.now();
  const d = new Date(due); d.setHours(s.reminderHour, 0, 0, 0);
  if (d.getTime() < Date.now() - DAY) d.setTime(Date.now());
  const p = (n) => String(n).padStart(2, '0');
  const local = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}T${p(d.getHours())}0000`;
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15) + 'Z';
  const name = s.med === 'custom' ? s.custom.name : MEDS[s.med].name;
  const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Cadence//EN', 'BEGIN:VEVENT', `UID:cadence-${uid()}`, `DTSTAMP:${stamp}`,
    `DTSTART:${local}`, 'DURATION:PT15M', `RRULE:FREQ=DAILY;INTERVAL=${s.interval}`, `SUMMARY:${name} shot (${s.dose} mg)`,
    'DESCRIPTION:Log it in Cadence.', 'BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:Shot day', 'TRIGGER:PT0M', 'END:VALARM', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
  download('cadence-shot-reminder.ics', ics, 'text/calendar');
  toast('Open the file to add the reminder');
}
async function askNotify() {
  if (!('Notification' in window)) return toast('Alerts are not supported here');
  const r = await Notification.requestPermission();
  toast(r === 'granted' ? 'Alerts on' : 'Alerts blocked');
  checkDue();
}
async function checkDue() {
  const due = nextDue();
  if (!due || !('Notification' in window) || Notification.permission !== 'granted') return;
  const k = dayKey(Date.now());
  if (daysBetween(Date.now(), due) > 0 || state.settings.lastNotified === k) return;
  state.settings.lastNotified = k; save();
  const body = daysBetween(Date.now(), due) === 0 ? 'Your shot is due today.' : 'Your shot is overdue.';
  const reg = await navigator.serviceWorker?.getRegistration();
  if (reg) reg.showNotification('Cadence', { body, icon: 'icon-192.png', tag: 'due' });
  else new Notification('Cadence', { body });
}

/* ───────────── Global actions ───────────── */
$('#view').addEventListener('click', (e) => {
  const segBtn = e.target.closest('.seg button');
  if (segBtn) { ui[segBtn.closest('.seg').dataset.seg] = +segBtn.dataset.v; render(); return; }
  const el = e.target.closest('[data-act]');
  if (!el) return;
  const a = el.dataset.act;
  if (a === 'settings') settingsSheet();
  if (a === 'log-shot') shotSheet();
  if (a === 'edit-shot') shotSheet(state.shots.find((x) => x.id === el.dataset.id));
  if (a === 'log-weight') weightSheet();
  if (a === 'edit-weight') weightSheet(state.weights.find((x) => x.id === el.dataset.id));
  if (a === 'go-daily') { ui.dailyDate = dayKey(Date.now()); document.querySelector('.tabbar [data-tab="daily"]').click(); }
  if (a === 'pick-day') { ui.dailyDate = el.dataset.k; render(); }
  if (a === 'week') {
    const d = fromKey(ui.dailyDate); d.setDate(d.getDate() + +el.dataset.d);
    const k = dayKey(Math.min(d.getTime(), Date.now())); ui.dailyDate = k; render();
  }
  if (a === 'step') {
    const r = dayRec(ui.dailyDate), f = el.dataset.f, dir = +el.dataset.d;
    const inc = f === 'water' ? waterStep() : STEP[f];
    r[f] = Math.max(0, Math.round(((r[f] || 0) + dir * inc) * 100) / 100);
    save(); render();
    if (navigator.vibrate) navigator.vibrate(8);
  }
  if (a === 'set-val') {
    const r = dayRec(ui.dailyDate), f = el.dataset.f;
    const cur = f === 'water' ? toWater(r.water || 0) : r[f] || 0;
    const v = prompt(`Set ${f}${f === 'water' ? ' (' + waterUnit() + ')' : f === 'protein' ? ' (g)' : ''}`, cur);
    if (v != null && !isNaN(parseFloat(v))) { const n = Math.max(0, parseFloat(v)); r[f] = f === 'water' ? (isUS() ? n * 29.5735 : n) : n; save(); render(); }
  }
  if (a === 'effect') {
    const r = dayRec(ui.dailyDate); r.effects ||= {};
    const k = el.dataset.e; r.effects[k] = ((r.effects[k] || 0) + 1) % 4;
    if (!r.effects[k]) delete r.effects[k];
    save(); render();
  }
  if (a === 'all-weights') { ui.allWeights = !ui.allWeights; render(); }
  if (a === 'clear-effects') { dayRec(ui.dailyDate).effects = {}; save(); render(); }
});

let resizeT;
addEventListener('resize', () => { clearTimeout(resizeT); resizeT = setTimeout(afterRender, 150); });
function onForeground() {
  if (NATIVE) {
    scheduleReminders();
    if (state.settings.healthSync) syncHealth(false);
  } else checkDue();
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) { render(); onForeground(); } });

if (!NATIVE && 'serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(() => {});

render(true);
if (!state.settings.onboarded) settingsSheet(true);
onForeground();
