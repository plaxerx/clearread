const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadWorker(storageState = { anthropicApiKey: 'sk-ant-test' }) {
  let sent = null;
  let reply = '{"text":"When will this position become available? I am interested in applying."}';
  const context = {
    console, URL, Uint8Array, AbortController, setTimeout, clearTimeout, setInterval, clearInterval,
    btoa: v => Buffer.from(v, 'binary').toString('base64'),
    importScripts() {},
    fetch: async (_url, opts) => {
      sent = JSON.parse(opts.body);
      return { ok: true, json: async () => ({ content: [{ type: 'text', text: reply }] }) };
    },
    chrome: {
      storage: { local: {
        get(k, cb) {
          const names = Array.isArray(k) ? k : Object.keys(k || {});
          const r = Object.fromEntries(names.filter(n => n in storageState).map(n => [n, storageState[n]]));
          if (cb) cb(r); return Promise.resolve(r);
        },
        set(c, cb) { Object.assign(storageState, c); if (cb) cb(); return Promise.resolve(); }
      } },
      runtime: { onInstalled: { addListener() {} }, onStartup: { addListener() {} },
                 onMessage: { addListener() {} }, getPlatformInfo(cb) { cb({}); }, lastError: null },
      action: { setIcon() {}, setTitle() {} },
      contextMenus: { removeAll(cb) { cb(); }, create() {}, onClicked: { addListener() {} } },
      sidePanel: { open: async () => {}, setPanelBehavior: async () => {} },
      tabs: { query(_q, cb) { cb([]); }, sendMessage() { return Promise.resolve(); } }
    }
  };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8'), context);
  return { context, sent: () => sent, setReply: r => { reply = r; }, storageState };
}

test('rewrites and returns only the text', async () => {
  const w = loadWorker();
  const res = await w.context.anglicize({
    text: 'I would like to know if perhaps you can provide me the information regarding when this position will become available because I am interested to make an application.'
  });
  assert.equal(res.data.text, 'When will this position become available? I am interested in applying.');
  assert.equal(res.data.style, 'american');
  assert.equal(res.data.conciseness, 'concise');
});

test('runs deterministically at temperature zero', async () => {
  const w = loadWorker();
  await w.context.anglicize({ text: 'Please to inform me about the meeting time tomorrow.' });
  assert.equal(w.sent().temperature, 0);
});

test('the same input and style come back from cache unchanged', async () => {
  const w = loadWorker();
  const input = 'I am wanting to ask about the status of my application please.';
  const first = await w.context.anglicize({ text: input, style: 'executive' });
  w.setReply('{"text":"COMPLETELY DIFFERENT SECOND ANSWER"}');
  const second = await w.context.anglicize({ text: input, style: 'executive' });
  assert.equal(second.data.text, first.data.text);
  assert.equal(second.cached, true);
});

test('changing style is a real rerun, not a cache hit', async () => {
  const w = loadWorker();
  const input = 'I am wanting to ask about the status of my application please.';
  await w.context.anglicize({ text: input, style: 'executive' });
  w.setReply('{"text":"Second answer for the other style."}');
  const other = await w.context.anglicize({ text: input, style: 'diplomatic' });
  assert.equal(other.cached, undefined);
  assert.equal(other.data.text, 'Second answer for the other style.');
});

test('an unknown style falls back to American rather than failing', async () => {
  const w = loadWorker();
  const res = await w.context.anglicize({ text: 'Kindly do the needful regarding this matter.', style: 'klingon' });
  assert.equal(res.data.style, 'american');
});

test('em dashes are stripped from the model output', async () => {
  const w = loadWorker();
  w.setReply('{"text":"The project is ready \u2014 we should launch tomorrow."}');
  const res = await w.context.anglicize({ text: 'The project it is ready and tomorrow we must to launch it.' });
  assert.doesNotMatch(res.data.text, /[\u2014\u2013]/);
  assert.equal(res.data.text, 'The project is ready. We should launch tomorrow.');
});

test('too little input is refused before any API call', async () => {
  const w = loadWorker();
  const res = await w.context.anglicize({ text: 'hi' });
  assert.match(res.error, /sentence or more/);
  assert.equal(w.sent(), null, 'should not have called the API');
});

test('a missing key is reported instead of a failed call', async () => {
  const w = loadWorker({});
  const res = await w.context.anglicize({ text: 'Please to inform me about the meeting time tomorrow.' });
  assert.match(res.error, /API key/);
});

test('the prompt carries the hard rules and every style', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8');
  for (const s of ['american','british','executive','news','conversational',
                   'casual','professional','diplomatic','technical','plain']) {
    assert.ok(src.includes(`  ${s}: {`), `missing style: ${s}`);
  }
  assert.match(src, /Never use an em dash/);
  assert.match(src, /No run-on sentences/);
  assert.match(src, /Invent nothing/);
});

test('the prompt itself contains no em dash', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8');
  const start = src.indexOf('const ANGLICIZE_PROMPT');
  const prompt = src.slice(start, src.indexOf('const ANGLICIZE_SCHEMA'));
  assert.doesNotMatch(prompt, /[\u2014\u2013]/);
});
