import { initFirebase, initAuth } from './shared/firebase.js';
import { classify, classifyYouTubeTitle, SHORT_URL_RE, CATEGORIES } from './shared/categories.js';
import { buildEvent, makeEventId } from './shared/schema.js';
import { getAuth, onAuthStateChanged } from 'firebase/auth/web-extension';
import { getFirestore, writeBatch, doc, getDoc, setDoc, onSnapshot } from 'firebase/firestore';

const SESSION_KEY = 'lifelensiq_session';
const BUFFER_KEY = 'lifelensiq_buffer';
const META_KEY = 'lifelensiq_meta';
const PAUSE_KEY = 'lifelensiq_paused';
const LAST_SYNC_KEY = 'lifelensiq_last_sync';
const FOCUS_KEY = 'lifelensiq_focus';
const OVERRIDES_KEY = 'categoryOverrides';

const MIN_SEGMENT_MS = 5000;
const MERGE_GAP_MS = 120000;
const IDLE_THRESHOLD_SECONDS = 120;
const TICK_MINUTES = 1;
const MAX_BUFFER = 1000;
const BATCH_SIZE = 450;
const MAX_SESSION_MS = 4 * 60 * 60 * 1000; // 4h hard cap
const WRITING_DOMAINS = ['docs.google.com', 'office.com', 'live.com', 'onedrive.com'];

let auth = null;
let db = null;
let authReady = false;
let currentUser = null;
let syncFailures = 0;
let lastSyncAttempt = 0;
let quotaBlockedUntil = 0;
let lastSyncError = '';
let unsubscribeSettings = null;
let flushQueue = Promise.resolve();
let syncQueue = Promise.resolve();
let bufferLock = Promise.resolve();
let sessionLock = Promise.resolve();

// Serialize every read-modify-write of the pending-events buffer. Without this,
// a sync that snapshots the buffer can overwrite events that were appended
// while its network commit was in flight (silent data loss).
function withBufferLock(fn) {
  const run = bufferLock.then(fn, fn);
  bufferLock = run.then(
    () => {},
    () => {}
  );
  return run;
}

// Same idea for the live session: flushing (read+clear) must not interleave
// with title/shorts/typing updates, or a flushed session gets resurrected and
// the same wall-clock time is counted twice.
function withSessionLock(fn) {
  const run = sessionLock.then(fn, fn);
  sessionLock = run.then(
    () => {},
    () => {}
  );
  return run;
}

/* ---------------- storage helpers ---------------- */

async function getSession() {
  return (await chrome.storage.local.get(SESSION_KEY))[SESSION_KEY] || null;
}
async function setSession(s) {
  await chrome.storage.local.set({ [SESSION_KEY]: s });
}
async function clearSession() {
  await chrome.storage.local.remove(SESSION_KEY);
}
async function getBuffer() {
  return (await chrome.storage.local.get(BUFFER_KEY))[BUFFER_KEY] || [];
}
async function setBuffer(b) {
  await chrome.storage.local.set({ [BUFFER_KEY]: b.slice(-MAX_BUFFER) });
}
async function safeSetBuffer(b) {
  try {
    await setBuffer(b);
  } catch {
    try {
      await setBuffer(b.slice(-2000));
    } catch {
      await chrome.storage.local.remove(BUFFER_KEY);
    }
  }
}
async function getOverrides() {
  return (await chrome.storage.local.get(OVERRIDES_KEY))[OVERRIDES_KEY] || {};
}
async function getPaused() {
  return Boolean((await chrome.storage.local.get(PAUSE_KEY))[PAUSE_KEY]);
}
async function setLastSyncTs() {
  await chrome.storage.local.set({ [LAST_SYNC_KEY]: Date.now() });
}

/* ---------------- focus mode ---------------- */

async function getFocus() {
  return (await chrome.storage.local.get(FOCUS_KEY))[FOCUS_KEY] || { active: false, allowlist: [], startTs: 0 };
}
async function setFocus(f) {
  await chrome.storage.local.set({ [FOCUS_KEY]: f });
}
function isFocusBlocked(domain, focus) {
  if (!focus || !focus.active || !domain) return false;
  const list = focus.allowlist || [];
  return !list.some((d) => domain === d || domain.endsWith('.' + d));
}

/* ---------------- url helpers ---------------- */

function parseDomain(url) {
  try {
    const u = new URL(url);
    return u.hostname.replace(/^www\./, '').toLowerCase();
  } catch {
    return '';
  }
}
function parsePath(url) {
  try {
    return new URL(url).pathname;
  } catch {
    return '';
  }
}
function isPdfUrl(url) {
  return /\.pdf($|\?)/i.test(url) || /^file:\/\/.*\.pdf$/i.test(url);
}
function isHttp(url) {
  return /^https?:/i.test(url);
}

/* ---------------- segment lifecycle ---------------- */

function openSegment(tab) {
  const domain = parseDomain(tab.url);
  const path = parsePath(tab.url);
  const s = {
    eventId: makeEventId(),
    tabId: tab.id,
    domain,
    path,
    title: tab.title || '',
    eventType: 'tab_active',
    category: null, // Will be classified in flushSegment with overrides
    startTs: Date.now(),
    lastTs: Date.now(),
    typingBursts: 0,
    shorts: { views: 0, seconds: 0, lastUrl: '' },
    device: 'extension',
    userId: currentUser?.uid || '', // Capture userId at segment start
  };
  if (isPdfUrl(tab.url)) {
    s.eventType = 'pdf_view';
  } else if (SHORT_URL_RE.test(tab.url)) {
    s.eventType = 'short_video';
    s.category = CATEGORIES.SHORT_VIDEO;
    s.shorts.views = 1;
    s.shorts.lastUrl = tab.url;
  } else if (WRITING_DOMAINS.includes(domain)) {
    s.eventType = 'writing_session';
  }
  // Category will be classified in flushSegment with latest overrides
  return s;
}

async function flushSegment() {
  flushQueue = flushQueue.then(() => _flushSegment());
  return flushQueue;
}

async function _flushSegment() {
  let s = null;
  await withSessionLock(async () => {
    s = await getSession();
    if (s) await clearSession();
  });
  if (!s) return;
  const now = Date.now();
  const endTs = Math.min(now, (s.lastTs || s.startTs) + 120000);
  const durationMs = endTs - s.startTs;
  if (durationMs < MIN_SEGMENT_MS) return;
  s.lastTs = endTs;
  // Use YouTube title classifier for YouTube URLs to properly categorize tutorials/lectures
  if (s.domain === 'youtube.com' && s.title) {
    const ytCategory = classifyYouTubeTitle(s.title);
    if (ytCategory) s.category = ytCategory;
  }
  if (!s.category) {
    s.category = classify(s.domain, s.path, await getOverrides());
  }
  if (s.eventType === 'pdf_view' && (s.category === CATEGORIES.OTHER || !s.category)) {
    s.category = CATEGORIES.STUDY;
  }
  if (s.eventType === 'short_video') {
    s.shorts.seconds = Math.round(durationMs / 1000);
  }
  if (!s.userId) return; // Discard events without valid userId
  const focus = await getFocus();
  s.focus = Boolean(focus.active && !isFocusBlocked(s.domain, focus));
  const ev = buildEvent(s);
  await withBufferLock(async () => {
    const buffer = await getBuffer();

    const last = buffer[buffer.length - 1];
    const sameSite =
      last &&
      last.domain === ev.domain &&
      last.eventType === ev.eventType &&
      last.category === ev.category &&
      last.tabId === ev.tabId &&
      last.userId === ev.userId &&
      last.endTs &&
      ev.ts >= last.ts &&
      ev.ts - last.endTs <= MERGE_GAP_MS;

    if (sameSite) {
      last.endTs = ev.endTs;
      last.durationSeconds = Math.max(0, Math.round((ev.endTs - last.ts) / 1000));
      last.title = ev.title || last.title;
      last.path = ev.path || last.path;
    } else {
      buffer.push(ev);
    }
    await safeSetBuffer(buffer);
  });
  await chrome.storage.local.set({ lastEventTs: now });
}

async function startSegmentForTab(tabId) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || !tab.url || !(isHttp(tab.url) || isPdfUrl(tab.url))) return null;
  const focus = await getFocus();
  const domain = parseDomain(tab.url);
  if (isFocusBlocked(domain, focus)) {
    await chrome.tabs
      .update(tabId, {
        url: chrome.runtime.getURL(`focus.html?domain=${encodeURIComponent(domain)}`),
      })
      .catch(() => {});
    return null;
  }
  const s = openSegment(tab);
  await withSessionLock(() => setSession(s));
  return s;
}

async function onTabChanged(tabId) {
  // Tab activations and background tab updates (reloads, push-title changes)
  // fire even when this browser has no desktop focus — never start a session
  // from them in that state, or the same wall-clock gets stored twice across
  // multiple browsers.
  if (!(await browserFocused())) {
    await flushSegment();
    return;
  }
  await flushSegment();
  if (await getPaused()) return;
  await startSegmentForTab(tabId);
}

/* ---------------- capture: tick ---------------- */

// True only while one of THIS browser's windows holds desktop focus. With two
// browsers installed, only the focused one may track time, or both keep
// counting their last active tab and the same wall-clock gets stored twice.
async function browserFocused() {
  try {
    const win = await chrome.windows.getLastFocused({ populate: false });
    if (win && typeof win.focused === 'boolean') return win.focused;
    const cur = await chrome.windows.getCurrent({ populate: false });
    return Boolean(cur && cur.focused);
  } catch {
    return false; // accuracy-first: don't keep counting when we cannot tell
  }
}

async function tick() {
  try {
    if (!authReady) await init();
    if (await getPaused()) {
      await flushSegment();
    } else {
      const idleState = await chrome.idle.queryState(IDLE_THRESHOLD_SECONDS);
      if (idleState === 'idle') {
        await flushSegment();
      } else if (!(await browserFocused())) {
        // Not the focused browser (or not focused at all) — never extend time here.
        await flushSegment();
      } else {
        const tabs = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
        const tab = tabs[0];
        if (tab && tab.url && (isHttp(tab.url) || isPdfUrl(tab.url))) {
          const focus = await getFocus();
          const domain = parseDomain(tab.url);
          if (isFocusBlocked(domain, focus)) {
            await chrome.tabs.update(tab.id, { url: chrome.runtime.getURL(`focus.html?domain=${encodeURIComponent(domain)}`) }).catch(()=>{});
            await flushSegment();
            return;
          }
          let s = await getSession();
          if (!s || s.tabId !== tab.id) {
            await flushSegment();
            s = await startSegmentForTab(tab.id);
          }
          if (s) {
            // Hard cap: force flush if session exceeds 4h (prevents overnight runaway)
            if (Date.now() - s.startTs > MAX_SESSION_MS) {
              await flushSegment();
            } else {
              if (isPdfUrl(tab.url) && s.eventType === 'tab_active') {
                s.eventType = 'pdf_view';
              }
              if (SHORT_URL_RE.test(tab.url)) {
                if (s.eventType !== 'short_video') {
                  await flushSegment();
                  s = await startSegmentForTab(tab.id);
                  if (s) {
                    s.eventType = 'short_video';
                    s.category = CATEGORIES.SHORT_VIDEO;
                    s.shorts.views = 1;
                    s.shorts.lastUrl = tab.url;
                  }
                } else if (s.shorts.lastUrl !== tab.url) {
                  s.shorts.views += 1;
                  s.shorts.lastUrl = tab.url;
                }
              }
              if (s) {
                s.title = tab.title || s.title;
                s.lastTs = Date.now();
                await withSessionLock(async () => {
                  const cur = await getSession();
                  // Session was flushed/replaced while we were working — don't resurrect it.
                  if (!cur || cur.eventId !== s.eventId) return;
                  cur.title = s.title || cur.title;
                  cur.lastTs = s.lastTs;
                  cur.eventType = s.eventType;
                  cur.category = s.category;
                  cur.shorts = {
                    ...cur.shorts,
                    ...s.shorts,
                    views: Math.max(cur.shorts?.views || 0, s.shorts?.views || 0),
                  };
                  await setSession(cur);
                });
              }
            }
          }
        }
      }
    }
    await syncBuffer();
  } catch (err) {
    console.warn('LifeLensIQ tick failed:', err);
  }
}

/* ---------------- content script messages ---------------- */

async function handleShortView(tabId, url) {
  if (await getPaused()) return;
  if (!(await browserFocused())) return;
  await withSessionLock(async () => {
    const s = await getSession();
    if (!s || s.tabId !== tabId) return;
    if (s.shorts.lastUrl === url) return;
    s.shorts.lastUrl = url;
    s.shorts.views += 1;
    s.eventType = 'short_video';
    s.category = CATEGORIES.SHORT_VIDEO;
    s.lastTs = Date.now();
    await setSession(s);
  });
}

async function handleTypingBurst(tabId, count) {
  if (await getPaused()) return;
  if (!(await browserFocused())) return;
  await withSessionLock(async () => {
    const s = await getSession();
    if (!s || s.tabId !== tabId) return;
    s.typingBursts += count;
    if (WRITING_DOMAINS.includes(s.domain)) {
      s.eventType = 'writing_session';
    }
    s.lastTs = Date.now();
    await setSession(s);
  });
}

async function recordPomodoro(minutes, cycles) {
  if (!currentUser) return;
  const now = Date.now();
  const session = {
    eventId: makeEventId(),
    userId: currentUser.uid,
    domain: 'pomodoro',
    path: '/pomodoro',
    title: `Pomodoro ×${cycles}`,
    eventType: 'POMODORO',
    category: CATEGORIES.STUDY,
    startTs: now - minutes * 60000,
    lastTs: now,
    typingBursts: 0,
    shorts: { views: 0, seconds: 0, lastUrl: '' },
    focus: true,
  };
  const ev = buildEvent(session);
  await withBufferLock(async () => {
    const buffer = await getBuffer();
    buffer.push(ev);
    await safeSetBuffer(buffer);
  });
  await syncBuffer();
}

/* ---------------- firestore sync ---------------- */

function syncBuffer() {
  syncQueue = syncQueue.then(() => _syncBuffer()).catch((err) => {
    console.warn('LifeLensIQ sync failed', err);
  });
  return syncQueue;
}

async function _syncBuffer() {
  if (!currentUser || !db) return;
  // Quota exhausted: stop hammering Firestore, keep buffering locally.
  if (Date.now() < quotaBlockedUntil) return;
  const bufferAll = await getBuffer();
  if (!bufferAll.length) {
    syncFailures = 0;
    lastSyncError = '';
    return;
  }
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    syncFailures = Math.max(1, syncFailures);
    lastSyncAttempt = Date.now();
    return;
  }

  const backoffMs = Math.min(syncFailures, 5) * 60 * 1000;
  if (Date.now() - lastSyncAttempt < backoffMs) return;
  lastSyncAttempt = Date.now();

  const uid = currentUser.uid;

  // Never write events captured under another account (account switched
  // locally) to the current user's Firestore path — drop them.
  let buffer = bufferAll.filter((e) => !e.userId || e.userId === uid);
  if (buffer.length !== bufferAll.length) {
    await withBufferLock(async () => {
      const fresh = await getBuffer();
      const kept = fresh.filter((e) => !e.userId || e.userId === uid);
      await safeSetBuffer(kept);
    });
    broadcastSyncStatus(buffer.length);
  }

  const chunks = [];
  for (let i = 0; i < buffer.length; i += BATCH_SIZE) {
    chunks.push(buffer.slice(i, i + BATCH_SIZE));
  }

  const committedIds = [];
  for (const chunk of chunks) {
    const batch = writeBatch(db);
    for (const ev of chunk) {
      batch.set(doc(db, 'users', uid, 'events', ev.id), ev);
    }
    try {
      await batch.commit();
      committedIds.push(...chunk.map((e) => e.id));
    } catch (err) {
      if (err.code === 'resource-exhausted') {
        // Quota exceeded: prune the chunks that did commit so they are not
        // re-sent, then pause syncs for a while instead of retrying every tick.
        syncFailures = 0; // Don't count quota errors as failures
        lastSyncError = 'quota';
        quotaBlockedUntil = Date.now() + 15 * 60 * 1000;
        if (committedIds.length) {
          await withBufferLock(async () => {
            const fresh = await getBuffer();
            await safeSetBuffer(fresh.filter((e) => !committedIds.includes(e.id)));
          });
        }
        return; // Will retry after the pause
      }
      syncFailures += 1;
      lastSyncError = err.code || 'error';
      console.warn('LifeLensIQ sync chunk failed', err);
      break;
    }
  }

  if (committedIds.length) {
    let remainingCount = 0;
    await withBufferLock(async () => {
      // Re-read: events may have been appended while the commit was in flight.
      const fresh = await getBuffer();
      const remaining = fresh.filter((e) => !committedIds.includes(e.id));
      remainingCount = remaining.length;
      await safeSetBuffer(remaining);
    });
    syncFailures = 0;
    lastSyncError = '';
    quotaBlockedUntil = 0;
    lastSyncAttempt = 0;
    await setLastSyncTs();
    broadcastSyncStatus(remainingCount); // Send actual pending count
  }
}

function broadcastSyncStatus(pending = 0) {
  try {
    chrome.runtime
      .sendMessage({ type: 'syncStatus', pending })
      .catch(() => {});
  } catch {}
}

/* ---------------- init & listeners ---------------- */

let initPromise = null;
function init() {
  if (!initPromise) {
    initPromise = (async () => {
      try {
        const fb = initFirebase();
        auth = fb.auth;
        db = fb.db;
        await initAuth(auth);
        onAuthStateChanged(auth, (user) => {
          currentUser = user;
          if (user) {
            ensureSettingsDoc(user);
            loadOverrides(user);
            listenForOverrides(user); // Real-time overrides updates
          }
        });
        authReady = true;
        syncBuffer();
      } catch (err) {
        console.warn('LifeLensIQ firebase init failed:', err.message);
        initPromise = null;
      }
    })();
  }
  return initPromise;
}

async function ensureSettingsDoc(user) {
  const ref = doc(db, 'users', user.uid, 'settings', 'profile');
  const snap = await getDoc(ref).catch(() => null);
  if (snap && snap.exists()) return;
  await setDoc(ref, {
    email: user.email,
    createdAt: Date.now(),
    domainCategories: {},
    updatedAt: Date.now(),
  }).catch(() => {});
}

async function loadOverrides(user) {
  const ref = doc(db, 'users', user.uid, 'settings', 'profile');
  const snap = await getDoc(ref).catch(() => null);
  if (snap && snap.exists()) {
    const data = snap.data();
    if (data.domainCategories) {
      await chrome.storage.local.set({ [OVERRIDES_KEY]: data.domainCategories });
    }
  }
}

function listenForOverrides(user) {
  if (unsubscribeSettings) unsubscribeSettings();
  const ref = doc(db, 'users', user.uid, 'settings', 'profile');
  unsubscribeSettings = onSnapshot(ref, (snap) => {
    if (snap.exists()) {
      const data = snap.data();
      if (data.domainCategories) {
        chrome.storage.local.set({ [OVERRIDES_KEY]: data.domainCategories });
      }
    }
  });
}

chrome.runtime.onInstalled.addListener(() => {
  init();
  chrome.storage.local.get(META_KEY).then((res) => {
    if (!res[META_KEY]) {
      chrome.storage.local.set({ [META_KEY]: { installedAt: Date.now(), version: chrome.runtime.getManifest().version } });
    }
  });
});

chrome.runtime.onStartup.addListener(() => {
  flushSegment().catch(() => {});
  init();
});

chrome.tabs.onRemoved.addListener((tabId) => {
  getSession().then((s) => {
    if (s && s.tabId === tabId) return flushSegment().catch(() => {});
  });
});

chrome.alarms.create('tick', { periodInMinutes: TICK_MINUTES });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'tick') tick();
});

chrome.tabs.onActivated.addListener(({ tabId }) => {
  onTabChanged(tabId);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.url || changeInfo.status === 'loading') {
    onTabChanged(tabId);
  } else if (changeInfo.title && tab) {
    withSessionLock(async () => {
      const s = await getSession();
      if (s && s.tabId === tabId) {
        s.title = tab.title || s.title;
        await setSession(s);
      }
    });
  }
});

chrome.idle.onStateChanged.addListener(async (state) => {
  if (state === 'idle') {
    flushSegment();
  } else if (state === 'active') {
    if (await getPaused()) return;
    // OS-wide activity (typing in Word, etc.) must not start browser tracking
    // unless this browser actually has focus.
    if (!(await browserFocused())) return;
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
    if (tabs.length > 0) {
      const s = await getSession();
      if (!s || s.tabId !== tabs[0].id) {
        await flushSegment();
        startSegmentForTab(tabs[0].id).catch(() => {});
      }
    }
  }
});

chrome.windows.onFocusChanged.addListener(async (windowId) => {
  if (windowId === chrome.windows.WINDOW_ID_NONE) {
    flushSegment().catch(() => {});
  } else {
    if (await getPaused()) return;
    const tabs = await chrome.tabs.query({ active: true, windowId }).catch(() => []);
    if (tabs.length > 0) {
      const s = await getSession();
      if (!s || s.tabId !== tabs[0].id) {
        await flushSegment();
        startSegmentForTab(tabs[0].id).catch(() => {});
      }
    }
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'short_view' && sender.tab) {
    handleShortView(sender.tab.id, msg.url);
  } else if (msg.type === 'typing_burst' && sender.tab) {
    handleTypingBurst(sender.tab.id, msg.count || 1);
  } else if (msg.type === 'syncNow') {
    init().then(syncBuffer);
  } else if (msg.type === 'getState') {
    (async () => {
      const [paused, session, lastSyncTs, buffer] = await Promise.all([
        getPaused(),
        getSession(),
        chrome.storage.local.get(LAST_SYNC_KEY).then((r) => r[LAST_SYNC_KEY] || null),
        getBuffer(),
      ]);
      const online = typeof navigator === 'undefined' ? true : navigator.onLine;
      const ev = session ? buildEvent(session) : null;
      sendResponse({
        paused,
        online,
        pending: buffer.length,
        lastSyncTs,
        lastSyncError,
        session: session
          ? {
              domain: session.domain,
              title: session.title,
              eventType: session.eventType,
              category: session.category,
              startTs: session.startTs,
              durationSeconds: ev ? ev.durationSeconds : 0,
            }
          : null,
      });
    })();
    return true;
  } else if (msg.type === 'setPause') {
    chrome.storage.local.set({ [PAUSE_KEY]: Boolean(msg.paused) });
    if (msg.paused) flushSegment();
    sendResponse({ ok: true });
  } else if (msg.type === 'getFocusState') {
    getFocus().then((f) =>
      sendResponse({ active: Boolean(f.active), allowlist: f.allowlist || [], startTs: f.startTs || 0 })
    );
    return true;
  } else if (msg.type === 'startFocus') {
    (async () => {
      const list = (msg.allowlist || [])
        .map((d) => String(d).trim().toLowerCase().replace(/^www\./, ''))
        .filter(Boolean);
      const cur = await getFocus();
      const startTs = cur.active ? cur.startTs : Date.now();
      await setFocus({ active: true, allowlist: list, startTs });
      // Immediately block already-open tabs that are not allowlisted
      try {
        const tabs = await chrome.tabs.query({});
        const focus = { active: true, allowlist: list };
        for (const tab of tabs) {
          if (tab.url && isHttp(tab.url)) {
            const domain = parseDomain(tab.url);
            if (domain && isFocusBlocked(domain, focus)) {
              chrome.tabs.update(tab.id, { url: chrome.runtime.getURL(`focus.html?domain=${encodeURIComponent(domain)}`) }).catch(()=>{});
            }
          }
        }
        // Also flush current session if it was on a now-blocked domain
        const s = await getSession();
        if (s && isFocusBlocked(s.domain, focus)) await flushSegment();
      } catch {}
      sendResponse({ ok: true });
    })();
    return true;
  } else if (msg.type === 'stopFocus') {
    (async () => {
      const cur = await getFocus();
      await setFocus({ active: false, allowlist: cur.allowlist || [], startTs: 0 });
      sendResponse({ ok: true });
    })();
    return true;
  } else if (msg.type === 'pomodoroDone') {
    recordPomodoro(msg.minutes || 25, msg.cycles || 1).then(() => sendResponse({ ok: true }));
    return true;
  } else if (msg.type === 'YOUTUBE_TITLE_CHANGED') {
    (async () => {
      const tabId = msg.tabId || sender.tab?.id;
      const title = msg.title;
      const url = msg.url;
      if (!tabId || !title) {
        sendResponse({ ok: false, category: null });
        return;
      }
      // A background browser auto-playing YouTube must not create sessions.
      if (!(await browserFocused())) {
        sendResponse({ ok: true, category: null });
        return true;
      }

      // Ignore Shorts
      if (url.includes('/shorts/') || url.includes('/shorts?') || url.includes('/reel/') || url.includes('/reels/')) {
        sendResponse({ ok: true, category: null });
        return;
      }

      const category = classifyYouTubeTitle(title);
      if (!category) {
        sendResponse({ ok: true, category: null });
        return;
      }

      // Get current session for this tab
      const s = await getSession();
      if (s && s.tabId === tabId && s.domain === 'youtube.com') {
        // Check if category changed
        if (s.category !== category) {
          // Flush current session and start new one with new category
          await flushSegment();
          const s2 = await startSegmentForTab(tabId);
          if (s2) {
            // Force category to the classified one
            s2.category = category;
            await withSessionLock(async () => {
              const cur = await getSession();
              if (cur && cur.eventId === s2.eventId) await setSession(s2);
            });
          }
        }
      }
      sendResponse({ ok: true, category });
    })();
    return true;
  }
  sendResponse({ ok: true });
  return false;
});

init();