// Tests for background.js storage handling, run against a stubbed chrome API.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8');

function loadBackground({ failWrites = 0 } = {}) {
  const data = {};
  const counters = { writes: 0 };
  let listener = null;
  let failuresLeft = failWrites;

  const storage = {
    async get(key) { return key in data ? { [key]: structuredClone(data[key]) } : {}; },
    async set(obj) {
      counters.writes++;
      await new Promise(r => setTimeout(r, 5));
      if (failuresLeft > 0) { failuresLeft--; throw new Error('disk full'); }
      Object.assign(data, structuredClone(obj));
    },
    async remove(key) { delete data[key]; }
  };

  const chrome = {
    storage: { local: storage },
    downloads: { onChanged: { addListener() {} }, async search() { return []; }, async download() { return 1; } },
    runtime: { onMessage: { addListener(fn) { listener = fn; } } }
  };

  const quiet = { ...console, error() {} };
  vm.runInNewContext(SOURCE, { chrome, console: quiet, setTimeout, clearTimeout, structuredClone });

  const call = (op, args) => new Promise((resolve) => {
    const keepOpen = listener({ type: 'wa:rpc', op, args }, {}, resolve);
    assert.equal(keepOpen, true);
  });
  return { call, data, counters, listener };
}

test('ignores messages that are not addressed to it', () => {
  const { listener } = loadBackground();
  assert.equal(listener({ __from: 'wamd:content', payload: {} }, {}, () => {}), false);
});

test('seen keys are stored, filtered and coalesced into few writes', async () => {
  const bg = loadBackground();
  const adds = [];
  for (let i = 0; i < 20; i++) adds.push(bg.call('seen:add', { keys: [`h:${i}`] }));
  await Promise.all(adds);

  assert.equal(bg.data.wamd_seen.length, 20);
  assert.ok(bg.counters.writes < 20, `expected coalesced writes, got ${bg.counters.writes}`);

  const res = await bg.call('seen:filter', { keys: ['h:3', 'h:99', 5, 'h:19'] });
  assert.deepEqual([...res.keys], ['h:3', 'h:19']);

  const before = bg.counters.writes;
  await bg.call('seen:add', { keys: ['h:3'] });
  assert.equal(bg.counters.writes, before, 'adding known keys does not rewrite storage');
});

test('a failed write does not block later ones', async () => {
  const bg = loadBackground({ failWrites: 1 });
  await assert.rejects(bg.call('seen:add', { keys: ['h:a'] }).then(r => {
    if (!r.ok) throw new Error(r.error);
  }));
  const res = await bg.call('seen:add', { keys: ['h:b'] });
  assert.equal(res.ok, true);
  assert.deepEqual([...bg.data.wamd_seen].sort(), ['h:a', 'h:b']);
});

test('seen:clear forgets everything', async () => {
  const bg = loadBackground();
  await bg.call('seen:add', { keys: ['h:1', 'h:2'] });
  await bg.call('seen:clear');
  assert.equal((await bg.call('seen:count')).size, 0);
  assert.equal('wamd_seen' in bg.data, false);
});

test('job save strips the ZIP password and clear only removes its own job', async () => {
  const bg = loadBackground();
  await bg.call('job:save', { job: { id: 'a', chats: [], opts: { pack: { zipPassword: 'secret' } } } });
  assert.equal(JSON.stringify(bg.data.wamd_job).includes('secret'), false);

  assert.equal((await bg.call('job:clear', { id: 'other' })).cleared, false);
  assert.equal((await bg.call('job:clear', { id: 'a' })).cleared, true);
  assert.equal((await bg.call('job:get')).job, null);
});

test('history entries are sanitised and newest first', async () => {
  const bg = loadBackground();
  await bg.call('history:add', { entry: { at: 1, chats: ['A'], saved: 3, status: 'bogus', bytes: -5 } });
  await bg.call('history:add', { entry: { at: 2, chats: ['B'], saved: 1, status: 'stopped' } });
  const { history } = await bg.call('history:get');
  assert.equal(history[0].at, 2);
  assert.equal(history[0].status, 'stopped');
  assert.equal(history[1].status, 'complete');
  assert.equal(history[1].bytes, 0);
});

test('rejects unknown ops and unsafe download paths', async () => {
  const bg = loadBackground();
  assert.equal((await bg.call('nope')).ok, false);
  const res = await new Promise((resolve) => {
    bg.listener({ type: 'wa:download', payload: { base64: 'AAAA', filename: '../evil.txt' } }, {}, resolve);
  });
  assert.deepEqual({ ...res }, { ok: false, error: 'invalid filename' });
});
