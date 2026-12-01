import {
  initFirebase,
  isFirebaseConfigured,
  getFirebase,
  GoogleAuthProvider,
  signInWithCredential,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  sendPasswordResetEmail,
  signOut,
} from '../shared/firebase.js';
import { collection, query, where, getDocs, getAggregateFromServer, sum, doc, getDoc, setDoc, deleteDoc, writeBatch, orderBy, limit } from 'firebase/firestore';
import { categoryColor, CATEGORY_KEYS, CATEGORY_WEIGHTS } from '../shared/categories.js';
import { DASHBOARD_URL } from '../shared/firebase-config.js';

let auth = null;
let db = null;
let liveTick = null;
let cachedEvents = null;
let cachedEventsAt = 0;
let cachedEventsLimit = 0;
let cachedSettings = null;
let currentTab = 'overview';

const authTabMode = new URLSearchParams(location.search).get('auth') === 'google';

const el = (id) => document.getElementById(id);
// Escape untrusted text (tab titles/domains, other users' names) before it is
// interpolated into innerHTML — MV3 CSP blocks inline scripts, but HTML/CSS
// injection can still spoof UI or exfiltrate via remote resource loads.
const esc = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const AUTH_ERRORS = {
  'auth/too-many-requests': 'Too many attempts in a short time. Wait a few minutes, then try again.',
  'auth/network-request-failed': 'Network problem — check your connection and try again.',
  'auth/invalid-credential': 'Email or password is incorrect. If you signed up with Google, use "Continue with Google".',
  'auth/invalid-login-credentials': 'Email or password is incorrect. If you signed up with Google, use "Continue with Google".',
  'auth/wrong-password': 'Email or password is incorrect.',
  'auth/user-not-found': 'No account found for this email. Try signing up instead.',
  'auth/email-already-in-use': 'An account with this email already exists. Sign in instead.',
  'auth/weak-password': 'Password must be at least 6 characters.',
  'auth/invalid-email': 'Enter a valid email address.',
  'auth/popup-closed-by-user': 'Google sign-in was closed before it finished. Try again.',
  'auth/popup-blocked': 'The Google sign-in window was blocked — allow popups and retry.',
  'auth/operation-not-allowed': 'This sign-in method is not enabled in your Firebase project.',
  'auth/user-disabled': 'This account has been disabled.',
};

function authErrorMessage(err) {
  const code = err?.code || '';
  if (AUTH_ERRORS[code]) return AUTH_ERRORS[code];
  const msg = err?.message || 'Authentication failed';
  if (msg.includes('OAuth2 client id is invalid') || msg.includes('bad client id') || msg.includes('Bad client id')) {
    return 'Google OAuth Client ID error: In Google Cloud Console, ensure Client ID has Application type "Chrome extension" and Item ID "ekbpbhohopilcigecminlohjemoopabc".';
  }
  if (msg.toLowerCase().includes('quota')) {
    return 'Daily data limit reached. Your data is safe — try again after the quota resets.';
  }
  return msg;
}

function show(view) {
  el('auth-view')?.classList.toggle('hidden', view !== 'auth');
  el('app-view')?.classList.toggle('hidden', view !== 'app');
}

function setDot(state) {
  const dot = el('status-dot');
  if (!dot) return;
  dot.className = 'dot';
  if (state === 'on') dot.classList.add('on');
  else if (state === 'off') dot.classList.add('off');
}

function fmtAgo(ts) {
  if (!ts) return 'never';
  const sec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (sec < 60) return `${sec}s ago`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}m ago`;
  const h = Math.round(min / 60);
  return `${h}h ago`;
}

function fmtElapsed(startTs) {
  if (!startTs) return '';
  const sec = Math.round((Date.now() - startTs) / 1000);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

function formatDuration(sec) {
  const s = Math.round(Number(sec) || 0);
  if (s < 60) return `${s}s`;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

function formatTime(ts) {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function localDayKey(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}

function startOf3amDay(d = new Date()) {
  const x = new Date(d);
  if (x.getHours() < 3) x.setDate(x.getDate() - 1);
  x.setHours(3, 0, 0, 0);
  return x;
}
async function getTodayActiveSeconds() {
  const startOfDay = startOf3amDay(new Date());
  const startTs = startOfDay.getTime();
  const now = Date.now();
  let seconds = 0;
  const { lifelensiq_buffer: buffer = [] } = await chrome.storage.local.get('lifelensiq_buffer');
  for (const ev of buffer) {
    if (ev.ts >= startTs && ev.ts <= now) seconds += ev.durationSeconds || 0;
  }
  const fb = getFirebase();
  if (fb.db && fb.auth.currentUser) {
    try {
      // Aggregation reads index entries, not every document — keeps the popup
      // inside Firestore's free daily read quota.
      const agg = await getAggregateFromServer(
        query(
          collection(fb.db, 'users', fb.auth.currentUser.uid, 'events'),
          where('ts', '>=', startTs),
          where('ts', '<=', now)
        ),
        { total: sum('durationSeconds') }
      );
      seconds += Number(agg.data().total) || 0;
    } catch {
      try {
        const q = query(
          collection(fb.db, 'users', fb.auth.currentUser.uid, 'events'),
          where('ts', '>=', startTs),
          where('ts', '<=', now),
          limit(2000)
        );
        const snap = await getDocs(q);
        snap.forEach((d) => { seconds += d.data().durationSeconds || 0; });
      } catch {}
    }
  }
  return seconds;
}

function renderCategories(byCat) {
  const box = el('cat-summary');
  if (!box) return;
  box.innerHTML = '';
  const entries = Object.entries(byCat).sort((a, b) => b[1] - a[1]).slice(0, 3);
  if (!entries.length) return;
  const total = Object.values(byCat).reduce((a, b) => a + b, 0) || 1;
  for (const [name, sec] of entries) {
    const pct = Math.round((sec / total) * 100);
    const row = document.createElement('div');
    row.className = 'cat-row';
    row.innerHTML = `<span class="cat-name"><i style="background:${categoryColor(name)}"></i>${esc(name)}</span><span class="cat-bar"><span style="width:${pct}%;background:${categoryColor(name)}"></span></span><span class="cat-pct">${pct}%</span>`;
    box.appendChild(row);
  }
}

async function getState() {
  try {
    const res = await chrome.runtime.sendMessage({ type: 'getState' });
    if (res && typeof res.pending === 'number' && typeof res.paused === 'boolean') return res;
    return null;
  } catch { return null; }
}

const FALLBACK_STATE = { paused: false, online: true, pending: 0, lastSyncTs: null, lastSyncError: '', session: null };

const EVENTS_CACHE_MS = 60 * 1000;

async function fetchEvents(limitN = 500, force = false) {
  const fb = getFirebase();
  if (!fb.db || !fb.auth.currentUser) return [];
  const fresh = cachedEvents && !force && Date.now() - cachedEventsAt < EVENTS_CACHE_MS && limitN <= cachedEventsLimit;
  if (fresh) return cachedEvents.slice(0, limitN);
  try {
    const q = query(collection(fb.db, 'users', fb.auth.currentUser.uid, 'events'), orderBy('ts', 'desc'), limit(limitN));
    const snap = await getDocs(q);
    const evs = snap.docs.map(d => d.data());
    cachedEvents = evs;
    cachedEventsAt = Date.now();
    cachedEventsLimit = limitN;
    return evs;
  } catch { return cachedEvents || []; }
}

async function refresh() {
  const user = auth ? auth.currentUser : null;
  const state = await getState();
  show(user ? 'app' : 'auth');
  if (!user) {
    cachedEvents = null;
    cachedEventsAt = 0;
    cachedEventsLimit = 0;
    setDot('off');
    return;
  }
  if (el('user-email')) el('user-email').textContent = user.email || user.uid;
  if (el('settings-email')) el('settings-email').textContent = user.email || user.uid;
  if (el('settings-uid')) el('settings-uid').textContent = user.uid;

  const s = state || FALLBACK_STATE;
  setDot(s.paused ? 'off' : 'on');
  if (el('tracking-status')) el('tracking-status').textContent = s.paused ? 'Paused' : 'On';
  if (el('user-status')) el('user-status').textContent = s.paused ? 'Paused' : (s.online ? 'Active' : 'Offline');
  const pt = el('pause-toggle'); if (pt) pt.checked = Boolean(s.paused);
  const pl = el('pause-label'); if (pl) pl.textContent = s.paused ? 'Paused' : 'On';
  if (el('live-session')) {
    if (s.session) { el('live-session').textContent = `${s.session.domain || ''} · ${fmtElapsed(s.session.startTs)}`; el('live-session').title = s.session.title || ''; }
    else { el('live-session').textContent = '—'; el('live-session').title = ''; }
  }
  const { lifelensiq_buffer: buffer = [] } = await chrome.storage.local.get('lifelensiq_buffer');
  // local today summary for categories (03:00 reset)
  const startOfDay = startOf3amDay(new Date()); const startTs = startOfDay.getTime(); const now = Date.now();
  const byCat = {}; for (const ev of buffer) if (ev.ts >= startTs && ev.ts <= now) { const c = ev.category || 'Other'; byCat[c] = (byCat[c]||0)+(ev.durationSeconds||0); }
  const todayActiveSeconds = await getTodayActiveSeconds();
  if (el('today-active')) el('today-active').textContent = `${Math.round(todayActiveSeconds/60)} min`;
  if (el('pending-sync')) {
    let pendingText = state ? `${s.pending}${!s.online ? ' (offline)' : ''}` : '— (reload extension)';
    if (state && s.lastSyncError === 'quota') pendingText += ' · quota pause';
    el('pending-sync').textContent = pendingText;
  }
  if (el('last-sync')) el('last-sync').textContent = state ? fmtAgo(s.lastSyncTs) : '—';
  renderCategories(byCat);
  if (currentTab === 'timeline') renderTimeline(cachedEvents || []);
  if (currentTab === 'trends') await loadTrends();
  if (currentTab === 'heatmap') renderHeatmap();
}

// Tab switching
function switchTab(name) {
  currentTab = name;
  document.querySelectorAll('.tab-btn').forEach(b => b.classList.toggle('active', b.dataset.tab === name));
  document.querySelectorAll('.tab-panel').forEach(p => p.classList.toggle('active', p.id === `${name}-tab`));
  if (name === 'timeline') loadTimeline();
  if (name === 'trends') loadTrends();
  if (name === 'heatmap') loadHeatmap();
  if (name === 'settings') loadSettingsTab();
  if (name === 'anomalies') loadAnomalies();
  if (name === 'leaderboard') loadLeaderboard();
  if (name === 'manual') loadManualTab();
}

function initTabs() {
  document.querySelectorAll('.tab-btn').forEach(b => {
    b.addEventListener('click', () => switchTab(b.dataset.tab));
  });
}

/* ---------------- focus mode ---------------- */
let focusActive = false;
async function refreshFocus() {
  const res = await chrome.runtime.sendMessage({ type: 'getFocusState' }).catch(() => null);
  focusActive = Boolean(res && res.active);
  ['focus-status','focus-status-popup'].forEach(id => {
    const e = el(id); if (!e) return; e.textContent = focusActive ? 'on' : 'off'; e.className = focusActive ? 'focus-on' : 'focus-off';
  });
  ['focus-toggle','focus-toggle-popup'].forEach(id => {
    const e = el(id); if (e) e.textContent = focusActive ? 'Stop focus' : 'Start focus';
  });
  if (res && res.allowlist && res.allowlist.length) {
    if (el('focus-allowlist')) el('focus-allowlist').value = res.allowlist.join(', ');
    if (el('focus-allowlist-popup')) el('focus-allowlist-popup').value = res.allowlist.join(', ');
  }
}

/* ---------------- pomodoro ---------------- */
const POMO_DEFAULTS = { phase: 'idle', kind: 'focus', minutes: 25, remaining: 25*60, cycles: 0 };
let pomo = { ...POMO_DEFAULTS };
let pomoTick = null;
function savePomo() { chrome.storage.local.set({ ['lifelensiq_pomodoro']: { ...pomo, lastTs: Date.now() } }); }
function pomoRender() {
  const m = String(Math.floor(pomo.remaining/60)).padStart(2,'0');
  const s = String(pomo.remaining%60).padStart(2,'0');
  const time = `${m}:${s}`;
  const phase = pomo.phase==='idle' ? (pomo.kind==='focus'?'focus · 25m':'break · 5m') : pomo.phase;
  const toggle = pomo.phase==='running' ? 'Pause' : 'Start';
  ['pomo-time','pomo-time-popup'].forEach(id => { const e=el(id); if(e) e.textContent=time; });
  ['pomo-phase','pomo-phase-popup'].forEach(id => { const e=el(id); if(e) e.textContent=phase; });
  ['pomo-toggle','pomo-toggle-popup'].forEach(id => { const e=el(id); if(e) e.textContent=toggle; });
  const c = el('pomo-cycles-popup'); if (c) c.textContent = pomo.cycles;
}
async function pomoReset() {
  clearInterval(pomoTick); pomoTick=null;
  const { ['lifelensiq_pomodoro']: saved } = await chrome.storage.local.get('lifelensiq_pomodoro');
  pomo = { ...POMO_DEFAULTS, kind:(saved&&saved.kind)||'focus', minutes:(saved&&saved.minutes)||25, cycles:(saved&&saved.cycles)||0 };
  pomo.remaining = pomo.minutes*60; pomoRender(); savePomo();
}
function pomoFinish() {
  const finishedKind = pomo.kind;
  if (finishedKind==='focus') {
    chrome.runtime.sendMessage({ type:'pomodoroDone', minutes:pomo.minutes, cycles:pomo.cycles+1 }).catch(()=>{});
    pomo.cycles+=1; pomo.kind='break'; pomo.minutes=5;
  } else { pomo.kind='focus'; pomo.minutes=25; }
  pomo.remaining=pomo.minutes*60; pomo.phase='running'; savePomo(); pomoRender();
  chrome.notifications.create({ type:'basic', iconUrl: chrome.runtime.getURL('icons/icon128.png'), title: finishedKind==='focus'?'Pomodoro complete':'Break over', message: finishedKind==='focus'?`Focus session logged (${pomo.cycles} today). Break time.`:'Back to focus — start another 25 min.' }).catch(()=>{});
}
function pomoToggle() {
  if (pomo.phase==='running') { clearInterval(pomoTick); pomoTick=null; pomo.phase='paused'; savePomo(); }
  else { pomo.phase='running'; savePomo(); startPomoTick(); }
  pomoRender();
}
function startPomoTick() {
  if (pomoTick) return;
  pomoTick = setInterval(()=>{ pomo.remaining-=1; if(pomo.remaining<=0){clearInterval(pomoTick);pomoTick=null;pomoFinish();return;} savePomo(); pomoRender(); },1000);
}
async function initPomodoro() {
  const { ['lifelensiq_pomodoro']: saved } = await chrome.storage.local.get('lifelensiq_pomodoro');
  if (saved) {
    pomo = { ...POMO_DEFAULTS, ...saved };
    // The timer lives in the popup context, so it effectively pauses while the
    // popup is closed — continue from the saved remaining instead of
    // subtracting wall-clock time (which would finish the pomodoro early).
    if (pomo.phase==='running') startPomoTick();
  }
  pomoRender();
}

/* ---------------- weekly nudge ---------------- */
async function renderWeeklyNudge() {
  const box = el('weekly-nudge'); if (!box) return;
  const fb = getFirebase();
  if (!fb.db || !fb.auth.currentUser) return;
  const start = startOf3amDay(new Date()); start.setDate(start.getDate()-(start.getDay()||7)+1);
  try {
    const snap = await getDocs(query(collection(fb.db,'users',fb.auth.currentUser.uid,'events'), where('ts','>=',start.getTime())));
    let study=0, shorts=0;
    for (const d of snap.docs){ const ev=d.data(); const dur=Number(ev.durationSeconds)||0; const w=CATEGORY_WEIGHTS[ev.category]??0; if(w>=0.9) study+=dur; else if(ev.eventType==='short_video'||ev.category==='Short-form Video') shorts+=dur; }
    const h = s=>Math.round(s/3600); const studyH=h(study), shortsH=h(shorts);
    box.innerHTML=`<div class="sec-title">This week (web + app)</div><div class="nudge-line"><span>Study</span><b>${studyH}h</b></div><div class="nudge-bar"><span style="width:${Math.min(100,Math.round((study/360000)*100))}%;background:#4ade80"></span></div><div class="nudge-line"><span>Shorts</span><b>${shortsH}h</b></div><div class="nudge-bar"><span style="width:${Math.min(100,Math.round((shorts/360000)*100))}%;background:#e879f9"></span></div><p class="nudge-msg muted">${studyH>=shortsH?`Study wins — ${studyH}h vs ${shortsH}h. Keep it up.`:`Shorts beat study (${shortsH}h vs ${studyH}h). Close the gap.`}</p>`;
  } catch { box.innerHTML=''; }
}

/* ---------------- Timeline ---------------- */
async function loadTimeline() {
  const list = el('timeline-list'); if (!list) return;
  list.innerHTML = '<p class="muted">Loading...</p>';
  const evs = await fetchEvents(500);
  renderTimeline(evs);
}
function renderTimeline(evs) {
  const list = el('timeline-list'); if (!list) return;
  const dateInput = el('timeline-date');
  const search = (el('timeline-search')?.value||'').toLowerCase().trim();
  const typeFilter = el('timeline-type')?.value || '';
  const catFilter = list.dataset.catFilter || '';
  let filtered = evs;
  if (dateInput && dateInput.value) {
    const day = dateInput.value;
    filtered = filtered.filter(ev => {
      const d = new Date(ev.ts); const key = `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
      return key === day;
    });
  }
  if (search) filtered = filtered.filter(ev => `${ev.domain||''} ${ev.title||''} ${ev.path||''}`.toLowerCase().includes(search));
  if (typeFilter) filtered = filtered.filter(ev => (ev.eventType||'tab_active')===typeFilter);
  if (catFilter) filtered = filtered.filter(ev => ev.category===catFilter);
  if (el('timeline-count')) el('timeline-count').textContent = `${filtered.length} events`;
  if (!filtered.length) { list.innerHTML = '<p class="muted">No events.</p>'; return; }
  list.innerHTML = '';
  filtered.slice(0,50).forEach(ev => {
    const div = document.createElement('div'); div.className='event-item';
    div.innerHTML = `<div class="bar" style="background:${categoryColor(ev.category)}"></div><div class="meta"><div class="domain">${esc(ev.domain||'unknown')} <span class="tag">${esc(ev.category||'Other')}</span></div><div class="path">${formatTime(ev.ts)} → ${formatTime(ev.endTs||ev.ts)} · ${esc(ev.title||ev.path||'')}</div></div><div class="dur">${formatDuration(ev.durationSeconds)} <button class="mini danger del-btn" data-id="${esc(ev.eventId||ev.id)}">Delete</button></div>`;
    const del = div.querySelector('.del-btn'); del.addEventListener('click', async () => {
      if (!confirm('Delete this entry?')) return;
      try { const fb=getFirebase(); await deleteDoc(doc(fb.db,'users',fb.auth.currentUser.uid,'events', ev.eventId||ev.id)); div.remove(); } catch(e){ alert(authErrorMessage(e)); }
    });
    list.appendChild(div);
  });
}

/* ---------------- Trends ---------------- */
async function loadTrends() {
  const range = parseInt(el('trends-range')?.value||'7');
  const evs = await fetchEvents(1000);
  const now = Date.now();
  const cutoff = now - range*86400000;
  const filtered = evs.filter(ev => ev.ts >= cutoff);
  const byCat = {}; let total=0;
  filtered.forEach(ev => { const c=ev.category||'Other'; byCat[c]=(byCat[c]||0)+(ev.durationSeconds||0); total+=(ev.durationSeconds||0); });
  const pie = el('trends-pie-container'); if (pie) {
    const entries = Object.entries(byCat).sort((a,b)=>b[1]-a[1]).slice(0,5);
    const pctOf = v => Math.round((v/(total||1))*100);
    pie.innerHTML = entries.map(([k,v])=>`<div class="cat-row"><span class="cat-name"><i style="background:${categoryColor(k)}"></i>${esc(k)}</span><span class="cat-bar"><span style="width:${pctOf(v)}%;background:${categoryColor(k)}"></span></span><span class="cat-pct">${pctOf(v)}%</span></div>`).join('') || '<p class="muted">No data</p>';
  }
  const domains = {}; filtered.forEach(ev=>{ const d=ev.domain||'unknown'; domains[d]=(domains[d]||0)+(ev.durationSeconds||0); });
  const top = Object.entries(domains).sort((a,b)=>b[1]-a[1]).slice(0,5);
  const ul = el('trends-domains'); if (ul) ul.innerHTML = top.map(([d,s])=>`<li style="display:flex;justify-content:space-between;padding:6px 0;border-bottom:1px dashed var(--border)"><span>${esc(d)}</span><strong>${formatDuration(s)}</strong></li>`).join('') || '<li class="muted">No data</li>';
  // simple bar for daily
  const canvas = el('trends-chart'); if (canvas) {
    const ctx = canvas.getContext('2d'); ctx.clearRect(0,0,canvas.width,canvas.height);
    const days = {}; filtered.forEach(ev=>{ const key=localDayKey(ev.ts); days[key]=(days[key]||0)+(ev.durationSeconds||0); });
    const ordered = Object.entries(days).sort((a,b)=>a[0].localeCompare(b[0]));
    const vals = ordered.map(([,v])=>v); const max = Math.max(...vals,1);
    ctx.fillStyle = '#22d3ee'; const barW = canvas.width / Math.max(vals.length,1);
    vals.forEach((v,i)=>{ const h=(v/max)*160; ctx.fillRect(i*barW+2, 200-h, barW-4, h); });
  }
}

/* ---------------- Heatmap ---------------- */
async function loadHeatmap() { renderHeatmap(); }
async function renderHeatmap() {
  const container = el('heatmap-container'); if (!container) return;
  const days = parseInt(el('heatmap-days')?.value||'90');
  const evs = await fetchEvents(2000);
  const map = {}; evs.forEach(ev=>{ const k=localDayKey(startOf3amDay(new Date(ev.ts)).getTime()); map[k]=(map[k]||0)+(ev.durationSeconds||0); });
  const today = startOf3amDay(new Date());
  let html = '<div class="heat-grid" style="display:grid;grid-template-columns:repeat(7,14px);gap:3px;">';
  const weekdays = ['S','M','T','W','T','F','S'];
  weekdays.forEach(d=> html+=`<div style="font-size:9px;color:var(--muted);text-align:center;">${d}</div>`);
  for (let i=days-1;i>=0;i--) {
    const d=new Date(today); d.setDate(d.getDate()-i);
    const key=localDayKey(d.getTime());
    const sec = map[key]||0;
    const intensity = sec===0?0: sec<1800?1: sec<3600?2: sec<7200?3:4;
    const bg = ['var(--panel-2)','#0e4429','#006d32','#26a641','#39d353'][intensity];
    html+=`<div class="heat-cell" title="${key}: ${formatDuration(sec)}" style="width:14px;height:14px;border-radius:3px;background:${bg};"></div>`;
  }
  html+='</div>';
  container.innerHTML = html;
}

/* ---------------- Settings ---------------- */
async function loadSettingsTab() {
  const fb = getFirebase(); if (!fb.db || !fb.auth.currentUser) return;
  if (el('settings-email')) el('settings-email').textContent = fb.auth.currentUser.email || fb.auth.currentUser.uid;
  if (el('settings-uid')) el('settings-uid').textContent = fb.auth.currentUser.uid;
  try {
    const ref = doc(fb.db,'users',fb.auth.currentUser.uid,'settings','profile');
    const snap = await getDoc(ref);
    const data = snap.exists()? snap.data() : {};
    if (el('focus-target')) el('focus-target').value = data.focusTargetMinutes||120;
    // overrides
    const list = el('override-list'); if (list) {
      list.innerHTML = '';
      const overrides = data.domainCategories||{};
      // populate category select once
      const sel = el('override-category'); if (sel && sel.options.length===0) CATEGORY_KEYS.forEach(c=>{const o=document.createElement('option');o.value=c;o.textContent=c;sel.appendChild(o);});
      Object.entries(overrides).forEach(([d,c])=>{
        const li=document.createElement('li'); li.style.cssText='display:flex;justify-content:space-between;align-items:center;padding:6px 0;border-bottom:1px dashed var(--border)';
        li.innerHTML=`<span><strong>${esc(d)}</strong> → <span class="tag">${esc(c)}</span></span><button class="mini danger">remove</button>`;
        li.querySelector('button').addEventListener('click', async ()=>{
          const next={...overrides}; delete next[d];
          await setDoc(ref,{domainCategories:next, updatedAt:Date.now()},{merge:true});
          await chrome.storage.local.set({categoryOverrides:next});
          loadSettingsTab();
        });
        list.appendChild(li);
      });
    }
    // sync health
    const health = el('sync-health'); if (health) {
      const q = query(collection(fb.db,'users',fb.auth.currentUser.uid,'events'), orderBy('ts','desc'), limit(100));
      const snap2 = await getDocs(q);
      const total = snap2.docs.length;
      health.innerHTML = `<div class="row"><span>Total events (recent 100)</span><strong>${total}</strong></div>`;
    }
  } catch(e){ console.warn(e); }
}

/* ---------------- Manual ---------------- */
async function loadManualTab() {
  const form = el('manual-form');
  if (!form || !form.dataset.bound) {
    if (form) form.dataset.bound='1';
    form?.addEventListener('submit', async (e)=>{
      e.preventDefault();
      const date = el('manual-date').value;
      const start = el('manual-start').value;
      const end = el('manual-end').value;
      const title = el('manual-title').value.trim();
      const domain = el('manual-domain').value.trim().toLowerCase().replace(/^www\./,'');
      const category = el('manual-category').value;
      if (!date||!start||!end||!domain) return alert('Fill all required fields');
      const startTs = new Date(`${date}T${start}`).getTime();
      const endTs = new Date(`${date}T${end}`).getTime();
      if (isNaN(startTs)||isNaN(endTs)||endTs<=startTs) return alert('Invalid time');
      const durationSeconds = Math.round((endTs-startTs)/1000);
      const fb=getFirebase(); const eventId = crypto.randomUUID();
      await setDoc(doc(fb.db,'users',fb.auth.currentUser.uid,'events',eventId), {
        id:eventId, eventId, userId: fb.auth.currentUser.uid, ts: startTs, timestamp: startTs, endTs, durationSeconds, domain, path:'/manual', title: title||domain, category, eventType:'STUDY_SESSION', metadata:{correction:true}, device:'web', deviceId:'web', schemaVersion:1
      });
      alert('Manual entry saved');
      form.reset(); loadManualTab();
    });
  }
  // recent manual
  const fb=getFirebase(); if (!fb.db||!fb.auth.currentUser) return;
  const q = query(collection(fb.db,'users',fb.auth.currentUser.uid,'events'), where('device','==','web'), orderBy('ts','desc'), limit(20));
  try{
    const snap = await getDocs(q);
    const list = el('manual-list'); if(!list) return; list.innerHTML='';
    snap.docs.map(d=>d.data()).filter(ev=>ev.path==='/manual').slice(0,5).forEach(ev=>{
      const li=document.createElement('li'); li.style.cssText='padding:6px 0;border-bottom:1px dashed var(--border);display:flex;justify-content:space-between;';
      li.innerHTML=`<span>${esc(ev.domain)} · ${formatDuration(ev.durationSeconds)} · ${new Date(ev.ts).toLocaleDateString()}</span><span class="tag">${esc(ev.category)}</span>`;
      list.appendChild(li);
    });
    if(!list.children.length) list.innerHTML='<li class="muted">No manual entries</li>';
  }catch{}
}

/* ---------------- Export ---------------- */
function initExportTab() {
  const btn = el('export-btn'); if (!btn || btn.dataset.bound) return; btn.dataset.bound='1';
  btn.addEventListener('click', async ()=>{
    const from = el('export-from').value; const to = el('export-to').value;
    const format = el('export-format').value;
    const device = el('export-device').value;
    const evs = await fetchEvents(5000);
    let filtered = evs;
    if (from) filtered = filtered.filter(ev=> ev.ts >= new Date(from).getTime());
    if (to) filtered = filtered.filter(ev=> ev.ts <= new Date(to).getTime()+86400000);
    if (device!=='all') filtered = filtered.filter(ev=> (ev.deviceId||ev.device)===device);
    const prog = el('export-progress'); const res = el('export-result');
    if (prog) { prog.textContent=`Exporting ${filtered.length} events...`; prog.classList.remove('hidden'); }
    let out='';
    if (format==='csv') {
      out='ts,durationSeconds,domain,category,eventType\n'+filtered.map(ev=> `${ev.ts},${ev.durationSeconds},${ev.domain},${ev.category},${ev.eventType}`).join('\n');
    } else if (format==='json') out = JSON.stringify(filtered, null, 2);
    else out = JSON.stringify({ total: filtered.length, byCategory: filtered.reduce((a,e)=>{a[e.category]=(a[e.category]||0)+(e.durationSeconds||0);return a;},{}), events: filtered }, null,2);
    if (res){ res.textContent=out.slice(0,5000); res.classList.remove('hidden'); }
    if (prog) prog.textContent=`Done: ${filtered.length} events`;
    const blob = new Blob([out], {type: format==='csv'?'text/csv':'application/json'});
    const url = URL.createObjectURL(blob); const a=document.createElement('a'); a.href=url; a.download=`lifelensiq-${Date.now()}.${format==='csv'?'csv':'json'}`; a.click();
  });
}

/* ---------------- Anomalies & Leaderboard ---------------- */
async function loadAnomalies() {
  const list = el('anomalies-list'); if (!list) return; list.innerHTML='<li class="muted">Loading...</li>';
  const evs = await fetchEvents(1000);
  // simple anomaly: long distraction >3h or late night 2-5am
  const anomalies=[];
  const byDay={};
  evs.forEach(ev=>{ const k=localDayKey(ev.ts); if(!byDay[k]) byDay[k]=[]; byDay[k].push(ev); });
  Object.entries(byDay).forEach(([day, dayEvs])=>{
    const distract = dayEvs.filter(ev=> ev.category==='Entertainment'||ev.category==='Timepass').reduce((s,e)=>s+(e.durationSeconds||0),0);
    if (distract > 3*3600) anomalies.push({ title:`Long distraction on ${day}`, detail:`${formatDuration(distract)} of Entertainment/Timepass` });
    const late = dayEvs.filter(ev=>{ const h=new Date(ev.ts).getHours(); return h>=2 && h<5; }).reduce((s,e)=>s+(e.durationSeconds||0),0);
    if (late> 1800) anomalies.push({ title:`Late-night activity ${day}`, detail:`${formatDuration(late)} between 2-5 AM` });
  });
  if (!anomalies.length) list.innerHTML='<li class="muted">No anomalies in recent data.</li>';
  else list.innerHTML = anomalies.map(a=>`<li style="padding:8px 0;border-bottom:1px dashed var(--border)"><strong>${a.title}</strong><br><span class="muted">${a.detail}</span></li>`).join('');
}
async function loadLeaderboard() {
  const list = el('leaderboard-list'); if (!list) return; list.innerHTML='<li class="muted">Loading...</li>';
  const fb=getFirebase(); if (!fb.db) return;
  const period = parseInt(el('leaderboard-period')?.value||'30');
  const cutoff = Date.now() - period*86400000;
  try{
    const snap = await getDocs(collection(fb.db,'leaderboard'));
    const rows = snap.docs.map(d=>d.data()).filter(r=> (r.lastUpdated||r.updatedAt||0) >= cutoff).sort((a,b)=>(b.score||0)-(a.score||0)).slice(0,10);
    if (!rows.length) list.innerHTML='<li class="muted">No leaderboard data</li>';
    else list.innerHTML = rows.map((r,i)=>`<li style="display:flex;justify-content:space-between;padding:6px 0;"><span>#${i+1} ${esc(r.displayName||r.email||(r.uid||'').slice(0,6))}</span><strong>${Number(r.score)||0}</strong></li>`).join('');
  } catch { list.innerHTML='<li class="muted">Failed to load</li>'; }
}

function applyTheme(theme) { document.documentElement.dataset.theme = theme; }
async function initTheme() {
  const { ['lifelensiq_theme']: saved } = await chrome.storage.local.get('lifelensiq_theme');
  applyTheme(saved==='light'?'light':'dark');
}

let authMode = 'login';

function setAuthMode(mode) {
  authMode = mode;
  const toggleBtn = el('toggle-auth-mode-btn');
  const submitBtn = el('signin-btn');
  const forgotBtn = el('forgot-password-btn');
  const ae = el('auth-error');
  if (ae) ae.classList.add('hidden');

  if (mode === 'signup') {
    if (toggleBtn) toggleBtn.textContent = 'Already have an account? Sign in';
    if (submitBtn) submitBtn.textContent = 'Create account with email';
    if (forgotBtn) forgotBtn.style.display = 'none';
  } else {
    if (toggleBtn) toggleBtn.textContent = 'Need an account? Sign up';
    if (submitBtn) submitBtn.textContent = 'Sign in with email';
    if (forgotBtn) forgotBtn.style.display = '';
  }
}

async function runGoogleSignIn() {
  const btn = el('google-signin-btn');
  const label = btn?.querySelector('span');
  const ae = el('auth-error');
  if (ae) {
    ae.classList.add('hidden');
    ae.style.color = '';
  }
  if (btn) btn.disabled = true;
  if (label) label.textContent = 'Signing in…';
  try {
    const token = await new Promise((resolve, reject) => {
      chrome.identity.getAuthToken({ interactive: true }, (authToken) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
        } else if (!authToken) {
          reject(new Error('Google sign-in was cancelled or returned no token.'));
        } else {
          resolve(authToken);
        }
      });
    });

    const credential = GoogleAuthProvider.credential(null, token);
    await signInWithCredential(auth, credential);
    refresh();
    if (authTabMode) {
      const tab = await chrome.tabs.getCurrent();
      if (tab && tab.id != null) chrome.tabs.remove(tab.id);
    }
  } catch (err) {
    console.error('Google sign-in failed:', err);
    const ae = el('auth-error');
    if (ae) {
      ae.textContent = authErrorMessage(err);
      ae.classList.remove('hidden');
      ae.style.color = '#ef4444';
    }
  } finally {
    if (btn) btn.disabled = false;
    if (label) label.textContent = 'Continue with Google';
  }
}

async function main() {
  await initTheme();
  if (authTabMode) document.body.classList.add('auth-tab');
  initTabs();
  el('theme-btn')?.addEventListener('click', async () => {
    const next = document.documentElement.dataset.theme==='light'?'dark':'light';
    applyTheme(next); await chrome.storage.local.set({ ['lifelensiq_theme']: next });
  });
  if (!isFirebaseConfigured()) {
    el('auth-view')?.classList.remove('hidden');
    const ae=el('auth-error'); if(ae){ ae.classList.remove('hidden'); ae.textContent='Firebase not configured. Fill extension/src/shared/firebase-config.js (see README).'; }
    setDot('off'); return;
  }
  const fb = initFirebase(); auth = fb.auth; db = fb.db;

  // Auth mode toggle (Sign in <-> Sign up)
  el('toggle-auth-mode-btn')?.addEventListener('click', () => {
    setAuthMode(authMode === 'login' ? 'signup' : 'login');
  });

  // Forgot / Reset password
  el('forgot-password-btn')?.addEventListener('click', async () => {
    const emailVal = el('email')?.value.trim();
    const ae = el('auth-error');
    if (!emailVal) {
      if (ae) {
        ae.textContent = 'Please enter your email address in the field above first.';
        ae.classList.remove('hidden');
        ae.style.color = '#ef4444';
      }
      return;
    }
    try {
      await sendPasswordResetEmail(auth, emailVal);
      if (ae) {
        ae.textContent = `Password reset link sent to ${emailVal}! Please check your inbox and spam folder.`;
        ae.classList.remove('hidden');
        ae.style.color = '#10b981';
      }
    } catch (err) {
      if (ae) {
        ae.textContent = authErrorMessage(err);
        ae.classList.remove('hidden');
        ae.style.color = '#ef4444';
      }
    }
  });

  const loginForm = el('login-form');
  loginForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const ae = el('auth-error');
    if (ae) {
      ae.classList.add('hidden');
      ae.style.color = '';
    }
    const emailVal = el('email').value.trim();
    const passVal = el('password').value;
    try {
      if (authMode === 'signup') {
        await createUserWithEmailAndPassword(auth, emailVal, passVal);
      } else {
        await signInWithEmailAndPassword(auth, emailVal, passVal);
      }
      loginForm.reset();
      refresh();
      if (authTabMode) {
        const tab = await chrome.tabs.getCurrent();
        if (tab && tab.id != null) chrome.tabs.remove(tab.id);
      }
    } catch (err) {
      const ae = el('auth-error');
      if (ae) {
        ae.textContent = authErrorMessage(err);
        ae.classList.remove('hidden');
        ae.style.color = '#ef4444';
      }
    }
  });

  el('google-signin-btn')?.addEventListener('click', () => {
    if (!authTabMode) {
      chrome.tabs.create({ url: chrome.runtime.getURL('popup/popup.html?auth=google') });
      window.close();
      return;
    }
    runGoogleSignIn();
  });
  el('logout-btn')?.addEventListener('click', async () => { await signOut(auth).catch(()=>{}); refresh(); });
  el('signout-btn')?.addEventListener('click', async () => { await signOut(auth).catch(()=>{}); refresh(); });
  const triggerSync = async (btn) => {
    if (!btn || btn.dataset.syncBusy === '1') return;
    btn.dataset.syncBusy = '1';
    btn.disabled = true;
    try {
      await chrome.runtime.sendMessage({ type: 'syncNow' });
    } catch {}
    if (el('pending-sync')) el('pending-sync').textContent = '…';
    setTimeout(() => {
      btn.dataset.syncBusy = '';
      btn.disabled = false;
      refresh();
    }, 2000);
  };
  el('sync-btn')?.addEventListener('click', (e) => triggerSync(e.currentTarget));
  el('sync-now-btn')?.addEventListener('click', (e) => triggerSync(e.currentTarget));
  el('pause-toggle')?.addEventListener('change', (e) => { const paused=e.target.checked; chrome.runtime.sendMessage({ type:'setPause', paused }).catch(()=>{}); setTimeout(refresh,300); });
  el('dashboard-btn')?.addEventListener('click', () => { chrome.tabs.create({ url: DASHBOARD_URL }); });
  el('options-btn')?.addEventListener('click', () => { chrome.runtime.openOptionsPage(); });
  // focus toggles (both overview and focus tab)
  const focusHandler = async () => {
    const input = el('focus-allowlist')?.value || el('focus-allowlist-popup')?.value || '';
    if (focusActive) await chrome.runtime.sendMessage({ type:'stopFocus' }).catch(()=>{});
    else { const allowlist=input.split(',').map(d=>d.trim()).filter(Boolean); await chrome.runtime.sendMessage({ type:'startFocus', allowlist }).catch(()=>{}); }
    refreshFocus();
  };
  el('focus-toggle')?.addEventListener('click', focusHandler);
  el('focus-toggle-popup')?.addEventListener('click', focusHandler);
  el('pomo-toggle')?.addEventListener('click', pomoToggle);
  el('pomo-toggle-popup')?.addEventListener('click', pomoToggle);
  el('pomo-reset')?.addEventListener('click', pomoReset);
  el('pomo-reset-popup')?.addEventListener('click', pomoReset);
  // timeline filters
  el('timeline-search')?.addEventListener('input', () => renderTimeline(cachedEvents||[]));
  el('timeline-type')?.addEventListener('change', () => renderTimeline(cachedEvents||[]));
  el('timeline-date')?.addEventListener('change', () => renderTimeline(cachedEvents||[]));
  el('timeline-clear')?.addEventListener('click', ()=>{ if(el('timeline-search')) el('timeline-search').value=''; if(el('timeline-type')) el('timeline-type').value=''; renderTimeline(cachedEvents||[]); });
  el('trends-range')?.addEventListener('change', loadTrends);
  el('heatmap-days')?.addEventListener('change', renderHeatmap);
  el('leaderboard-period')?.addEventListener('change', loadLeaderboard);
  // settings
  el('add-override-btn')?.addEventListener('click', async ()=>{
    const domain = el('override-domain').value.trim().toLowerCase().replace(/^www\./,''); const category = el('override-category').value; if(!domain) return;
    const fb2=getFirebase(); const ref=doc(fb2.db,'users',fb2.auth.currentUser.uid,'settings','profile'); const snap=await getDoc(ref); const data=snap.exists()?snap.data():{}; const next={...(data.domainCategories||{}), [domain]:category};
    await setDoc(ref,{domainCategories:next, updatedAt:Date.now()},{merge:true}); await chrome.storage.local.set({categoryOverrides:next}); el('override-domain').value=''; loadSettingsTab();
  });
  el('save-target-btn')?.addEventListener('click', async ()=>{
    const v=Math.max(0, Number(el('focus-target').value)||0);
    const fb2=getFirebase(); await setDoc(doc(fb2.db,'users',fb2.auth.currentUser.uid,'settings','profile'),{focusTargetMinutes:v, updatedAt:Date.now()},{merge:true});
    const s=el('target-status'); if(s){ s.textContent='Saved'; setTimeout(()=>s.textContent='',2000); }
  });
  el('delete-all-btn')?.addEventListener('click', async ()=>{
    if(!confirm('Delete ALL your data?')) return;
    const fb2=getFirebase(); const q=query(collection(fb2.db,'users',fb2.auth.currentUser.uid,'events'), orderBy('ts'), limit(450));
    let snap = await getDocs(q); while(!snap.empty){ const batch=writeBatch(fb2.db); snap.docs.forEach(d=>batch.delete(d.ref)); await batch.commit(); snap = await getDocs(q); }
    await deleteDoc(doc(fb2.db,'users',fb2.auth.currentUser.uid,'settings','profile')).catch(()=>{});
    alert('All data deleted');
  });
  initExportTab(); loadManualTab();
  auth.onAuthStateChanged(() => refresh());
  refresh(); await initPomodoro(); await refreshFocus(); renderWeeklyNudge();
  if (authTabMode) runGoogleSignIn();
  liveTick = setInterval(()=>{ refresh(); renderWeeklyNudge(); },30000);
}

window.addEventListener('unload', () => { if(liveTick) clearInterval(liveTick); });
main();
