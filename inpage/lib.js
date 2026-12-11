// inpage/lib.js: small pure helpers used by inpage/app.js.
//
// Kept free of any WhatsApp or extension APIs so they can be unit tested in
// Node (see tests/). Exposed as window.__WAMD_LIB__ in the page and as
// module.exports under Node.
(function (root) {
  'use strict';

  // --- Hashing --------------------------------------------------------------

  function bytesToBase64(bytes) {
    const chunk = 0x8000;
    let bin = '';
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
  }

  // WhatsApp reports filehash as standard base64, but normalise padding and
  // the URL-safe alphabet anyway so a format change cannot cause false
  // mismatches.
  function normalizeBase64(s) {
    return String(s || '').trim().replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
  }

  async function sha256Base64(data) {
    const buf = data instanceof ArrayBuffer ? data : await data.arrayBuffer();
    const digest = await crypto.subtle.digest('SHA-256', buf);
    return bytesToBase64(new Uint8Array(digest));
  }

  function hashesEqual(a, b) {
    const x = normalizeBase64(a);
    return !!x && x === normalizeBase64(b);
  }

  // --- EXIF date stamping ---------------------------------------------------
  //
  // WhatsApp strips EXIF from photos when they are sent, so a saved photo has
  // no capture date and photo libraries sort it by download time instead.
  // stampJpegDate() adds a minimal EXIF block holding the message date. A
  // JPEG that still has EXIF is returned untouched, so existing metadata is
  // always preserved rather than overwritten.

  const HEADER_SCAN_BYTES = 256 * 1024;

  function pad2(n) { return String(n).padStart(2, '0'); }

  function exifDateString(d) {
    return `${d.getFullYear()}:${pad2(d.getMonth() + 1)}:${pad2(d.getDate())} ` +
      `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  }

  function exifOffsetString(d) {
    const off = -d.getTimezoneOffset();
    const sign = off >= 0 ? '+' : '-';
    const abs = Math.abs(off);
    return `${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
  }

  // Builds a big-endian TIFF structure: IFD0 { DateTime, ExifIFDPointer },
  // Exif IFD { ExifVersion, DateTimeOriginal, DateTimeDigitized,
  // OffsetTimeOriginal }. Entries are in ascending tag order as TIFF requires.
  function buildExifTiff(date) {
    const ascii = (s) => {
      const b = new Uint8Array(s.length + 1);
      for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i) & 0x7f;
      return b;
    };
    const dt = ascii(exifDateString(date));       // 20 bytes incl. NUL
    const off = ascii(exifOffsetString(date));    // 7 bytes incl. NUL

    const ifd0Entries = 2;
    const exifEntries = 4;
    const ifd0Offset = 8;
    const ifd0Size = 2 + ifd0Entries * 12 + 4;
    const dtOffset0 = ifd0Offset + ifd0Size;                 // IFD0 DateTime
    const exifIfdOffset = dtOffset0 + dt.length;
    const exifIfdSize = 2 + exifEntries * 12 + 4;
    const dtoOffset = exifIfdOffset + exifIfdSize;           // DateTimeOriginal
    const dtdOffset = dtoOffset + dt.length;                 // DateTimeDigitized
    const offOffset = dtdOffset + dt.length;                 // OffsetTimeOriginal
    let total = offOffset + off.length;
    if (total % 2) total++;

    const out = new Uint8Array(total);
    const v = new DataView(out.buffer);
    out[0] = 0x4d; out[1] = 0x4d;  // "MM"
    v.setUint16(2, 42);
    v.setUint32(4, ifd0Offset);

    const ASCII = 2, LONG = 4, UNDEFINED = 7;
    let p;
    const entry = (tag, type, count, value, inline) => {
      v.setUint16(p, tag); v.setUint16(p + 2, type); v.setUint32(p + 4, count);
      if (inline) out.set(value, p + 8); else v.setUint32(p + 8, value);
      p += 12;
    };

    p = ifd0Offset;
    v.setUint16(p, ifd0Entries); p += 2;
    entry(0x0132, ASCII, dt.length, dtOffset0);
    entry(0x8769, LONG, 1, exifIfdOffset);
    v.setUint32(p, 0);
    out.set(dt, dtOffset0);

    p = exifIfdOffset;
    v.setUint16(p, exifEntries); p += 2;
    entry(0x9000, UNDEFINED, 4, new Uint8Array([0x30, 0x32, 0x33, 0x32]), true); // "0232"
    entry(0x9003, ASCII, dt.length, dtoOffset);
    entry(0x9004, ASCII, dt.length, dtdOffset);
    entry(0x9011, ASCII, off.length, offOffset);
    v.setUint32(p, 0);
    out.set(dt, dtoOffset);
    out.set(dt, dtdOffset);
    out.set(off, offOffset);
    return out;
  }

  function buildExifSegment(date) {
    const tiff = buildExifTiff(date);
    const len = 2 + 6 + tiff.length;
    const seg = new Uint8Array(2 + len);
    seg[0] = 0xff; seg[1] = 0xe1;
    seg[2] = (len >> 8) & 0xff; seg[3] = len & 0xff;
    seg.set([0x45, 0x78, 0x69, 0x66, 0x00, 0x00], 4); // "Exif\0\0"
    seg.set(tiff, 10);
    return seg;
  }

  // Walks the JPEG header segments. Returns null when the data is not a JPEG
  // we can safely edit (not a JPEG, truncated, or the scan window ran out
  // before the image data started).
  function inspectJpegHeader(bytes) {
    if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
    let pos = 2;
    let insertAt = 2;
    let first = true;
    let hasExif = false;

    while (pos + 4 <= bytes.length) {
      if (bytes[pos] !== 0xff) return null;
      const marker = bytes[pos + 1];
      if (marker === 0xff) { pos++; continue; }            // fill byte
      if (marker === 0xda || marker === 0xd9) {            // SOS / EOI
        return { hasExif, insertAt };
      }
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { pos += 2; continue; }
      const len = (bytes[pos + 2] << 8) | bytes[pos + 3];
      if (len < 2) return null;
      if (marker === 0xe1 && pos + 10 <= bytes.length &&
          bytes[pos + 4] === 0x45 && bytes[pos + 5] === 0x78 && bytes[pos + 6] === 0x69 &&
          bytes[pos + 7] === 0x66 && bytes[pos + 8] === 0 && bytes[pos + 9] === 0) {
        hasExif = true;
      }
      // Keep a leading JFIF APP0 first, as most readers expect.
      if (first && marker === 0xe0) insertAt = pos + 2 + len;
      first = false;
      pos += 2 + len;
    }
    return null;
  }

  // Returns a Blob: either a new one with EXIF added, or the input unchanged.
  async function stampJpegDate(blob, epochSeconds) {
    if (!blob || !epochSeconds) return blob;
    const head = new Uint8Array(await blob.slice(0, HEADER_SCAN_BYTES).arrayBuffer());
    const info = inspectJpegHeader(head);
    if (!info || info.hasExif) return blob;
    const segment = buildExifSegment(new Date(epochSeconds * 1000));
    return new Blob(
      [blob.slice(0, info.insertAt), segment, blob.slice(info.insertAt)],
      { type: blob.type || 'image/jpeg' }
    );
  }

  // --- Naming ---------------------------------------------------------------

  // Returns `name`, or `name (2).ext`, `name (3).ext`... so names stay unique
  // within one set (ZIP entries must be unique).
  function uniqueName(name, taken) {
    if (!taken.has(name)) { taken.add(name); return name; }
    const m = name.match(/^(.*?)(\.[^./]{1,10})?$/);
    const stem = m[1];
    const ext = m[2] || '';
    for (let n = 2; ; n++) {
      const candidate = `${stem} (${n})${ext}`;
      if (!taken.has(candidate)) { taken.add(candidate); return candidate; }
    }
  }

  function formatBytes(n) {
    if (!Number.isFinite(n) || n < 0) return '';
    if (n < 1024) return `${n} B`;
    const units = ['KB', 'MB', 'GB', 'TB'];
    let v = n / 1024;
    let i = 0;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
    return `${v >= 10 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
  }

  // --- Pause / stop gate ----------------------------------------------------

  function createRunGate() {
    let paused = false;
    let stopped = false;
    let waiters = [];
    const release = () => { const w = waiters; waiters = []; w.forEach(fn => fn()); };
    return {
      get paused() { return paused; },
      get stopped() { return stopped; },
      pause() { if (!stopped) paused = true; },
      resume() { paused = false; release(); },
      stop() { stopped = true; paused = false; release(); },
      // Resolves true when work may continue, false once stopped.
      async checkpoint() {
        while (paused && !stopped) await new Promise(r => waiters.push(r));
        return !stopped;
      }
    };
  }

  const api = {
    bytesToBase64,
    normalizeBase64,
    sha256Base64,
    hashesEqual,
    exifDateString,
    exifOffsetString,
    buildExifTiff,
    buildExifSegment,
    inspectJpegHeader,
    stampJpegDate,
    uniqueName,
    formatBytes,
    createRunGate
  };

  root.__WAMD_LIB__ = api;
  if (typeof module === 'object' && module && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
