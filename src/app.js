/* ================= cuneifox — frontend logic ================= */

'use strict';

const { invoke } = window.__TAURI__.core;
const { getCurrentWindow } = window.__TAURI__.window;

const state = {
  notes: [],
  tabs: [],
  current: null,
  dirty: false,
  graphOpen: false,
  soundOn: true,
  scanOn: true,
  theme: 'amber',
  gitSyncing: false,
  lastGit: null,
  contentSearchResults: null,
  vignette: 0.85,
  orbit: false,
  orbitSpeed: 1,
  focusMode: false,
  typewriter: false,
  activeTag: null,
  frecency: {},
  tagsByNote: {},
};

const $ = (id) => document.getElementById(id);
const els = {
  boot: $('boot-screen'), bootLog: $('boot-log'), status: $('status-line'),
  breadcrumb: $('breadcrumb'), tabbar: $('tabbar'),
  fileList: $('file-list'), tagList: $('tag-list'), backlinks: $('backlinks'), outgoing: $('outgoing'),
  editor: $('editor'), preview: $('preview'), currentNote: $('current-note'), slashMenu: $('slash-menu'),
  graph: $('graph-canvas'), graphTools: $('graph-tools'),
  paletteOverlay: $('palette-overlay'), paletteInput: $('palette-input'), paletteResults: $('palette-results'),
  helpOverlay: $('help-overlay'), settingsOverlay: $('settings-overlay'),
  scanlines: $('crt-scanlines'), vignette: $('crt-vignette'),
  sbWords: $('sb-words'), sbRead: $('sb-read'), sbSave: $('sb-save-text'), savePulse: $('save-pulse'),
  gitDot: $('git-dot'), sbGit: $('sb-git-text'), sbTheme: $('sb-theme'), vigVal: $('vig-val'),
};

/* ================= Web Audio ================= */
let audioCtx = null;
function beep(freq = 220, dur = 0.05, type = 'square', gain = 0.05) {
  if (!state.soundOn) return;
  try {
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    const osc = audioCtx.createOscillator();
    const g = audioCtx.createGain();
    osc.type = type; osc.frequency.value = freq; g.gain.value = gain;
    osc.connect(g); g.connect(audioCtx.destination);
    const t = audioCtx.currentTime;
    g.gain.setValueAtTime(gain, t);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    osc.start(t); osc.stop(t + dur);
  } catch (_) {}
}
const click = () => beep(180 + Math.random() * 80, 0.035, 'square', 0.03);
const blip  = () => beep(660, 0.06, 'sine', 0.05);
const chime = () => { beep(880, 0.08, 'sine', 0.05); setTimeout(() => beep(1320, 0.1, 'sine', 0.04), 70); };
const buzz  = () => beep(110, 0.12, 'sawtooth', 0.05);

function setStatus(msg) { if (els.status) els.status.textContent = `:: ${msg} ::`; }

/* ================= Boot ================= */
const BOOT_LINES = [
  'cuneifox BIOS v0.3.0',
  'Copyright (c) 2025 mr_larp :: vulpine phosphor division',
  '',
  '[ OK ] titlebar architecture rebuilt',
  '[ OK ] tag grammar switched to ::',
  '[ OK ] orbital trails armed',
  '[ OK ] vignette meter online',
  '[ OK ] audio subsystem armed',
  '[ OK ] git uplink standby',
  '',
  'ALL SYSTEMS NOMINAL. press ? for the manual',
];

async function runBoot() {
  els.bootLog.textContent = '';
  for (const line of BOOT_LINES) {
    els.bootLog.textContent += line + '\n';
    beep(120 + Math.random() * 40, 0.02, 'square', 0.015);
    await new Promise((r) => setTimeout(r, 50 + Math.random() * 35));
  }
  await new Promise((r) => setTimeout(r, 240));
  els.boot.classList.add('done');
  chime();
}

/* ================= Theme ================= */
const THEMES = ['amber', 'matrix', 'synth', 'ruby', 'blackhole'];
function applyTheme(name) {
  if (!THEMES.includes(name)) name = 'amber';
  state.theme = name;
  document.body.dataset.theme = name;
  document.querySelectorAll('.theme-dot').forEach((d) => d.classList.toggle('active', d.dataset.t === name));
  if (els.sbTheme) els.sbTheme.textContent = 'theme: ' + name;
  try { localStorage.setItem('rv-theme', name); } catch (_) {}
}
function cycleTheme() { applyTheme(THEMES[(THEMES.indexOf(state.theme) + 1) % THEMES.length]); blip(); }

/* ================= Vignette ================= */
function applyVignette(v) {
  state.vignette = Math.max(0, Math.min(1, v));
  const pct = Math.round(state.vignette * 100) + '%';
  if (els.vignette) els.vignette.style.boxShadow = `inset 0 0 180px 60px rgba(0,0,0,${state.vignette.toFixed(2)})`;
  if (els.vigVal) els.vigVal.textContent = pct;
  const fill = $('vig-fill'); if (fill) fill.style.width = pct;
  const setVal = $('set-vig-val'); if (setVal) setVal.textContent = pct;
  const slider = $('set-vig-slider');
  if (slider && document.activeElement !== slider) slider.value = String(Math.round(state.vignette * 100));
  try { localStorage.setItem('rv-vig', String(state.vignette)); } catch (_) {}
}

/* ================= Frecency ================= */
function loadFrecency() {
  try { state.frecency = JSON.parse(localStorage.getItem('rv-frecency') || '{}'); } catch (_) { state.frecency = {}; }
}
function saveFrecency() {
  try { localStorage.setItem('rv-frecency', JSON.stringify(state.frecency)); } catch (_) {}
}
function bumpFrecency(name) {
  const f = state.frecency[name] || { count: 0, last: 0 };
  f.count += 1; f.last = Date.now();
  state.frecency[name] = f; saveFrecency();
}
function frecencyScore(name) {
  const f = state.frecency[name];
  if (!f) return 0;
  return (f.count * 10) / (1 + (Date.now() - f.last) / 86400000);
}

/* ================= Markdown ================= */
function escapeHtml(s) { return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }

function renderMarkdown(src) {
  const codeBlocks = [];
  let text = src.replace(/```(\w*)\n([\s\S]*?)```/g, (_, lang, code) => {
    const idx = codeBlocks.length;
    codeBlocks.push(`<pre><code data-lang="${escapeHtml(lang)}">${escapeHtml(code.replace(/\n$/, ''))}</code></pre>`);
    return `\u0000CB${idx}\u0000`;
  });

  const wikilinks = [];
  text = text.replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_, target, label) => {
    const idx = wikilinks.length;
    wikilinks.push({ target: target.trim(), label: (label || target).trim() });
    return `\u0000WL${idx}\u0000`;
  });

  text = escapeHtml(text);

  const inline = (s) => {
    s = s.replace(/`([^`]+)`/g, '<code>$1</code>');
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/\*([^*]+)\*/g, '<em>$1</em>');
    s = s.replace(/~~([^~]+)~~/g, '<del>$1</del>');
    s = s.replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>');
    s = s.replace(/(^|\s)::([a-zA-Z][\w\-\/]*)/g, '$1<span class="tag-inline" data-tag="$2">::$2</span>');
    s = s.replace(/\u0000WL(\d+)\u0000/g, (_, i) => {
      const w = wikilinks[+i];
      const resolved = state.notes.some((n) => n.name.toLowerCase() === w.target.toLowerCase());
      return `<span class="${resolved ? 'wikilink' : 'wikilink unresolved'}" data-target="${escapeHtml(w.target)}">${escapeHtml(w.label)}</span>`;
    });
    s = s.replace(/\u0000CB(\d+)\u0000/g, (_, i) => codeBlocks[+i]);
    return s;
  };

  const lines = text.split('\n');
  const out = [];
  let inList = false, inOl = false, para = [];
  const flushPara = () => { if (para.length) { out.push(`<p>${inline(para.join(' '))}</p>`); para = []; } };
  const closeList = () => { if (inList) { out.push('</ul>'); inList = false; } if (inOl) { out.push('</ol>'); inOl = false; } };

  for (let raw of lines) {
    const line = raw.replace(/\s+$/, '');
    if (!line.trim()) { flushPara(); closeList(); continue; }
    if (/^\u0000CB\d+\u0000$/.test(line.trim())) { flushPara(); closeList(); out.push(line.trim()); continue; }
    let m;
    if ((m = line.match(/^(#{1,6})\s+(.*)$/))) { flushPara(); closeList(); const lvl = m[1].length; out.push(`<h${lvl}>${inline(m[2])}</h${lvl}>`); continue; }
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(line.trim())) { flushPara(); closeList(); out.push('<hr/>'); continue; }
    if ((m = line.match(/^>\s?(.*)$/))) { flushPara(); closeList(); out.push(`<blockquote>${inline(m[1])}</blockquote>`); continue; }
    if ((m = line.match(/^[-*+]\s+(.*)$/))) { flushPara(); if (!inList) { closeList(); out.push('<ul>'); inList = true; } out.push(`<li>${inline(m[1])}</li>`); continue; }
    if ((m = line.match(/^\d+\.\s+(.*)$/))) { flushPara(); if (!inOl) { closeList(); out.push('<ol>'); inOl = true; } out.push(`<li>${inline(m[1])}</li>`); continue; }
    para.push(line);
  }
  flushPara(); closeList();
  return out.join('\n').replace(/\u0000CB(\d+)\u0000/g, (_, i) => codeBlocks[+i]);
}

/* ================= Notes ================= */
async function refreshNotes() {
  try { state.notes = await invoke('list_notes'); }
  catch (e) { state.notes = []; setStatus('ERR: ' + e); }
  renderFileList(); await refreshTagList();
  if (!state.current && state.notes.length) await openNote(state.notes[0].name);
}

function renderFileList() {
  els.fileList.innerHTML = '';
  if (!state.notes.length) { els.fileList.innerHTML = '<li class="empty">vault empty</li>'; return; }
  const list = state.activeTag
    ? state.notes.filter((n) => (state.tagsByNote[n.name] || []).includes(state.activeTag))
    : state.notes;
  const sorted = [...list].sort((a, b) => {
    const fa = frecencyScore(a.name), fb = frecencyScore(b.name);
    if (fb !== fa) return fb - fa;
    return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
  });
  for (const n of sorted) {
    const li = document.createElement('li');
    li.textContent = n.name; li.dataset.name = n.name;
    li.title = 'double-click to rename';
    if (state.current === n.name) li.classList.add('active');
    li.addEventListener('click', () => { click(); openNote(n.name); });
    li.addEventListener('dblclick', (e) => { e.preventDefault(); beginRename(li, n.name); });
    els.fileList.appendChild(li);
  }
  if (!sorted.length) els.fileList.innerHTML = '<li class="empty">no notes tagged ::' + state.activeTag + '</li>';
}

async function refreshTagList() {
  els.tagList.innerHTML = '';
  try {
    const g = await invoke('get_graph_data');
    state.tagsByNote = {};
    const tagSet = new Set();
    for (const n of g.nodes) {
      state.tagsByNote[n.id] = n.tags || [];
      for (const t of (n.tags || [])) tagSet.add(t);
    }
    if (!tagSet.size) { els.tagList.innerHTML = '<li class="empty">no tags</li>'; return; }
    for (const t of [...tagSet].sort()) {
      const li = document.createElement('li');
      li.className = 'tag-pill' + (state.activeTag === t ? ' active' : '');
      li.textContent = '::' + t;
      li.addEventListener('click', () => {
        state.activeTag = state.activeTag === t ? null : t;
        click(); renderFileList(); refreshTagList();
      });
      els.tagList.appendChild(li);
    }
  } catch (e) { els.tagList.innerHTML = '<li class="empty">no tags</li>'; }
}

function beginRename(li, oldName) {
  if (li.classList.contains('renaming')) return;
  li.classList.add('renaming'); li.textContent = '';
  const input = document.createElement('input');
  input.type = 'text'; input.className = 'rename-input'; input.value = oldName;
  li.appendChild(input); input.focus(); input.select();
  let done = false;
  const finish = async (commit) => {
    if (done) return; done = true;
    const newName = input.value.trim();
    li.classList.remove('renaming');
    if (!commit || !newName || newName === oldName) { renderFileList(); return; }
    try {
      const finalName = await invoke('rename_note', { from: oldName, to: newName });
      blip();
      if (state.current === oldName) { state.current = finalName; els.currentNote.textContent = finalName; }
      state.tabs = state.tabs.map((t) => t.name === oldName ? { name: finalName } : t);
      setStatus('RENAMED -> ' + finalName.toUpperCase());
      await refreshNotes(); renderTabs(); renderPreview(); await refreshLinks(state.current); debouncedGitSync();
    } catch (e) { buzz(); setStatus('RENAME FAILED: ' + e); renderFileList(); }
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
  });
  input.addEventListener('blur', () => finish(true));
}

/* ================= Tabs ================= */
function renderTabs() {
  els.tabbar.innerHTML = '';
  for (const t of state.tabs) {
    const el = document.createElement('div');
    el.className = 'tab' + (t.name === state.current ? ' active' : '');
    el.dataset.name = t.name; el.draggable = true;
    const label = document.createElement('span'); label.textContent = t.name; el.appendChild(label);
    if (t.name === state.current && state.dirty) {
      const d = document.createElement('span'); d.className = 'dirty'; el.appendChild(d);
    }
    const x = document.createElement('span'); x.className = 'x'; x.textContent = '\u00d7';
    x.addEventListener('click', (ev) => { ev.stopPropagation(); closeTab(t.name); });
    el.appendChild(x);
    el.addEventListener('click', () => { if (t.name !== state.current) { click(); openNote(t.name); } });
    el.addEventListener('auxclick', (ev) => { if (ev.button === 1) { ev.preventDefault(); closeTab(t.name); } });
    el.addEventListener('dragstart', (ev) => { ev.dataTransfer.setData('text/plain', t.name); el.classList.add('dragging'); });
    el.addEventListener('dragend', () => el.classList.remove('dragging'));
    el.addEventListener('dragover', (ev) => {
      ev.preventDefault();
      const r = el.getBoundingClientRect();
      const left = ev.clientX - r.left < r.width / 2;
      el.classList.toggle('drop-left', left); el.classList.toggle('drop-right', !left);
    });
    el.addEventListener('dragleave', () => el.classList.remove('drop-left', 'drop-right'));
    el.addEventListener('drop', (ev) => {
      ev.preventDefault(); el.classList.remove('drop-left', 'drop-right');
      const src = ev.dataTransfer.getData('text/plain');
      if (!src || src === t.name) return;
      const r = el.getBoundingClientRect();
      reorderTab(src, t.name, ev.clientX - r.left < r.width / 2);
    });
    els.tabbar.appendChild(el);
  }
}

function reorderTab(src, dst, before) {
  const fromIdx = state.tabs.findIndex((t) => t.name === src);
  if (fromIdx === -1) return;
  const [moved] = state.tabs.splice(fromIdx, 1);
  let toIdx = state.tabs.findIndex((t) => t.name === dst);
  if (toIdx === -1) toIdx = state.tabs.length;
  else if (!before) toIdx += 1;
  state.tabs.splice(toIdx, 0, moved);
  renderTabs(); blip();
}

function ensureTab(name) {
  if (!state.tabs.find((t) => t.name === name)) state.tabs.push({ name });
  if (state.tabs.length > 12) state.tabs = state.tabs.slice(-12);
  renderTabs();
}

function closeTab(name) {
  const idx = state.tabs.findIndex((t) => t.name === name);
  if (idx === -1) return;
  state.tabs.splice(idx, 1);
  if (state.current === name) {
    const next = state.tabs[Math.max(0, idx - 1)] || state.tabs[0];
    if (next) openNote(next.name);
    else {
      state.current = null; state.dirty = false;
      els.editor.value = ''; els.preview.innerHTML = '';
      els.currentNote.textContent = 'untitled';
      els.breadcrumb.textContent = 'vault / —';
      updateStatusBar(); refreshLinks('');
    }
  }
  click(); renderTabs();
}

/* ================= Open / save ================= */
async function openNote(name) {
  if (state.dirty && state.current) await saveCurrent(true);
  try {
    const content = await invoke('read_note', { name });
    state.current = name; state.dirty = false;
    els.editor.value = content;
    els.currentNote.textContent = name;
    els.breadcrumb.textContent = 'vault / ' + name;
    bumpFrecency(name); ensureTab(name);
    renderPreview(); renderFileList(); await refreshLinks(name); updateStatusBar();
    setStatus('LOADED ' + name.toUpperCase());
  } catch (e) { setStatus('ERR: ' + e); }
}

async function saveCurrent(silent = false) {
  if (!state.current) return;
  try {
    await invoke('save_note', { name: state.current, content: els.editor.value });
    state.dirty = false; flashSavePulse();
    if (!silent) { blip(); setStatus('SAVED ' + state.current.toUpperCase()); }
    await refreshNotes(); renderTabs();
    if (silent) await refreshLinks(state.current);
    if (!silent) debouncedGitSync();
  } catch (e) { setStatus('ERR: ' + e); }
}

async function newNote() {
  let name = 'untitled', i = 1;
  const existing = new Set(state.notes.map((n) => n.name.toLowerCase()));
  while (existing.has(name.toLowerCase())) name = `untitled-${i++}`;
  try {
    await invoke('save_note', { name, content: `# ${name}\n\n` });
    chime(); await refreshNotes(); await openNote(name); els.editor.focus();
  } catch (e) { setStatus('ERR: ' + e); }
}

async function deleteCurrent() {
  if (!state.current) return;
  if (!confirm(`Delete note "${state.current}"?`)) return;
  try {
    await invoke('delete_note', { name: state.current });
    buzz();
    const gone = state.current;
    state.current = null; state.dirty = false;
    els.editor.value = ''; els.preview.innerHTML = ''; els.currentNote.textContent = 'untitled';
    els.breadcrumb.textContent = 'vault / —';
    state.tabs = state.tabs.filter((t) => t.name !== gone); renderTabs();
    await refreshNotes(); await refreshLinks(''); updateStatusBar(); setStatus('DELETED'); debouncedGitSync();
  } catch (e) { setStatus('ERR: ' + e); }
}

/* ================= Home / Daily / Rabbit ================= */
async function goHome() {
  click();
  const hit = state.notes.find((n) => n.name.toLowerCase() === 'welcome');
  if (hit) return openNote(hit.name);
  if (state.notes.length) return openNote(state.notes[0].name);
  return newNote();
}

async function openDaily() {
  try {
    const name = await invoke('daily_note');
    chime(); await refreshNotes(); await openNote(name);
    setStatus('DAILY ' + name);
  } catch (e) { buzz(); setStatus('DAILY ERR: ' + e); }
}

async function openRabbit() {
  try {
    let candidates = [];
    try {
      const g = await invoke('get_graph_data');
      candidates = g.nodes
        .filter((n) => state.notes.some((x) => x.name === n.id))
        .map((n) => n.id);
      var edges = g.edges;
    } catch (_) { edges = []; }

    if (!candidates.length) candidates = state.notes.map((n) => n.name);
    if (!candidates.length) { buzz(); setStatus('RABBIT: vault empty — create a note first'); return; }

    const start = candidates[Math.floor(Math.random() * candidates.length)];
    const neighbours = (edges || [])
      .filter((e) => e.source === start || e.target === start)
      .map((e) => (e.source === start ? e.target : e.source))
      .filter((n) => candidates.includes(n));

    const picks = [start];
    for (const n of neighbours) { if (picks.length >= 3) break; if (!picks.includes(n)) picks.push(n); }
    while (picks.length < 3 && picks.length < candidates.length) {
      const r = candidates[Math.floor(Math.random() * candidates.length)];
      if (!picks.includes(r)) picks.push(r);
    }

    showRabbitModal(picks);
    chime();
  } catch (e) { buzz(); setStatus('RABBIT ERR: ' + e); }
}

function showRabbitModal(names) {
  const old = document.getElementById('rabbit-overlay');
  if (old) old.remove();

  const ov = document.createElement('div');
  ov.id = 'rabbit-overlay';
  ov.style.cssText = 'position:fixed;inset:0;z-index:9260;background:rgba(0,0,0,0.75);' +
    'display:flex;align-items:center;justify-content:center;padding:24px;';

  const panel = document.createElement('div');
  panel.style.cssText = 'width:min(720px,92vw);max-height:80vh;overflow:auto;' +
    'background:var(--bg-panel);border:1px solid var(--accent);border-radius:8px;' +
    'box-shadow:0 0 44px var(--glow-strong);padding:20px;font-family:var(--font-mono);';

  const title = document.createElement('h3');
  title.textContent = '> RABBIT HOLE — three threads';
  title.style.cssText = 'color:var(--accent);font-size:12px;letter-spacing:2px;margin:0 0 14px 0;';
  panel.appendChild(title);

  names.forEach((n) => {
    const card = document.createElement('div');
    card.textContent = n;
    card.style.cssText = 'padding:10px 14px;margin:8px 0;border:1px solid var(--line);' +
      'border-radius:6px;cursor:pointer;color:var(--fg);font-size:13px;transition:all 120ms;';
    card.addEventListener('mouseenter', () => {
      card.style.borderColor = 'var(--accent)';
      card.style.background = 'var(--bg-elev)';
      card.style.color = 'var(--fg-bright)';
    });
    card.addEventListener('mouseleave', () => {
      card.style.borderColor = 'var(--line)';
      card.style.background = 'transparent';
      card.style.color = 'var(--fg)';
    });
    card.addEventListener('click', () => { ov.remove(); openNote(n); });
    panel.appendChild(card);
  });

  const foot = document.createElement('div');
  foot.textContent = '[ esc to close ]';
  foot.style.cssText = 'text-align:right;margin-top:14px;font-size:11px;opacity:.6;cursor:pointer;color:var(--fg-dim);';
  foot.addEventListener('click', () => ov.remove());
  panel.appendChild(foot);

  ov.appendChild(panel);
  ov.addEventListener('mousedown', (e) => { if (e.target === ov) ov.remove(); });
  document.body.appendChild(ov);

  const onKey = (e) => {
    if (e.key === 'Escape') { ov.remove(); window.removeEventListener('keydown', onKey); }
  };
  window.addEventListener('keydown', onKey);
}

/* ================= Preview ================= */
function renderPreview() {
  const html = renderMarkdown(els.editor.value);
  els.preview.innerHTML = html || '<p style="opacity:.4">&lt;empty&gt;</p>';

  els.preview.querySelectorAll('.wikilink').forEach((el) => {
    el.addEventListener('click', async () => {
      const target = el.dataset.target; click();
      const hit = state.notes.find((n) => n.name.toLowerCase() === target.toLowerCase());
      if (hit) return openNote(hit.name);
      try {
        await invoke('save_note', { name: target, content: `# ${target}\n\n` });
        chime(); setStatus('CREATED ' + target.toUpperCase());
        await refreshNotes(); await openNote(target); debouncedGitSync();
      } catch (e) { buzz(); setStatus('CREATE FAILED: ' + e); }
    });
  });

  els.preview.querySelectorAll('.tag-inline').forEach((el) => {
    el.addEventListener('click', () => {
      state.activeTag = el.dataset.tag.toLowerCase();
      refreshTagList(); renderFileList();
      setStatus('TAG ::' + state.activeTag);
    });
  });
}

async function refreshLinks(name) {
  els.backlinks.innerHTML = ''; els.outgoing.innerHTML = '';
  if (!name) {
    els.backlinks.innerHTML = '<li class="empty">no inbound links</li>';
    els.outgoing.innerHTML = '<li class="empty">no outgoing links</li>';
    return;
  }
  try {
    const g = await invoke('get_graph_data');
    const incoming = g.edges.filter((e) => e.target.toLowerCase() === name.toLowerCase()).map((e) => e.source);
    if (!incoming.length) els.backlinks.innerHTML = '<li class="empty">no inbound links</li>';
    else for (const src of incoming) {
      const li = document.createElement('li'); li.textContent = src;
      li.addEventListener('click', () => { click(); openNote(src); });
      els.backlinks.appendChild(li);
    }
    const outgoing = await invoke('outgoing_links', { name });
    if (!outgoing.length) els.outgoing.innerHTML = '<li class="empty">no outgoing links</li>';
    else for (const t of outgoing) {
      const li = document.createElement('li'); li.textContent = t;
      li.style.opacity = state.notes.some((n) => n.name.toLowerCase() === t.toLowerCase()) ? '1' : '0.6';
      li.addEventListener('click', () => { click(); openNote(t); });
      els.outgoing.appendChild(li);
    }
  } catch (e) { els.backlinks.innerHTML = `<li class="empty">err: ${e}</li>`; }
}

/* ================= Status ================= */
function countWords(t) { const s = t.trim(); return s ? s.split(/\s+/).length : 0; }
function updateStatusBar() {
  const words = countWords(els.editor.value);
  els.sbWords.textContent = `${words} word${words === 1 ? '' : 's'}`;
  els.sbRead.textContent = `~${Math.max(1, Math.round(words / 220))} min read`;
  els.sbSave.textContent = state.dirty ? 'unsaved' : 'saved';
}
let pulseTimer = null;
function flashSavePulse() {
  els.savePulse.classList.remove('flash'); void els.savePulse.offsetWidth;
  els.savePulse.classList.add('flash');
  if (pulseTimer) clearTimeout(pulseTimer);
  pulseTimer = setTimeout(() => els.savePulse.classList.remove('flash'), 500);
}
function setGitIndicator(kind, text) { els.gitDot.className = 'git-dot ' + kind; els.sbGit.textContent = text; }

async function refreshGitStatus() {
  try {
    const s = await invoke('git_status');
    state.lastGit = s;
    if (!s.is_repo) { setGitIndicator('', 'git: no repo'); return; }
    const tail = `${s.ahead ? ' \u2191' + s.ahead : ''}${s.behind ? ' \u2193' + s.behind : ''}`;
    setGitIndicator(s.dirty ? 'dirty' : 'clean', `git: ${s.branch}${s.dirty ? '*' : ''}${tail}`);
  } catch (e) { setGitIndicator('error', 'git: err'); }
}

let gitDebounce = null;
function debouncedGitSync() {
  if (gitDebounce) clearTimeout(gitDebounce);
  gitDebounce = setTimeout(() => syncNow(), 3000);
}
async function syncNow() {
  if (state.gitSyncing) return;
  state.gitSyncing = true; setGitIndicator('sync', 'git: syncing…');
  try {
    const res = await invoke('sync_vault');
    state.lastGit = res.state;
    if (res.ok) { const s = res.state; setGitIndicator(s.dirty ? 'dirty' : 'clean', `git: ${s.branch || '?'} \u2713`); setStatus('GIT SYNC OK'); }
    else { setGitIndicator('error', 'git: ' + (res.error || 'failed').slice(0, 40)); setStatus('GIT: ' + (res.error || 'failed')); }
  } catch (e) { setGitIndicator('error', 'git: err'); setStatus('GIT ERR: ' + e); }
  finally { state.gitSyncing = false; }
}
async function initGitRepo() {
  setGitIndicator('sync', 'git: init…');
  try {
    const res = await invoke('git_init');
    if (res.ok) { await refreshGitStatus(); setStatus('GIT INIT OK'); }
    else { setGitIndicator('error', 'git: init failed'); setStatus('GIT INIT: ' + (res.error || 'failed')); }
  } catch (e) { setGitIndicator('error', 'git: err'); setStatus('GIT INIT ERR: ' + e); }
}
function gitAction() { if (state.lastGit && !state.lastGit.is_repo) initGitRepo(); else syncNow(); }

/* ================= Scroll sync ================= */
let scrollSyncing = false;
function setupScrollSync() {
  els.editor.addEventListener('scroll', () => {
    if (scrollSyncing) return; scrollSyncing = true;
    const edMax = els.editor.scrollHeight - els.editor.clientHeight;
    const pvMax = els.preview.scrollHeight - els.preview.clientHeight;
    els.preview.scrollTop = (edMax > 0 ? els.editor.scrollTop / edMax : 0) * pvMax;
    requestAnimationFrame(() => { scrollSyncing = false; });
  });
  els.preview.addEventListener('scroll', () => {
    if (scrollSyncing) return; scrollSyncing = true;
    const edMax = els.editor.scrollHeight - els.editor.clientHeight;
    const pvMax = els.preview.scrollHeight - els.preview.clientHeight;
    els.editor.scrollTop = (pvMax > 0 ? els.preview.scrollTop / pvMax : 0) * edMax;
    requestAnimationFrame(() => { scrollSyncing = false; });
  });
}

/* ================= Typewriter ================= */
function typewriterScroll() {
  if (!state.typewriter) return;
  const pos = els.editor.selectionStart;
  const line = els.editor.value.slice(0, pos).split('\n').length - 1;
  const lh = parseFloat(getComputedStyle(els.editor).lineHeight) || 20;
  els.editor.scrollTop = Math.max(0, line * lh - els.editor.clientHeight / 2);
}

/* ================= Slash menu ================= */
const SLASH_ITEMS = [
  { label: 'Heading 1', insert: '# ' }, { label: 'Heading 2', insert: '## ' },
  { label: 'Bullet list', insert: '- ' }, { label: 'Numbered list', insert: '1. ' },
  { label: 'Quote', insert: '> ' }, { label: 'Code block', insert: '```\n\n```' },
  { label: 'Divider', insert: '\n---\n' }, { label: 'Wikilink', insert: '[[]]' },
  { label: 'Task', insert: '- [ ] ' }, { label: 'Tag', insert: '::' },
];
let slashActive = false, slashIdx = 0, slashFiltered = [];

function openSlashMenu() {
  slashActive = true; slashIdx = 0; slashFiltered = SLASH_ITEMS.slice();
  renderSlashMenu();
  els.slashMenu.style.left = '24px';
  els.slashMenu.style.top = (els.editor.getBoundingClientRect().top + 70) + 'px';
  els.slashMenu.classList.remove('hidden');
  click();
}
function closeSlashMenu() { slashActive = false; els.slashMenu.classList.add('hidden'); }
function renderSlashMenu() {
  els.slashMenu.innerHTML = '';
  slashFiltered.forEach((it, i) => {
    const d = document.createElement('div');
    d.className = 'sm-item' + (i === slashIdx ? ' sel' : '');
    d.innerHTML = `<span>${it.label}</span><small>${it.insert.replace(/\n/g, '\u23ce')}</small>`;
    d.addEventListener('click', () => applySlash(it));
    els.slashMenu.appendChild(d);
  });
}
function applySlash(item) {
  const val = els.editor.value, caret = els.editor.selectionStart;
  const lineStart = val.lastIndexOf('\n', caret - 1) + 1;
  els.editor.value = val.slice(0, lineStart) + item.insert + val.slice(caret);
  const pos = lineStart + item.insert.length;
  els.editor.selectionStart = els.editor.selectionEnd = pos;
  closeSlashMenu(); state.dirty = true; renderPreview(); updateStatusBar(); blip();
}
function slashFilter(q) {
  const lq = q.toLowerCase();
  slashFiltered = SLASH_ITEMS.filter((it) => it.label.toLowerCase().includes(lq));
  slashIdx = 0; renderSlashMenu();
}

/* ================= Palette ================= */
let paletteSel = 0;
let paletteItems = [];

const COMMANDS = [
  { id: 'new', label: 'New note', run: newNote },
  { id: 'daily', label: "Today's daily note", run: openDaily },
  { id: 'home', label: 'Go home', run: goHome },
  { id: 'rabbit', label: 'Rabbit hole', run: openRabbit },
  { id: 'graph', label: 'Toggle graph view', run: toggleGraph },
  { id: 'theme', label: 'Cycle colour theme', run: cycleTheme },
  { id: 'focus', label: 'Toggle focus mode', run: toggleFocus },
  { id: 'typewriter', label: 'Toggle typewriter scroll', run: toggleTypewriter },
  { id: 'sync', label: 'Git sync now', run: gitAction },
  { id: 'settings', label: 'Open settings', run: () => toggleSettings(true) },
  { id: 'help', label: 'Field manual', run: () => toggleHelp(true) },
];

function fuzzyMatch(query, text) {
  const q = query.toLowerCase(), t = text.toLowerCase();
  if (!q) return { score: 1 };
  let qi = 0;
  for (let i = 0; i < t.length && qi < q.length; i++) if (t[i] === q[qi]) qi++;
  if (qi < q.length) return null;
  return { score: 1 - q.length / t.length };
}

function openPalette() {
  els.paletteOverlay.classList.remove('hidden');
  els.paletteInput.value = ''; paletteSel = 0; state.contentSearchResults = null;
  updatePalette(''); setTimeout(() => els.paletteInput.focus(), 0); click();
}
function closePalette() { els.paletteOverlay.classList.add('hidden'); }

function updatePalette(query) {
  paletteItems = [];
  const isCmd = query.startsWith('>');
  const q = isCmd ? query.slice(1).trim() : query;

  if (isCmd) {
    for (const c of COMMANDS) {
      const m = fuzzyMatch(q, c.label);
      if (m) paletteItems.push({ kind: 'cmd', label: c.label, id: c.id, score: m.score });
    }
    paletteItems.sort((a, b) => b.score - a.score);
  } else {
    for (const n of state.notes) {
      const m = fuzzyMatch(q, n.name);
      if (m) paletteItems.push({ kind: 'file', name: n.name, score: m.score });
    }
    paletteItems.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
    paletteItems = paletteItems.slice(0, 10);
    if (state.contentSearchResults && state.contentSearchResults.length) {
      const seen = new Set(paletteItems.map((it) => it.name.toLowerCase()));
      for (const r of state.contentSearchResults) {
        if (!seen.has(r.name.toLowerCase())) paletteItems.push({ kind: 'content', name: r.name, score: 0 });
      }
    }
  }

  els.paletteResults.innerHTML = '';
  if (!paletteItems.length) {
    els.paletteResults.innerHTML = `<li style="opacity:.5">${isCmd ? 'no commands' : 'no matches — Enter to search contents'}</li>`;
    return;
  }
  if (paletteSel >= paletteItems.length) paletteSel = paletteItems.length - 1;
  if (paletteSel < 0) paletteSel = 0;

  let sepInserted = false;
  paletteItems.forEach((it, idx) => {
    if (it.kind === 'content' && !sepInserted) {
      const sep = document.createElement('li');
      sep.style.cssText = 'opacity:.45;font-size:10px;letter-spacing:1px;padding:6px 18px;cursor:default';
      sep.textContent = '\u2500\u2500 CONTENT MATCHES \u2500\u2500';
      els.paletteResults.appendChild(sep);
      sepInserted = true;
    }
    const li = document.createElement('li');
    li.dataset.idx = String(idx);
    if (idx === paletteSel) li.classList.add('sel');
    if (it.kind === 'cmd') {
      li.textContent = '\u25b8 ' + it.label;
      li.addEventListener('click', () => { closePalette(); runCommand(it.id); });
    } else {
      li.textContent = (it.kind === 'content' ? '\u2315 ' : '') + it.name;
      li.addEventListener('click', () => { openNote(it.name); closePalette(); });
    }
    els.paletteResults.appendChild(li);
  });
}

function runCommand(id) { const c = COMMANDS.find((x) => x.id === id); if (c) c.run(); }

async function paletteContentSearch() {
  const q = els.paletteInput.value.trim();
  if (!q || q.startsWith('>')) return;
  try {
    const results = await invoke('search_notes', { query: q });
    state.contentSearchResults = results.map((r) => ({ name: r.name }));
    paletteSel = 0; updatePalette(q); blip();
  } catch (e) { setStatus('SEARCH ERR: ' + e); }
}

function paletteMove(delta) {
  if (!paletteItems.length) return;
  paletteSel = (paletteSel + delta + paletteItems.length) % paletteItems.length;
  els.paletteResults.querySelectorAll('li[data-idx]').forEach((li) => {
    li.classList.toggle('sel', Number(li.dataset.idx) === paletteSel);
  });
  const sel = els.paletteResults.querySelector('li[data-idx].sel');
  if (sel && sel.scrollIntoView) sel.scrollIntoView({ block: 'nearest' });
}
function paletteAccept() {
  const it = paletteItems[paletteSel];
  if (!it) { paletteContentSearch(); return; }
  if (it.kind === 'cmd') { closePalette(); runCommand(it.id); }
  else { openNote(it.name); closePalette(); }
}

/* ============================================================
   GRAPH — solar system with comet trails
   ============================================================ */
const graph = {
  nodes: [], edges: [], scale: 1, offsetX: 0, offsetY: 0,
  dragging: null, panning: false, panStart: null, animId: null, hover: null,
  center: { x: 0, y: 0 },
  stars: [],
  transition: null,
};

function resizeCanvas() {
  const dpr = window.devicePixelRatio || 1;
  const rect = els.graph.getBoundingClientRect();
  els.graph.width = rect.width * dpr;
  els.graph.height = rect.height * dpr;
  els.graph.getContext('2d').setTransform(dpr, 0, 0, dpr, 0, 0);
}

function themeColors() {
  const cs = getComputedStyle(document.body);
  const get = (k, fb) => cs.getPropertyValue(k).trim() || fb;
  return {
    accent: get('--accent', '#ff9d1f'), accent2: get('--accent-2', '#ff6a00'),
    fg: get('--fg', '#ffb642'), fgDim: get('--fg-dim', '#a8762a'),
    line: get('--line', '#3a2a10'), bg: get('--bg', '#0a0805'),
    glow: get('--glow', 'rgba(255,160,40,0.55)'),
    glowStrong: get('--glow-strong', 'rgba(255,180,80,0.85)'),
  };
}

function makeStars() {
  const rect = els.graph.getBoundingClientRect();
  graph.stars = [];
  const count = Math.floor((rect.width * rect.height) / 9000);
  for (let i = 0; i < count; i++) {
    graph.stars.push({
      x: Math.random() * rect.width, y: Math.random() * rect.height,
      r: Math.random() * 1.4 + 0.3,
      tw: Math.random() * Math.PI * 2, sp: 0.4 + Math.random() * 1.2,
    });
  }
}

async function openGraph() {
  state.graphOpen = true;
  els.graph.classList.remove('hidden');
  els.graphTools.classList.remove('hidden');
  resizeCanvas(); makeStars();
  await loadGraphData();
  layoutGraph();
  const rect = els.graph.getBoundingClientRect();
  graph.center = { x: rect.width / 2, y: rect.height / 2 };
  graph.scale = 1; graph.offsetX = 0; graph.offsetY = 0;
  graph.transition = null;
  startGraphLoop(); click();
  setStatus('GRAPH — drag nodes · wheel to zoom · O for orbit');
}

function closeGraph() {
  state.graphOpen = false;
  els.graph.classList.add('hidden');
  els.graphTools.classList.add('hidden');
  if (graph.animId) cancelAnimationFrame(graph.animId);
  graph.animId = null; graph.hover = null; graph.transition = null;
  setStatus('SYSTEM READY');
}

function toggleGraph() { if (state.graphOpen) closeGraph(); else openGraph(); syncGraphBtn(); }
function syncGraphBtn() { $('btn-graph').classList.toggle('active', state.graphOpen); }

async function loadGraphData() {
  try {
    const data = await invoke('get_graph_data');
    const rect = els.graph.getBoundingClientRect();
    const cx = rect.width / 2, cy = rect.height / 2;
    const prev = new Map(graph.nodes.map((n) => [n.id, n]));

    const sorted = [...data.nodes].sort((a, b) => b.link_count - a.link_count);
    const nCount = sorted.length || 1;
    const minR = 90;
    const maxR = Math.max(180, Math.min(rect.width, rect.height) * 0.42);

    graph.nodes = sorted.map((n, i) => {
      const p = prev.get(n.id);
      const frac = nCount > 1 ? i / (nCount - 1) : 0;
      const radius = minR + frac * (maxR - minR);
      const baseSpeed = 0.55 * Math.pow(minR / radius, 1.5);
      const angle = (i / nCount) * Math.PI * 2 + Math.random() * 0.4;
      const ecc = 0.12 + Math.random() * 0.10;
      return {
        ...n,
        x: p ? p.x : cx + Math.cos(angle) * radius,
        y: p ? p.y : cy + Math.sin(angle) * radius * (1 - ecc * 0.5),
        orbit: (p && p.orbit) ? p.orbit : { radius, angle, baseSpeed, ecc },
        depth: 0,
        trail: [],
        trailMax: 12 + Math.round(20 * Math.min(1, baseSpeed / 0.55)),
      };
    });
    graph.edges = data.edges;
  } catch (e) { setStatus('ERR: ' + e); }
}

function layoutGraph() {
  const nodes = graph.nodes, edges = graph.edges;
  const idMap = new Map(nodes.map((n) => [n.id, n]));
  const rect = els.graph.getBoundingClientRect();
  const cx = rect.width / 2, cy = rect.height / 2;
  for (let iter = 0; iter < 180; iter++) {
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        const a = nodes[i], b = nodes[j];
        let dx = b.x - a.x, dy = b.y - a.y;
        const d2 = dx * dx + dy * dy || 0.01;
        const minD = 85, f = 3600 / d2;
        if (d2 < minD * minD) {
          const d = Math.sqrt(d2), push = (minD - d) / d * 0.5;
          dx *= push; dy *= push;
          a.x -= dx; a.y -= dy; b.x += dx; b.y += dy;
        } else {
          const d = Math.sqrt(d2);
          const fx = (dx / d) * f, fy = (dy / d) * f;
          a.x -= fx; a.y -= fy; b.x += fx; b.y += fy;
        }
      }
    }
    for (const e of edges) {
      const a = idMap.get(e.source), b = idMap.get(e.target);
      if (!a || !b) continue;
      const dx = b.x - a.x, dy = b.y - a.y;
      const d = Math.sqrt(dx * dx + dy * dy) || 0.01;
      const f = (d - 140) * 0.010;
      const fx = (dx / d) * f, fy = (dy / d) * f;
      a.x += fx; a.y += fy; b.x -= fx; b.y -= fy;
    }
    for (const n of nodes) { n.x += (cx - n.x) * 0.004; n.y += (cy - n.y) * 0.004; }
  }
  graph.center = { x: cx, y: cy };
}

function captureOrbitStart() {
  const from = new Map();
  for (const n of graph.nodes) {
    from.set(n.id, { x: n.x, y: n.y });
    n.trail = [];
  }
  graph.transition = { t0: performance.now(), from, dur: 1500 };
}

function easeInOutCubic(t) { return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2; }

function pushTrail(n) {
  if (!n.trail) n.trail = [];
  n.trail.push({ x: n.x, y: n.y });
  const max = n.trailMax || 20;
  while (n.trail.length > max) n.trail.shift();
}

function stepOrbit(dtSec, ts) {
  const c = graph.center;
  const tr = graph.transition;
  let k = 1;
  if (tr) {
    const p = Math.min(1, (ts - tr.t0) / tr.dur);
    k = easeInOutCubic(p);
    if (p >= 1) graph.transition = null;
  }

  for (const n of graph.nodes) {
    if (graph.dragging && graph.dragging.node === n) continue;
    const o = n.orbit;
    o.angle += o.baseSpeed * dtSec * state.orbitSpeed;
    const rx = o.radius;
    const ry = o.radius * (1 - o.ecc * 0.5);
    const tx = c.x + Math.cos(o.angle) * rx;
    const ty = c.y + Math.sin(o.angle) * ry;

    if (tr) {
      const f = tr.from.get(n.id);
      if (f) {
        n.x = f.x + (tx - f.x) * k;
        n.y = f.y + (ty - f.y) * k;
      } else { n.x = tx; n.y = ty; }
    } else {
      n.x = tx; n.y = ty;
    }
    n.depth = Math.sin(o.angle);
    pushTrail(n);
  }
}

function drawTrail(ctx, n, c) {
  const t = n.trail;
  if (!t || t.length < 2) return;
  const cur = state.current && n.id.toLowerCase() === state.current.toLowerCase();
  ctx.strokeStyle = cur ? c.accent : c.fg;
  ctx.lineCap = 'round';
  const len = t.length;
  const depthMul = 0.5 + 0.5 * (((n.depth ?? 0) + 1) / 2);
  for (let i = 1; i < len; i++) {
    const f = i / len;
    ctx.globalAlpha = f * f * 0.55 * depthMul;
    ctx.lineWidth = (0.25 + f * 2.4) / graph.scale;
    ctx.beginPath();
    ctx.moveTo(t[i - 1].x, t[i - 1].y);
    ctx.lineTo(t[i].x, t[i].y);
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
}

function drawGraph(ts) {
  const ctx = els.graph.getContext('2d');
  const rect = els.graph.getBoundingClientRect();
  ctx.clearRect(0, 0, rect.width, rect.height);
  const c = themeColors();

  for (const s of graph.stars) {
    const tw = 0.5 + 0.5 * Math.sin((ts / 1000) * s.sp + s.tw);
    ctx.globalAlpha = 0.22 + tw * 0.42;
    ctx.fillStyle = c.fgDim;
    ctx.beginPath(); ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2); ctx.fill();
  }
  ctx.globalAlpha = 1;

  ctx.save();
  ctx.translate(graph.offsetX, graph.offsetY);
  ctx.scale(graph.scale, graph.scale);

  ctx.strokeStyle = c.line; ctx.globalAlpha = 0.18; ctx.lineWidth = 1 / graph.scale;
  const step = 44;
  const startX = -graph.offsetX / graph.scale, startY = -graph.offsetY / graph.scale;
  const endX = startX + rect.width / graph.scale, endY = startY + rect.height / graph.scale;
  for (let x = Math.floor(startX / step) * step; x < endX; x += step) { ctx.beginPath(); ctx.moveTo(x, startY); ctx.lineTo(x, endY); ctx.stroke(); }
  for (let y = Math.floor(startY / step) * step; y < endY; y += step) { ctx.beginPath(); ctx.moveTo(startX, y); ctx.lineTo(endX, y); ctx.stroke(); }
  ctx.globalAlpha = 1;

  if (state.orbit) {
    for (const n of graph.nodes) {
      const o = n.orbit;
      ctx.strokeStyle = c.fgDim;
      ctx.globalAlpha = 0.14;
      ctx.lineWidth = 1 / graph.scale;
      ctx.setLineDash([5 / graph.scale, 7 / graph.scale]);
      ctx.beginPath();
      ctx.ellipse(graph.center.x, graph.center.y, o.radius, o.radius * (1 - o.ecc * 0.5), 0, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    ctx.globalAlpha = 1;
  }

  const idMap = new Map(graph.nodes.map((n) => [n.id, n]));
  const isCurrent = (n) => state.current && n.id.toLowerCase() === state.current.toLowerCase();

  for (const e of graph.edges) {
    const a = idMap.get(e.source), b = idMap.get(e.target);
    if (!a || !b) continue;
    ctx.strokeStyle = c.accent2;
    ctx.globalAlpha = state.orbit ? 0.16 : 0.42;
    ctx.lineWidth = 1.3 / graph.scale;
    ctx.shadowColor = c.glow; ctx.shadowBlur = 5;
    ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
  }
  ctx.shadowBlur = 0; ctx.globalAlpha = 1;

  if (state.orbit) {
    const pulse = 0.85 + 0.15 * Math.sin(ts / 700);
    const sunR = 20 * pulse;
    const g = ctx.createRadialGradient(graph.center.x, graph.center.y, 2, graph.center.x, graph.center.y, sunR * 3.2);
    g.addColorStop(0, c.glowStrong);
    g.addColorStop(0.35, c.glow);
    g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g;
    ctx.beginPath(); ctx.arc(graph.center.x, graph.center.y, sunR * 3.2, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = c.accent;
    ctx.shadowColor = c.glowStrong; ctx.shadowBlur = 26;
    ctx.beginPath(); ctx.arc(graph.center.x, graph.center.y, sunR, 0, Math.PI * 2); ctx.fill();
    ctx.shadowBlur = 0;
    ctx.fillStyle = c.bg;
    ctx.beginPath(); ctx.arc(graph.center.x, graph.center.y, sunR * 0.42, 0, Math.PI * 2); ctx.fill();
  }

  const ordered = state.orbit
    ? [...graph.nodes].sort((a, b) => (a.depth ?? 0) - (b.depth ?? 0))
    : graph.nodes;

  for (const n of ordered) {
    if (state.orbit) drawTrail(ctx, n, c);

    const cur = isCurrent(n);
    const hov = graph.hover && graph.hover.id === n.id;
    const baseR = 6 + Math.min(10, n.link_count * 2);
    let r = cur ? baseR + 4 : (hov ? baseR + 2 : baseR);
    let alpha = 1;
    if (state.orbit) {
      const s = 0.72 + 0.38 * (((n.depth ?? 0) + 1) / 2);
      r *= s;
      alpha = 0.45 + 0.55 * (((n.depth ?? 0) + 1) / 2);
    }

    ctx.globalAlpha = alpha;
    ctx.shadowColor = c.glow;
    ctx.shadowBlur = cur ? 24 : (hov ? 18 : 12);
    ctx.fillStyle = cur ? c.accent : (hov ? c.accent2 : c.fg);
    ctx.beginPath(); ctx.arc(n.x, n.y, r, 0, Math.PI * 2); ctx.fill();
    ctx.shadowBlur = 0;
    ctx.fillStyle = c.bg;
    ctx.beginPath(); ctx.arc(n.x, n.y, r * 0.42, 0, Math.PI * 2); ctx.fill();

    if (cur && state.orbit) {
      const ma = ts / 420;
      const mr = r + 10 + 4 * Math.sin(ts / 800);
      ctx.fillStyle = c.accent2;
      ctx.shadowColor = c.glow; ctx.shadowBlur = 8;
      ctx.beginPath();
      ctx.arc(n.x + Math.cos(ma) * mr, n.y + Math.sin(ma) * mr, 2.6, 0, Math.PI * 2);
      ctx.fill();
      ctx.shadowBlur = 0;
    }

    const showLabel = cur || hov || graph.scale > 1.15 || (state.orbit && (n.depth ?? 0) > 0.35);
    if (showLabel) {
      ctx.globalAlpha = alpha * 0.95;
      ctx.shadowColor = c.glow; ctx.shadowBlur = 6;
      ctx.fillStyle = cur ? c.accent : (hov ? c.accent2 : c.fgDim);
      ctx.font = `${11 / graph.scale}px monospace`; ctx.textAlign = 'center';
      ctx.fillText(n.label, n.x, n.y + r + 14 / graph.scale);
      ctx.shadowBlur = 0;
    }
    ctx.globalAlpha = 1;
  }

  if (graph.hover) {
    const n = graph.hover;
    const lines = [n.label, `${n.link_count} outgoing link${n.link_count === 1 ? '' : 's'}`];
    if (n.tags && n.tags.length) lines.push(n.tags.map((t) => '::' + t).join(' '));
    ctx.font = `${12 / graph.scale}px monospace`;
    const w = Math.max(...lines.map((l) => ctx.measureText(l).width)) + 20 / graph.scale;
    const h = (lines.length * 14 + 10) / graph.scale;
    const tx = n.x + 20 / graph.scale, ty = n.y - h;
    ctx.fillStyle = 'rgba(0,0,0,0.88)'; ctx.strokeStyle = c.accent; ctx.lineWidth = 1 / graph.scale;
    ctx.fillRect(tx, ty, w, h); ctx.strokeRect(tx, ty, w, h);
    ctx.textAlign = 'left';
    lines.forEach((line, i) => {
      ctx.fillStyle = i === 0 ? c.fg : c.fgDim;
      ctx.font = `${(i === 0 ? 12 : 10) / graph.scale}px monospace`;
      ctx.fillText(line, tx + 10 / graph.scale, ty + (14 * (i + 1)) / graph.scale);
    });
  }

  ctx.restore();
}

let lastFrame = 0;
function startGraphLoop() {
  const loop = (ts) => {
    if (!state.graphOpen) return;
    const dt = lastFrame ? Math.min(0.05, (ts - lastFrame) / 1000) : 0;
    lastFrame = ts;
    if (state.orbit && !graph.dragging) stepOrbit(dt, ts);
    drawGraph(ts);
    graph.animId = requestAnimationFrame(loop);
  };
  lastFrame = 0;
  loop(performance.now());
}

function screenToWorld(x, y) { return { x: (x - graph.offsetX) / graph.scale, y: (y - graph.offsetY) / graph.scale }; }
function graphPos(evt) { const rect = els.graph.getBoundingClientRect(); return { x: evt.clientX - rect.left, y: evt.clientY - rect.top }; }
function nodeRadius(n) { return 6 + Math.min(10, n.link_count * 2) + 8; }
function hitTestNode(x, y) {
  const w = screenToWorld(x, y);
  for (let i = graph.nodes.length - 1; i >= 0; i--) {
    const n = graph.nodes[i];
    const r = nodeRadius(n) / graph.scale;
    const dx = w.x - n.x, dy = w.y - n.y;
    if (dx * dx + dy * dy <= r * r) return n;
  }
  return null;
}

els.graph.addEventListener('mousedown', (evt) => {
  if (evt.button !== 0) return;
  const p = graphPos(evt);
  const n = hitTestNode(p.x, p.y);
  if (n) {
    const w = screenToWorld(p.x, p.y);
    graph.dragging = { node: n, offX: w.x - n.x, offY: w.y - n.y, moved: false };
    evt.preventDefault(); evt.stopPropagation();
  } else {
    graph.panning = true;
    graph.panStart = { x: evt.clientX - graph.offsetX, y: evt.clientY - graph.offsetY };
  }
});

window.addEventListener('mousemove', (evt) => {
  if (!state.graphOpen) return;
  const p = graphPos(evt);
  if (graph.dragging) {
    const w = screenToWorld(p.x, p.y);
    const n = graph.dragging.node;
    n.x = w.x - graph.dragging.offX;
    n.y = w.y - graph.dragging.offY;
    n.trail = [];
    if (n.orbit) {
      const dx = n.x - graph.center.x, dy = n.y - graph.center.y;
      n.orbit.radius = Math.max(40, Math.hypot(dx, dy));
      n.orbit.angle = Math.atan2(dy, dx);
    }
    graph.dragging.moved = true;
    return;
  }
  if (graph.panning) {
    graph.offsetX = evt.clientX - graph.panStart.x;
    graph.offsetY = evt.clientY - graph.panStart.y;
    return;
  }
  const hov = hitTestNode(p.x, p.y);
  graph.hover = hov;
  els.graph.style.cursor = hov ? 'pointer' : (graph.panning ? 'grabbing' : 'grab');
});

window.addEventListener('mouseup', () => {
  if (!state.graphOpen) return;
  if (graph.dragging) {
    if (!graph.dragging.moved) {
      const n = graph.dragging.node;
      if (state.notes.some((x) => x.name === n.id)) { openNote(n.id); closeGraph(); syncGraphBtn(); }
    }
    graph.dragging = null;
  }
  graph.panning = false;
});

els.graph.addEventListener('wheel', (evt) => {
  if (!state.graphOpen) return;
  evt.preventDefault();
  const rect = els.graph.getBoundingClientRect();
  const mx = evt.clientX - rect.left, my = evt.clientY - rect.top;
  const oldScale = graph.scale;
  const factor = evt.deltaY < 0 ? 1.12 : 1 / 1.12;
  const newScale = Math.min(4, Math.max(0.25, oldScale * factor));
  if (newScale === oldScale) return;
  graph.offsetX = mx - ((mx - graph.offsetX) * newScale) / oldScale;
  graph.offsetY = my - ((my - graph.offsetY) * newScale) / oldScale;
  graph.scale = newScale;
}, { passive: false });

/* ================= Overlays ================= */
function toggleHelp(force) {
  const show = force !== undefined ? force : els.helpOverlay.classList.contains('hidden');
  els.helpOverlay.classList.toggle('hidden', !show);
  if (show) click();
}
function toggleSettings(force) {
  const show = force !== undefined ? force : els.settingsOverlay.classList.contains('hidden');
  els.settingsOverlay.classList.toggle('hidden', !show);
  if (show) { click(); syncSettingsUI(); }
}
function syncSettingsUI() {
  const set = (id, on) => {
    const b = $(id); if (!b) return;
    b.classList.toggle('on', on);
    b.textContent = on ? 'on' : 'off';
  };
  set('set-scan', state.scanOn);
  set('set-sound', state.soundOn);
  set('set-typewriter', state.typewriter);
  set('set-focus', state.focusMode);
  const g = $('set-git');
  if (g) g.textContent = (state.lastGit && state.lastGit.is_repo) ? 'sync now' : 'git init';
}

/* ================= Toggles ================= */
function toggleFocus() {
  state.focusMode = !state.focusMode;
  document.body.classList.toggle('focus-mode', state.focusMode);
  $('btn-focus').classList.toggle('active', state.focusMode);
  blip(); setStatus(state.focusMode ? 'FOCUS MODE' : 'SYSTEM READY');
  if (!els.settingsOverlay.classList.contains('hidden')) syncSettingsUI();
}
function toggleTypewriter() {
  state.typewriter = !state.typewriter;
  els.editor.classList.toggle('typewriter', state.typewriter);
  blip(); setStatus(state.typewriter ? 'TYPEWRITER ON' : 'TYPEWRITER OFF');
  if (!els.settingsOverlay.classList.contains('hidden')) syncSettingsUI();
}
function toggleScan() {
  state.scanOn = !state.scanOn;
  els.scanlines.classList.toggle('off', !state.scanOn);
  click(); syncSettingsUI();
}
function toggleSound() {
  state.soundOn = !state.soundOn;
  if (state.soundOn) blip();
  syncSettingsUI();
}
function cycleOrbitSpeed() {
  const speeds = [0.5, 1, 2, 4];
  state.orbitSpeed = speeds[(speeds.indexOf(state.orbitSpeed) + 1) % speeds.length];
  $('btn-orbit-speed').textContent = `[ ${state.orbitSpeed}\u00d7 ]`;
  $('btn-orbit-speed').classList.toggle('active', state.orbitSpeed !== 1);
  blip();
}
function toggleOrbit() {
  state.orbit = !state.orbit;
  $('btn-orbit').classList.toggle('active', state.orbit);
  if (state.orbit) {
    captureOrbitStart();
    setStatus('ORBIT ENGAGED');
  } else {
    graph.transition = null;
    for (const n of graph.nodes) n.trail = [];
    layoutGraph();
    setStatus('ORBIT DISENGAGED');
  }
  blip();
}

/* ================= Wire up ================= */
function wireEvents() {
  $('btn-palette').addEventListener('click', openPalette);
  $('btn-settings').addEventListener('click', () => toggleSettings());
  $('settings-close').addEventListener('click', () => toggleSettings(false));
  els.settingsOverlay.addEventListener('mousedown', (e) => { if (e.target === els.settingsOverlay) toggleSettings(false); });

  const win = getCurrentWindow();
  $('btn-min').addEventListener('click', () => { click(); win.minimize(); });
  $('btn-max').addEventListener('click', () => { click(); win.toggleMaximize(); });
  $('btn-close').addEventListener('click', () => { click(); win.close(); });

  $('btn-home').addEventListener('click', goHome);
  $('btn-daily').addEventListener('click', openDaily);
  $('btn-graph').addEventListener('click', toggleGraph);
  $('btn-focus').addEventListener('click', toggleFocus);
  $('btn-rabbit').addEventListener('click', openRabbit);
  $('btn-help').addEventListener('click', () => toggleHelp());
  $('help-close').addEventListener('click', () => toggleHelp(false));
  els.helpOverlay.addEventListener('mousedown', (e) => { if (e.target === els.helpOverlay) toggleHelp(false); });

  $('btn-new').addEventListener('click', newNote);
  $('btn-del').addEventListener('click', deleteCurrent);

  const vigBar = $('vig-bar');
  if (vigBar) vigBar.addEventListener('click', (e) => {
    const r = vigBar.getBoundingClientRect();
    applyVignette((e.clientX - r.left) / r.width);
    click();
  });
  const vigSlider = $('set-vig-slider');
  if (vigSlider) vigSlider.addEventListener('input', () => applyVignette(Number(vigSlider.value) / 100));

  $('set-scan').addEventListener('click', toggleScan);
  $('set-sound').addEventListener('click', toggleSound);
  $('set-typewriter').addEventListener('click', toggleTypewriter);
  $('set-focus').addEventListener('click', toggleFocus);
  $('set-git').addEventListener('click', () => { gitAction(); setTimeout(syncSettingsUI, 800); });

  $('btn-orbit').addEventListener('click', toggleOrbit);
  $('btn-orbit-speed').addEventListener('click', cycleOrbitSpeed);
  $('btn-reset-view').addEventListener('click', () => { graph.scale = 1; graph.offsetX = 0; graph.offsetY = 0; click(); setStatus('VIEW RESET'); });
  $('btn-graph-close').addEventListener('click', () => { closeGraph(); syncGraphBtn(); });

  document.querySelectorAll('.theme-dot').forEach((d) => d.addEventListener('click', () => { applyTheme(d.dataset.t); blip(); }));

  els.editor.addEventListener('input', () => {
    state.dirty = true; renderPreview(); updateStatusBar();
    if (state.typewriter) typewriterScroll();
  });
  els.editor.addEventListener('keyup', () => { if (state.typewriter) typewriterScroll(); });
  els.editor.addEventListener('click', () => { if (state.typewriter) typewriterScroll(); });

  els.editor.addEventListener('keydown', (e) => {
    if (slashActive) {
      if (e.key === 'Escape') { e.preventDefault(); closeSlashMenu(); return; }
      if (e.key === 'ArrowDown') { e.preventDefault(); slashIdx = (slashIdx + 1) % slashFiltered.length; renderSlashMenu(); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); slashIdx = (slashIdx - 1 + slashFiltered.length) % slashFiltered.length; renderSlashMenu(); return; }
      if (e.key === 'Enter') { e.preventDefault(); if (slashFiltered[slashIdx]) applySlash(slashFiltered[slashIdx]); return; }
      if (e.key.length === 1 && !e.ctrlKey && !e.metaKey) {
        setTimeout(() => {
          const val = els.editor.value;
          const lineStart = val.lastIndexOf('\n', els.editor.selectionStart - 1) + 1;
          const lineSoFar = val.slice(lineStart, els.editor.selectionStart);
          if (lineSoFar.startsWith('/')) slashFilter(lineSoFar.slice(1));
          else closeSlashMenu();
        }, 0);
        return;
      }
    }
    if (e.key === '/' && !e.ctrlKey && !e.metaKey) {
      const val = els.editor.value, caret = els.editor.selectionStart;
      const lineStart = val.lastIndexOf('\n', caret - 1) + 1;
      if (val.slice(lineStart, caret).trim() === '') setTimeout(openSlashMenu, 0);
    }
    if ((e.ctrlKey || e.metaKey) && e.key === 's') { e.preventDefault(); saveCurrent(); }
    if (e.key === 'Tab') {
      e.preventDefault();
      const s = els.editor.selectionStart, en = els.editor.selectionEnd;
      els.editor.value = els.editor.value.slice(0, s) + '  ' + els.editor.value.slice(en);
      els.editor.selectionStart = els.editor.selectionEnd = s + 2;
    }
  });

  setInterval(() => { if (state.dirty && state.current) saveCurrent(true); }, 2000);

  els.paletteInput.addEventListener('input', (e) => { paletteSel = 0; state.contentSearchResults = null; updatePalette(e.target.value); });
  els.paletteOverlay.addEventListener('mousedown', (e) => { if (e.target === els.paletteOverlay) closePalette(); });

  window.addEventListener('keydown', (e) => {
    const paletteOpen = !els.paletteOverlay.classList.contains('hidden');
    const helpOpen = !els.helpOverlay.classList.contains('hidden');
    const settingsOpen = !els.settingsOverlay.classList.contains('hidden');
    const mod = e.ctrlKey || e.metaKey;
    const inField = /^(INPUT|TEXTAREA)$/.test(document.activeElement.tagName);

    if (e.key === 'F1' || (e.key === '?' && !inField)) { e.preventDefault(); toggleHelp(); return; }
    if (mod && e.key === 'Home') { e.preventDefault(); goHome(); return; }
    if (mod && !e.shiftKey && e.key.toLowerCase() === 'k') { e.preventDefault(); if (paletteOpen) closePalette(); else openPalette(); return; }
    if (mod && !e.shiftKey && e.key.toLowerCase() === 'd') { e.preventDefault(); openDaily(); return; }
    if (mod && e.key === '.') { e.preventDefault(); toggleFocus(); return; }
    if (mod && !e.shiftKey && e.key.toLowerCase() === 't') { e.preventDefault(); toggleTypewriter(); return; }
    if (mod && e.shiftKey && /^[1-5]$/.test(e.key)) { e.preventDefault(); const i = +e.key - 1; if (THEMES[i]) { applyTheme(THEMES[i]); blip(); } return; }
    if (mod && e.shiftKey && e.key.toLowerCase() === 't') { e.preventDefault(); cycleTheme(); return; }
    if (mod && e.shiftKey && e.key.toLowerCase() === 'g') { e.preventDefault(); gitAction(); return; }
    if (mod && !e.shiftKey && (e.key === '=' || e.key === '+')) { e.preventDefault(); applyVignette(state.vignette + 0.05); return; }
    if (mod && !e.shiftKey && e.key === '-') { e.preventDefault(); applyVignette(state.vignette - 0.05); return; }

    if (settingsOpen) { if (e.key === 'Escape') toggleSettings(false); return; }
    if (helpOpen) { if (e.key === 'Escape') toggleHelp(false); return; }
    if (paletteOpen) {
      if (e.key === 'Escape') closePalette();
      else if (e.key === 'ArrowDown') { e.preventDefault(); paletteMove(1); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); paletteMove(-1); }
      else if (e.key === 'Enter') { e.preventDefault(); paletteAccept(); }
      return;
    }
    if (state.graphOpen) {
      if (e.key === 'Escape') { closeGraph(); syncGraphBtn(); }
      else if (!inField && e.key.toLowerCase() === 'o') toggleOrbit();
    }
  });

  window.addEventListener('resize', () => {
    if (state.graphOpen) {
      resizeCanvas(); makeStars();
      const rect = els.graph.getBoundingClientRect();
      graph.center = { x: rect.width / 2, y: rect.height / 2 };
    }
  });
}

/* ================= First-run welcome ================= */
function showWelcome() {
  let seen = false;
  try { seen = localStorage.getItem('rv-welcome-seen') === '1'; } catch (_) {}
  if (seen) return;
  const dismiss = () => {
    try { localStorage.setItem('rv-welcome-seen', '1'); } catch (_) {}
    ov.remove();
  };

  const ov = document.createElement('div');
  ov.id = 'welcome-overlay';
  ov.style.cssText = 'position:fixed;inset:0;z-index:9350;background:rgba(0,0,0,0.82);' +
    'backdrop-filter:blur(3px);display:flex;align-items:center;justify-content:center;padding:24px;';

  const panel = document.createElement('div');
  panel.style.cssText = 'width:min(560px,92vw);max-height:84vh;overflow:auto;' +
    'background:var(--bg-panel);border:1px solid var(--accent);border-radius:8px;' +
    'box-shadow:0 0 50px var(--glow-strong),0 20px 60px rgba(0,0,0,0.8);padding:22px 24px;' +
    'font-family:var(--font-mono);color:var(--fg);';

  const h = document.createElement('h2');
  h.textContent = 'Welcome User';
  h.style.cssText = 'color:var(--fg-bright);letter-spacing:2px;font-size:18px;margin:0 0 6px;' +
    'text-shadow:0 0 12px var(--glow-strong);';
  panel.appendChild(h);

  const sub = document.createElement('div');
  sub.textContent = 'cuneifox :: quick start';
  sub.style.cssText = 'color:var(--accent);font-size:11px;letter-spacing:1.5px;margin-bottom:16px;';
  panel.appendChild(sub);

  const tips = [
    ['Ctrl+K', 'Command palette — type to find notes, > for commands, Enter greps contents'],
    ['[[Note]]', 'Wikilink between notes; click an unresolved one to create it'],
    ['::tag', 'Tag a line; filter the sidebar by clicking a tag pill'],
    ['Graph', 'Open the solar-system graph; drag nodes, wheel to zoom, O to orbit'],
    ['? / F1', 'Open the full field manual any time'],
  ];
  const list = document.createElement('div');
  list.style.cssText = 'display:flex;flex-direction:column;gap:9px;margin-bottom:18px;';
  for (const [k, v] of tips) {
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;gap:10px;align-items:baseline;font-size:12px;';
    const key = document.createElement('kbd');
    key.textContent = k;
    key.style.cssText = 'flex-shrink:0;min-width:64px;text-align:center;padding:2px 7px;' +
      'border:1px solid var(--line);border-bottom-width:2px;border-radius:4px;' +
      'background:var(--bg-elev);color:var(--fg-bright);font-size:11px;';
    const desc = document.createElement('span');
    desc.textContent = v;
    desc.style.cssText = 'color:var(--fg-dim);line-height:1.45;';
    row.appendChild(key); row.appendChild(desc);
    list.appendChild(row);
  }
  panel.appendChild(list);

  const btn = document.createElement('button');
  btn.textContent = '[ begin ]';
  btn.style.cssText = 'background:var(--accent);color:var(--bg);border:1px solid var(--accent);' +
    'border-radius:var(--radius);font-family:var(--font-mono);font-size:12px;letter-spacing:1px;' +
    'padding:8px 16px;cursor:pointer;box-shadow:0 0 14px var(--glow);';
  btn.addEventListener('click', dismiss);
  panel.appendChild(btn);

  ov.appendChild(panel);
  ov.addEventListener('mousedown', (e) => { if (e.target === ov) dismiss(); });
  document.body.appendChild(ov);

  const onKey = (e) => {
    if (e.key === 'Escape' || e.key === 'Enter') {
      dismiss(); window.removeEventListener('keydown', onKey);
    }
  };
  window.addEventListener('keydown', onKey);
  chime();
}

/* ================= Init ================= */
async function init() {
  loadFrecency();
  let saved = 'amber';
  try { saved = localStorage.getItem('rv-theme') || 'amber'; } catch (_) {}
  applyTheme(saved);
  let sv = 0.85;
  try { sv = parseFloat(localStorage.getItem('rv-vig') ?? '0.85'); } catch (_) {}
  applyVignette(Number.isNaN(sv) ? 0.85 : sv);

  els.scanlines.classList.toggle('off', !state.scanOn);
  wireEvents();
  setupScrollSync();

  await runBoot();
  showWelcome();
  await refreshNotes();
  updateStatusBar();
  setStatus('SYSTEM READY — press ? for the manual');

  refreshGitStatus();
}

window.addEventListener('DOMContentLoaded', init);
