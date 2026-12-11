// Checks that keep the extension's files in step with each other.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const manifest = JSON.parse(read('manifest.json'));

test('versions match across manifest, package.json, popup and page script', () => {
  const v = manifest.version;
  assert.equal(JSON.parse(read('package.json')).version, v);
  // popup.js reloads the WhatsApp tab when these differ, so a mismatch
  // would reload the tab on every popup open.
  assert.match(read('popup.js'), new RegExp(`const APP_VERSION = '${v.replace(/\./g, '\\.')}';`));
  assert.match(read('inpage/app.js'), new RegExp(`const APP_VERSION = '${v.replace(/\./g, '\\.')}';`));
});

test('every file the extension references exists', () => {
  const files = [
    manifest.background.service_worker,
    manifest.action.default_popup,
    ...Object.values(manifest.icons),
    ...manifest.content_scripts.flatMap(c => c.js),
    ...manifest.web_accessible_resources.flatMap(w => w.resources)
  ];
  // Files popup.js injects with chrome.scripting.
  for (const m of read('popup.js').matchAll(/['"]((?:inpage\/)[\w./-]+\.js)['"]/g)) files.push(m[1]);
  for (const m of read('popup.html').matchAll(/(?:src|href)="([^":]+)"/g)) files.push(m[1]);

  for (const f of new Set(files)) {
    assert.ok(fs.existsSync(path.join(root, f)), `missing ${f}`);
  }
});

test('permissions are what the privacy policy documents', () => {
  const privacy = read('PRIVACY.md');
  for (const p of manifest.permissions) {
    if (p === 'activeTab' || p === 'scripting') continue; // documented together
    assert.ok(privacy.includes('`' + p + '`'), `PRIVACY.md does not mention ${p}`);
  }
});
