// background.js: MV3 service worker (a background script on Firefox).
//
// Two jobs:
//
// 1. Saving loose files. Every save goes through chrome.downloads rather
//    than an <a download> click inside WhatsApp Web, which is what lets the
//    extension save many files back to back without Chrome's "this site is
//    trying to download multiple files" prompt. A service worker has no
//    reliable URL.createObjectURL(), so the page sends base64 and we hand
//    Chrome a data: URL. Each save is followed until it completes and its
//    size on disk is checked against what was sent.
//
// 2. Persistent state in chrome.storage.local: download history, the set of
//    files already saved (so later runs can skip them), and the queue of an
//    unfinished run so it can be resumed after the tab or browser closes.
//    Keeping all writes here gives a single writer even with several tabs.

const downloads = chrome.downloads;
const storage = chrome.storage.local;

const KEY_HISTORY = 'wamd_history';
const KEY_SEEN = 'wamd_seen';
const KEY_JOB = 'wamd_job';

const HISTORY_LIMIT = 100;
const SEEN_LIMIT = 250000;
const DOWNLOAD_SETTLE_TIMEOUT_MS = 5 * 60 * 1000;

// --- Download tracking -----------------------------------------------------

const settleWaiters = new Map(); // downloadId -> resolve(delta-ish state)

downloads.onChanged.addListener((delta) => {
  const waiter = settleWaiters.get(delta.id);
  if (!waiter || !delta.state) return;
  const state = delta.state.current;
  if (state === 'complete' || state === 'interrupted') {
    settleWaiters.delete(delta.id);
    waiter(state);
  }
});

async function findDownload(id) {
  const [item] = await downloads.search({ id });
  return item || null;
}

function waitForSettled(id) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      settleWaiters.delete(id);
      resolve('timeout');
    }, DOWNLOAD_SETTLE_TIMEOUT_MS);

    settleWaiters.set(id, (state) => { clearTimeout(timer); resolve(state); });

    // The download may already have finished before the listener was set.
    findDownload(id).then((item) => {
      if (!item || !settleWaiters.has(id)) return;
      if (item.state === 'complete' || item.state === 'interrupted') {
        settleWaiters.delete(id);
        clearTimeout(timer);
        resolve(item.state);
      }
    }).catch(() => {});
  });
}

function base64DecodedLength(b64) {
  const len = b64.length;
  if (!len) return 0;
  const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  return Math.floor(len * 3 / 4) - padding;
}

// Only relative paths inside the Downloads folder. chrome.downloads rejects
// anything else too, but failing here gives a clearer error.
function isSafeRelativePath(p) {
  if (typeof p !== 'string' || !p || p.length > 1024) return false;
  if (p.startsWith('/') || p.startsWith('\\') || /^[a-z]:/i.test(p)) return false;
  return !p.split(/[\\/]/).some(seg => seg === '..' || seg === '.');
}

async function saveFile({ base64, filename, mime }) {
  if (!isSafeRelativePath(filename)) return { ok: false, error: 'invalid filename' };
  if (typeof base64 !== 'string' || !base64) return { ok: false, error: 'missing file data' };

  const expected = base64DecodedLength(base64);
  const id = await downloads.download({
    url: `data:${mime || 'application/octet-stream'};base64,${base64}`,
    filename,
    saveAs: false,
    conflictAction: 'uniquify'
  });

  const state = await waitForSettled(id);
  const item = await findDownload(id).catch(() => null);

  if (state === 'interrupted') {
    return { ok: false, error: `download interrupted (${item?.error || 'unknown reason'})` };
  }
  if (state === 'timeout') {
    // It may still finish; report it as saved but not verified.
    return { ok: true, verified: false, note: 'still in progress when checked' };
  }

  const onDisk = item && item.fileSize > 0 ? item.fileSize
    : item && item.bytesReceived > 0 ? item.bytesReceived : -1;
  if (onDisk < 0) return { ok: true, verified: false, note: 'size not reported' };
  if (onDisk !== expected) {
    return { ok: false, error: `size mismatch on disk (${onDisk} of ${expected} bytes)` };
  }
  return { ok: true, verified: true, path: item.filename || '' };
}

// --- Storage ---------------------------------------------------------------

// Serialise read-modify-write sequences so concurrent requests from several
// tabs or a fast stream of progress updates never lose each other's writes.
let storageChain = Promise.resolve();
function exclusive(fn) {
  const next = storageChain.then(fn, fn);
  storageChain = next.catch(() => {});
  return next;
}

async function readKey(key, fallback) {
  const got = await storage.get(key);
  return got[key] ?? fallback;
}

let seenCache = null; // Set<string>, lazily loaded; dropped when the worker sleeps.

async function loadSeen() {
  if (!seenCache) {
    const list = await readKey(KEY_SEEN, []);
    seenCache = new Set(Array.isArray(list) ? list : []);
  }
  return seenCache;
}

// The seen list can hold hundreds of thousands of keys, and storing it means
// serialising the whole array. Several adds that arrive while a write is
// running are folded into the next single write instead of one each.
let seenWriteQueued = null;
let seenWriteRunning = Promise.resolve();

function persistSeen() {
  if (!seenWriteQueued) {
    // catch() first so one failed write does not block every later one.
    seenWriteQueued = seenWriteRunning.catch(() => {}).then(async () => {
      seenWriteQueued = null;
      const snapshot = [...seenCache];
      seenWriteRunning = storage.set({ [KEY_SEEN]: snapshot });
      await seenWriteRunning;
    });
  }
  return seenWriteQueued;
}

function sanitizeKeys(keys) {
  return Array.isArray(keys)
    ? keys.filter(k => typeof k === 'string' && k.length > 0 && k.length < 300)
    : [];
}

function sanitizeHistoryEntry(e) {
  if (!e || typeof e !== 'object') return null;
  const num = (x) => (Number.isFinite(x) && x >= 0 ? Math.floor(x) : 0);
  return {
    at: num(e.at) || Date.now(),
    chats: Array.isArray(e.chats) ? e.chats.slice(0, 50).map(s => String(s).slice(0, 120)) : [],
    status: ['complete', 'stopped', 'failed'].includes(e.status) ? e.status : 'complete',
    saved: num(e.saved),
    verified: num(e.verified),
    failed: num(e.failed),
    duplicates: num(e.duplicates),
    skippedSeen: num(e.skippedSeen),
    bytes: num(e.bytes),
    zip: !!e.zip,
    durationMs: num(e.durationMs)
  };
}

const rpcHandlers = {
  async 'seen:filter'({ keys }) {
    const seen = await loadSeen();
    return { keys: sanitizeKeys(keys).filter(k => seen.has(k)) };
  },

  async 'seen:add'({ keys }) {
    const added = await exclusive(async () => {
      const seen = await loadSeen();
      let changed = false;
      for (const k of sanitizeKeys(keys)) {
        // Re-insert so the most recent keys survive trimming.
        if (seen.delete(k) === false) changed = true;
        seen.add(k);
      }
      if (seen.size > SEEN_LIMIT) {
        const drop = seen.size - SEEN_LIMIT;
        let i = 0;
        for (const k of seen) { if (i++ >= drop) break; seen.delete(k); }
        changed = true;
      }
      return changed;
    });
    // Resolve once the keys are on disk, without holding the storage lock
    // (and every other request) for the length of a large write.
    if (added) await persistSeen();
    return { size: seenCache.size };
  },

  'seen:clear'() {
    return exclusive(async () => {
      seenCache = new Set();
      await (seenWriteQueued || Promise.resolve()).catch(() => {});
      await seenWriteRunning.catch(() => {});
      await storage.remove(KEY_SEEN);
      return {};
    });
  },

  async 'seen:count'() {
    return { size: (await loadSeen()).size };
  },

  async 'history:get'() {
    return { history: await readKey(KEY_HISTORY, []) };
  },

  'history:add'({ entry }) {
    return exclusive(async () => {
      const clean = sanitizeHistoryEntry(entry);
      if (!clean) return {};
      const history = await readKey(KEY_HISTORY, []);
      history.unshift(clean);
      await storage.set({ [KEY_HISTORY]: history.slice(0, HISTORY_LIMIT) });
      return {};
    });
  },

  'history:clear'() {
    return exclusive(async () => { await storage.remove(KEY_HISTORY); return {}; });
  },

  async 'job:get'() {
    return { job: await readKey(KEY_JOB, null) };
  },

  'job:save'({ job }) {
    return exclusive(async () => {
      if (!job || typeof job !== 'object' || !Array.isArray(job.chats)) {
        return { error: 'invalid job' };
      }
      // Never persist a ZIP password, even if a caller sends one.
      if (job.opts?.pack) delete job.opts.pack.zipPassword;
      await storage.set({ [KEY_JOB]: job });
      return {};
    });
  },

  'job:clear'({ id } = {}) {
    return exclusive(async () => {
      // Only clear the job the caller owns, so a finished run in one tab
      // cannot wipe a newer queue saved by another.
      const current = await readKey(KEY_JOB, null);
      if (current && id && current.id !== id) return { cleared: false };
      await storage.remove(KEY_JOB);
      return { cleared: true };
    });
  }
};

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  // Messages relayed from the page to the popup also arrive here; they are
  // not ours to answer.
  if (msg?.type !== 'wa:download' && msg?.type !== 'wa:rpc') return false;

  (async () => {
    try {
      if (msg.type === 'wa:download') {
        sendResponse(await saveFile(msg.payload || {}));
        return;
      }
      const handler = rpcHandlers[msg.op];
      if (!handler) {
        sendResponse({ ok: false, error: `unknown op: ${msg.op}` });
        return;
      }
      const result = await handler(msg.args || {});
      sendResponse({ ok: !result?.error, ...result });
    } catch (e) {
      console.error('[WhatSave] background error:', e);
      sendResponse({ ok: false, error: String(e?.message || e) });
    }
  })();
  return true; // keep the channel open for the async response
});
