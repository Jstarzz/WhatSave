// popup.js: wires the popup UI to the in-page script via content.js.
const D = (sel) => document.querySelector(sel);
const logEl = D('#log');
const progWrap = D('#progressWrap');
const bar = D('#bar');
const chatSel = D('#chatSelect');
const statsSection = D('#statsSection');
const statDateRange = D('#statDateRange');
const statMediaCount = D('#statMediaCount');
const statImages = D('#statImages');
const statVideos = D('#statVideos');
const statAudio = D('#statAudio');
const statDocuments = D('#statDocuments');
const loadMoreBtn = D('#loadMoreBtn');
const closeStatsBtn = D('#closeStatsBtn');
const LIB = window.__WAMD_LIB__;

// --- Persist a handful of UI preferences across popup openings ---
const PREFS_KEY = 'wamd_prefs';
const prefSelectors = {
  useDate: '#useDate',
  includeSenderName: '#includeSenderName',
  captionSuffix: '#useCaptionSuffix',
  appendOrigNameAll: '#appendOrigNameAll',
  saveAsZip: '#saveAsZip',
  deepScan: '#deepScan',
  concurrency: '#concurrency',
  skipDuplicates: '#skipDuplicates',
  skipSeen: '#skipSeen',
  stampDates: '#stampDates',
  verifyFiles: '#verifyFiles',
  zipEncryption: '#zipEncryption'
};

function loadPrefs() {
  try {
    const saved = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}');
    for (const [key, selector] of Object.entries(prefSelectors)) {
      const el = D(selector);
      if (!el || !(key in saved)) continue;
      if (el.type === 'checkbox') el.checked = !!saved[key];
      else el.value = saved[key];
    }
  } catch (_) {}
}

function savePrefs() {
  try {
    const values = {};
    for (const [key, selector] of Object.entries(prefSelectors)) {
      const el = D(selector);
      if (!el) continue;
      values[key] = el.type === 'checkbox' ? !!el.checked : el.value;
    }
    localStorage.setItem(PREFS_KEY, JSON.stringify(values));
  } catch (_) {}
}

function bindPrefPersistence() {
  loadPrefs();
  for (const selector of Object.values(prefSelectors)) {
    D(selector)?.addEventListener('change', savePrefs);
  }
}

bindPrefPersistence();

// Lines are kept in an array and painted at most once per frame. The old
// version re-split the whole log text on every line, which got slow during
// a big batch that logs hundreds of lines a second.
const LOG_MAX_LINES = 500;
const logLines = [];
let logFrame = 0;

function log(msg) {
  logLines.push(`[${new Date().toLocaleTimeString()}] ${msg}`);
  if (logLines.length > LOG_MAX_LINES) logLines.splice(0, logLines.length - LOG_MAX_LINES);
  if (logFrame) return;
  logFrame = requestAnimationFrame(() => {
    logFrame = 0;
    logEl.textContent = logLines.join('\n');
    logEl.scrollTop = logEl.scrollHeight;
  });
}

function getSelectedChatIds() {
  return Array.from(chatSel.selectedOptions).map(o => o.value).filter(Boolean);
}

async function getActiveTab() {
  const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!activeTab?.id) throw new Error('No active tab');

  // Prefer an already open, fully loaded WhatsApp Web tab over the active one.
  const waTabs = await chrome.tabs.query({ url: 'https://web.whatsapp.com/*' });
  if (waTabs && waTabs.length > 0) {
    return waTabs.find(t => t.status === 'complete') || waTabs[0];
  }

  // No WhatsApp Web tab open, load it in the current tab.
  await chrome.tabs.update(activeTab.id, { url: 'https://web.whatsapp.com' });

  // Close the popup while the page loads so the user can reopen it once ready.
  setTimeout(() => {
    try { window.close(); } catch (_) {}
  }, 50);

  throw new Error('Opening WhatsApp Web in this tab. Reopen the extension once it has loaded.');
}

async function runInMain(tabId, func, ...args) {
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId },
    func,
    args,
    world: 'MAIN'
  });
  return result;
}

async function injectFile(tabId, file) {
  await chrome.scripting.executeScript({
    target: { tabId },
    files: [file],
    world: 'MAIN'
  });
}

// Must match APP_VERSION in inpage/app.js.
const APP_VERSION = '1.3.0';

function waitForTabComplete(tabId, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const poll = async () => {
      try {
        const tab = await chrome.tabs.get(tabId);
        if (tab.status === 'complete') return resolve(true);
      } catch (_) {
        return resolve(false);
      }
      if (Date.now() > deadline) return resolve(false);
      setTimeout(poll, 250);
    };
    setTimeout(poll, 300);
  });
}

// Tabs whose page scripts were confirmed current during this popup session.
// The check costs several executeScript round trips, so it runs once per tab
// rather than before every command.
const injectedTabs = new Set();
// A reload or navigation wipes the page scripts, so check that tab again.
chrome.tabs.onUpdated?.addListener((tabId, info) => {
  if (info.status === 'loading') injectedTabs.delete(tabId);
});

async function ensureInjected(tabId) {
  if (injectedTabs.has(tabId)) return;
  await injectScripts(tabId);
  const ok = await runInMain(tabId, () => !!(window.__WAMD_APP_LOADED__ && window.__WAMD_LIB__));
  if (ok) injectedTabs.add(tabId);
}

async function injectScripts(tabId) {
  // A tab open since before an extension update still has the previous
  // app.js in it, and app.js's own load guard means injecting again is a
  // no-op. The popup would then be sending the current command format to
  // code that predates it, which fails in confusing ways rather than
  // loudly. Reload the tab so the current build gets a clean injection.
  const injected = await runInMain(tabId, () => ({
    loaded: !!window.__WAMD_APP_LOADED__,
    version: window.__WAMD_APP_VERSION__ || null
  }));

  if (injected?.loaded && injected.version !== APP_VERSION) {
    log('Tab is running an older version of the extension. Reloading WhatsApp Web...');
    await chrome.tabs.reload(tabId);
    await waitForTabComplete(tabId);
  }

  const present = await runInMain(tabId, () => ({
    wpp: !!window.WPP,
    zip: !!(window.zip && window.zip.ZipWriter),
    lib: !!window.__WAMD_LIB__
  }));

  if (!present?.wpp) {
    await injectFile(tabId, 'inpage/vendor/wppconnect-wa-wrapped.js').catch(e => log('Vendor injection error: ' + e.message));
  }

  if (!present?.zip) {
    // zip.js is a UMD bundle. If the page happens to define an AMD loader it
    // would register itself there instead of on window, so hide it briefly.
    await runInMain(tabId, () => {
      if (typeof window.define === 'function' && window.define.amd) {
        window.__wamdSavedDefine = window.define;
        window.define = undefined;
      }
    });
    await injectFile(tabId, 'inpage/vendor/zip-core.min.js').catch(e => log('ZIP library injection error: ' + e.message));
    await runInMain(tabId, () => {
      if (window.__wamdSavedDefine) {
        window.define = window.__wamdSavedDefine;
        delete window.__wamdSavedDefine;
      }
    });
  }

  if (!present?.lib) {
    await injectFile(tabId, 'inpage/lib.js').catch(e => log('Helper injection error: ' + e.message));
  }

  const appLoaded = await runInMain(tabId, () => !!window.__WAMD_APP_LOADED__);
  if (!appLoaded) {
    log('Loading app...');
    await injectFile(tabId, 'inpage/app.js').catch(e => log('App injection error: ' + e.message));
  }
}

// Ensure content.js is present before tabs.sendMessage, to avoid:
// "Could not establish connection. Receiving end does not exist."
async function ensureContentScript(tabId) {
  const ping = async () => chrome.tabs.sendMessage(tabId, { __to: 'wamd:content', payload: { type: 'ping' } });

  try {
    await ping();
    return true;
  } catch (_) {
    try {
      await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
    } catch (_) {}

    await new Promise(r => setTimeout(r, 150));

    try {
      await ping();
      return true;
    } catch (_) {
      return false;
    }
  }
}

async function sendToPage(message) {
  const tab = await getActiveTab();
  await ensureInjected(tab.id);

  const ok = await ensureContentScript(tab.id);
  if (!ok) {
    log('Could not reach the content script. Reload WhatsApp Web and try again.');
    return;
  }

  try {
    await chrome.tabs.sendMessage(tab.id, { __to: 'wamd:content', payload: message });
  } catch (err) {
    const ok2 = await ensureContentScript(tab.id);
    if (ok2) {
      await chrome.tabs.sendMessage(tab.id, { __to: 'wamd:content', payload: message });
    } else {
      log('tabs.sendMessage error: ' + (err?.message || String(err)));
    }
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.__from !== 'wamd:content') return;
  const data = msg.payload;

  if (data.type === 'wa:log') {
    log(data.message);
  } else if (data.type === 'wa:progress') {
    const { done, total } = data;
    if (runState.running) {
      applyRunState({ ...runState, done, total });
    } else if (total > 0) {
      bar.style.width = Math.min(100, Math.round((done / total) * 100)) + '%';
    }
  } else if (data.type === 'inpage:resp' && data.cmd === 'listChats') {
    const chats = data.payload || [];
    chatSel.innerHTML = '';

    for (const c of chats) {
      const opt = document.createElement('option');
      opt.value = c.id;
      opt.textContent = c.name + ' (' + c.id + ')';
      chatSel.appendChild(opt);
    }
    chatSel.disabled = false;
    log(`Found ${chats.length} chats. Select one or more, then click Download all.`);
  } else if (data.type === 'inpage:resp' && data.cmd === 'getStats') {
    displayStats(data.payload || {});
  } else if (data.type === 'inpage:error') {
    log('Error: ' + data.error);
    if (['download', 'continueJob', 'scan'].includes(data.cmd)) applyRunState({ running: false });
  } else if (data.type === 'wa:state' || (data.type === 'inpage:resp' && data.cmd === 'status')) {
    applyRunState(data.type === 'wa:state' ? data.state : data.payload);
  } else if (data.type === 'inpage:resp' && data.cmd === 'scan') {
    showReview(data.payload?.items || []);
  } else if (data.type === 'inpage:resp' && data.cmd === 'download') {
    bar.style.width = '100%';
    setTimeout(() => { progWrap.style.display = 'none'; bar.style.width = '0%'; }, 700);
    refreshJobBanner();
    refreshHistory();
  }

  sendResponse?.({ ok: true });
});

function getTypes() {
  return Array.from(document.querySelectorAll('.t:checked')).map(x => x.value);
}

D('#filterAll')?.addEventListener('click', () => {
  document.querySelectorAll('.t').forEach(cb => { cb.checked = true; });
});
D('#filterVideosOnly')?.addEventListener('click', () => {
  document.querySelectorAll('.t').forEach(cb => { cb.checked = (cb.value === 'video'); });
});

function displayStats(stats) {
  if (!stats || !stats.dateRange) {
    statsSection.style.display = 'none';
    return;
  }

  statsSection.style.display = 'block';
  statDateRange.textContent = stats.dateRange;
  statMediaCount.textContent = stats.totalMedia || 0;
  statImages.textContent = stats.images || 0;
  statVideos.textContent = stats.videos || 0;
  statAudio.textContent = stats.audio || 0;
  statDocuments.textContent = stats.documents || 0;

  log(`Statistics loaded: ${stats.totalMedia} media files found`);
}

async function loadChatStats() {
  const ids = getSelectedChatIds();
  if (ids.length !== 1) {
    // Detailed stats only make sense for a single chat at a time.
    statsSection.style.display = 'none';
    return;
  }

  log('Loading chat statistics...');
  await sendToPage({
    __from: 'wamd:inpage',
    type: 'popup:cmd',
    cmd: 'getStats',
    payload: { selectedChatId: ids[0] }
  });
}

chatSel.addEventListener('change', loadChatStats);

closeStatsBtn?.addEventListener('click', () => {
  statsSection.style.display = 'none';
  log('Statistics hidden');
});

// "Load More": asks WhatsApp Web to fetch older history, 5 rounds back to back.
// Only works against a single chat at a time.
loadMoreBtn?.addEventListener('click', async () => {
  const ids = getSelectedChatIds();
  if (ids.length !== 1) {
    log('Select exactly one chat to load more history for it.');
    return;
  }
  const selectedChatId = ids[0];

  const totalLoads = 5;
  log(`Loading older history (${totalLoads} rounds)...`);
  loadMoreBtn.disabled = true;

  for (let i = 1; i <= totalLoads; i++) {
    loadMoreBtn.textContent = `Loading ${i}/${totalLoads}...`;

    await sendToPage({
      __from: 'wamd:inpage',
      type: 'popup:cmd',
      cmd: 'loadMore',
      payload: { selectedChatId }
    });

    await new Promise(r => setTimeout(r, 6000));
    await loadChatStats();
  }

  loadMoreBtn.disabled = false;
  loadMoreBtn.textContent = 'Load more messages';
  log('Finished loading older history. Check the updated statistics.');
});

async function refreshChats() {
  chatSel.disabled = true;
  chatSel.innerHTML = `<option value="">Loading chats...</option>`;
  await sendToPage({ __from: 'wamd:inpage', type: 'popup:ready?' });
  await sendToPage({ __from: 'wamd:inpage', type: 'popup:cmd', cmd: 'listChats', payload: {} });
}

D('#refresh').addEventListener('click', refreshChats);

// --- Background (storage) requests ------------------------------------------

async function bg(op, args = {}) {
  try {
    const res = await chrome.runtime.sendMessage({ type: 'wa:rpc', op, args });
    return res || { ok: false, error: 'no response' };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}

// --- Gathering options -------------------------------------------------------

function requireChats() {
  const chatIds = getSelectedChatIds();
  if (!chatIds.length) {
    log('Select at least one chat from the list first.');
    chatSel.scrollIntoView({ block: 'center', behavior: 'smooth' });
    chatSel.focus({ preventScroll: true });
    chatSel.classList.add('attn');
    setTimeout(() => chatSel.classList.remove('attn'), 1200);
    return null;
  }
  return chatIds;
}

function collectOptions() {
  const types = getTypes();
  if (!types.length) {
    log('Select at least one media type.');
    return null;
  }

  const saveAsZip = D('#saveAsZip').checked;
  return {
    types,
    dateFrom: D('#dateFrom').value || '',
    dateTo: D('#dateTo').value || '',
    naming: {
      useDate: D('#useDate').checked,
      includeSenderName: D('#includeSenderName').checked,
      captionSuffix: D('#useCaptionSuffix').checked,
      appendOrigNameAll: D('#appendOrigNameAll').checked
    },
    pack: {
      saveAsZip,
      deepScan: D('#deepScan').checked,
      concurrency: Number(D('#concurrency').value) || 4,
      zipPassword: saveAsZip ? D('#zipPassword').value : '',
      zipEncryption: D('#zipEncryption').value
    },
    behavior: {
      skipDuplicates: D('#skipDuplicates').checked,
      skipSeen: D('#skipSeen').checked,
      stampDates: D('#stampDates').checked,
      verify: D('#verifyFiles').checked
    }
  };
}

function describeStart(opts, what) {
  const zip = opts.pack.saveAsZip ? (opts.pack.zipPassword ? 'password-protected ZIP' : 'ZIP') : 'separate files';
  log(`Starting: ${what}, ${zip}, ${opts.pack.concurrency} at a time, types [${opts.types.join(', ')}]`);
}

// --- Run state ---------------------------------------------------------------

let runState = { running: false };
const startActions = D('#startActions');
const runActions = D('#runActions');
const pauseBtn = D('#pauseBtn');
const stopBtn = D('#stopBtn');
const runStatus = D('#runStatus');

function applyRunState(state) {
  const wasRunning = runState.running;
  runState = state && typeof state === 'object' ? state : { running: false };
  const running = !!runState.running;

  startActions.hidden = running;
  runActions.hidden = !running;
  D('#downloadSelectedBtn').disabled = running || selectedVisible().length === 0;

  if (!running) {
    runStatus.textContent = '';
    if (wasRunning) {
      refreshJobBanner();
      refreshHistory();
    }
    return;
  }

  // Pausing only takes effect between files, so it has nothing to hold
  // while a chat is still being scanned.
  pauseBtn.disabled = runState.phase === 'scanning' || runState.stopping;
  pauseBtn.textContent = runState.paused ? 'Resume' : 'Pause';
  stopBtn.disabled = !!runState.stopping;
  D('#resumeBanner').hidden = true;

  const chat = runState.chatCount > 1 ? ` (chat ${runState.chatIndex} of ${runState.chatCount})` : '';
  const name = runState.chatName ? `: ${runState.chatName}` : '';
  if (runState.stopping) runStatus.textContent = 'Stopping...';
  else if (runState.phase === 'scanning') runStatus.textContent = `Scanning${name}${chat}...`;
  else {
    const count = runState.total ? `, ${runState.done} of ${runState.total} files` : '';
    runStatus.textContent = `${runState.paused ? 'Paused' : 'Downloading'}${name}${chat}${count}`;
  }

  progWrap.style.display = 'block';
  if (runState.total > 0) {
    bar.style.width = Math.min(100, Math.round((runState.done / runState.total) * 100)) + '%';
  }
}

pauseBtn.addEventListener('click', async () => {
  await sendToPage({ __from: 'wamd:inpage', type: 'popup:cmd', cmd: runState.paused ? 'unpause' : 'pause' });
});

stopBtn.addEventListener('click', async () => {
  stopBtn.disabled = true;
  await sendToPage({ __from: 'wamd:inpage', type: 'popup:cmd', cmd: 'stop' });
});

// --- Download all -------------------------------------------------------------

D('#start').addEventListener('click', async () => {
  const chatIds = requireChats();
  if (!chatIds) return;
  const opts = collectOptions();
  if (!opts) return;

  describeStart(opts, `${chatIds.length} chat(s)`);
  progWrap.style.display = 'block';
  bar.style.width = '4%';

  await sendToPage({
    __from: 'wamd:inpage',
    type: 'popup:cmd',
    cmd: 'download',
    payload: { chatIds, ...opts }
  });
});

// --- Pick files (scan, preview, select) --------------------------------------

const reviewSection = D('#reviewSection');
const reviewGrid = D('#reviewGrid');
const showMoreBtn = D('#showMoreBtn');
const downloadSelectedBtn = D('#downloadSelectedBtn');
const hideSeenEl = D('#hideSeen');
const hideDupsEl = D('#hideDups');
const PAGE_SIZE = 200;
const THUMB_RE = /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/;

let reviewItems = [];
const selectedIds = new Set();
let shownCount = PAGE_SIZE;

function visibleItems() {
  return reviewItems.filter(it => !(hideSeenEl.checked && it.seen) && !(hideDupsEl.checked && it.dup));
}

function selectedVisible() {
  return visibleItems().filter(it => selectedIds.has(it.id));
}

function updateSelectionCount() {
  const sel = selectedVisible();
  const bytes = sel.reduce((n, it) => n + (it.size || 0), 0);
  const size = bytes ? `, ${LIB.formatBytes(bytes)}` : '';
  downloadSelectedBtn.textContent = `Download selected (${sel.length}${size})`;
  downloadSelectedBtn.disabled = runState.running || sel.length === 0;
  D('#reviewTitle').textContent = `Pick files (${visibleItems().length})`;
}

function makeTile(it) {
  const tile = document.createElement('label');
  tile.className = 'tile' + (selectedIds.has(it.id) ? ' selected' : '');
  tile.setAttribute('role', 'listitem');

  const cb = document.createElement('input');
  cb.type = 'checkbox';
  cb.checked = selectedIds.has(it.id);
  cb.addEventListener('change', () => {
    if (cb.checked) selectedIds.add(it.id); else selectedIds.delete(it.id);
    tile.classList.toggle('selected', cb.checked);
    updateSelectionCount();
  });

  let thumb;
  if (it.thumb && THUMB_RE.test(it.thumb)) {
    thumb = document.createElement('img');
    thumb.src = it.thumb;
    thumb.alt = '';
    thumb.loading = 'lazy';
  } else {
    thumb = document.createElement('div');
    thumb.textContent = it.kind || 'file';
  }
  thumb.className = 'thumb';

  const meta = document.createElement('div');
  meta.className = 'meta';
  const date = it.ts ? new Date(it.ts * 1000).toLocaleDateString() : '';
  const size = it.size ? LIB.formatBytes(it.size) : '';
  meta.textContent = [date, size].filter(Boolean).join(' · ');

  const title = [it.name, it.caption, it.chatName].filter(Boolean).join('\n');
  tile.title = title || it.kind || '';
  cb.setAttribute('aria-label', `${it.kind || 'file'} ${date} ${size} ${it.name || ''}`.trim());

  tile.append(cb, thumb, meta);

  const badgeText = it.seen ? 'Saved' : it.dup ? 'Dup' : '';
  if (badgeText) {
    const badge = document.createElement('span');
    badge.className = 'badge';
    badge.textContent = badgeText;
    tile.append(badge);
  }
  return tile;
}

function renderReview() {
  const visible = visibleItems();
  reviewGrid.replaceChildren(...visible.slice(0, shownCount).map(makeTile));
  showMoreBtn.hidden = visible.length <= shownCount;
  showMoreBtn.textContent = `Show more (${visible.length - shownCount} left)`;
  updateSelectionCount();
}

function showReview(items) {
  reviewItems = Array.isArray(items) ? items.filter(it => it && typeof it.id === 'string') : [];
  selectedIds.clear();
  for (const it of reviewItems) if (!it.seen && !it.dup) selectedIds.add(it.id);
  shownCount = PAGE_SIZE;
  reviewSection.hidden = false;
  renderReview();
  if (!reviewItems.length) log('No media found for the selected filters.');
  reviewSection.scrollIntoView({ block: 'start', behavior: 'smooth' });
}

D('#pickBtn').addEventListener('click', async () => {
  const chatIds = requireChats();
  if (!chatIds) return;
  const opts = collectOptions();
  if (!opts) return;
  log(`Scanning ${chatIds.length} chat(s) for media...`);
  await sendToPage({
    __from: 'wamd:inpage',
    type: 'popup:cmd',
    cmd: 'scan',
    payload: { chatIds, types: opts.types, dateFrom: opts.dateFrom, dateTo: opts.dateTo, pack: opts.pack }
  });
});

D('#selectAllBtn').addEventListener('click', () => {
  visibleItems().forEach(it => selectedIds.add(it.id));
  renderReview();
});
D('#selectNoneBtn').addEventListener('click', () => {
  visibleItems().forEach(it => selectedIds.delete(it.id));
  renderReview();
});
hideSeenEl.addEventListener('change', renderReview);
hideDupsEl.addEventListener('change', renderReview);
showMoreBtn.addEventListener('click', () => { shownCount += PAGE_SIZE; renderReview(); });
D('#closeReviewBtn').addEventListener('click', () => { reviewSection.hidden = true; });

downloadSelectedBtn.addEventListener('click', async () => {
  const opts = collectOptions();
  if (!opts) return;
  const sel = selectedVisible();
  if (!sel.length) return;

  const selection = {};
  for (const it of sel) (selection[it.chatId] ||= []).push(it.id);

  describeStart(opts, `${sel.length} selected file(s)`);
  progWrap.style.display = 'block';
  bar.style.width = '4%';
  await sendToPage({
    __from: 'wamd:inpage',
    type: 'popup:cmd',
    cmd: 'download',
    payload: { selection, ...opts }
  });
});

// --- ZIP options -------------------------------------------------------------

let pendingJob = null;

function updateZipOptions() {
  const encryptedJob = !!pendingJob?.opts?.pack?.encrypted;
  D('#zipOptions').hidden = !(D('#saveAsZip').checked || encryptedJob);
}
D('#saveAsZip').addEventListener('change', updateZipOptions);

// --- Saved queue (resume after closing) ---------------------------------------

async function refreshJobBanner() {
  const banner = D('#resumeBanner');
  const res = await bg('job:get');
  pendingJob = res?.ok ? res.job : null;
  updateZipOptions();

  if (!pendingJob || runState.running) {
    banner.hidden = true;
    return;
  }

  let left = 0;
  let unscanned = 0;
  for (const c of pendingJob.chats || []) {
    if (Array.isArray(c.pending)) left += c.pending.length;
    else unscanned++;
  }
  if (!left && !unscanned) {
    await bg('job:clear', { id: pendingJob.id });
    pendingJob = null;
    banner.hidden = true;
    updateZipOptions();
    return;
  }

  const when = new Date(pendingJob.updatedAt || pendingJob.createdAt).toLocaleString();
  const parts = [];
  if (left) parts.push(`${left} file(s) left`);
  if (unscanned) parts.push(`${unscanned} chat(s) not started`);
  let text = `Unfinished download from ${when}: ${parts.join(', ')}.`;
  if (pendingJob.opts?.pack?.encrypted) text += ' Enter the ZIP password below before resuming.';
  D('#resumeText').textContent = text;
  banner.hidden = false;
}

D('#resumeJobBtn').addEventListener('click', async () => {
  if (!pendingJob) return;
  const zipPassword = D('#zipPassword').value;
  if (pendingJob.opts?.pack?.encrypted && !zipPassword) {
    log('This queue saves to a password-protected ZIP. Enter the password, then click Resume.');
    D('#zipPassword').focus();
    return;
  }
  D('#resumeBanner').hidden = true;
  progWrap.style.display = 'block';
  bar.style.width = '4%';
  await sendToPage({
    __from: 'wamd:inpage',
    type: 'popup:cmd',
    cmd: 'continueJob',
    payload: { job: pendingJob, zipPassword }
  });
});

D('#discardJobBtn').addEventListener('click', async () => {
  if (!pendingJob) return;
  await bg('job:clear', { id: pendingJob.id });
  pendingJob = null;
  D('#resumeBanner').hidden = true;
  updateZipOptions();
  log('Discarded the unfinished download.');
});

// --- History ------------------------------------------------------------------

async function refreshHistory() {
  const list = D('#historyList');
  const res = await bg('history:get');
  const history = res?.ok && Array.isArray(res.history) ? res.history : [];

  if (!history.length) {
    const li = document.createElement('li');
    li.textContent = 'No downloads yet.';
    list.replaceChildren(li);
  } else {
    list.replaceChildren(...history.map(h => {
      const li = document.createElement('li');
      const head = document.createElement('strong');
      const chats = h.chats.length > 2 ? `${h.chats.slice(0, 2).join(', ')} +${h.chats.length - 2}` : h.chats.join(', ');
      head.textContent = `${new Date(h.at).toLocaleString()} · ${chats || 'chat'}`;
      const parts = [`${h.saved} saved`];
      if (h.verified) parts.push(`${h.verified} verified`);
      if (h.duplicates) parts.push(`${h.duplicates} duplicates`);
      if (h.skippedSeen) parts.push(`${h.skippedSeen} skipped`);
      if (h.failed) parts.push(`${h.failed} failed`);
      parts.push(LIB.formatBytes(h.bytes));
      if (h.zip) parts.push('ZIP');
      if (h.status !== 'complete') parts.push(h.status);
      li.append(head, document.createElement('br'), parts.join(', '));
      return li;
    }));
  }

  const seen = await bg('seen:count');
  D('#seenCount').textContent = seen?.ok ? `${seen.size} file(s) remembered as downloaded.` : '';
}

D('#clearHistoryBtn').addEventListener('click', async () => {
  await bg('history:clear');
  refreshHistory();
});

// Popups cannot rely on confirm() (Firefox blocks it), so ask for a second
// click instead.
let clearSeenArmed = null;
D('#clearSeenBtn').addEventListener('click', async (ev) => {
  const btn = ev.currentTarget;
  if (!clearSeenArmed) {
    btn.textContent = 'Click again to confirm';
    clearSeenArmed = setTimeout(() => {
      clearSeenArmed = null;
      btn.textContent = 'Forget downloaded files';
    }, 4000);
    return;
  }
  clearTimeout(clearSeenArmed);
  clearSeenArmed = null;
  btn.textContent = 'Forget downloaded files';
  await bg('seen:clear');
  refreshHistory();
  log('Download memory cleared. The next run will download everything again.');
});

// --- Startup ------------------------------------------------------------------

updateZipOptions();
refreshHistory();

(async () => {
  try {
    const tab = await getActiveTab();
    await ensureInjected(tab.id);
    await refreshChats();
    await sendToPage({ __from: 'wamd:inpage', type: 'popup:cmd', cmd: 'status' });
    await refreshJobBanner();
  } catch (e) {
    log('Init: ' + e.message);
  }
})();
