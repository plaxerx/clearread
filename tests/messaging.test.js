const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// The side panel is left spinning forever if a handler rejects and nobody calls
// sendResponse, so the router must answer even when the analysis blows up.
function loadWorker() {
  const listeners = [];
  const intervals = new Set();
  const context = {
    console, URL, Uint8Array, setTimeout, clearTimeout, AbortController, Event, EventTarget,
    setInterval: (...a) => { const id = setInterval(...a); intervals.add(id); return id; },
    clearInterval: id => { clearInterval(id); intervals.delete(id); },
    btoa: v => Buffer.from(v, 'binary').toString('base64'),
    importScripts() {},
    fetch: async () => { throw new Error('Unexpected fetch'); },
    chrome: {
      storage: { local: {
        get(k, cb) { if (cb) cb({}); return Promise.resolve({}); },
        set(_c, cb) { if (cb) cb(); return Promise.resolve(); }
      } },
      runtime: {
        onInstalled: { addListener() {} }, onStartup: { addListener() {} },
        onMessage: { addListener(l) { listeners.push(l); } },
        getPlatformInfo(cb) { cb({}); },
        lastError: null
      },
      action: { setIcon() {}, setTitle() {} },
      contextMenus: { removeAll(cb) { cb(); }, create() {}, onClicked: { addListener() {} } },
      sidePanel: { open: async () => {}, setPanelBehavior: async () => {} },
      tabs: { query(_q, cb) { cb([]); }, sendMessage() { return Promise.resolve(); } }
    }
  };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8'), context);
  return { context, listeners, intervals };
}

function send(listeners, msg) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('sendResponse was never called')), 2000);
    const handled = listeners.some(l => l(msg, {}, r => { clearTimeout(timer); resolve(r); }));
    if (!handled) { clearTimeout(timer); reject(new Error('no listener claimed the message')); }
  });
}

test('a rejecting handler still produces an error response', async () => {
  const { context, listeners } = loadWorker();
  context.analyzePage = async () => { throw new Error('worker exploded'); };
  const res = await send(listeners, { type: 'ANALYZE_PAGE', text: 'x' });
  assert.equal(res.error, 'worker exploded');
});

test('a handler resolving undefined still produces a response', async () => {
  const { context, listeners } = loadWorker();
  context.analyzeDocument = async () => undefined;
  const res = await send(listeners, { type: 'ANALYZE_DOCUMENT', text: 'x' });
  assert.match(res.error, /returned nothing/);
});

test('the keepalive is released after the call settles', async () => {
  const { context, listeners, intervals } = loadWorker();
  context.analyzePage = async () => ({ data: { tldr: 'ok' } });
  await send(listeners, { type: 'ANALYZE_PAGE', text: 'x' });
  await new Promise(r => setTimeout(r, 10));
  assert.equal(intervals.size, 0, 'keepalive interval should be cleared');
});

test('page summaries get enough tokens for every required field', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8');
  const m = src.match(/max_tokens: Math\.max\((\d+),/);
  assert.ok(m, 'page summary max_tokens should have a floor');
  // Fourteen required fields plus the JSON envelope do not fit in a few hundred.
  assert.ok(Number(m[1]) >= 1000, `floor too low: ${m && m[1]}`);
});

test('a stalled provider call aborts instead of hanging forever', async () => {
  const { context } = loadWorker();
  // A fetch that never settles unless its abort signal fires, which is exactly
  // what a stalled API request looks like.
  context.fetch = (_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => {
      const e = new Error('aborted'); e.name = 'AbortError'; reject(e);
    });
  });
  const started = Date.now();
  await assert.rejects(
    () => context.fetchWithTimeout('https://api.anthropic.com/v1/messages', {}, 60),
    /request limit ran out/
  );
  assert.ok(Date.now() - started < 1500, 'should give up quickly, not hang');
});

test('every provider call goes through the timeout wrapper', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8');
  const bare = src.split('\n').filter(l =>
    /await fetch\(/.test(l) && !/signal: controller\.signal/.test(l));
  assert.deepEqual(bare, [], `bare fetch without a timeout: ${bare.join(' | ')}`);
});
