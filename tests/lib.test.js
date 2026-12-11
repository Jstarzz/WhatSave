// Unit tests for inpage/lib.js. Run with: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const lib = require('../inpage/lib.js');

// Minimal JPEG: SOI, JFIF APP0, SOS, a few bytes of scan data, EOI.
function makeJpeg({ withExif = false } = {}) {
  const parts = [
    [0xff, 0xd8],
    [0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]
  ];
  if (withExif) parts.push([0xff, 0xe1, 0x00, 0x08, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00]);
  parts.push([0xff, 0xda, 0x00, 0x02, 0x11, 0x22, 0x33], [0xff, 0xd9]);
  return new Blob([new Uint8Array(parts.flat())], { type: 'image/jpeg' });
}

function readTiffAscii(tiff, offset, count) {
  return String.fromCharCode(...tiff.subarray(offset, offset + count - 1));
}

// Reads tag -> value for an IFD in a big-endian TIFF.
function readIfd(tiff, at) {
  const v = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
  const n = v.getUint16(at);
  const tags = {};
  for (let i = 0; i < n; i++) {
    const p = at + 2 + i * 12;
    const tag = v.getUint16(p);
    const type = v.getUint16(p + 2);
    const count = v.getUint32(p + 4);
    if (type === 2) tags[tag] = count <= 4 ? readTiffAscii(tiff, p + 8, count) : readTiffAscii(tiff, v.getUint32(p + 8), count);
    else if (type === 4) tags[tag] = v.getUint32(p + 8);
    else tags[tag] = tiff.subarray(p + 8, p + 8 + count);
  }
  return tags;
}

test('stampJpegDate adds EXIF dates right after the JFIF segment', async () => {
  const ts = Math.floor(new Date(2024, 4, 6, 7, 8, 9).getTime() / 1000);
  const out = new Uint8Array(await (await lib.stampJpegDate(makeJpeg(), ts)).arrayBuffer());

  assert.equal(out[0], 0xff);
  assert.equal(out[1], 0xd8);
  assert.equal(out[2], 0xff);
  assert.equal(out[3], 0xe0, 'JFIF stays first');

  const app1 = 2 + 18;
  assert.equal(out[app1], 0xff);
  assert.equal(out[app1 + 1], 0xe1);
  assert.equal(String.fromCharCode(...out.subarray(app1 + 4, app1 + 8)), 'Exif');

  const tiff = out.subarray(app1 + 10);
  assert.equal(String.fromCharCode(tiff[0], tiff[1]), 'MM');
  const ifd0 = readIfd(tiff, 8);
  assert.equal(ifd0[0x0132], '2024:05:06 07:08:09');
  const exif = readIfd(tiff, ifd0[0x8769]);
  assert.equal(exif[0x9003], '2024:05:06 07:08:09');
  assert.equal(exif[0x9004], '2024:05:06 07:08:09');
  assert.match(exif[0x9011], /^[+-]\d\d:\d\d$/);

  const info = lib.inspectJpegHeader(out);
  assert.equal(info.hasExif, true, 'stamped file parses as a JPEG with EXIF');
});

test('stampJpegDate leaves existing EXIF alone', async () => {
  const input = makeJpeg({ withExif: true });
  assert.equal(await lib.stampJpegDate(input, 1700000000), input);
});

test('stampJpegDate ignores data that is not a JPEG', async () => {
  const png = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0])]);
  assert.equal(await lib.stampJpegDate(png, 1700000000), png);
  const truncated = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x40, 0x00])]);
  assert.equal(await lib.stampJpegDate(truncated, 1700000000), truncated);
});

test('sha256Base64 and hashesEqual', async () => {
  const h = await lib.sha256Base64(new Blob(['abc']));
  assert.equal(h, 'ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0=');
  assert.ok(lib.hashesEqual(h, 'ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0'));
  assert.ok(!lib.hashesEqual(h, ''));
  assert.ok(!lib.hashesEqual('', ''));
});

test('uniqueName keeps names unique within a set', () => {
  const taken = new Set();
  assert.equal(lib.uniqueName('a.jpg', taken), 'a.jpg');
  assert.equal(lib.uniqueName('a.jpg', taken), 'a (2).jpg');
  assert.equal(lib.uniqueName('a.jpg', taken), 'a (3).jpg');
  assert.equal(lib.uniqueName('noext', taken), 'noext');
  assert.equal(lib.uniqueName('noext', taken), 'noext (2)');
});

test('formatBytes', () => {
  assert.equal(lib.formatBytes(512), '512 B');
  assert.equal(lib.formatBytes(1536), '1.5 KB');
  assert.equal(lib.formatBytes(50 * 1024 * 1024), '50 MB');
});

test('run gate pauses, resumes and stops', async () => {
  const gate = lib.createRunGate();
  assert.equal(await gate.checkpoint(), true);

  gate.pause();
  let passed = false;
  const waiting = gate.checkpoint().then(v => { passed = v; });
  await new Promise(r => setTimeout(r, 10));
  assert.equal(passed, false, 'held while paused');
  gate.resume();
  await waiting;
  assert.equal(passed, true);

  gate.pause();
  const held = gate.checkpoint();
  gate.stop();
  assert.equal(await held, false, 'stop releases paused workers');
  assert.equal(await gate.checkpoint(), false);
  gate.pause();
  assert.equal(gate.paused, false, 'cannot pause once stopped');
});
