// content.js: thin bridge between the WhatsApp Web page (MAIN world script,
// inpage/app.js) and the extension (popup.js / background.js).
(function () {
  // The manifest registers this script and popup.js also injects it when a
  // ping goes unanswered, so the same isolated world can receive it more than
  // once. Without this guard each injection adds another pair of listeners,
  // and every popup command then reaches the page once per listener, running
  // whole downloads two or three times over concurrently.
  if (window.__WAMD_CONTENT_LOADED__) return;
  window.__WAMD_CONTENT_LOADED__ = true;

  // Page -> extension (background or popup).
  window.addEventListener('message', (ev) => {
    // Only accept messages posted by this window (inpage/app.js), not frames.
    if (ev.source !== window) return;
    const { data } = ev;
    if (!data || data.__from !== 'wamd:inpage') return;

    // Saves and storage requests go to background.js and need an answer
    // routed back to the page, matched by id.
    if (data.type === 'wa:download' || data.type === 'wa:rpc') {
      const reply = (res) => {
        try {
          window.postMessage({ __from: 'wamd:content', type: 'wa:rpc:ack', id: data.id, res }, '*');
        } catch {}
      };
      const message = data.type === 'wa:download'
        ? { type: 'wa:download', payload: data.payload }
        : { type: 'wa:rpc', op: data.op, args: data.args };
      try {
        chrome.runtime.sendMessage(message, (res) => {
          reply(res || { ok: false, error: chrome.runtime.lastError?.message || 'no response' });
        });
      } catch (e) {
        reply({ ok: false, error: String(e) });
      }
      return; // don't also forward this as a generic message
    }

    // Generic forwarding (logs, progress updates, command responses, etc.)
    // Rejects when the popup is closed and nothing is listening; that is
    // expected, so swallow it instead of logging an uncaught rejection.
    try {
      const pending = chrome.runtime.sendMessage({ __from: 'wamd:content', payload: data });
      if (pending && typeof pending.catch === 'function') pending.catch(() => {});
    } catch {}
  });

  // Popup -> page.
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.__to !== 'wamd:content') return;

    // Lightweight ping used by the popup to check whether this content
    // script is alive before sending real commands.
    if (msg.payload && msg.payload.type === 'ping') {
      sendResponse({ ok: true, pong: true });
      return;
    }

    try {
      window.postMessage(msg.payload, '*');
      sendResponse({ ok: true });
    } catch (e) {
      sendResponse({ ok: false, error: String(e) });
    }
  });
})();
