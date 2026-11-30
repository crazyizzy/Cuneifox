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

/* ================= Burn-in decay (graph only) =================
   Phosphor-burn-in metaphor: notes not opened in a long time dim in the graph.
   Exponential decay, DESIGN CHOICE half-life — see note below. Not a cited constant.
   The literature disagrees on the exact forgetting function (plain exponential vs
   exponential-power vs power-law), so this is a tuning knob, not a scientific fact.
   Bump the planet's glow back up by opening the note (recall = reinforcement).
*/
const BURN_HALF_LIFE_DAYS = 30;
const BURN_FLOOR = 0.12; // never fully invisible — old notes stay findable

/// 1.0 = freshly opened, BURN_FLOOR = long forgotten. Exponential, 30-day half-life.
function burnInFactor(name) {
  const f = state.frecency[name];
  if (!f || !f.last) return BURN_FLOOR;
  const days = (Date.now() - f.last) / 86400000;
  const raw = Math.pow(0.5, days / BURN_HALF_LIFE_DAYS);
  return BURN_FLOOR + (1 - BURN_FLOOR) * raw;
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
    Cognitive.onNoteOpened(name);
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
  { id: 'constellation', label: '3D constellation view', run: () => Constellation.open() },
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
    } else if (it.kind === 'content') {
      const head = document.createElement('div');
      head.textContent = '\u2315 ' + it.name;
      li.appendChild(head);
      if (it.snippet) {
        const sn = document.createElement('div');
        sn.className = 'palette-snippet';
        // snippet uses U+0002/U+0003 to wrap matches -> build spans, never innerHTML
        const parts = it.snippet.split(/([\u0002\u0003])/);
        let on = false;
        for (const seg of parts) {
          if (seg === '\u0002') { on = true; continue; }
          if (seg === '\u0003') { on = false; continue; }
          if (!seg) continue;
          if (on) {
            const m = document.createElement('mark');
            m.textContent = seg;
            sn.appendChild(m);
          } else {
            sn.appendChild(document.createTextNode(seg));
          }
        }
        li.appendChild(sn);
      }
      li.addEventListener('click', () => { openNote(it.name); closePalette(); });
    } else {
      li.textContent = it.name;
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
    const results = await invoke('ranked_search', { query: q, limit: 20 });
    state.contentSearchResults = results.map((r) => ({ name: r.name, snippet: r.snippet }));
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
  els.graph.width = Math.max(1, Math.round(rect.width * dpr));
  els.graph.height = Math.max(1, Math.round(rect.height * dpr));
  els.graph.getContext('2d').setTransform(dpr, 0, 0, dpr, 0, 0);
  graph._vw = rect.width;
  graph._vh = rect.height;
  graph._dpr = dpr;
}

/// Proportionally rescale all node positions + orbit radii to a new viewport
/// so that what is drawn always matches what hitTestNode() tests against.
function refitGraphToViewport(oldW, oldH, newW, newH) {
  if (!oldW || !oldH || !newW || !newH) return;
  if (oldW === newW && oldH === newH) return;
  const sx = newW / oldW;
  const sy = newH / oldH;
  const s = Math.min(sx, sy);
  for (const n of graph.nodes) {
    n.x = n.x * sx;
    n.y = n.y * sy;
    n.trail = [];
    if (n.orbit) {
      n.orbit.radius = Math.max(24, n.orbit.radius * s);
    }
  }
  graph.offsetX *= sx;
  graph.offsetY *= sy;
  graph.center = { x: newW / 2, y: newH / 2 };
}

function handleResize() {
  const rect = els.graph.getBoundingClientRect();
  const oldW = graph._vw || rect.width;
  const oldH = graph._vh || rect.height;
  resizeCanvas();
  if (state.graphOpen) {
    makeStars();
    refitGraphToViewport(oldW, oldH, rect.width, rect.height);
  }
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
  await Cognitive.loadPins(graph.nodes);
  layoutGraph();
  const rect = els.graph.getBoundingClientRect();
  graph.center = { x: rect.width / 2, y: rect.height / 2 };
  graph.scale = 1; graph.offsetX = 0; graph.offsetY = 0;
  graph.transition = null;
  resizeCanvas();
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
        orbit: (p && p.orbit) ? p.orbit : {
        radius, angle, baseSpeed,
        // wider eccentricity spread (0.10–0.55) — real orbits vary a lot more
        ecc: 0.10 + Math.random() * 0.45,
        // each orbit's axis points a different way; sun sits at the focus along it
        focusAngle: Math.random() * Math.PI * 2,
        // fragment pattern offset so arcs don't line up between nodes
        phase: Math.random() * Math.PI * 2,
      },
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
    const pin = Cognitive.pinFor(n.id);
    if (pin) {
      n.x = pin[0]; n.y = pin[1];
      n.depth = 0.5;
      pushTrail(n);
      continue;
    }
    const o = n.orbit;
    o.angle += o.baseSpeed * dtSec * state.orbitSpeed;
    // Position on a true ellipse with the sun at a focus. The node travels the
    // same curve the ring draws, so motion and ring agree instead of diverging.
    const a = o.radius;
    const e = o.ecc;
    const b = a * Math.sqrt(Math.max(0.01, 1 - e * e));
    const focusOffset = a * e;
    const fa = o.focusAngle || 0;
    const fx = c.x + Math.cos(fa) * focusOffset;
    const fy = c.y + Math.sin(fa) * focusOffset;
    const ex = Math.cos(o.angle) * a;
    const ey = Math.sin(o.angle) * b;
    const tx = fx + ex * Math.cos(fa) - ey * Math.sin(fa);
    const ty = fy + ex * Math.sin(fa) + ey * Math.cos(fa);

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
  const c = themeColors();

  // Phosphor persistence: fade the previous frame instead of clearing it, so
  // motion leaves a decaying afterglow. The fade is a solid fill of the graph
  // backdrop at low alpha; crisp elements (grid, labels, tooltip) are redrawn
  // every frame on top, so they never smear. Set to 1.0 to restore hard clears.
  ctx.globalAlpha = 1;
  ctx.fillStyle = 'rgba(0, 0, 0, 0.28)';
  ctx.fillRect(0, 0, rect.width, rect.height);

  // Stars re-draw at full strength each frame; the fade only dims old glow.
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
    // Solar-system-accurate rings: the sun sits at a FOCUS, not the ellipse center.
    // For semi-major a and eccentricity e, the focus is offset a*e from center.
    // Each node gets its own focus angle and eccentricity, so no two rings match.
    ctx.strokeStyle = c.fgDim;
    ctx.lineWidth = 1 / graph.scale;
    for (const n of graph.nodes) {
      const o = n.orbit;
      const a = o.radius;
      const e = o.ecc;
      const b = a * Math.sqrt(Math.max(0.01, 1 - e * e));
      const focusOffset = a * e;
      const fx = graph.center.x + Math.cos(o.focusAngle || 0) * focusOffset;
      const fy = graph.center.y + Math.sin(o.focusAngle || 0) * focusOffset;
      // fade rings by depth so near/far reads as distance
      const depthFade = 0.10 + 0.10 * (((n.depth ?? 0) + 1) / 2);
      ctx.globalAlpha = depthFade;
      // fragmented arcs rather than a complete loop — suggestion, not blueprint
      const segs = 3;
      const arcLen = (Math.PI * 2) / segs;
      const gapRatio = 0.42;
      for (let s = 0; s < segs; s++) {
        const a0 = s * arcLen + (o.phase || 0);
        ctx.beginPath();
        ctx.ellipse(fx, fy, a, b, o.focusAngle || 0, a0, a0 + arcLen * (1 - gapRatio));
        ctx.stroke();
      }
    }
    ctx.globalAlpha = 1;
  }

  const idMap = new Map(graph.nodes.map((n) => [n.id, n]));
  const isCurrent = (n) => state.current && n.id.toLowerCase() === state.current.toLowerCase();

  for (const e of graph.edges) {
    const a = idMap.get(e.source), b = idMap.get(e.target);
    if (!a || !b) continue;
    ctx.strokeStyle = c.accent2;
    // Orbit mode used to drop edges to 0.16 — links vanished, which is backwards:
    // the links ARE the content. Alpha is free (compositing), so this costs nothing.
    ctx.globalAlpha = state.orbit ? 0.30 : 0.42;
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
    const glow = Cognitive.glowFor(n.id);
    if (glow > 0 && !cur) r += glow * 5;
    let alpha = 1;

    // Phosphor burn-in: stale notes dim. Graph-only by design — the sidebar
    // already sorts by frecency, so duplicating decay there would double-encode.
    // In orbit mode this MULTIPLIES into the depth alpha rather than replacing it,
    // so both signals apply: depth = near/far, burn = fresh/forgotten.
    const burn = burnInFactor(n.id);
    const burnMul = cur ? 1 : (0.35 + 0.65 * burn);
    if (state.orbit) {
      const s = 0.72 + 0.38 * (((n.depth ?? 0) + 1) / 2);
      r *= s;
      alpha = (0.45 + 0.55 * (((n.depth ?? 0) + 1) / 2)) * burnMul;
    } else if (!cur) {
      alpha = burnMul;
    }

    ctx.globalAlpha = alpha;
    if (glow > 0 && !cur) {
      ctx.globalAlpha = alpha * (0.35 + 0.65 * glow);
      ctx.shadowColor = c.glowStrong;
      ctx.shadowBlur = 10 + glow * 22;
    }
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
    if (mod && e.shiftKey && e.key.toLowerCase() === 'k') { e.preventDefault(); Constellation.open(); return; }
    if (mod && e.altKey && !e.shiftKey && e.key.toLowerCase() === 'c') { e.preventDefault(); Clock.toggleVisible(); return; }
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

  window.addEventListener('resize', handleResize);
  if (typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(() => handleResize());
    ro.observe(els.graph);
  }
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
/* ================= Blank-Sheet Recall modal ================= */
const RecallModal = {
  offer(noteId) {
    const seen = sessionStorage.getItem('rv-recall-skip-' + noteId);
    if (seen) return;
    const ov = document.createElement('div');
    ov.id = 'recall-overlay';
    ov.style.cssText = 'position:fixed;inset:0;z-index:9400;background:rgba(0,0,0,0.86);' +
      'backdrop-filter:blur(3px);display:flex;align-items:center;justify-content:center;padding:24px;';
    const panel = document.createElement('div');
    panel.style.cssText = 'width:min(640px,94vw);max-height:86vh;overflow:auto;background:var(--bg-panel);' +
      'border:1px solid var(--accent);border-radius:8px;box-shadow:0 0 50px var(--glow-strong);' +
      'padding:22px;font-family:var(--font-mono);color:var(--fg);';
    const h = document.createElement('h3');
    h.textContent = '> RECALL: ' + noteId;
    h.style.cssText = 'color:var(--accent);font-size:12px;letter-spacing:2px;margin:0 0 8px;';
    const p = document.createElement('p');
    p.textContent = 'Type everything you remember. The note is hidden until you submit.';
    p.style.cssText = 'color:var(--fg-dim);font-size:12px;margin-bottom:10px;';
    const timer = document.createElement('div');
    timer.style.cssText = 'color:var(--fg-bright);font-size:11px;margin-bottom:8px;';
    timer.textContent = '60s';
    const ta = document.createElement('textarea');
    ta.className = 'disfluent';
    ta.style.cssText = 'width:100%;height:200px;background:var(--bg);color:var(--fg);border:1px solid var(--line);' +
      'border-radius:4px;padding:10px;font-family:var(--font-mono);font-size:13px;resize:vertical;outline:none;';
    const bar = document.createElement('div');
    bar.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;margin-top:12px;';
    const skip = document.createElement('button');
    skip.textContent = '[ later ]';
    skip.style.cssText = 'background:transparent;border:1px solid var(--line);color:var(--fg-dim);padding:6px 12px;' +
      'border-radius:4px;font-family:var(--font-mono);cursor:pointer;';
    const submit = document.createElement('button');
    submit.textContent = '[ reveal & diff ]';
    submit.style.cssText = 'background:var(--accent);border:1px solid var(--accent);color:var(--bg);padding:6px 12px;' +
      'border-radius:4px;font-family:var(--font-mono);cursor:pointer;';
    bar.appendChild(skip); bar.appendChild(submit);
    panel.appendChild(h); panel.appendChild(p); panel.appendChild(timer); panel.appendChild(ta); panel.appendChild(bar);
    ov.appendChild(panel); document.body.appendChild(ov);
    ta.focus();

    let remaining = 60;
    const iv = setInterval(() => {
      remaining -= 1;
      timer.textContent = remaining + 's';
      if (remaining <= 0) { clearInterval(iv); }
    }, 1000);

    const close = () => { clearInterval(iv); ov.remove(); };
    skip.addEventListener('click', () => {
      sessionStorage.setItem('rv-recall-skip-' + noteId, '1');
      close();
    });
    submit.addEventListener('click', async () => {
      const attempt = ta.value;
      try {
        const res = await invoke('submit_recall_diff', { noteId, attempt });
        RecallModal.showDiff(ov, panel, res);
      } catch (e) { setStatus('RECALL ERR: ' + e); }
    });
  },

  showDiff(ov, panel, res) {
    panel.innerHTML = '';
    const h = document.createElement('h3');
    h.textContent = '> RECALL SCORE: ' + Math.round(res.score * 100) + '%';
    h.style.cssText = 'color:var(--accent);font-size:13px;letter-spacing:2px;margin:0 0 12px;';
    panel.appendChild(h);
    const mk = (label, items, color) => {
      const d = document.createElement('div');
      d.style.cssText = 'margin-bottom:10px;font-size:12px;line-height:1.5;';
      const t = document.createElement('div');
      t.textContent = label + ' (' + items.length + ')';
      t.style.cssText = 'color:' + color + ';letter-spacing:1px;margin-bottom:3px;';
      const b = document.createElement('div');
      b.textContent = items.slice(0, 120).join('');
      b.style.cssText = 'color:var(--fg-dim);word-break:break-word;';
      d.appendChild(t); d.appendChild(b);
      return d;
    };
    panel.appendChild(mk('REMEMBERED', res.remembered, 'var(--accent-2)'));
    panel.appendChild(mk('MISSED', res.missed, '#ff6b2c'));
    if (res.extraneous.length) panel.appendChild(mk('EXTRANEOUS', res.extraneous, 'var(--fg-dim)'));
    const close = document.createElement('button');
    close.textContent = '[ continue ]';
    close.style.cssText = 'background:var(--accent);border:1px solid var(--accent);color:var(--bg);padding:6px 14px;' +
      'border-radius:4px;font-family:var(--font-mono);cursor:pointer;margin-top:8px;';
    close.addEventListener('click', () => ov.remove());
    panel.appendChild(close);
    setStatus('RECALL ' + Math.round(res.score * 100) + '%');
  },
};

/* ================= Cognitive Engine (offline, deterministic) ================= */
const Cognitive = {
  enabled: false,
  config: null,
  activations: {},
  pins: {},
  lastDashboard: null,

  async loadConfig() {
    try {
      this.config = await invoke('get_lab_config');
      this.enabled = true;
    } catch (_) { this.enabled = false; }
  },

  async loadPins(nodes) {
    this.pins = {};
    for (const n of nodes) {
      try {
        const p = await invoke('get_pinned_position', { noteId: n.id });
        if (p) this.pins[n.id] = p;
      } catch (_) {}
    }
  },

  pinFor(id) {
    if (!this.enabled || !this.config || !this.config.loci_pinning) return null;
    return this.pins[id] || null;
  },

  async onNoteOpened(name) {
    if (!this.enabled) return;
    if (this.config.spreading_activation) {
      try {
        const res = await invoke('activate_node', { noteId: name });
        this.activations = res.activations || {};
      } catch (_) { this.activations = {}; }
    }
    if (this.config.context_anchors) {
      try {
        const anchor = await invoke('get_context_anchor', { noteId: name });
        if (anchor && anchor.palette && THEMES.includes(anchor.palette)) {
          applyTheme(anchor.palette);
          setStatus('CONTEXT RESTORED: ' + anchor.time_bucket + ' / ' + anchor.palette);
        }
        if (anchor && anchor.tone_hz) {
          beep(anchor.tone_hz, 0.18, 'sine', 0.04);
        }
      } catch (_) {}
    }
    if (this.config.blank_sheet_recall) {
      try {
        const due = await invoke('note_due_for_recall', { noteId: name });
        if (due) RecallModal.offer(name);
      } catch (_) {}
    }
  },

  glowFor(id) {
    if (!this.enabled) return 0;
    return this.activations[id] || 0;
  },

  async recordAnchorOnSave(name) {
    if (!this.enabled || !this.config.context_anchors) return;
    try { await invoke('record_context_anchor', { noteId: name, palette: state.theme, toneHz: null }); }
    catch (_) {}
  },

  async togglePinCurrent() {
    if (!state.current) return;
    const existing = this.pins[state.current];
    if (existing) {
      await invoke('toggle_pin_position', { noteId: state.current, coords: null });
      delete this.pins[state.current];
      setStatus('UNPINNED ' + state.current);
    } else {
      const node = graph.nodes.find((n) => n.id === state.current);
      const coords = node ? [node.x, node.y] : [graph.center.x, graph.center.y];
      await invoke('toggle_pin_position', { noteId: state.current, coords });
      this.pins[state.current] = coords;
      setStatus('PINNED ' + state.current);
    }
  },

  async refreshDashboard() {
    if (!this.enabled) return null;
    try {
      const d = await invoke('get_cognitive_dashboard');
      this.lastDashboard = d;
      this.renderWidget();
      return d;
    } catch (_) { return null; }
  },

  renderWidget() {
    const d = this.lastDashboard;
    if (!d) return;
    let host = document.getElementById('cognitive-widget');
    if (!host) {
      host = document.createElement('div');
      host.id = 'cognitive-widget';
      const tl = document.getElementById('tag-list');
      if (tl && tl.parentElement) tl.parentElement.insertBefore(host, tl.nextSibling);
      else document.getElementById('sidebar')?.appendChild(host);
    }
    const good = d.sigma >= 1.0;
    let html = '<h4>&gt; COGNITION</h4>';
    html += '<div class="cw-row"><span>nodes / edges</span><b>' + d.node_count + ' / ' + d.edge_count + '</b></div>';
    html += '<div class="cw-row"><span>small-world &sigma;</span><b class="cw-sigma ' + (good ? 'good' : 'bad') + '">' + d.sigma.toFixed(2) + '</b></div>';
    html += '<div class="cw-row"><span>clustering C</span><b>' + d.clustering.toFixed(2) + '</b></div>';
    if (d.structural_holes && d.structural_holes.length) {
      html += '<div class="cw-loops"><div class="cw-row"><span>bridge gaps</span><b>' + d.structural_holes.length + '</b></div>';
      for (const h of d.structural_holes.slice(0, 3)) {
        html += '<div class="cw-hole">&harr; ' + h.a + ' &middot; ' + h.b + '</div>';
      }
      html += '</div>';
    }
    if (this.config && this.config.zeigarnik) {
      html += '<div class="cw-loops"><div class="cw-row"><span>open loops</span><b>' + d.open_loop_count + '</b></div>';
      for (const l of (d.open_loops || []).slice(0, 5)) {
        html += '<div class="cw-loop" data-note="' + l.note + '">[' + l.kind + '] ' + (l.text || '').slice(0, 40) + '</div>';
      }
      html += '</div>';
    }
    host.innerHTML = html;
    host.querySelectorAll('.cw-loop[data-note]').forEach((el) => {
      el.addEventListener('click', () => { openNote(el.dataset.note); });
    });
  },

  wireUI() {
    window.addEventListener('keydown', (e) => {
      const inField = /^(INPUT|TEXTAREA)$/.test(document.activeElement.tagName);
      if (inField) return;
      if (e.key.toLowerCase() === 'p' && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        this.togglePinCurrent().catch(() => {});
      }
    });
  },
};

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
  try { if (typeof Clock !== 'undefined') Clock.init(); } catch (e) { console.error('[clock] init from init():', e); }

  await runBoot();
  showWelcome();
  await refreshNotes();
  updateStatusBar();
  setStatus('SYSTEM READY — press ? for the manual');

  refreshGitStatus();
  await Cognitive.loadConfig();
  Cognitive.wireUI();
  if (Cognitive.enabled) Cognitive.refreshDashboard();
}

window.addEventListener('DOMContentLoaded', init);

/* ============================================================
   v0.4 — retro seven-segment clock / pomodoro / stopwatch
   Modes: clock (wall time) · focus (25/5 pomodoro) · rabbit (stopwatch)
   Ctrl+Alt+C toggles visibility. Right-click or click the mode label cycles modes.
   Persists mode + visibility + segment-fill in localStorage (rv-clock-*).
   ============================================================ */

const Clock = (() => {
  const MODES = ['clock', 'focus', 'rabbit'];
  const FOCUS_WORK = 25 * 60;
  const FOCUS_BREAK = 5 * 60;

  // 3x5 pixel font — 1 = lit cell. Every digit is 15 cells, index 0..14.
  const GLYPHS = {
    '0': [1,1,1, 1,0,1, 1,0,1, 1,0,1, 1,1,1],
    '1': [0,1,0, 0,1,0, 0,1,0, 0,1,0, 0,1,0],
    '2': [1,1,1, 0,0,1, 1,1,1, 1,0,0, 1,1,1],
    '3': [1,1,1, 0,0,1, 1,1,1, 0,0,1, 1,1,1],
    '4': [1,0,1, 1,0,1, 1,1,1, 0,0,1, 0,0,1],
    '5': [1,1,1, 1,0,0, 1,1,1, 0,0,1, 1,1,1],
    '6': [1,1,1, 1,0,0, 1,1,1, 1,0,1, 1,1,1],
    '7': [1,1,1, 0,0,1, 0,1,0, 0,1,0, 0,1,0],
    '8': [1,1,1, 1,0,1, 1,1,1, 1,0,1, 1,1,1],
    '9': [1,1,1, 1,0,1, 1,1,1, 0,0,1, 1,1,1],
  };

  const st = {
    mode: 'clock',
    visible: true,
    segments: true,
    running: false,
    focusPhase: 'work',   // work | break
    focusLeft: FOCUS_WORK,
    stopMs: 0,
    stopStart: 0,
    ticker: null,
    rafId: null,
    lastPaint: 0,
  };

  let root, labelEl, digitsEl, toggleBtn;

  function load() {
    try {
      st.mode = localStorage.getItem('rv-clock-mode') || 'clock';
      st.visible = localStorage.getItem('rv-clock-visible') !== '0';
      st.segments = localStorage.getItem('rv-clock-segments') !== '0';
    } catch (_) {}
    if (!MODES.includes(st.mode)) st.mode = 'clock';
  }
  function save() {
    try {
      localStorage.setItem('rv-clock-mode', st.mode);
      localStorage.setItem('rv-clock-visible', st.visible ? '1' : '0');
      localStorage.setItem('rv-clock-segments', st.segments ? '1' : '0');
    } catch (_) {}
  }

  function pad(n) { return String(n).padStart(2, '0'); }

  // returns array of {ch} or {colon:true}
  function currentGlyphs() {
    let h, m, s;
    if (st.mode === 'clock') {
      const d = new Date();
      h = d.getHours(); m = d.getMinutes(); s = d.getSeconds();
    } else if (st.mode === 'focus') {
      const t = Math.max(0, st.focusLeft);
      h = Math.floor(t / 3600); m = Math.floor((t % 3600) / 60); s = t % 60;
    } else {
      const ms = st.stopMs + (st.running ? (performance.now() - st.stopStart) : 0);
      const t = Math.floor(ms / 1000);
      h = Math.floor(t / 3600); m = Math.floor((t % 3600) / 60); s = t % 60;
    }
    const parts = [];
    const hh = pad(h);
    parts.push(hh[0], hh[1], { colon: true });
    const mm = pad(m);
    parts.push(mm[0], mm[1], { colon: true });
    const ss = pad(s);
    parts.push(ss[0], ss[1]);
    return parts;
  }

  function buildDigit(ch) {
    const d = document.createElement('div');
    d.className = 'seg-digit';
    const g = GLYPHS[ch] || GLYPHS['0'];
    for (let i = 0; i < 15; i++) {
      const c = document.createElement('span');
      c.className = 'seg-cell' + (g[i] ? ' on' : '');
      d.appendChild(c);
    }
    return d;
  }

  function buildColon() {
    const c = document.createElement('div');
    c.className = 'seg-colon';
    c.innerHTML = '<i></i><i></i>';
    return c;
  }

  function paint() {
    if (!digitsEl) return;
    const parts = currentGlyphs();
    // Reuse nodes if the count matches (it always does: 6 digits + 2 colons)
    const want = parts.length;
    const have = digitsEl.children.length;
    if (have !== want) {
      digitsEl.innerHTML = '';
      for (const p of parts) digitsEl.appendChild(p.colon ? buildColon() : buildDigit(p));
      return;
    }
    for (let i = 0; i < want; i++) {
      const p = parts[i];
      const node = digitsEl.children[i];
      if (p.colon) continue;
      const cells = node.children;
      const g = GLYPHS[p] || GLYPHS['0'];
      for (let k = 0; k < 15; k++) {
        cells[k].classList.toggle('on', !!g[k]);
      }
    }
  }

  function loop(ts) {
    if (!st.visible) { st.rafId = null; return; }
    // throttle paint to ~4fps: a notes app doesn't need a 60Hz clock
    if (ts - st.lastPaint > 240) {
      st.lastPaint = ts;
      if (st.running && st.mode === 'focus') {
        if (st.focusLeft > 0) {
          st.focusLeft -= 1;
          if (st.focusLeft === 0) onFocusComplete();
        }
        paint();
      } else {
        paint();
      }
    }
    st.rafId = requestAnimationFrame(loop);
  }

  function ensureLoop() {
    if (!st.rafId && st.visible) {
      st.lastPaint = 0;
      st.rafId = requestAnimationFrame(loop);
    }
  }

  function onFocusComplete() {
    try { chime(); } catch (_) {}
    root.classList.add('focus-done');
    if (st.focusPhase === 'work') {
      st.focusPhase = 'break';
      st.focusLeft = FOCUS_BREAK;
      setStatus('FOCUS COMPLETE — 5 MIN BREAK');
    } else {
      st.focusPhase = 'work';
      st.focusLeft = FOCUS_WORK;
      setStatus('BREAK OVER — BACK TO WORK');
    }
    setTimeout(() => root.classList.remove('focus-done'), 2500);
  }

  function setMode(m) {
    if (!MODES.includes(m)) return;
    st.mode = m;
    st.running = false;
    st.focusPhase = 'work';
    st.focusLeft = FOCUS_WORK;
    st.stopMs = 0; st.stopStart = 0;
    root.dataset.mode = m;
    labelEl.textContent = m === 'clock' ? 'CLK' : m === 'focus' ? 'FOC' : 'RBT';
    syncRunningUI();
    paint();
    save();
    ensureLoop();
    try { blip(); } catch (_) {}
  }

  function cycleMode() {
    const i = MODES.indexOf(st.mode);
    setMode(MODES[(i + 1) % MODES.length]);
  }

  function syncRunningUI() {
    root.classList.toggle('running', st.running);
    root.classList.toggle('focus-run', st.running && st.mode === 'focus');
    toggleBtn.textContent = st.running ? '[ ‖ ]' : '[ ▸ ]';
    toggleBtn.classList.toggle('on', st.running);
  }

  function toggleRun() {
    if (st.mode === 'clock') {
      // clock has nothing to run; treat as mode cycle so the button is never dead
      cycleMode();
      return;
    }
    st.running = !st.running;
    if (st.mode === 'rabbit') {
      if (st.running) st.stopStart = performance.now();
      else st.stopMs += performance.now() - st.stopStart;
    }
    syncRunningUI();
    ensureLoop();
    try { click(); } catch (_) {}
  }

  function reset() {
    st.running = false;
    if (st.mode === 'focus') { st.focusPhase = 'work'; st.focusLeft = FOCUS_WORK; }
    else if (st.mode === 'rabbit') { st.stopMs = 0; st.stopStart = 0; }
    syncRunningUI();
    paint();
    try { blip(); } catch (_) {}
  }

  function toggleVisible(force) {
    st.visible = force !== undefined ? !!force : !st.visible;
    root.classList.toggle('hidden-clock', !st.visible);
    save();
    if (st.visible) ensureLoop();
    else if (st.rafId) { cancelAnimationFrame(st.rafId); st.rafId = null; }
    try { click(); } catch (_) {}
  }

  function toggleSegments() {
    st.segments = !st.segments;
    root.classList.toggle('no-segments', !st.segments);
    save();
    try { blip(); } catch (_) {}
  }

  let initialized = false;

  function init() {
    if (initialized) return;
    root = document.getElementById('seg-clock');
    if (!root) return;
    initialized = true;
    labelEl = document.getElementById('seg-mode-label');
    digitsEl = document.getElementById('seg-digits');
    toggleBtn = document.getElementById('seg-toggle');

    load();
    root.dataset.mode = st.mode;
    labelEl.textContent = st.mode === 'clock' ? 'CLK' : st.mode === 'focus' ? 'FOC' : 'RBT';
    root.classList.toggle('hidden-clock', !st.visible);
    root.classList.toggle('no-segments', !st.segments);
    paint();
    syncRunningUI();
    ensureLoop();

    // clicks
    labelEl.addEventListener('click', (e) => { e.stopPropagation(); cycleMode(); });
    labelEl.addEventListener('contextmenu', (e) => { e.preventDefault(); cycleMode(); });
    root.addEventListener('click', (e) => {
      if (e.target === toggleBtn || e.target === labelEl) return;
      toggleRun();
    });
    root.addEventListener('dblclick', (e) => { e.preventDefault(); reset(); });
    root.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      if (e.shiftKey) toggleSegments();
      else cycleMode();
    });
    toggleBtn.addEventListener('click', (e) => { e.stopPropagation(); toggleRun(); });
  }

  return { init, toggleVisible, cycleMode, toggleSegments, setMode, reset, _st: st };
})();

// Boot the clock deterministically: run immediately if the DOM is already parsed,
// otherwise on DOMContentLoaded. Log failures loudly instead of swallowing them.
function bootClock() {
  try {
    Clock.init();
    console.log('[clock] init ok — mode:', Clock._st.mode, 'visible:', Clock._st.visible, 'node:', !!document.getElementById('seg-clock'));
  } catch (e) {
    console.error('[clock] init FAILED:', e);
  }
}
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', bootClock);
} else {
  bootClock();
}


/* ============================================================
   v0.6 — [[wikilink]] autocomplete
   Fires when the caret sits inside an unclosed [[...]]. Filters vault note
   names by the text after [[. Enter/Tab inserts, Esc dismisses, arrows move.
   Reuses the palette's fuzzyMatch. No backend calls.
   ============================================================ */

const WikiLink = (() => {
  const st = { open: false, idx: 0, items: [], start: -1, query: '' };
  let menu;

  function esc(s) {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  /// Detect an unclosed `[[` before the caret on the current line.
  /// Returns {start, query} or null.
  function detect() {
    const val = els.editor.value;
    const caret = els.editor.selectionStart;
    if (els.editor.selectionStart !== els.editor.selectionEnd) return null;
    const lineStart = val.lastIndexOf('\n', caret - 1) + 1;
    const before = val.slice(lineStart, caret);
    const open = before.lastIndexOf('[[');
    if (open === -1) return null;
    const inner = before.slice(open + 2);
    // an already-closed link or a nested bracket means we're not in a fresh open
    if (inner.includes(']]') || inner.includes('[') || inner.includes('|')) return null;
    return { start: lineStart + open, query: inner };
  }

  function buildItems(query) {
    const q = query.trim();
    const names = state.notes.map((n) => n.name);
    let scored = [];
    for (const name of names) {
      const m = fuzzyMatch(q, name);
      if (m) scored.push({ name, score: m.score, isNew: false });
    }
    scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
    scored = scored.slice(0, 8);

    // offer to create when there's a query and no exact match
    const exact = q && names.some((n) => n.toLowerCase() === q.toLowerCase());
    if (q && !exact) scored.push({ name: q, score: -1, isNew: true });
    return scored;
  }

  function render() {
    if (!st.items.length) {
      menu.innerHTML = '<div class="wl-empty">no matches — Enter creates</div>';
      menu.classList.remove('hidden');
      position();
      return;
    }
    menu.innerHTML = st.items.map((it, i) => {
      const cls = 'wl-item' + (i === st.idx ? ' sel' : '');
      const tag = it.isNew ? '<span class="wl-new">NEW</span>' : '';
      return `<div class="${cls}" data-i="${i}"><span>${esc(it.name)}</span>${tag}</div>`;
    }).join('');
    menu.classList.remove('hidden');
    menu.querySelectorAll('.wl-item').forEach((el) => {
      el.addEventListener('mousedown', (e) => { e.preventDefault(); accept(Number(el.dataset.i)); });
    });
    position();
  }

  /// Anchor the menu near the caret using a mirror div is overkill; place it
  /// under the editor's top-left plus a rough line offset. Good enough and cheap.
  function position() {
    const val = els.editor.value;
    const caret = els.editor.selectionStart;
    const lineNo = val.slice(0, caret).split('\n').length - 1;
    const lh = parseFloat(getComputedStyle(els.editor).lineHeight) || 22;
    const rect = els.editor.getBoundingClientRect();
    const wrapRect = menu.parentElement.getBoundingClientRect();
    const y = (rect.top - wrapRect.top) + (lineNo * lh) - els.editor.scrollTop + lh + 4;
    const x = Math.min(24, Math.max(0, rect.left - wrapRect.left + 24));
    menu.style.top = Math.max(0, y) + 'px';
    menu.style.left = x + 'px';
  }

  function refresh() {
    const d = detect();
    if (!d) { close(); return; }
    st.open = true;
    st.start = d.start;
    st.query = d.query;
    st.items = buildItems(d.query);
    st.idx = 0;
    render();
  }

  function close() {
    if (!st.open) return;
    st.open = false;
    st.items = [];
    st.start = -1;
    menu.classList.add('hidden');
  }

  function accept(i) {
    if (i === undefined) i = st.idx;
    const it = st.items[i];
    if (!it) return;
    const val = els.editor.value;
    const caret = els.editor.selectionStart;
    const insert = `[[${it.name}]]`;
    els.editor.value = val.slice(0, st.start) + insert + val.slice(caret);
    const pos = st.start + insert.length;
    els.editor.selectionStart = els.editor.selectionEnd = pos;
    close();
    state.dirty = true;
    renderPreview();
    updateStatusBar();
    try { blip(); } catch (_) {}
    els.editor.focus();
  }

  function move(delta) {
    if (!st.items.length) return;
    st.idx = (st.idx + delta + st.items.length) % st.items.length;
    menu.querySelectorAll('.wl-item').forEach((el, i) => el.classList.toggle('sel', i === st.idx));
  }

  function init() {
    menu = document.getElementById('wikilink-menu');
    if (!menu || menu.dataset.wired) return;
    menu.dataset.wired = '1';

    els.editor.addEventListener('input', refresh);
    els.editor.addEventListener('click', () => { if (st.open) refresh(); else close(); });
    els.editor.addEventListener('blur', () => setTimeout(close, 120));
    els.editor.addEventListener('scroll', () => { if (st.open) position(); });

    els.editor.addEventListener('keydown', (e) => {
      if (!st.open) return;
      if (e.key === 'Escape') { e.preventDefault(); close(); return; }
      if (e.key === 'ArrowDown') { e.preventDefault(); move(1); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); move(-1); return; }
      if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); accept(); return; }
    }, true); // capture, so we beat the editor's own slash/Tab handlers
  }

  return { init, close, refresh, _st: st };
})();

(function bootWikiLink() {
  const go = () => { try { WikiLink.init(); } catch (e) { console.error('[wikilink] init:', e); } };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', go);
  else go();
})();


/* ============================================================
   v0.8 — 3D constellation view
   Notes as a rotating point cloud; links as faint lines. Self-contained
   overlay (no HTML/CSS changes). Positions are deterministic per note
   (FNV-1a hash -> unit sphere) so the shape is stable across opens.
   Data source: get_graph_data (nodes + edges). Controls: drag spin,
   wheel zoom, Esc / backdrop close. Ctrl+Shift+K or palette.
   ============================================================ */

const Constellation = (() => {
  let overlay = null, canvas = null, ctx = null;
  let raf = null, running = false, lastTs = 0;
  let pts = [], links = [], screen = new Map();
  let rotY = 0, rotX = -0.22;
  const VEL_Y = 0.14;
  let zoom = 1, hover = null, drag = null;
  let onKey = null, onMove = null, onUp = null, onResize = null;

  const FOCAL = 3.2;

  function hash01(s) {
    let h = 2166136261 >>> 0;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    return (h >>> 0) / 4294967296;
  }

  function unitSphere(seed) {
    const u = hash01(seed + '#u');
    const v = hash01(seed + '#v');
    const theta = u * Math.PI * 2;
    const phi = Math.acos(2 * v - 1);
    const sp = Math.sin(phi);
    return { x: sp * Math.cos(theta), y: Math.cos(phi), z: sp * Math.sin(theta) };
  }

  function spin(p) {
    const cy = Math.cos(rotY), sy = Math.sin(rotY);
    const x1 = p.x * cy - p.z * sy;
    const z1 = p.x * sy + p.z * cy;
    const cx = Math.cos(rotX), sx = Math.sin(rotX);
    const y2 = p.y * cx - z1 * sx;
    const z2 = p.y * sx + z1 * cx;
    return { x: x1, y: y2, z: z2 };
  }

  function project(p, w, h) {
    const R = Math.min(w, h) * 0.33 * zoom;
    const k = FOCAL / Math.max(0.4, p.z + FOCAL);
    return { x: w / 2 + p.x * R * k, y: h / 2 + p.y * R * k, k: k, z: p.z };
  }

  function fit() {
    const dpr = window.devicePixelRatio || 1;
    const r = canvas.getBoundingClientRect();
    canvas.width = Math.max(1, Math.round(r.width * dpr));
    canvas.height = Math.max(1, Math.round(r.height * dpr));
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { w: r.width, h: r.height };
  }

  function draw(ts) {
    if (!running) return;
    const dt = lastTs ? Math.min(0.05, (ts - lastTs) / 1000) : 0;
    lastTs = ts;
    if (!drag) rotY += VEL_Y * dt;

    const dim = fit();
    const w = dim.w, h = dim.h;
    const c = themeColors();

    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = 'rgba(0,0,0,0.40)';
    ctx.fillRect(0, 0, w, h);

    const halo = ctx.createRadialGradient(w / 2, h / 2, 2, w / 2, h / 2, Math.min(w, h) * 0.55);
    halo.addColorStop(0, 'rgba(255,140,20,0.10)');
    halo.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = halo;
    ctx.fillRect(0, 0, w, h);

    screen = new Map();
    for (const p of pts) screen.set(p.id, project(spin(p.pos), w, h));

    ctx.lineWidth = 1;
    ctx.strokeStyle = c.accent2;
    for (const l of links) {
      const a = screen.get(l.a), b = screen.get(l.b);
      if (!a || !b) continue;
      const near = 1 - (((a.z + b.z) / 2) + 1) / 2;
      ctx.globalAlpha = 0.03 + 0.20 * near;
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;

    const order = pts.slice().sort((p, q) => screen.get(p.id).z - screen.get(q.id).z);
    ctx.textAlign = 'center';
    for (const p of order) {
      const s = screen.get(p.id);
      const near = 1 - (s.z + 1) / 2;
      const base = 1.6 + Math.min(6, p.links * 1.2);
      const r = (hover === p.id ? base * 1.5 : base) * s.k;

      ctx.globalAlpha = 0.30 + 0.70 * near;
      ctx.fillStyle = hover === p.id ? c.accent : (p.links > 2 ? c.fg : c.fgDim);
      ctx.shadowColor = c.glowStrong;
      ctx.shadowBlur = (hover === p.id ? 18 : 10) * s.k;
      ctx.beginPath();
      ctx.arc(s.x, s.y, Math.max(1, r), 0, Math.PI * 2);
      ctx.fill();
      ctx.shadowBlur = 0;

      if (hover === p.id || (near > 0.84 && p.links > 3)) {
        ctx.globalAlpha = 0.88;
        ctx.fillStyle = hover === p.id ? c.fg : c.fgDim;
        ctx.font = '11px monospace';
        ctx.fillText(p.label, s.x, s.y - Math.max(1, r) - 6);
      }
    }
    ctx.globalAlpha = 1;

    raf = requestAnimationFrame(draw);
  }

  function hitTest(x, y) {
    let best = null, bestD = 18;
    for (const p of pts) {
      const s = screen.get(p.id);
      if (!s) continue;
      const d = Math.hypot(s.x - x, s.y - y);
      if (d < bestD) { bestD = d; best = p.id; }
    }
    return best;
  }

  function buildOverlay() {
    overlay = document.createElement('div');
    overlay.id = 'constellation-overlay';
    overlay.style.cssText = 'position:fixed;inset:0;z-index:9450;background:rgba(0,0,0,0.86);' +
      'backdrop-filter:blur(3px);display:flex;align-items:center;justify-content:center;flex-direction:column;padding:24px;';

    canvas = document.createElement('canvas');
    canvas.style.cssText = 'width:min(1100px,92vw);height:min(720px,84vh);border:1px solid var(--accent);' +
      'border-radius:8px;box-shadow:0 0 44px var(--glow-strong);cursor:grab;touch-action:none;';

    const hint = document.createElement('div');
    hint.textContent = '[ drag to spin · wheel to zoom · esc or click outside to close ]';
    hint.style.cssText = 'margin-top:12px;font-family:var(--font-mono);font-size:11px;' +
      'letter-spacing:1px;color:var(--fg-dim);opacity:.7;';

    overlay.appendChild(canvas);
    overlay.appendChild(hint);
    document.body.appendChild(overlay);
    ctx = canvas.getContext('2d');

    canvas.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      drag = { x: e.clientX, y: e.clientY };
      canvas.style.cursor = 'grabbing';
    });
    canvas.addEventListener('mousemove', (e) => {
      if (drag) return;
      const r = canvas.getBoundingClientRect();
      hover = hitTest(e.clientX - r.left, e.clientY - r.top);
      canvas.style.cursor = hover ? 'pointer' : 'grab';
    });
    canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      zoom = Math.max(0.55, Math.min(2.4, zoom * (e.deltaY < 0 ? 1.08 : 1 / 1.08)));
    }, { passive: false });
    overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close(); });

    onMove = (e) => {
      if (!drag) return;
      rotY += (e.clientX - drag.x) * 0.006;
      rotX = Math.max(-1.45, Math.min(1.45, rotX + (e.clientY - drag.y) * 0.006));
      drag = { x: e.clientX, y: e.clientY };
    };
    onUp = () => { drag = null; if (canvas) canvas.style.cursor = 'grab'; };
    onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); close(); } };
    onResize = () => { if (canvas) fit(); };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    window.addEventListener('keydown', onKey);
    window.addEventListener('resize', onResize);
  }

  async function open() {
    if (running) return;
    let data;
    try { data = await invoke('get_graph_data'); }
    catch (e) { setStatus('CONSTELLATION ERR: ' + e); return; }

    const ns = (data && data.nodes) || [];
    if (!ns.length) { setStatus('CONSTELLATION: vault empty'); return; }

    pts = ns.map((n) => ({
      id: n.id,
      label: n.label || n.id,
      links: n.link_count || 0,
      pos: unitSphere(n.id),
    }));
    const ids = new Set(pts.map((p) => p.id));
    links = ((data && data.edges) || [])
      .filter((e) => ids.has(e.source) && ids.has(e.target))
      .map((e) => ({ a: e.source, b: e.target }));

    buildOverlay();
    running = true;
    rotY = 0; rotX = -0.22; zoom = 1; hover = null; drag = null; lastTs = 0;
    fit();
    raf = requestAnimationFrame(draw);
    try { blip(); } catch (_) {}
    setStatus('CONSTELLATION — ' + pts.length + ' notes / ' + links.length + ' links');
  }

  function close() {
    if (!running) return;
    running = false;
    if (raf) { cancelAnimationFrame(raf); raf = null; }
    window.removeEventListener('mousemove', onMove);
    window.removeEventListener('mouseup', onUp);
    window.removeEventListener('keydown', onKey);
    window.removeEventListener('resize', onResize);
    if (overlay && overlay.parentNode) overlay.parentNode.removeChild(overlay);
    overlay = null; canvas = null; ctx = null;
    pts = []; links = []; screen = new Map(); hover = null; drag = null;
    try { click(); } catch (_) {}
    setStatus('SYSTEM READY');
  }

  return { open, close, isOpen: () => running };
})();
