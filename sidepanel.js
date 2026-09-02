// Clear Read: side panel. Hosts the page TL;DR and the merged document check.
//
// The floating panel in content.js still handles highlights and images, because
// those want to sit next to whatever you selected. Anything you read top to bottom
// lives here instead, so it stays put while the page scrolls under it.

import { extractDocumentText, MAX_DOC_CHARS } from './docparse.js';

const el = id => document.getElementById(id);
const panes = ['home', 'loading', 'error', 'result', 'anglicize', 'settings'];

let lastResult = null;
let boundTabId = null;

function showPane(name) {
  panes.forEach(p => { el(`pane-${p}`).hidden = p !== name; });
}

// The chip names what is running. On the landing screen there is no mode yet,
// and labelling a side panel "Side panel" tells the reader nothing.
function setMode(label) {
  const chip = el('cr-sp-mode');
  chip.textContent = label || '';
  chip.hidden = !label;
}

let elapsedTimer = null;

function showLoading(msg, sub = '') {
  el('loading-msg').textContent = msg;
  el('loading-sub').textContent = sub;
  showPane('loading');
}

// A spinner with no clock is indistinguishable from a hang.
function startElapsed(sub) {
  stopElapsed();
  const began = Date.now();
  const tick = () => {
    const secs = Math.round((Date.now() - began) / 1000);
    el('loading-sub').textContent = secs < 3 ? sub : `${sub} · ${secs}s`;
  };
  tick();
  elapsedTimer = setInterval(tick, 1000);
}

function stopElapsed() {
  clearInterval(elapsedTimer);
  elapsedTimer = null;
}

function showError(msg) {
  stopElapsed();
  el('error-msg').textContent = msg;
  showPane('error');
}

function applyTheme(theme) {
  const root = document.documentElement;
  root.classList.remove('cr-light', 'cr-dark');
  if (theme === 'light') root.classList.add('cr-light');
  if (theme === 'dark')  root.classList.add('cr-dark');
}

const esc = s => String(s ?? '').replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Every call into the service worker goes through here. An MV3 worker can be
// killed mid request, which closes the port and rejects sendMessage; unhandled,
// that left the panel spinning forever with nothing to click. Always resolve to
// a shape the caller can render, and never wait longer than the timeout.
const CALL_TIMEOUT_MS = 90000;

function callBackground(payload, timeoutMs = CALL_TIMEOUT_MS) {
  return new Promise(resolve => {
    let settled = false;
    const done = value => { if (!settled) { settled = true; resolve(value); } };

    const timer = setTimeout(() => done({
      error: 'That took too long and was stopped. Long pages sometimes need a second run.'
    }), timeoutMs);

    chrome.runtime.sendMessage(payload).then(response => {
      clearTimeout(timer);
      done(response || { error: 'The analyzer returned nothing. Try again.' });
    }).catch(err => {
      clearTimeout(timer);
      done({ error: /context invalidated/i.test(err?.message || '')
        ? 'The extension reloaded underneath this panel. Close it and try again.'
        : `Lost contact with the analyzer: ${err?.message || 'unknown error'}` });
    });
  });
}

// ── Active tab ────────────────────────────────────────────────────────────────
async function activeTab() {
  if (boundTabId) {
    try { return await chrome.tabs.get(boundTabId); } catch { /* tab closed */ }
  }
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

// ── Page TL;DR ────────────────────────────────────────────────────────────────
async function runPageTldr() {
  setMode('Page');
  showLoading('Reading the page...', 'Extracting the main content first.');
  const tab = await activeTab();
  if (!tab) { showError('No active tab to read.'); return; }

  let extracted;
  try {
    extracted = await chrome.tabs.sendMessage(tab.id, { type: 'EXTRACT_FOR_PANEL' });
  } catch {
    showError('Cannot reach that page. Reload the tab and try again. Content scripts only load on page load.');
    return;
  }
  if (!extracted || extracted.error) {
    showError(extracted?.error || 'Nothing readable found on that page.');
    return;
  }

  if (extracted.kind === 'video') setMode('Video');
  showLoading(extracted.kind === 'video' ? 'Reading the transcript...' : 'Summarizing...');
  startElapsed(`${extracted.meta?.wordCount || 0} words in`);

  const response = await callBackground({ type: 'ANALYZE_PAGE', ...extracted });
  if (response.error) { showError(response.error); return; }

  lastResult = { mode: extracted.kind === 'video' ? 'video' : 'page', data: response.data, title: extracted.title, url: tab.url };
  renderPage(response.data, extracted.title);
}

// ── Document check ────────────────────────────────────────────────────────────
async function runDocumentFromFile(file) {
  setMode('Document');
  showLoading(`Reading ${file.name}...`, 'Nothing has been sent anywhere yet.');

  let doc;
  try {
    doc = await extractDocumentText(file, (page, total) => {
      showLoading(`Reading ${file.name}...`, `Page ${page} of ${total}`);
    });
  } catch (err) {
    showError(err.message);
    return;
  }

  await analyzeDocumentText({
    text: doc.text.slice(0, MAX_DOC_CHARS),
    title: doc.name,
    source: 'file',
    label: `${doc.name} · ${doc.pages ? `${doc.pages} pages · ` : ''}${doc.chars.toLocaleString()} chars`
  });
}

async function runDocumentFromPage() {
  setMode('Document');
  showLoading('Reading this page...');
  const tab = await activeTab();
  if (!tab) { showError('No active tab to read.'); return; }

  let extracted;
  try {
    extracted = await chrome.tabs.sendMessage(tab.id, { type: 'EXTRACT_FOR_PANEL' });
  } catch {
    showError('Cannot reach that page. Reload the tab and try again.');
    return;
  }
  if (extracted?.isPdf) {
    showError('Chrome\'s PDF viewer is sealed off from extensions. Download the PDF and drop the file in here instead. That path works.');
    return;
  }
  if (!extracted || extracted.error) { showError(extracted?.error || 'Nothing readable on that page.'); return; }

  await analyzeDocumentText({
    text: extracted.text,
    title: extracted.title,
    domain: extracted.domain,
    source: 'page',
    label: extracted.title
  });
}

async function analyzeDocumentText({ text, title, domain, source, label }) {
  showLoading('Checking the claims and the terms...');
  startElapsed('This one takes a while');
  const response = await callBackground({
    type: 'ANALYZE_DOCUMENT', text, title, domain, source
  });
  if (response.error) { showError(response.error); return; }
  lastResult = { mode: 'document', data: response.data, title, label };
  renderDocument(response.data, label);
}


// ── Anglicize ─────────────────────────────────────────────────────────────────
// Rewrites English written by a non-native speaker. The result goes into an
// editable field, since the point is to take the text away and use it.
const ANG_STYLE_LABELS = {
  american: 'American', british: 'British', executive: 'Executive', news: 'News',
  conversational: 'Conversational', casual: 'Casual American',
  professional: 'Professional', diplomatic: 'Diplomatic', technical: 'Technical',
  plain: 'Plain English'
};

async function runAnglicize() {
  const text = el('ang-input').value.trim();
  const style = el('ang-style').value;
  const conciseness = el('ang-conciseness').value;

  if (text.length < 12) { showError('Paste in a sentence or more to rewrite.'); return; }

  // Sticky between runs. Picking a style once should not have to be repeated.
  chrome.storage.local.set({ angStyle: style, angConciseness: conciseness });

  setMode('Anglicize');
  showLoading('Rewriting...');
  startElapsed(`${ANG_STYLE_LABELS[style] || 'American'} style`);

  const response = await callBackground({ type: 'ANGLICIZE', text, style, conciseness });
  if (response.error) { showError(response.error); return; }

  const data = response.data;
  lastResult = { mode: 'anglicize', data };
  el('ang-output').value = data.text;
  el('ang-out-style').textContent = ANG_STYLE_LABELS[data.style] || '';
  el('ang-truncated').hidden = !data.truncated;
  stopElapsed();
  showPane('anglicize');
}

function copyAnglicized() {
  navigator.clipboard.writeText(el('ang-output').value).then(() => {
    const b = el('btn-ang-copy');
    b.textContent = 'Copied';
    setTimeout(() => { b.textContent = 'Copy'; }, 1800);
  });
}

// ── Rendering ─────────────────────────────────────────────────────────────────
function section(title, inner) {
  if (!inner) return '';
  return `<div class="cr-sp-sec"><h3>${esc(title)}</h3>${inner}</div>`;
}

// The background worker normalizes shapes, but a stale cache entry or a future
// field can still hand us a bare string. `?.length` is truthy for strings, so the
// old guard let one through and `.map` threw, taking the whole render with it.
function list(value) {
  if (Array.isArray(value)) return value.filter(v => v !== null && v !== undefined && v !== '');
  if (value === null || value === undefined || value === '') return [];
  return [value];
}

function bullets(items) {
  const rows = list(items);
  if (!rows.length) return '';
  return `<ul class="cr-sp-list">${rows.map(i => `<li>${esc(i)}</li>`).join('')}</ul>`;
}

function renderPage(data, title) {
  const body = el('result-body');
  const parts = [];
  parts.push(`<div class="cr-sp-file"><b>${esc(title || 'This page')}</b><span>${data.content_type || ''}</span></div>`);
  parts.push(section('TL;DR', `<p class="cr-sp-lede">${esc(data.tldr)}</p>`));
  parts.push(section('Key points', bullets(data.points)));
  if (data.why_it_matters) parts.push(section('Why it matters', `<p class="cr-sp-note">${esc(data.why_it_matters)}</p>`));
  parts.push(section('Notable details', bullets(data.notable_details)));
  if (list(data.timeline).length) {
    parts.push(section('Timeline', `<ul class="cr-sp-list">${list(data.timeline).map(t =>
      `<li><b>${esc(t.time)}</b> ${esc(t.title)}: ${esc(t.summary)}</li>`).join('')}</ul>`));
  }
  parts.push(section('Keep in mind', bullets(data.caveats)));
  body.innerHTML = parts.filter(Boolean).join('');
  stopElapsed();
  showPane('result');
}

function renderDocument(data, label) {
  const body = el('result-body');
  const parts = [];

  parts.push(`<div class="cr-sp-file"><b>${esc(label || 'Document')}</b><span>${esc((data.doc_type || '').replace(/_/g, ' '))}</span></div>`);
  parts.push(section('What this is', `<p class="cr-sp-lede">${esc(data.doc_tldr)}</p>`
    + (data.verdict_note ? `<p class="cr-sp-note">${esc(data.verdict_note)}</p>` : '')
    + (data.the_ask ? `<p class="cr-sp-note"><b>The ask:</b> ${esc(data.the_ask)}</p>` : '')));

  if (list(data.flags).length) {
    parts.push(section('Where the BS is', `<ul class="cr-sp-list">${list(data.flags).map(f =>
      `<li>“${esc(f.quote)}”<br><b>Plainly:</b> ${esc(f.plain)}<br><b>Ask:</b> ${esc(f.ask)}</li>`).join('')}</ul>`));
  }
  parts.push(section('What holds up', bullets(data.holds_up)));

  if (list(data.clauses).length) {
    parts.push(section('The shenanigans', `<ul class="cr-sp-list">${list(data.clauses).map(c =>
      `<li><b>[${esc(c.risk)}]</b> “${esc(c.quote)}”<br><b>Means:</b> ${esc(c.plain)}<br><b>Redline:</b> ${esc(c.counter)}</li>`).join('')}</ul>`));
  }
  if (list(data.asymmetries).length) {
    parts.push(section('Them vs. you', `<ul class="cr-sp-list">${list(data.asymmetries).map(a =>
      `<li><b>Them:</b> ${esc(a.them)}<br><b>You:</b> ${esc(a.you)}</li>`).join('')}</ul>`));
  }
  if (list(data.exits).length) {
    parts.push(section('Ways out', `<ul class="cr-sp-list">${list(data.exits).map(x =>
      `<li><b>${esc(x.route)}</b> (${esc(x.strength)})<br>${esc(x.how)}<br><i>${esc(x.basis)}</i></li>`).join('')}</ul>`));
  }
  parts.push(section('Your leverage', bullets(data.leverage)));
  parts.push(section('What is missing', bullets(data.missing)));

  if (list(data.jargon).length) {
    parts.push(section('Jargon, decoded', `<ul class="cr-sp-list">${list(data.jargon).map(j =>
      `<li><b>${esc(j.term)}</b>: ${esc(j.means)}</li>`).join('')}</ul>`));
  }
  if (list(data.for_pro).length) {
    parts.push(section('Take to a professional', `<ul class="cr-sp-list">${list(data.for_pro).map(q =>
      `<li><b>[${esc(q.who)}]</b> ${esc(q.question)}<br><i>${esc(q.stakes)}</i></li>`).join('')}</ul>`));
  }
  if (data.truncated) {
    parts.push(`<p class="cr-sp-truncated">Long document. The middle was sampled, not read in full.</p>`);
  }
  parts.push(`<p class="cr-sp-truncated">Not legal, financial or tax advice. No attorney-client relationship.</p>`);

  body.innerHTML = parts.filter(Boolean).join('');
  stopElapsed();
  showPane('result');
}

// ── Copy ──────────────────────────────────────────────────────────────────────
function copyResult() {
  if (!lastResult) return;
  const text = el('result-body').innerText.trim()
    + '\n\nAnalyzed by Clear Read · github.com/plaxerx/ClearRead';
  navigator.clipboard.writeText(text).then(() => {
    const b = el('btn-copy');
    b.textContent = 'Copied';
    setTimeout(() => { b.textContent = 'Copy analysis'; }, 1800);
  });
}

// ── Settings ──────────────────────────────────────────────────────────────────
// The popup is gone: the toolbar icon opens this panel directly, so the API key
// form lives here behind the gear rather than in a dropdown the user had to click
// through before they could start.
const DEFAULT_OPENAI_MODELS = { model: 'gpt-5.6-luna', summaryModel: 'gpt-5.6-sol' };

const KEY_HINTS = {
  anthropic: 'Get a key at <a href="https://console.anthropic.com" target="_blank" rel="noopener">console.anthropic.com</a>. Stored locally, only ever sent to Anthropic.',
  openai:    'Get a key at <a href="https://platform.openai.com/api-keys" target="_blank" rel="noopener">platform.openai.com</a>. Stored locally, only ever sent to OpenAI.'
};

let hasApiKey = false;

function applyProviderFields(provider) {
  const isOpenAI = provider === 'openai';
  el('sp-key-label').textContent = `${isOpenAI ? 'OpenAI' : 'Anthropic'} API key`;
  el('sp-key').placeholder = isOpenAI ? 'sk-proj-...' : 'sk-ant-api03-...';
  el('sp-key-hint').innerHTML = KEY_HINTS[isOpenAI ? 'openai' : 'anthropic'];
  el('sp-model-row').hidden = !isOpenAI;
}

// The banner is the only cue on the landing screen that a run is going to fail,
// so it tracks the saved key rather than being dismissed once.
function reflectKeyState() {
  el('nokey-banner').hidden = hasApiKey;
}

async function loadSettings(provider) {
  const settings = await callBackground(
    provider ? { type: 'GET_API_SETTINGS', provider } : { type: 'GET_API_SETTINGS' }
  );
  if (settings.error) return;
  el('sp-provider').value = settings.provider || 'anthropic';
  el('sp-key').value = settings.key || '';
  el('sp-model').value = settings.model || DEFAULT_OPENAI_MODELS.model;
  el('sp-summary-model').value = settings.summaryModel || DEFAULT_OPENAI_MODELS.summaryModel;
  applyProviderFields(el('sp-provider').value);
  hasApiKey = !!settings.key;
  reflectKeyState();
}

function setStatus(msg, ok) {
  const node = el('sp-status');
  node.textContent = msg;
  node.className = `cr-sp-status ${ok ? 'ok' : 'bad'}`;
  if (ok) setTimeout(() => { node.textContent = ''; node.className = 'cr-sp-status'; }, 2500);
}

async function saveSettings() {
  const provider = el('sp-provider').value;
  const key = el('sp-key').value.trim();
  const model = el('sp-model').value.trim();
  const summaryModel = el('sp-summary-model').value.trim();

  if (!key) return setStatus('Enter an API key.', false);
  if (provider === 'anthropic' && !key.startsWith('sk-ant-')) {
    return setStatus('Anthropic keys start with sk-ant-', false);
  }
  if (provider === 'openai' && !key.startsWith('sk-')) {
    return setStatus('OpenAI keys start with sk-', false);
  }
  if (provider === 'openai' && (!model || !summaryModel)) {
    return setStatus('Both OpenAI models are required.', false);
  }

  const result = await callBackground({
    type: 'SAVE_API_SETTINGS', provider, key, model, summaryModel
  });
  if (result.error || result.success === false) {
    return setStatus(result.error || 'Could not save.', false);
  }
  hasApiKey = true;
  reflectKeyState();
  setStatus('Saved', true);
}

function openSettings() {
  setMode('Settings');
  showPane('settings');
}

// ── Wiring ────────────────────────────────────────────────────────────────────
const dropzone = el('dropzone');
const fileInput = el('file-input');

dropzone.addEventListener('click', () => fileInput.click());
dropzone.addEventListener('keydown', e => {
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); }
});
fileInput.addEventListener('change', () => {
  if (fileInput.files?.[0]) safeDocFromFile(fileInput.files[0]);
  fileInput.value = ''; // let the same file be picked twice in a row
});

['dragenter', 'dragover'].forEach(evt =>
  dropzone.addEventListener(evt, e => { e.preventDefault(); dropzone.classList.add('dragging'); }));
['dragleave', 'drop'].forEach(evt =>
  dropzone.addEventListener(evt, e => { e.preventDefault(); dropzone.classList.remove('dragging'); }));
dropzone.addEventListener('drop', e => {
  const file = e.dataTransfer?.files?.[0];
  if (file) safeDocFromFile(file);
});

// Last line of defence. An async handler that throws leaves the spinner on screen
// with no way out, so nothing gets wired up raw.
function guard(fn) {
  return async (...args) => {
    try { await fn(...args); }
    catch (err) { showError(`Something broke: ${err?.message || err}`); }
  };
}

const safePageTldr = guard(runPageTldr);
const safeDocFromPage = guard(runDocumentFromPage);
const safeDocFromFile = guard(runDocumentFromFile);
const safeAnglicize = guard(runAnglicize);

el('btn-page').addEventListener('click', safePageTldr);
el('btn-page-doc').addEventListener('click', safeDocFromPage);
el('btn-copy').addEventListener('click', copyResult);
el('btn-anglicize').addEventListener('click', safeAnglicize);
el('btn-ang-copy').addEventListener('click', copyAnglicized);
el('btn-ang-back').addEventListener('click', () => { setMode(''); showPane('home'); });

// Ctrl/Cmd+Enter runs it without reaching for the button.
el('ang-input').addEventListener('keydown', e => {
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); safeAnglicize(); }
});
const goHome = () => { setMode(''); showPane('home'); };
el('btn-back').addEventListener('click', goHome);
el('btn-back-error').addEventListener('click', goHome);

el('btn-settings').addEventListener('click', openSettings);
el('nokey-banner').addEventListener('click', openSettings);
el('sp-settings-back').addEventListener('click', goHome);
el('sp-save').addEventListener('click', guard(saveSettings));

// Switching provider swaps in that provider's saved key, not the other one's.
el('sp-provider').addEventListener('change', guard(async () => {
  await loadSettings(el('sp-provider').value);
  el('sp-status').textContent = '';
}));

el('sp-theme').addEventListener('change', guard(async () => {
  await callBackground({ type: 'SET_THEME', theme: el('sp-theme').value });
}));

el('sp-enabled').addEventListener('change', guard(async () => {
  await callBackground({ type: 'SET_ENABLED', enabled: el('sp-enabled').checked });
}));

// The popup routes its two buttons through here so the click that opens the panel
// is the same gesture that starts the work.
chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === 'SIDE_PANEL_TASK') {
    boundTabId = msg.tabId ?? null;
    if (msg.task === 'page') safePageTldr();
    if (msg.task === 'document') showPane('home');
    if (msg.task === 'anglicize' && msg.text) {
      el('ang-input').value = msg.text;
      safeAnglicize();
    }
    if (msg.task === 'selection' && msg.text) {
      setMode('Document');
      guard(analyzeDocumentText)({
        text: msg.text, title: msg.title || 'Selected text',
        source: 'selection', label: 'Selected text'
      });
    }
  }
  if (msg.type === 'THEME_CHANGED') applyTheme(msg.theme);
  if (msg.type === 'PROVIDER_CHANGED') el('cr-sp-brand-label').textContent = `Powered by ${msg.label}`;
});

(async () => {
  const [theme, provider, enabled] = await Promise.all([
    chrome.runtime.sendMessage({ type: 'GET_THEME' }),
    chrome.runtime.sendMessage({ type: 'GET_PROVIDER' }),
    chrome.runtime.sendMessage({ type: 'GET_ENABLED' })
  ]);
  applyTheme(theme?.theme || 'system');
  el('sp-theme').value = theme?.theme || 'system';
  el('sp-enabled').checked = enabled?.enabled !== false;
  if (provider?.label) el('cr-sp-brand-label').textContent = `Powered by ${provider.label}`;
  await loadSettings();

  // Style and length stay where you left them.
  const saved = await chrome.storage.local.get(['angStyle', 'angConciseness']);
  if (saved.angStyle && ANG_STYLE_LABELS[saved.angStyle]) el('ang-style').value = saved.angStyle;
  if (saved.angConciseness) el('ang-conciseness').value = saved.angConciseness;

  const tab = await activeTab();
  if (tab && /^https?:\/\/(?:[^/]+\.)?youtube\.com\/(?:watch|shorts)/i.test(tab.url || '')) {
    el('btn-page-label').textContent = 'TL;DR this video';
  }
})();
