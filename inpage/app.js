// inpage/app.js: runs in the WhatsApp Web page's MAIN world (via WPP / wa-js).
// Finds media messages in a chat, downloads and verifies them, and either
// hands each file to the extension (background.js) to save via
// chrome.downloads or streams them into a ZIP.
(function () {
  // Bumped whenever the popup <-> page message format changes. The popup
  // compares this against its own copy so a tab left open across an extension
  // update does not keep serving an older app.js to a newer popup.
  const APP_VERSION = '1.3.0';

  // inpage/lib.js is injected first; without it nothing below can work.
  if (!window.__WAMD_LIB__) {
    window.postMessage({ __from: 'wamd:inpage', type: 'wa:log', message: 'WhatSave helpers did not load. Reload WhatsApp Web and try again.' }, '*');
    return;
  }

  // Guard against double injection.
  if (window.__WAMD_APP_LOADED__) {
    window.postMessage({ __from: 'wamd:inpage', type: 'wa:log', message: 'app.js already loaded' }, '*');
    return;
  }
  window.__WAMD_APP_LOADED__ = true;
  window.__WAMD_APP_VERSION__ = APP_VERSION;

  const busSend = (type, payload) => window.postMessage({ __from: 'wamd:inpage', type, ...payload }, '*');
  const log = (m) => busSend('wa:log', { message: String(m) });

  function withTimeout(promise, ms, label) {
    let t;
    const timeout = new Promise((_, reject) => {
      t = setTimeout(() => reject(new Error(`TIMEOUT after ${ms}ms: ${label}`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(t));
  }

  function getTimeoutForMedia(m) {
    const kind = (m.type || m.mediaType || '').toLowerCase();
    // WhatsApp decrypts and re-fetches each file server-side, so a long video
    // over a slow link can legitimately sit well past 20s before the blob
    // lands. Cutting it off early loses media that would have arrived.
    if (kind === 'video') return 45000;
    if (kind === 'document') return 20000;
    return 10000; // images/audio
  }

  function getMediaStage(m) {
    const md = m?.mediaData || m?._mediaData;
    return (
      md?.__x_mediaStage ??
      md?.mediaStage ??
      md?.stage ??
      m?.__x_mediaStage ??
      m?.mediaStage ??
      m?.stage ??
      null
    );
  }

  // Cheap pre-check to skip messages we already know can't be downloaded,
  // instead of paying for a doomed download attempt (and its timeout).
  function isProbablyUnavailableByMessage(m) {
    const kind = (m.type || m.mediaType || '').toLowerCase();
    const md = m?.mediaData || m?._mediaData || null;

    const stage = getMediaStage(m);
    const stageUp = stage ? String(stage).toUpperCase() : '';
    if (stageUp && ['REUPLOADING', 'ERROR', 'WAITING', 'PROCESSING'].includes(stageUp)) {
      return true;
    }

    const hasKey = !!(m.mediaKey || md?.mediaKey || md?.key || md?.__x_mediaKey || md?.__x_key);
    const hasPathOrUrl = !!(
      m.directPath || md?.directPath || md?.__x_directPath ||
      m.clientUrl || md?.clientUrl || md?.url || md?.__x_clientUrl || md?.__x_url ||
      m.deprecatedMms3Url || md?.deprecatedMms3Url || md?.__x_deprecatedMms3Url
    );

    if ((kind === 'image' || kind === 'video' || kind === 'document') && (!hasKey || !hasPathOrUrl)) {
      return true;
    }

    return false;
  }

  function sanitizeFilename(s) {
    return (s || '').replace(/\s+/g, ' ').replace(/[\\/:*?"<>|]+/g, '_').trim().slice(0, 120);
  }

  const senderNameCache = new Map();

  function widToString(wid) {
    if (!wid) return '';
    if (typeof wid === 'string') return wid;
    return wid._serialized || wid.serialized || wid.user || wid.id || '';
  }

  function cleanSenderFallback(value) {
    const raw = widToString(value);
    if (!raw) return '';
    const user = raw.split('@')[0].split(':')[0];
    return sanitizeFilename(user);
  }

  async function resolveSenderName(message) {
    if (!message) return '';
    if (message.fromMe || message.id?.fromMe) return 'Me';

    const embedded = [
      message.senderObj?.formattedName,
      message.senderObj?.pushname,
      message.senderObj?.name,
      message.authorObj?.formattedName,
      message.authorObj?.pushname,
      message.authorObj?.name,
      message.contact?.formattedName,
      message.contact?.pushname,
      message.contact?.name,
      message.notifyName,
      message.pushname,
      message.senderName
    ].find(v => typeof v === 'string' && v.trim());
    if (embedded) return sanitizeFilename(embedded);

    const senderWid = message.author || message.sender || message.from || message.id?.participant || message.id?.remote;
    const senderId = widToString(senderWid);
    if (!senderId) return '';
    if (senderNameCache.has(senderId)) return senderNameCache.get(senderId);

    let resolved = '';
    try {
      const contactApi = window.WPP?.contact;
      let contact = null;
      if (typeof contactApi?.get === 'function') contact = await contactApi.get(senderId);
      else if (typeof contactApi?.getContact === 'function') contact = await contactApi.getContact(senderId);

      resolved = sanitizeFilename(
        contact?.formattedName || contact?.pushname || contact?.name || contact?.shortName || ''
      );
    } catch (e) {
      log(`resolveSenderName(): contact lookup failed for ${senderId}: ${e?.message || e}`);
    }

    if (!resolved) resolved = cleanSenderFallback(senderId);
    senderNameCache.set(senderId, resolved);
    return resolved;
  }

  function baseNameNoExt(name) {
    if (!name) return '';
    const base = String(name).split(/[\\/]/).pop();
    return base.replace(/\.[a-z0-9]{1,10}$/i, '');
  }

  function extFromFilename(name) {
    if (!name) return '';
    const m = String(name).match(/\.([a-z0-9]{1,10})$/i);
    return m ? m[1].toLowerCase() : '';
  }

  function extFromMime(mime) {
    const m = (mime || '').toLowerCase();
    if (!m) return '';
    if (m.includes('jpeg')) return 'jpg';
    if (m.includes('png')) return 'png';
    if (m.includes('gif')) return 'gif';
    if (m.includes('webp')) return 'webp';
    if (m.includes('mp4')) return 'mp4';
    if (m.includes('ogg') || m.includes('opus')) return 'ogg';
    if (m.includes('mpeg') && m.includes('audio')) return 'mp3';
    if (m.includes('pdf')) return 'pdf';
    if (m.includes('zip')) return 'zip';
    if (m.includes('rar')) return 'rar';
    if (m.includes('7z')) return '7z';
    if (m.includes('csv')) return 'csv';
    if (m.includes('plain')) return 'txt';
    if (m.includes('json')) return 'json';
    if (m.includes('msword')) return 'doc';
    if (m.includes('vnd.openxmlformats-officedocument.wordprocessingml')) return 'docx';
    if (m.includes('vnd.ms-excel')) return 'xls';
    if (m.includes('vnd.openxmlformats-officedocument.spreadsheetml')) return 'xlsx';
    if (m.includes('vnd.ms-powerpoint')) return 'ppt';
    if (m.includes('vnd.openxmlformats-officedocument.presentationml')) return 'pptx';
    return '';
  }

  /** Best available extension: original filename > mimetype > kind-based fallback. */
  function resolveExt({ message, mime, kind }) {
    const origName = message?.filename || message?.fileName || message?.title || message?.name || '';
    let ext = extFromFilename(origName);
    if (ext) return ext;

    ext = extFromMime(mime);
    if (ext) return ext;

    if ((kind === 'ptt' || kind === 'audio') && (!mime || /opus|ogg/.test(mime || ''))) return 'ogg';
    if (kind === 'document') return 'bin';

    return '';
  }

  function makeFilename({ chatName, senderName, ts, index, mime, caption, extHint, naming, message, kind }) {
    const pad = (n) => String(n).padStart(2, '0');
    let datePart = '';
    if (naming?.useDate) {
      const d = new Date((ts || Math.floor(Date.now() / 1000)) * 1000);
      const ymd = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
      const hms = `${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
      datePart = `_${ymd}_${hms}`;
    }

    let suffix = '';
    if (naming?.captionSuffix && caption) {
      const cap = sanitizeFilename(caption);
      if (cap) suffix += `_${cap}`;
    }

    if (naming?.appendOrigNameAll) {
      const orig = message?.filename || message?.fileName || message?.title || message?.name || '';
      const baseOrig = sanitizeFilename(baseNameNoExt(orig)).slice(0, 80);
      if (baseOrig && !suffix.includes(baseOrig)) suffix += `_${baseOrig}`;
    }

    let senderPart = '';
    if (naming?.includeSenderName && senderName) {
      const safeSender = sanitizeFilename(senderName).slice(0, 60);
      if (safeSender) senderPart = `_${safeSender}`;
    }

    const base = `${sanitizeFilename(chatName || 'Chat')}${senderPart}${datePart}_${String(index).padStart(4, '0')}${suffix}`;
    const ext = extHint || resolveExt({ message, mime, kind });
    return base + (ext ? '.' + ext : '');
  }

  // --- readiness, based on the APIs we actually call ---
  // On some recent wa-js builds WPP.webpack.isReady() can stay false even
  // once WPP.chat is fully usable, which used to add an 8s stall to every
  // command. Poll for the concrete APIs instead.
  let wppReadyConfirmed = false;

  async function ensureReady(timeoutMs = 2500) {
    const hasRequiredApis = () => {
      const W = window.WPP;
      return !!(W && W.chat && typeof W.chat.list === 'function' && typeof W.chat.getMessages === 'function');
    };

    if (wppReadyConfirmed && hasRequiredApis()) return true;

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (hasRequiredApis()) {
        wppReadyConfirmed = true;
        return true;
      }
      await new Promise(r => setTimeout(r, 100));
    }

    log('ensureReady(): WPP.chat APIs not available yet, continuing best-effort');
    return false;
  }

  async function listChats() {
    await ensureReady();
    try {
      const list = await window.WPP.chat.list();
      return (list || []).map(c => ({
        id: c?.id?._serialized || c?.id || '',
        name: c?.formattedTitle || c?.contact?.pushname || c?.contact?.name || c?.name || c?.id?.user || 'Chat'
      }));
    } catch (e) {
      log('listChats() ERROR: ' + (e?.message || e));
      return [];
    }
  }

  function msgChatSerialized(m) {
    const r = m?.id?.remote || m?.id?._remote;
    const rs = r?._serialized || (typeof r === 'string' ? r : '');
    return rs || m?.chatId || m?.chat?.id?._serialized || m?.chat?.id || '';
  }

  async function getChatStats(chatId) {
    await ensureReady();
    try {
      let msgs = null;
      try {
        msgs = await window.WPP.chat.getMessages(chatId, { count: 10000 });
      } catch (e1) {
        log('getChatStats(): getMessages(10000) failed, retrying with 3000: ' + (e1?.message || e1));
        try {
          msgs = await window.WPP.chat.getMessages(chatId, { count: 3000 });
        } catch (e2) {
          log('getChatStats(): getMessages(3000) failed, retrying with defaults: ' + (e2?.message || e2));
          msgs = await window.WPP.chat.getMessages(chatId);
        }
      }

      if (msgs && msgs.length) {
        const mismatched = msgs.filter(m => {
          const c = msgChatSerialized(m);
          return c && c !== chatId;
        });

        // If wa-js hasn't initialized this chat yet it can return another
        // chat's messages; open it once and retry.
        if (mismatched.length && mismatched.length > Math.floor(msgs.length * 0.6)) {
          try {
            if (window.WPP?.chat?.openChatBottom) await window.WPP.chat.openChatBottom(chatId);
            else if (window.WPP?.chat?.openChatAt) await window.WPP.chat.openChatAt(chatId);
            await new Promise(r => setTimeout(r, 250));
            msgs = await window.WPP.chat.getMessages(chatId, { count: 5000 });
          } catch (e3) {
            log('getChatStats(): retry after openChat* failed: ' + (e3?.message || e3));
          }
        }

        msgs = msgs.filter(m => {
          const c = msgChatSerialized(m);
          return !c || c === chatId;
        });
      }

      if (!msgs || msgs.length === 0) {
        return { dateRange: 'No messages loaded', totalMedia: 0, images: 0, videos: 0, audio: 0, documents: 0 };
      }

      const mediaMessages = msgs.filter(m => {
        const kind = (m.type || m.mediaType || '').toLowerCase();
        return m.isMedia || m.isMMS || !!m.mediaKey || !!m.mediaData ||
          ['image', 'video', 'ptt', 'audio', 'document', 'sticker'].includes(kind);
      });

      let images = 0, videos = 0, audio = 0, documents = 0;
      mediaMessages.forEach(m => {
        const kind = (m.type || m.mediaType || '').toLowerCase();
        if (kind === 'image') images++;
        else if (kind === 'video') videos++;
        else if (kind === 'ptt' || kind === 'audio') audio++;
        else if (kind === 'document') documents++;
      });

      let oldestDate = null, newestDate = null;
      msgs.forEach(m => {
        const ts = m.t || m.timestamp || 0;
        if (ts > 0) {
          if (!oldestDate || ts < oldestDate) oldestDate = ts;
          if (!newestDate || ts > newestDate) newestDate = ts;
        }
      });

      let dateRange = 'Unknown';
      if (oldestDate && newestDate) {
        const formatDate = (ts) => {
          const d = new Date(ts * 1000);
          return `${d.getDate()}/${d.getMonth() + 1}/${d.getFullYear()}`;
        };
        dateRange = `${formatDate(oldestDate)} - ${formatDate(newestDate)}`;
      }

      return { dateRange, totalMedia: mediaMessages.length, images, videos, audio, documents };
    } catch (e) {
      log('getChatStats() ERROR: ' + (e?.message || e));
      return { dateRange: 'Error loading stats', totalMedia: 0, images: 0, videos: 0, audio: 0, documents: 0 };
    }
  }

  // Find the scrollable message-list container. wa-js/getMessages only reads
  // from WhatsApp's local store, so to reach further back in history we still
  // need to nudge WhatsApp's own virtualized list into fetching older
  // messages from the server; there's no public wa-js API for that.
  // Matched structurally rather than by classname, since WhatsApp Web's
  // classnames change between builds.
  function findScrollContainer() {
    const candidates = [
      document.querySelector('[role="application"]'),
      ...document.querySelectorAll('div')
    ].filter(Boolean);

    let best = null;
    for (const el of candidates) {
      if (el.scrollHeight > el.clientHeight && el.clientHeight > 200) {
        if (!best || el.scrollHeight > best.scrollHeight) best = el;
      }
    }
    return best;
  }

  function findLoadEarlierButton() {
    const buttons = document.querySelectorAll('button');
    for (const btn of buttons) {
      const rect = btn.getBoundingClientRect();
      const text = (btn.textContent || '').trim();

      // The "load earlier messages" button sits near the top of the pane and
      // has a fairly long, sentence-like label (localized, so we don't match
      // on exact text, just its shape and position).
      if (rect.top >= 0 && rect.top < 400 && text.length > 35 && text.length < 150) {
        const lower = text.toLowerCase();
        const excluded = ['call', 'video', 'menu', 'search', 'emoji', 'attach', 'send'];
        if (!excluded.some(kw => lower.includes(kw))) return btn;
      }
    }
    return null;
  }

  async function loadMoreMessages(chatId) {
    await ensureReady();
    try {
      try {
        await window.WPP.chat.openChatBottom(chatId);
      } catch (e) {
        await window.WPP.chat.openChatAt(chatId);
      }
      await new Promise(r => setTimeout(r, 500));

      const scrollContainer = findScrollContainer();
      if (!scrollContainer) {
        log('loadMoreMessages(): could not find the scrollable message list');
        return { ok: false, error: 'Cannot find scroll container' };
      }

      // Scroll to the top in steps, giving WhatsApp time to load history as
      // it goes rather than jumping straight to scrollTop = 0.
      for (let i = 0; i < 10; i++) {
        scrollContainer.scrollTop = Math.max(0, scrollContainer.scrollTop - 500);
        await new Promise(r => setTimeout(r, 200));
      }
      scrollContainer.scrollTop = 0;

      // Keep it pinned to the top briefly while WhatsApp settles content in.
      let scrollLocked = true;
      const lockScroll = () => { if (scrollLocked) scrollContainer.scrollTop = 0; };
      scrollContainer.addEventListener('scroll', lockScroll);
      await new Promise(r => setTimeout(r, 1500));
      scrollContainer.scrollTop = 0;
      await new Promise(r => setTimeout(r, 500));

      const loadMoreBtn = findLoadEarlierButton();
      scrollLocked = false;
      scrollContainer.removeEventListener('scroll', lockScroll);

      if (!loadMoreBtn) {
        return { ok: true, clicked: false, message: 'No load-more button found (all history may already be loaded)' };
      }

      if (!document.contains(loadMoreBtn)) {
        return { ok: false, error: 'Button disappeared before it could be clicked' };
      }

      try {
        loadMoreBtn.click();
      } catch (e) {
        loadMoreBtn.dispatchEvent(new MouseEvent('click', { view: window, bubbles: true, cancelable: true }));
      }

      await new Promise(r => setTimeout(r, 3000));
      return { ok: true, clicked: true };
    } catch (e) {
      log('loadMoreMessages() ERROR: ' + (e?.message || e));
      return { ok: false, error: e.message };
    }
  }

  function withinRange(ts, from, to) {
    if (from != null && ts < from) return false;
    if (to != null && ts > to) return false;
    return true;
  }

  function dayRangeToEpochSeconds(dateStr) {
    if (!dateStr) return { start: undefined, end: undefined };
    const [y, m, d] = dateStr.split('-').map(Number);
    const start = Math.floor(new Date(y, m - 1, d, 0, 0, 0, 0).getTime() / 1000);
    const end = Math.floor(new Date(y, m - 1, d, 23, 59, 59, 999).getTime() / 1000);
    return { start, end };
  }

  // Page backwards through chat history collecting media messages that match
  // the requested types/date range.
  async function fetchMediaMessages({ chatId, types, from, to, gate = null, estimatedBatch = 200, maxBatches = 20 }) {
    const out = [];
    const seenIds = new Set();
    const wanted = new Set(types || []);
    let anchorId = '';
    let batchNo = 0;
    let noNewRepeats = 0;
    let sameAnchorRepeats = 0;
    let didOpenChat = false;

    log(`Scanning "${chatId}" for media (types=[${[...wanted].join(',')}])...`);

    const msgId = (m) => {
      if (typeof m === 'string') return m;
      const v = m?.id?._serialized ?? m?.id;
      return typeof v === 'string' ? v : '';
    };
    const msgTs = (m) => m?.t || m?.timestamp || 0;

    while (batchNo < maxBatches) {
      if (gate?.stopped) break;
      batchNo++;

      const anchorSerPrev = typeof anchorId === 'string' ? anchorId : (anchorId?._serialized || '');
      const opts = {
        count: estimatedBatch,
        direction: anchorSerPrev ? 'before' : undefined,
        id: anchorSerPrev || undefined
      };

      let batch = [];
      try {
        batch = await window.WPP.chat.getMessages(chatId, opts);
      } catch (e) {
        log(`getMessages() error on batch #${batchNo}: ${e?.message || e}`);
        break;
      }

      const totalRaw = batch?.length || 0;
      if (!totalRaw) break;

      // If wa-js returns another chat's messages (happens when the chat
      // hasn't been initialized client-side yet), filter them out; on the
      // very first batch, open the chat once and restart the scan.
      const mismatched = (batch || []).filter(m => {
        const c = msgChatSerialized(m);
        return c && c !== chatId;
      });

      if (mismatched.length) {
        batch = (batch || []).filter(m => {
          const c = msgChatSerialized(m);
          return !c || c === chatId;
        });

        if (batchNo === 1 && batch.length < Math.max(1, Math.floor(totalRaw * 0.2)) && !didOpenChat) {
          didOpenChat = true;
          try {
            if (window.WPP?.chat?.openChatBottom) await window.WPP.chat.openChatBottom(chatId);
            else if (window.WPP?.chat?.openChatAt) await window.WPP.chat.openChatAt(chatId);
            await new Promise(r => setTimeout(r, 250));

            anchorId = '';
            batchNo = 0;
            out.length = 0;
            seenIds.clear();
            noNewRepeats = 0;
            sameAnchorRepeats = 0;
            log('Chat was not initialized yet, opened it and restarted the scan');
            continue;
          } catch (e) {
            log('openChat* failed while scanning: ' + (e?.message || e));
          }
        }
      }

      if (anchorSerPrev) {
        batch = (batch || []).filter(m => msgId(m) !== anchorSerPrev);
        if (!batch.length) break;
      }

      let newIdsInBatch = 0;
      for (const m of batch) {
        const id = msgId(m);
        if (!id || seenIds.has(id)) continue;
        newIdsInBatch++;

        const ts = msgTs(m);
        const kind = (m.type || m.mediaType || '').toLowerCase();
        const isMedia = m.isMedia || m.isMMS || !!m.mediaKey || !!m.mediaData ||
          ['image', 'video', 'ptt', 'audio', 'document', 'sticker'].includes(kind);

        if (!isMedia) { seenIds.add(id); continue; }
        if (!withinRange(ts, from, to)) { seenIds.add(id); continue; }

        const norm = kind === 'ptt' ? 'audio' : kind;
        if (wanted.size && !wanted.has(norm) && !(wanted.has('ptt') && kind === 'ptt')) {
          seenIds.add(id);
          continue;
        }

        out.push(m);
        seenIds.add(id);
      }

      // Always page by the oldest timestamp seen in this batch, not by
      // array order, wa-js doesn't guarantee ordering, and using the wrong
      // cursor causes large, wasteful overlap between batches.
      let cursorMsg = batch[0];
      let cursorTs = msgTs(cursorMsg);
      for (const x of batch) {
        const t = msgTs(x);
        if (t && (!cursorTs || t < cursorTs)) { cursorMsg = x; cursorTs = t; }
      }
      if (!cursorTs) { cursorMsg = batch[batch.length - 1]; cursorTs = msgTs(cursorMsg); }

      const cursorSer = msgId(cursorMsg);
      if (!cursorSer) break;
      anchorId = cursorSer;

      const maxTs = Math.max(...batch.map(x => msgTs(x) || 0));
      if (from && maxTs < from) break; // everything left is older than requested range

      if (!newIdsInBatch) {
        noNewRepeats++;
        if (noNewRepeats >= 2) break;
      } else {
        noNewRepeats = 0;
      }

      if (anchorSerPrev && anchorSerPrev === anchorId) {
        sameAnchorRepeats++;
        if (sameAnchorRepeats >= 2) break;
      } else {
        sameAnchorRepeats = 0;
      }
    }

    log(`Scan complete, ${out.length} matching media message(s) found`);
    return out;
  }

  function patchWppDownloadMedia() {
    const W = window.WPP?.chat;
    if (!W || W.__wamdDownloadPatched) return;

    function getMediaData(msg) {
      return msg?.mediaData || msg?._mediaData || null;
    }

    // Some WhatsApp Web builds ship a broken forceToBlob() that throws on
    // msgChunks instead of returning null; neutralize it so a single bad
    // cached blob can't take down the whole batch.
    function neutralizeBrokenBlob(msg) {
      const md = getMediaData(msg);
      if (!md) return;

      if (md.mediaBlob && !md.mediaBlob.__wamdSafePatched) {
        const origForce = typeof md.mediaBlob.forceToBlob === 'function'
          ? md.mediaBlob.forceToBlob.bind(md.mediaBlob)
          : null;

        md.mediaBlob.forceToBlob = function () {
          try {
            return origForce ? origForce() : null;
          } catch (e) {
            const emsg = String(e?.message || e || '');
            if (/msgChunks|forceToBlob|Cannot read properties of undefined/i.test(emsg)) return null;
            throw e;
          }
        };
        md.mediaBlob.__wamdSafePatched = true;
      }

      try { if (md.mediaBlob) md.mediaBlob = null; } catch {}
    }

    const origDownloadMediaMessage = typeof W.downloadMediaMessage === 'function'
      ? W.downloadMediaMessage.bind(W) : null;

    if (origDownloadMediaMessage) {
      W.downloadMediaMessage = async function (msg) {
        neutralizeBrokenBlob(msg);
        try {
          return await origDownloadMediaMessage(msg);
        } catch (e) {
          const emsg = String(e?.message || e || '');
          if (/msgChunks|forceToBlob|Cannot read properties of undefined/i.test(emsg)) {
            neutralizeBrokenBlob(msg);
            return await origDownloadMediaMessage(msg);
          }
          throw e;
        }
      };
    }

    const origDownloadMedia = typeof W.downloadMedia === 'function' ? W.downloadMedia.bind(W) : null;
    if (origDownloadMedia) {
      W.downloadMedia = async function (idOrMsg) {
        return await origDownloadMedia(idOrMsg);
      };
    }

    W.__wamdDownloadPatched = true;
  }

  async function getBlobFromMessageCaches(message, idForLog) {
    const md = message?.mediaData || message?._mediaData || null;
    if (!md) return null;

    const mimetype = md.mimetype || message?.mimetype || 'application/octet-stream';
    const filehash = md.filehash || message?.filehash || null;

    try {
      const LruMediaStore = window.LruMediaStore || window.Store?.LruMediaStore || window.WPP?.whatsapp?.LruMediaStore;
      if (filehash && LruMediaStore?.get) {
        const cachedBuffer = await LruMediaStore.get(filehash).catch(() => null);
        if (cachedBuffer) {
          const ab = cachedBuffer instanceof ArrayBuffer ? cachedBuffer
            : cachedBuffer?.buffer instanceof ArrayBuffer ? cachedBuffer.buffer : null;
          if (ab) return new Blob([ab], { type: mimetype });
        }
      }
    } catch {}

    try {
      const MediaBlobCache = window.MediaBlobCache || window.Store?.MediaBlobCache || window.WPP?.whatsapp?.MediaBlobCache;
      if (filehash && MediaBlobCache?.has?.(filehash)) {
        const blob = MediaBlobCache.get(filehash);
        if (blob) return blob;
      }
    } catch {}

    try {
      if (md.mediaBlob && typeof md.mediaBlob.forceToBlob === 'function') {
        try {
          const blob = md.mediaBlob.forceToBlob();
          if (blob) return blob;
        } catch (e) {
          const emsg = String(e?.message || e || '');
          if (/msgChunks|forceToBlob|Cannot read properties of undefined/i.test(emsg)) {
            try { md.mediaBlob = null; } catch {}
            return null;
          }
          throw e;
        }
      }
    } catch {}

    return null;
  }

  let dlFnName = null;

  async function downloadAnyMedia(message) {
    patchWppDownloadMedia();

    const W = window.WPP?.chat || {};
    const id = message?.id?._serialized || message?.id || message?._serialized || message;

    if (message && typeof message === 'object' && typeof message.downloadMedia === 'function') {
      const md = message.mediaData || message._mediaData || null;

      try {
        if (md?.mediaBlob && typeof md.mediaBlob.forceToBlob === 'function' && !md.mediaBlob.__wamdSafePatched) {
          const origForce = md.mediaBlob.forceToBlob.bind(md.mediaBlob);
          md.mediaBlob.forceToBlob = function () {
            try {
              return origForce();
            } catch (e) {
              const emsg = String(e?.message || e || '');
              if (/msgChunks|forceToBlob|Cannot read properties of undefined/i.test(emsg)) return null;
              throw e;
            }
          };
          md.mediaBlob.__wamdSafePatched = true;
        }
      } catch {}

      try { if (md?.mediaBlob) md.mediaBlob = null; } catch {}

      // Force a real fetch rather than reading whatever is cached. WhatsApp
      // Web can hold a low resolution preview blob in memory before the full
      // quality original has been fetched, so taking the cached blob saves
      // images and videos at reduced quality. Calling downloadMedia() again
      // is cheap when the full file is already present.
      await message.downloadMedia({ downloadEvenIfExpensive: true, rmrReason: 1, isUserInitiated: true });

      // The blob usually lands in the cache as downloadMedia() resolves.
      // Poll briefly instead of always sleeping a fixed 650ms per file,
      // which added minutes to large batches.
      const deadline = Date.now() + 650;
      for (;;) {
        const blob = await getBlobFromMessageCaches(message, id);
        if (blob) return blob;
        if (Date.now() >= deadline) break;
        await new Promise(r => setTimeout(r, 50));
      }

      throw new Error(`message.downloadMedia() completed but no blob was cached for ${id}`);
    }

    // Fallback: the lower-level WPP.chat API.
    if (!dlFnName) {
      if (typeof W.downloadMediaMessage === 'function') dlFnName = 'downloadMediaMessage(message)';
      else if (typeof W.downloadMedia === 'function') dlFnName = 'downloadMedia(id)';
      else if (typeof W.downloadMessage === 'function') dlFnName = 'downloadMessage(id)';
      else dlFnName = 'NONE';
    }

    if (dlFnName === 'downloadMediaMessage(message)') return await W.downloadMediaMessage(message);
    if (dlFnName === 'downloadMedia(id)') return await W.downloadMedia(id);
    if (dlFnName === 'downloadMessage(id)') return await W.downloadMessage(id);

    throw new Error('No downloadMedia* API available in this WhatsApp Web build');
  }

  async function safeDownloadBlob(m, { timeoutMs = 45000, retries = 1 } = {}) {
    const mid = m?.id?._serialized || m?.id || '';
    const kind = (m.type || m.mediaType || '').toLowerCase();

    for (let attempt = 1; attempt <= retries + 1; attempt++) {
      try {
        const blob = await withTimeout(downloadAnyMedia(m), timeoutMs, `downloadAnyMedia kind=${kind} id=${mid} attempt=${attempt}`);

        if (!blob || typeof blob.arrayBuffer !== 'function') throw new Error('download returned an invalid blob');
        if (typeof blob.size === 'number' && blob.size === 0) throw new Error('blob size = 0 (media not available)');

        return blob;
      } catch (e) {
        if (attempt > retries) {
          log(`SKIP: id=${mid}, kind=${kind} -> ${e?.message || e}`);
        }
        if (attempt <= retries) await new Promise(r => setTimeout(r, 400));
      }
    }

    return null;
  }

  // --- Shared helpers from inpage/lib.js and the vendored zip.js ------------
  const LIB = window.__WAMD_LIB__;
  const ZIP = window.zip;
  // WhatsApp Web's CSP blocks blob: workers, and STORE mode needs no codec
  // anyway, so zip.js runs on the main thread.
  if (ZIP?.configure) ZIP.configure({ useWebWorkers: false });

  const BRIDGE_LIMIT_BYTES = 32 * 1024 * 1024;     // larger files are saved by the page
  const VERIFY_MAX_BYTES = 512 * 1024 * 1024;      // hashing reads the whole file into memory
  const ZIP_PART_LIMIT_BYTES = 1024 * 1024 * 1024; // one ZIP per ~1 GB of media
  const JOB_FLUSH_MS = 2000;
  const PREVIEW_THUMB_LIMIT = 3000;

  // --- Extension bridge -----------------------------------------------------
  // Requests go page -> content.js -> background.js and the answer comes back
  // as a 'wa:rpc:ack' with the same id.
  let rpcSeq = 0;
  const pendingRpc = new Map();

  window.addEventListener('message', (ev) => {
    if (ev.source !== window) return;
    const { data } = ev;
    if (!data || data.__from !== 'wamd:content' || data.type !== 'wa:rpc:ack') return;
    const pending = pendingRpc.get(data.id);
    if (!pending) return;
    pendingRpc.delete(data.id);
    clearTimeout(pending.timer);
    pending.resolve(data.res || { ok: false, error: 'empty response' });
  });

  function sendToExtension(message, timeoutMs) {
    return new Promise((resolve) => {
      const id = `wamd_${Date.now()}_${++rpcSeq}`;
      const timer = setTimeout(() => {
        pendingRpc.delete(id);
        resolve({ ok: false, error: 'no answer from the extension' });
      }, timeoutMs);
      pendingRpc.set(id, { resolve, timer });
      window.postMessage({ __from: 'wamd:inpage', id, ...message }, '*');
    });
  }

  const rpc = (op, args = {}, timeoutMs = 20000) => sendToExtension({ type: 'wa:rpc', op, args }, timeoutMs);

  // FileReader encodes natively, several times faster than building a
  // binary string in JS, and skips an extra ArrayBuffer copy.
  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const url = String(reader.result || '');
        resolve(url.slice(url.indexOf(',') + 1));
      };
      reader.onerror = () => reject(reader.error || new Error('could not read file'));
      reader.readAsDataURL(blob);
    });
  }

  async function saveViaExtension(blob, filename, mime) {
    const base64 = await blobToBase64(blob);
    // background.js waits for the file to finish writing before answering.
    return sendToExtension({ type: 'wa:download', payload: { base64, filename, mime } }, 6 * 60 * 1000);
  }

  // Single large files (a ZIP, or one media file too big for the extension
  // message channel) are saved by the page instead. Chrome strips folders
  // from the download attribute, so these land in the Downloads root.
  function saveBlobFromPage(blob, filename) {
    const url = URL.createObjectURL(blob);
    try {
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      a.remove();
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 120000);
    }
  }

  // --- Message helpers --------------------------------------------------------
  const msgIdOf = (m) => {
    const v = m?.id?._serialized ?? m?.id;
    return typeof v === 'string' ? v : '';
  };
  const kindOf = (m) => (m?.type || m?.mediaType || '').toLowerCase();
  const tsOf = (m) => m?.t || m?.timestamp || 0;

  function filehashOf(m) {
    const md = m?.mediaData || m?._mediaData;
    const h = md?.filehash || m?.filehash || '';
    return typeof h === 'string' ? h : '';
  }

  // Identifies a file across runs. The content hash also catches the same
  // file forwarded into several chats; the message id is the fallback.
  function seenKeyOf(m) {
    const h = filehashOf(m);
    return h ? `h:${LIB.normalizeBase64(h)}` : `m:${msgIdOf(m)}`;
  }

  function declaredSizeOf(m) {
    const md = m?.mediaData || m?._mediaData;
    const n = Number(m?.size || md?.size || 0);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }

  function originalNameOf(m) {
    return m?.filename || m?.fileName || m?.title || '';
  }

  // Image and video messages carry a small base64 JPEG thumbnail in `body`.
  function thumbnailOf(m) {
    const kind = kindOf(m);
    if (kind !== 'image' && kind !== 'video') return '';
    const b = m?.body;
    if (typeof b === 'string' && b.length < 80000 && b.startsWith('/9j/')) return `data:image/jpeg;base64,${b}`;
    return '';
  }

  function captionOf(m) {
    const c = m?.caption;
    return typeof c === 'string' ? c : '';
  }

  async function getMessageByIdSafe(id) {
    try {
      const res = await window.WPP.chat.getMessageById(id);
      return Array.isArray(res) ? res[0] || null : res || null;
    } catch {
      return null;
    }
  }

  // --- Download + verification ----------------------------------------------
  // Hashes the downloaded bytes and compares them with the SHA-256 WhatsApp
  // recorded when the file was sent. A mismatch gets one fresh download; if
  // it still differs the file is kept but reported as unverified, since
  // dropping a file the user asked for is worse than flagging it.
  async function downloadVerified(m, verify) {
    const expected = filehashOf(m);
    for (let attempt = 1; attempt <= 2; attempt++) {
      const blob = await safeDownloadBlob(m, { timeoutMs: getTimeoutForMedia(m), retries: 1 });
      if (!blob) return { blob: null, verified: false };
      if (!verify || !expected || blob.size > VERIFY_MAX_BYTES) return { blob, verified: false };

      const actual = await LIB.sha256Base64(blob);
      if (LIB.hashesEqual(actual, expected)) return { blob, verified: true };

      if (attempt === 1) {
        log(`Checksum mismatch for ${msgIdOf(m)}, downloading it again`);
        const md = m?.mediaData || m?._mediaData;
        try { if (md?.mediaBlob) md.mediaBlob = null; } catch {}
      } else {
        log(`Checksum still differs for ${msgIdOf(m)}, kept but marked unverified`);
        return { blob, verified: false };
      }
    }
    return { blob: null, verified: false };
  }

  async function finalizeBlob(m, blob, opts) {
    const mime = blob.type || m.mimetype || 'application/octet-stream';
    if (opts.behavior.stampDates && kindOf(m) === 'image' && /jpe?g/i.test(mime)) {
      try {
        return await LIB.stampJpegDate(blob, tsOf(m));
      } catch (e) {
        log(`Could not add the date to ${msgIdOf(m)}: ${e?.message || e}`);
      }
    }
    return blob;
  }

  // --- Bounded-concurrency pool ---
  async function runPool(items, worker, limit) {
    const size = Math.max(1, Math.min(Number(limit) || 4, 8));
    let cursor = 0;

    async function runNext() {
      for (;;) {
        const i = cursor++;
        if (i >= items.length) return;
        try {
          await worker(items[i], i);
        } catch (e) {
          log(`Unexpected error on item ${i + 1}: ${e?.message || e}`);
        }
      }
    }

    await Promise.all(Array.from({ length: Math.min(size, items.length) }, runNext));
  }

  // --- Persistent queue --------------------------------------------------------
  // The job lists every chat in the run and, once a chat has been scanned,
  // the message ids still to save. It is written to chrome.storage (through
  // background.js) shortly after each change, so closing the tab or browser
  // mid-run leaves a queue the popup can resume.
  function createJobTracker(job) {
    const done = new Map();       // chatId -> Set of finished message ids
    let seenToAdd = [];
    let timer = null;
    let flushing = Promise.resolve();

    function snapshot() {
      return {
        ...job,
        updatedAt: Date.now(),
        chats: job.chats.map(c => {
          const finished = done.get(c.chatId);
          return {
            ...c,
            pending: c.pending && finished ? c.pending.filter(([id]) => !finished.has(id)) : c.pending
          };
        })
      };
    }

    async function writeNow() {
      clearTimeout(timer);
      timer = null;
      const keys = seenToAdd;
      seenToAdd = [];
      if (keys.length) {
        const res = await rpc('seen:add', { keys });
        if (!res?.ok) log(`Could not update download history: ${res?.error || 'unknown error'}`);
      }
      const res = await rpc('job:save', { job: snapshot() });
      if (!res?.ok) log(`Could not save the download queue: ${res?.error || 'unknown error'}`);
    }

    const flush = () => (flushing = flushing.then(writeNow, writeNow));

    return {
      job,
      setPending(chatId, list) {
        const chat = job.chats.find(c => c.chatId === chatId);
        if (chat) chat.pending = list;
        return flush();
      },
      markDone(chatId, id, seenKey) {
        if (!done.has(chatId)) done.set(chatId, new Set());
        done.get(chatId).add(id);
        if (seenKey) seenToAdd.push(seenKey);
        if (!timer) timer = setTimeout(flush, JOB_FLUSH_MS);
      },
      flush,
      async clear() {
        await flush();
        await rpc('job:clear', { id: job.id });
      }
    };
  }

  // --- Run state, pause and stop ---------------------------------------------
  let activeRun = null;

  function runSnapshot() {
    if (!activeRun) return { running: false };
    const r = activeRun;
    return {
      running: true,
      phase: r.phase,
      paused: r.gate.paused,
      stopping: r.gate.stopped,
      chatIndex: r.chatIndex,
      chatCount: r.chatCount,
      chatName: r.chatName,
      done: r.done,
      total: r.total,
      stats: { ...r.stats }
    };
  }

  function broadcastState() {
    busSend('wa:state', { state: runSnapshot() });
  }

  function beginRun(phase) {
    if (activeRun) return null;
    activeRun = {
      phase,
      gate: LIB.createRunGate(),
      chatIndex: 0,
      chatCount: 0,
      chatName: '',
      done: 0,
      total: 0,
      startedAt: Date.now(),
      stats: { saved: 0, verified: 0, failed: 0, duplicates: 0, skippedSeen: 0, bytes: 0 }
    };
    broadcastState();
    return activeRun;
  }

  function endRun() {
    activeRun = null;
    broadcastState();
  }

  // Progress is posted at most every 150ms (plus the final count) so a
  // batch of thousands of small files does not flood the popup with
  // messages and re-renders.
  const PROGRESS_INTERVAL_MS = 150;
  function reportProgress(run) {
    const now = Date.now();
    const finished = run.total > 0 && run.done >= run.total;
    if (!finished && now - (run.lastProgressAt || 0) < PROGRESS_INTERVAL_MS) return;
    run.lastProgressAt = now;
    busSend('wa:progress', { done: run.done, total: run.total, saved: run.stats.saved });
  }

  // --- ZIP output ----------------------------------------------------------------
  // Files are added to the archive one at a time as they finish downloading
  // and zip.js streams the archive into a Blob, so the browser can keep the
  // data out of the JavaScript heap (Chrome pages large blobs to disk). The
  // old approach held every file plus a full copy of the archive in memory
  // at once. Media is already compressed, so entries are stored as-is.
  function createZipSink({ baseName, chatId, opts, run, tracker }) {
    const password = opts.pack.zipPassword || '';
    const writerOptions = { level: 0, useWebWorkers: false };
    if (password) {
      writerOptions.password = password;
      if (opts.pack.zipEncryption === 'zipcrypto') writerOptions.zipCrypto = true;
      else writerOptions.encryptionStrength = 3; // AES-256
    }

    let writer = null;
    let partNo = 0;
    let partBytes = 0;
    let partEntries = [];
    let names = new Set();
    let chain = Promise.resolve();

    function open() {
      writer = new ZIP.ZipWriter(new ZIP.BlobWriter('application/zip'), writerOptions);
      partBytes = 0;
      partEntries = [];
      names = new Set();
    }

    async function closePart(isLast) {
      const entries = partEntries;
      const w = writer;
      writer = null;
      if (!w) return;
      if (!entries.length) { await w.close().catch(() => {}); return; }

      partNo++;
      const zipBlob = await w.close();
      const zipName = isLast && partNo === 1 ? `${baseName}.zip` : `${baseName}_part${partNo}.zip`;

      if (opts.behavior.verify) {
        // Read the archive back and make sure every entry made it in.
        let count = -1;
        const reader = new ZIP.ZipReader(new ZIP.BlobReader(zipBlob));
        try {
          count = (await reader.getEntries()).length;
        } catch (e) {
          log(`Could not read back ${zipName}: ${e?.message || e}`);
        } finally {
          await reader.close().catch(() => {});
        }
        if (count !== entries.length) {
          log(`${zipName} failed its check (${count} of ${entries.length} entries). Not saved; resume to try again.`);
          run.stats.failed += entries.length;
          return;
        }
      }

      const res = saveBlobFromPage(zipBlob, zipName);
      if (!res.ok) {
        log(`Save failed: ${zipName}, ${res.error}`);
        run.stats.failed += entries.length;
        return;
      }

      for (const e of entries) {
        run.stats.saved++;
        run.stats.bytes += e.size;
        if (opts.behavior.verify && e.verified) run.stats.verified++;
        tracker.markDone(chatId, e.id, e.seenKey);
      }
      log(`Saved ${zipName} (${entries.length} file(s), ${LIB.formatBytes(zipBlob.size)})`);
      await tracker.flush();
    }

    function enqueue(fn) {
      const next = chain.then(fn);
      chain = next.catch(() => {});
      return next;
    }

    return {
      add({ blob, name, date, id, seenKey, verified }) {
        return enqueue(async () => {
          try {
            if (writer && partEntries.length && partBytes + blob.size > ZIP_PART_LIMIT_BYTES) {
              await closePart(false);
            }
            if (!writer) open();
            const entryName = LIB.uniqueName(name, names);
            await writer.add(entryName, new ZIP.BlobReader(blob), { lastModDate: date });
            partBytes += blob.size;
            partEntries.push({ id, seenKey, verified, size: blob.size });
          } catch (e) {
            log(`Could not add ${name} to the ZIP: ${e?.message || e}`);
            run.stats.failed++;
          }
        });
      },
      finish() {
        return enqueue(() => closePart(true));
      }
    };
  }

  // --- Per-chat download ----------------------------------------------------------
  async function downloadChat({ chat, items, opts, run, tracker, seenRun }) {
    const { chatId, name: chatName } = chat;
    const behavior = opts.behavior;

    // Skip files saved in an earlier run, then duplicates within this run.
    let seenBefore = new Set();
    if (behavior.skipSeen && items.length) {
      const res = await rpc('seen:filter', { keys: items.map(it => seenKeyOf(it.m)) });
      if (res?.ok) seenBefore = new Set(res.keys || []);
      else log(`Could not read download history: ${res?.error || 'unknown error'}`);
    }

    const work = [];
    let skippedSeen = 0;
    let duplicates = 0;
    for (const it of items) {
      const id = msgIdOf(it.m);
      if (seenBefore.has(seenKeyOf(it.m))) {
        skippedSeen++;
        tracker.markDone(chatId, id);
        continue;
      }
      const hash = filehashOf(it.m);
      if (behavior.skipDuplicates && hash) {
        const h = LIB.normalizeBase64(hash);
        if (seenRun.has(h)) {
          duplicates++;
          tracker.markDone(chatId, id);
          continue;
        }
        seenRun.add(h);
      }
      work.push(it);
    }
    run.stats.skippedSeen += skippedSeen;
    run.stats.duplicates += duplicates;
    if (skippedSeen) log(`Skipped ${skippedSeen} file(s) already downloaded before (turn off "Skip files downloaded before" to get them again)`);
    if (duplicates) log(`Skipped ${duplicates} duplicate file(s)`);

    run.done = 0;
    run.total = work.length;
    run.lastProgressAt = 0; // always show the new chat's starting count
    reportProgress(run);
    broadcastState();
    if (!work.length) {
      if (items.length) log('Nothing new to download in this chat.');
      return;
    }

    const concurrency = Math.max(1, Math.min(Number(opts.pack.concurrency) || 4, 8));
    log(`Downloading ${work.length} file(s), up to ${concurrency} at a time...`);

    const chatFolder = sanitizeFilename(chatName) || 'Chat';
    const zipSink = opts.pack.saveAsZip
      ? createZipSink({ baseName: `${chatFolder}_media`, chatId, opts, run, tracker })
      : null;
    let warnedLarge = false;

    await runPool(work, async ({ m, index }) => {
      if (!(await run.gate.checkpoint())) return;

      const id = msgIdOf(m);
      const kind = kindOf(m);
      const ts = tsOf(m) || Math.floor(Date.now() / 1000);

      try {
        if (isProbablyUnavailableByMessage(m)) {
          log(`skip #${index}: ${id} (${kind}), media not available on WhatsApp's servers`);
          run.stats.failed++;
          tracker.markDone(chatId, id);
          return;
        }

        const { blob: raw, verified } = await downloadVerified(m, behavior.verify);
        if (!raw) {
          run.stats.failed++;
          tracker.markDone(chatId, id);
          return;
        }

        const blob = await finalizeBlob(m, raw, opts);
        const mime = raw.type || m.mimetype || 'application/octet-stream';
        const senderName = opts.naming?.includeSenderName ? await resolveSenderName(m) : '';
        const filename = makeFilename({
          chatName, senderName, ts, index, mime,
          caption: captionOf(m), extHint: '', naming: opts.naming, message: m, kind
        });
        const seenKey = seenKeyOf(m);

        if (zipSink) {
          await zipSink.add({ blob, name: filename, date: new Date(ts * 1000), id, seenKey, verified });
          return;
        }

        let res;
        if (blob.size > BRIDGE_LIMIT_BYTES) {
          if (!warnedLarge) {
            log('Files over 32 MB are saved straight to your Downloads folder, outside the chat folder.');
            warnedLarge = true;
          }
          res = saveBlobFromPage(blob, filename);
        } else {
          res = await saveViaExtension(blob, `WA Media Downloads/${chatFolder}/${filename}`, mime);
        }

        if (res?.ok) {
          run.stats.saved++;
          run.stats.bytes += blob.size;
          if (behavior.verify && verified && res.verified) run.stats.verified++;
          tracker.markDone(chatId, id, seenKey);
        } else {
          // Left in the queue so a resumed run tries it again.
          run.stats.failed++;
          log(`Save failed: ${filename}, ${res?.error || 'unknown error'}`);
        }
      } finally {
        run.done++;
        reportProgress(run);
      }
    }, concurrency);

    if (zipSink) {
      if (run.gate.stopped) log('Stopped. Saving the files collected so far...');
      log('Finishing ZIP...');
      await zipSink.finish();
    }
  }

  // --- Run orchestration --------------------------------------------------------------
  function normalizeOpts(raw = {}) {
    const pack = raw.pack || {};
    const behavior = raw.behavior || {};
    return {
      types: Array.isArray(raw.types) ? raw.types.filter(t => typeof t === 'string') : [],
      from: Number.isFinite(raw.from) ? raw.from : undefined,
      to: Number.isFinite(raw.to) ? raw.to : undefined,
      naming: raw.naming || {},
      pack: {
        saveAsZip: !!pack.saveAsZip,
        deepScan: !!pack.deepScan,
        concurrency: Math.max(1, Math.min(Number(pack.concurrency) || 4, 8)),
        zipPassword: typeof pack.zipPassword === 'string' ? pack.zipPassword : '',
        zipEncryption: pack.zipEncryption === 'zipcrypto' ? 'zipcrypto' : 'aes'
      },
      behavior: {
        skipDuplicates: behavior.skipDuplicates !== false,
        skipSeen: !!behavior.skipSeen,
        stampDates: behavior.stampDates !== false,
        verify: behavior.verify !== false
      }
    };
  }

  // What gets persisted: everything except the password.
  function persistableOpts(opts) {
    const { zipPassword, ...pack } = opts.pack;
    return { ...opts, pack: { ...pack, encrypted: !!zipPassword } };
  }

  function scanLimits(pack) {
    return {
      estimatedBatch: pack.deepScan ? 1000 : 700,
      maxBatches: pack.deepScan ? 200 : 80
    };
  }

  // Cached result of the last "Pick files" scan, so downloading a selection
  // reuses the message objects instead of scanning again.
  let lastScan = null; // { byId: Map(id -> { m, index, chatId }) }

  async function resolvePendingItems(pending) {
    const items = [];
    let missing = 0;
    for (let i = 0; i < pending.length; i += 25) {
      const slice = pending.slice(i, i + 25);
      const found = await Promise.all(slice.map(async ([id, index]) => {
        const cached = lastScan?.byId.get(id);
        const m = cached?.m || await getMessageByIdSafe(id);
        return m ? { m, index } : null;
      }));
      for (const f of found) {
        if (f) items.push(f);
        else missing++;
      }
    }
    if (missing) log(`${missing} queued message(s) are no longer available and were skipped`);
    return items;
  }

  async function runDownload({ job, opts }) {
    const run = beginRun('downloading');
    if (!run) {
      log('A download is already running. Pause or stop it first.');
      return null;
    }

    const tracker = createJobTracker(job);
    const seenRun = new Set();
    let status = 'complete';

    try {
      await ensureReady();
      if (opts.pack.saveAsZip && !ZIP?.ZipWriter) {
        throw new Error('The ZIP library did not load. Reload WhatsApp Web and try again.');
      }
      await tracker.flush();

      run.chatCount = job.chats.length;
      for (let i = 0; i < job.chats.length; i++) {
        if (!(await run.gate.checkpoint())) break;
        const chat = job.chats[i];
        run.chatIndex = i + 1;
        run.chatName = chat.name;
        run.phase = 'scanning';
        run.done = 0;
        run.total = 0;
        broadcastState();
        if (job.chats.length > 1) log(`Chat ${i + 1}/${job.chats.length}: ${chat.name}`);

        let items;
        if (Array.isArray(chat.pending)) {
          items = await resolvePendingItems(chat.pending);
        } else {
          const msgs = await fetchMediaMessages({
            chatId: chat.chatId, types: opts.types, from: opts.from, to: opts.to,
            gate: run.gate, ...scanLimits(opts.pack)
          });
          // A scan cut short by Stop is incomplete, so leave this chat
          // unscanned in the queue and let a resumed run scan it again.
          if (run.gate.stopped) break;
          items = msgs.map((m, idx) => ({ m, index: idx + 1 }));
          await tracker.setPending(chat.chatId, items.map(it => [msgIdOf(it.m), it.index]));
        }
        if (run.gate.stopped) break;
        if (!items.length) {
          log('No media found for the selected filters.');
          continue;
        }

        run.phase = 'downloading';
        broadcastState();
        await downloadChat({ chat, items, opts, run, tracker, seenRun });
      }

      if (run.gate.stopped) status = 'stopped';
    } catch (e) {
      status = 'failed';
      log('Download error: ' + (e?.message || e));
    }

    const s = run.stats;
    try {
      if (status === 'complete') await tracker.clear();
      else await tracker.flush();
      await rpc('history:add', {
        entry: {
          at: Date.now(),
          chats: job.chats.map(c => c.name),
          status,
          ...s,
          zip: opts.pack.saveAsZip,
          durationMs: Date.now() - run.startedAt
        }
      });
    } catch (e) {
      log('Could not record this run: ' + (e?.message || e));
    }

    const parts = [`${s.saved} saved`];
    if (opts.behavior.verify) parts.push(`${s.verified} verified`);
    if (s.duplicates) parts.push(`${s.duplicates} duplicate(s) skipped`);
    if (s.skippedSeen) parts.push(`${s.skippedSeen} downloaded before`);
    if (s.failed) parts.push(`${s.failed} failed`);
    log(`${status === 'stopped' ? 'Stopped' : 'Done'}. ${parts.join(', ')} (${LIB.formatBytes(s.bytes)}).`);
    if (status !== 'complete') log('The remaining files are queued. Open the popup and click Resume to continue.');

    endRun();
    return { count: s.saved, chats: job.chats.length, status, stats: { ...s } };
  }

  function newJob(chats, opts) {
    return {
      v: 1,
      id: `job_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      createdAt: Date.now(),
      opts: persistableOpts(opts),
      chats
    };
  }

  async function chatNameMap() {
    const chats = await listChats();
    return new Map(chats.map(c => [c.id, c.name]));
  }

  function rangeFromDates(dateFrom, dateTo) {
    let from = dateFrom ? dayRangeToEpochSeconds(dateFrom).start : undefined;
    let to = dateTo ? dayRangeToEpochSeconds(dateTo).end : undefined;
    if (from != null && to != null && from > to) {
      // Swapped inputs: use the range the user meant.
      from = dayRangeToEpochSeconds(dateTo).start;
      to = dayRangeToEpochSeconds(dateFrom).end;
    }
    return { from, to };
  }

  // Starts a download from popup input. With `selection` (chatId -> ids from
  // the last scan) only those files are saved.
  async function startDownload(payload) {
    const { chatIds, types, dateFrom, dateTo, naming, pack, behavior, selection } = payload || {};
    const opts = normalizeOpts({ types, naming, pack, behavior, ...rangeFromDates(dateFrom, dateTo) });
    const names = await chatNameMap();

    let chats;
    if (selection && typeof selection === 'object') {
      chats = Object.entries(selection)
        .filter(([, ids]) => Array.isArray(ids) && ids.length)
        .map(([chatId, ids]) => ({
          chatId,
          name: names.get(chatId) || chatId,
          pending: ids.map(id => [id, lastScan?.byId.get(id)?.index || 0])
        }));
    } else {
      const ids = Array.isArray(chatIds) ? chatIds.filter(Boolean) : [];
      chats = ids.map(chatId => ({ chatId, name: names.get(chatId) || chatId, pending: null }));
    }

    if (!chats.length) throw new Error('No chat or file selected');
    return runDownload({ job: newJob(chats, opts), opts });
  }

  async function continueJob({ job, zipPassword }) {
    if (!job || !Array.isArray(job.chats)) throw new Error('No saved queue to resume');
    if (job.opts?.pack?.encrypted && !zipPassword) {
      throw new Error('This queue saves to a password-protected ZIP. Enter the password, then resume.');
    }
    const opts = normalizeOpts({ ...job.opts, pack: { ...job.opts?.pack, zipPassword: zipPassword || '' } });
    log('Resuming the saved queue...');
    return runDownload({ job, opts });
  }

  // --- Scan for preview ("Pick files") ---------------------------------------------
  async function scanForPreview(payload) {
    const run = beginRun('scanning');
    if (!run) throw new Error('A download is already running. Pause or stop it first.');

    try {
      await ensureReady();
      const { chatIds, types, dateFrom, dateTo, pack } = payload || {};
      const opts = normalizeOpts({ types, pack, ...rangeFromDates(dateFrom, dateTo) });
      const ids = Array.isArray(chatIds) ? chatIds.filter(Boolean) : [];
      const names = await chatNameMap();

      const byId = new Map();
      const items = [];
      run.chatCount = ids.length;
      for (let i = 0; i < ids.length && !run.gate.stopped; i++) {
        const chatId = ids[i];
        run.chatIndex = i + 1;
        run.chatName = names.get(chatId) || chatId;
        broadcastState();
        const msgs = await fetchMediaMessages({
          chatId, types: opts.types, from: opts.from, to: opts.to, gate: run.gate, ...scanLimits(opts.pack)
        });
        msgs.forEach((m, idx) => {
          const id = msgIdOf(m);
          if (!id || byId.has(id)) return;
          byId.set(id, { m, index: idx + 1, chatId });
          items.push({ m, chatId, chatName: run.chatName });
        });
      }

      const seen = new Set();
      if (items.length) {
        const res = await rpc('seen:filter', { keys: items.map(it => seenKeyOf(it.m)) });
        if (res?.ok) (res.keys || []).forEach(k => seen.add(k));
      }

      const hashes = new Set();
      const out = items.map((it, i) => {
        const m = it.m;
        const h = filehashOf(m);
        const nh = h ? LIB.normalizeBase64(h) : '';
        const dup = !!nh && hashes.has(nh);
        if (nh) hashes.add(nh);
        return {
          id: msgIdOf(m),
          chatId: it.chatId,
          chatName: it.chatName,
          kind: kindOf(m) === 'ptt' ? 'audio' : kindOf(m),
          ts: tsOf(m),
          size: declaredSizeOf(m),
          name: String(originalNameOf(m) || '').slice(0, 120),
          caption: captionOf(m).slice(0, 120),
          thumb: i < PREVIEW_THUMB_LIMIT ? thumbnailOf(m) : '',
          dup,
          seen: seen.has(seenKeyOf(m))
        };
      });

      lastScan = { byId };
      log(`Found ${out.length} file(s). Pick the ones you want, then click Download selected.`);
      return { items: out, stopped: run.gate.stopped };
    } finally {
      endRun();
    }
  }

  // --- Command handler (popup -> content.js -> here) ---
  const reply = (cmd, payload) => window.postMessage({ __from: 'wamd:inpage', type: 'inpage:resp', cmd, payload }, '*');
  const replyError = (cmd, error) => window.postMessage({ __from: 'wamd:inpage', type: 'inpage:error', cmd, error }, '*');

  window.addEventListener('message', async (ev) => {
    if (ev.source !== window) return;
    const { data } = ev;
    if (!data || data.__from !== 'wamd:inpage' || data.type !== 'popup:cmd') return;

    const { cmd, payload } = data;

    try {
      switch (cmd) {
        case 'listChats':
          reply(cmd, await listChats());
          return;

        case 'getStats': {
          const { selectedChatId } = payload || {};
          if (!selectedChatId) return replyError(cmd, 'Missing selectedChatId');
          reply(cmd, await getChatStats(selectedChatId));
          return;
        }

        case 'loadMore': {
          const { selectedChatId } = payload || {};
          if (!selectedChatId) return replyError(cmd, 'Missing selectedChatId');
          reply(cmd, await loadMoreMessages(selectedChatId));
          return;
        }

        case 'status':
          reply(cmd, runSnapshot());
          return;

        case 'pause':
          if (activeRun) { activeRun.gate.pause(); log('Paused. Files already in progress will finish first.'); }
          broadcastState();
          return;

        case 'unpause':
          if (activeRun) { activeRun.gate.resume(); log('Resumed.'); }
          broadcastState();
          return;

        case 'stop':
          if (activeRun) { activeRun.gate.stop(); log('Stopping after the files in progress...'); }
          broadcastState();
          return;

        case 'scan':
          reply(cmd, await scanForPreview(payload));
          return;

        case 'download': {
          const res = await startDownload(payload);
          if (res) reply(cmd, res);
          return;
        }

        case 'continueJob': {
          const res = await continueJob(payload || {});
          if (res) reply('download', res);
          return;
        }

        default:
          replyError(cmd, 'Unknown cmd');
      }
    } catch (e) {
      replyError(cmd, String(e?.message || e));
    }
  });

  // Optional direct channel for use from the page's own devtools console,
  // without going through content.js at all.
  window.__WAMD_DIRECT_CMD = async (cmd, payload) => {
    try {
      if (cmd === 'listChats') return { ok: true, data: await listChats() };
      if (cmd === 'download') {
        const p = { ...(payload || {}) };
        if (!p.chatIds && p.selectedChatId) p.chatIds = [p.selectedChatId];
        const res = await startDownload(p);
        return res ? { ok: true, data: res } : { ok: false, error: 'A download is already running' };
      }
      if (cmd === 'status') return { ok: true, data: runSnapshot() };
      return { ok: false, error: 'Unknown cmd' };
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  };
})();
