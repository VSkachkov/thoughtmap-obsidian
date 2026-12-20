'use strict';
/* Thoughtmap for Obsidian.
   Storage: <root>/<Layer>/<Thought>.md, one note per thought. A folder inside a layer folder is a
   sublayer, drawn as a frame inside its parent layer.
   Layer settings: <layer folder>/_layer.md with tm-order, tm-color, tm-frame ("x, y, scale" of the
   frame in the parent layer) and tm-also-in (extra frames: "Other/Layer :: x, y, scale").
   tm-titles, tm-closed, tm-hide, tm-hide-cards: true (how the layer is drawn, see "frame geometry").
   A tm-also-in on a folder outside the open maps makes it a virtual sublayer there.
   Session notes: <root>/_sessions.md.
   Thought properties: tm-status, tm-reason, tm-parent, tm-x, tm-y, tm-created, tm-touched,
   tm-tangent, tm-strong, tm-loose, tm-wormhole (lists of wikilinks), tm-why ("Target :: reason"). */
const {
  Plugin, ItemView, Modal, SuggestModal, Notice, PluginSettingTab, Setting,
  TFile, TFolder, MarkdownRenderer, Component, normalizePath, debounce, Menu, Scope,
  setIcon,
} = require('obsidian');

const VIEW_TYPE = 'thoughtmap';
// open: folders shown as map tabs (null until first run). last: the layer you were on inside each map.
// recent: maps closed lately, offered first when opening a folder.
const DEFAULTS = { root: 'Thoughtmap', layer: null, cams: {}, open: null, last: {}, recent: [], sideHidden: false, favorites: [], tool: 'favorites', autoAlign: true,
  actions: { deep: true, boxes: true, todo: true, skipDone: true, highlight: true, prios: ['high', 'medium', 'low', 'none'] } };
// Priority of a note: tm-priority high, medium or low; no property = undefined.
const PRIOS = [{ key: 'high', label: 'High' }, { key: 'medium', label: 'Medium' }, { key: 'low', label: 'Low' }];
const prioOf = (v) => { const k = String(v == null ? '' : v).trim().toLowerCase(); return PRIOS.some((p) => p.key === k) ? k : null; };
const prioLabel = (k) => (PRIOS.find((p) => p.key === k) || { label: 'No priority' }).label;
const DAY = 864e5;
const STATUSES = [
  { key: 'active', label: 'Active' },
  { key: 'parked', label: 'Parked' },
  { key: 'todo', label: 'Return to' },
  { key: 'dead', label: 'Dead end' },
  { key: 'resolved', label: 'Resolved' },
];
const KINDS = ['strong', 'loose', 'wormhole'];
const KIND_NAMES = { strong: 'Strong', loose: 'Loose', wormhole: 'Wormhole' };
const FRAME_K = 0.35;          // default scale of a sublayer frame
const FRAME_PAD = 18, FRAME_HEAD = 26, FRAME_MIN_W = 220, FRAME_MIN_H = 110, FRAME_CLOSED_H = 32;
const MAX_FRAME_DEPTH = 3;      // how many levels of frames are drawn inside each other
const ZMIN = 0.15, ZMAX = 2.5;
// Zooming in: a frame that covers the screen (ENTER_COVER) becomes the layer you are on;
// so does a frame whose cards reach full size under the pointer (ENTER_K), for small frames.
// Zooming out: you return to the parent once the frame covers less than EXIT_COVER of the screen
// and cards are below EXIT_K. The gap between the two keeps it from flipping back and forth.
const ENTER_COVER = 0.98, EXIT_COVER = 0.6;
const ENTER_K = 1, EXIT_K = 0.85;
const IDM = { fx: 0, fy: 0, k: 1 };
const LAYER_COLORS = ['#c8553d', '#3a63d8', '#2f9466', '#c28a12', '#7a4fd4', '#1f8a9a', '#b8487c', '#6b7a2e'];

/* ---------- pure helpers ---------- */
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function ago(t) {
  const m = (Date.now() - t) / 6e4;
  if (m < 1) return 'now';
  if (m < 60) return Math.floor(m) + 'm';
  const h = m / 60;
  if (h < 24) return Math.floor(h) + 'h';
  const d = h / 24;
  if (d < 60) return Math.floor(d) + 'd';
  return Math.floor(d / 30) + 'mo';
}
const fmt = (t) => new Date(t).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
function snip(text, n = 60) {
  const t = (text || '').replace(/\s+/g, ' ').trim();
  if (!t) return '(empty)';
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
}
function isoLocal(t) {
  const d = new Date(t);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}
function toTime(v, fallback) {
  if (v instanceof Date) return v.getTime();
  const t = typeof v === 'string' ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? t : fallback;
}
const fmList = (v) => (Array.isArray(v) ? v.filter((x) => x != null) : v ? [v] : []);
function linkTargets(v) {
  const out = [];
  for (const s of fmList(v)) {
    if (typeof s !== 'string') continue;
    for (const m of s.matchAll(/\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g)) out.push(m[1].trim());
  }
  return out;
}
function splitBody(data) {
  const m = data.match(/^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/);
  return m ? { head: m[0], body: data.slice(m[0].length) } : { head: '', body: data };
}
function parseFrame(v) {
  const a = String(v ?? '').split(',').map((x) => Number(x.trim()));
  if (a.length < 2 || !Number.isFinite(a[0]) || !Number.isFinite(a[1])) return null;
  const k = Number.isFinite(a[2]) && a[2] > 0.02 ? a[2] : FRAME_K;
  return { x: a[0], y: a[1], k };
}
const frameStr = (fr) => `${Math.round(fr.x)}, ${Math.round(fr.y)}, ${+fr.k.toFixed(3)}`;
function safeName(text) {
  let t = (text || '').split('\n').find((l) => l.trim()) || 'Thought';
  t = t.replace(/[*"\\/<>:|?#^[\]]/g, ' ').replace(/^[\s>-]+/, '').replace(/\s+/g, ' ').trim();
  if (t.length > 60) {
    t = t.slice(0, 60);
    const i = t.lastIndexOf(' ');
    if (i > 30) t = t.slice(0, i);
  }
  t = t.replace(/^\.+/, '').trim();
  return t || 'Thought';
}

/* ---------- small modals ---------- */
class AskModal extends Modal {
  constructor(app, label, value, placeholder, resolve) {
    super(app);
    Object.assign(this, { label, value, placeholder, resolve, result: null });
  }
  onOpen() {
    this.contentEl.addClass('tm-modal');
    this.contentEl.createDiv({ cls: 'tm-ask-label', text: this.label });
    const inp = this.contentEl.createEl('input', { type: 'text', cls: 'tm-ask-input' });
    inp.value = this.value;
    inp.placeholder = this.placeholder;
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); this.result = inp.value; this.close(); }
    });
    this.contentEl.createDiv({ cls: 'tm-ask-hint', text: 'Enter to save · Esc to cancel' });
    setTimeout(() => { inp.focus(); inp.select(); }, 0);
  }
  onClose() { this.contentEl.empty(); const r = this.result; setTimeout(() => this.resolve(r), 60); }
}
class ConfirmModal extends Modal {
  constructor(app, text, okText, resolve) {
    super(app);
    Object.assign(this, { text, okText, resolve, ok: false });
  }
  onOpen() {
    this.contentEl.createEl('p', { text: this.text });
    const row = this.contentEl.createDiv({ cls: 'modal-button-container' });
    const ok = row.createEl('button', { text: this.okText, cls: 'mod-warning' });
    ok.onclick = () => { this.ok = true; this.close(); };
    row.createEl('button', { text: 'Cancel' }).onclick = () => this.close();
  }
  onClose() { this.contentEl.empty(); this.resolve(this.ok); }
}
class PickModal extends SuggestModal {
  constructor(app, title, placeholder, getItems) {
    super(app);
    this.getItems = getItems;
    this.setPlaceholder(placeholder);
    this.modalEl.addClass('tm-pick');
    this.modalEl.prepend(createDiv({ cls: 'tm-pick-title', text: title }));
  }
  getSuggestions(q) { return this.getItems(q); }
  renderSuggestion(item, el) { el.addClass('tm-suggest'); el.innerHTML = item.html; }
  // Run after the modal has handed focus back, so an editor opened by run() keeps it.
  onChooseSuggestion(item) { setTimeout(() => item.run(), 60); }
}
class HelpModal extends Modal {
  onOpen() {
    this.titleEl.setText('Thoughtmap keys');
    const rows = [
      ['Tab', 'New child branch'], ['Enter', 'New sibling'], ['Space / F2 / double-click', 'Edit the note on its card'], ['P', 'Place a virtual note on this layer (its file is not moved; right-click the canvas to move one)'],
      ['Shift+Enter', 'New line in a new thought'], ['Esc / Ctrl+Enter', 'Stop editing'],
      ['Arrows', '← parent, → child, ↑↓ siblings'], ['O', 'Open the note in Obsidian'],
      ['G', 'Open the web link of the note in the browser'], ['Ctrl+C', 'Copy the text of the selected note(s)'], ['Click a web link on a card', 'Opens in the browser; right-click it to copy the address'],
      ['T / Alt+T', 'Capture a tangent (saved as “return to”)'],
      ['1 2 3 4 5', 'Active · parked · return to · dead end · resolved'],
      ['S / L', 'Strong / loose link, then click a target'],
      ['W', 'Wormhole to any thought (another layer = via)'],
      ['V', 'Drill a via: continue this thought on another layer'],
      ['[ ]', 'Previous / next open map'], ['U', 'Up to the layer that contains this one'],
      ['Ctrl+O', 'Open a folder as a map (any folder in the vault)'], ['Ctrl+W / middle-click a tab', 'Close a map (nothing is deleted)'],
      ['Ctrl+wheel / + −', 'Zoom; zoom into a frame to enter its sublayer, zoom far out to go up'],
      ['Drag a card', 'Into or out of a frame (or onto a layer tab) to move the note there'],
      ['Drag a frame', 'By its header, onto another frame: the folder moves in there. Drag it out to move it back up'],
      ['+ Virtual', 'Show a folder from elsewhere as a frame here (dotted); its notes stay in that folder'],
      ['☆ at the left edge', 'Favorites: notes and layers you come back to. Right-click a note or frame to add it'],
      ['☑ at the left edge', 'Action items: unchecked checkboxes and “Return to” notes, by priority, on this layer or with its sublayers; highlighted on the map'],
      ['Right-click → Priority', 'High, medium, low or none (the tm-priority property); also in the side panel'],
      ['Ctrl+K or /', 'Search all layers'],
      ['F', 'Focus mode'], ['B', 'Show or hide the side panel'], ['Home', 'Fit everything'], ['+ / −, Ctrl+Wheel', 'Zoom'],
      ['Wheel / Shift+wheel', 'Move up and down / left and right'], ['Shift+drag', 'Move a whole branch'], ['Del', 'Move the note(s) to trash (children move up)'],
      ['Ctrl+click', 'Add a thought to the selection, or remove it'], ['Ctrl+drag or M', 'Selection box (M toggles the Select tool)'],
      ['Ctrl+A', 'Select every thought on this layer'], ['Right-click', 'Move the selection to a sublayer, or convert it to virtual notes'],
      ['Alt+click', 'Open the note in Obsidian'],
      ['Right-click → Align', 'Put cards on a grid, none on top of another, close to where they were (Undo for 10 s). New cards are aligned automatically'],
    ];
    const dl = this.contentEl.createEl('dl', { cls: 'tm-help' });
    for (const [k, v] of rows) { dl.createEl('dt', { text: k }); dl.createEl('dd', { text: v }); }
    this.contentEl.createEl('p', { cls: 'tm-help-foot', text: 'Double-click empty canvas for a new root thought. Double-click a link line to say why it exists. Click a via tag to travel to its layer.' });
  }
  onClose() { this.contentEl.empty(); }
}

/* ---------- the canvas, mounted inside an Obsidian view ---------- */
function mountThoughtmap(view) {
  const app = view.app;
  const plugin = view.plugin;
  const S = plugin.settings;
  const root = view.contentEl;
  root.empty();
  root.addClass('tm-root');
  root.innerHTML = `
  <div class="tm-app">
    <div class="tm-top">
      <nav class="tm-crumbs"></nav>
      <div class="tm-actions">
        <button data-act="search" title="Search all layers (Ctrl+K or /)">Search</button>
        <button data-act="tool" class="tm-btn-tool" title="Selection box: drag on empty canvas to select several thoughts (M). Ctrl+drag always draws a box.">Select</button>
        <button data-act="focus" class="tm-btn-focus" title="Focus on the current path (F)">Focus</button>
        <button data-act="fit" title="Fit everything (Home)">Fit</button>
        <button data-act="open" title="Open the selected note (O)">Open note</button>
        <button data-act="session" title="End the session with a next-step note">End session</button>
        <button data-act="help" title="Keys">?</button>
        <button data-act="side" class="tm-btn-side" title="Show or hide the side panel (B)">Panel</button>
      </div>
    </div>
    <div class="tm-main">
      <nav class="tm-rail" aria-label="Tools"></nav>
      <aside class="tm-tool" hidden></aside>
      <div class="tm-viewport" tabindex="0">
        <div class="tm-world">
          <div class="tm-outer" hidden></div>
          <div class="tm-frames"></div>
          <svg class="tm-edges" width="1" height="1">
            <defs><marker id="tm-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" class="tm-arrowhead"/></marker></defs>
            <g class="tm-edge-layer"></g>
          </svg>
          <div class="tm-nodes"></div>
        </div>
        <div class="tm-empty" hidden>
          <p><strong>Double-click anywhere</strong> or press <kbd>Tab</kbd> to start a thought.</p>
          <p class="tm-empty-sub">Each thought becomes a note in this layer's folder.</p>
          <p><button data-act="example">Create example layers</button></p>
        </div>
        <div class="tm-banner" hidden></div>
        <div class="tm-layer-label"></div>
      </div>
      <aside class="tm-side">
        <section class="tm-inspector"></section>
        <div class="tm-tabs">
          <button data-tab="view">In view</button>
          <button data-tab="loops">Open loops</button>
          <button data-tab="tree">Tree</button>
        </div>
        <section class="tm-panel"></section>
      </aside>
    </div>
    <div class="tm-layerbar">
      <div class="tm-layers"></div>
      <button data-act="open-folder" title="Open any folder in the vault as a map (Ctrl+O)">Open folder…</button>
      <button data-act="add-layer" title="New map: a new folder inside the Thoughtmap folder">+ Map</button>
      <button data-act="add-sublayer" title="New sublayer inside this layer (a subfolder, shown as a frame)">+ Sublayer</button>
      <button data-act="add-virtual" title="Show a folder from elsewhere in the vault as a frame on this layer. Its notes stay in that folder.">+ Virtual</button>
      <span class="tm-hint"><kbd>[</kbd> <kbd>]</kbd> switch · <kbd>U</kbd> up a level · zoom into a frame to enter it · × closes a map, nothing is deleted</span>
    </div>
  </div>`;
  const $ = (s) => root.querySelector(s);
  const viewport = $('.tm-viewport');
  const world = $('.tm-world');
  const nodesEl = $('.tm-nodes');
  const edgeLayer = $('.tm-edge-layer');
  const framesEl = $('.tm-frames');
  const outerEl = $('.tm-outer');
  const panel = $('.tm-panel');

  const ui = {
    sel: null, selLink: null, editing: null, editingIsNew: false,
    layer: S.layer, cam: null, focus: false, linkMode: null,
    tab: 'view', dragPos: null,
    trail: [], // layers we zoomed out of or into, so zooming out returns the way we came
    multi: new Set(), // several selected thoughts (Ctrl+click or the selection box)
    tool: 'pan',      // 'select': dragging empty canvas draws a selection box instead of panning
  };
  let frameEntries = [];
  // Inside a sublayer, the layer around it is drawn faintly so zooming out never jumps.
  let outer = null; // { layer, M (parent→world), rect (this sublayer's frame, world) } // frames drawn right now: { layer, parent, depth, el, M (child→world), rect (world) }
  let model = { layers: {}, nodes: {}, links: {}, sessions: [] };
  const drafts = new Map();
  const sizes = {};
  // Positions just saved, by card id: used until Obsidian has read the new values back,
  // so a rebuild in between never shows a card at its old place.
  const pendingPos = new Map();
  function pendingFor(id, x, y, placed) {
    const pp = pendingPos.get(id);
    if (!pp) return null;
    if (Date.now() > pp.until || (pp.unset ? !placed : placed && x === pp.x && y === pp.y)) { pendingPos.delete(id); return null; }
    return pp;
  }
  const bodyCache = new Map();
  const mdCache = new Map();
  const mdPending = new Set();
  const mdComp = new Component();
  mdComp.load();

  /* ---------- vault helpers ---------- */
  const rootPath = () => normalizePath(S.root);
  const inRoot = (p) => p === rootPath() || p.startsWith(rootPath() + '/');
  // Open maps: folders shown as tabs. Each one and its subfolders are layers; nothing else is read.
  function openRoots() {
    const ok = [...new Set((S.open || []).map((p) => normalizePath(p)))]
      .filter((p) => p !== '/' && fileOf(p) instanceof TFolder);
    return ok.filter((p) => !ok.some((q) => q !== p && p.startsWith(q + '/')));
  }
  // Open maps plus the folders shown in them as virtual sublayers.
  const inMaps = (p) => [...openRoots(), ...((model && model.guests) || [])].some((r) => p === r || p.startsWith(r + '/'));
  const mapRootOf = (id) => openRoots().find((r) => id === r || (id || '').startsWith(r + '/')) || null;
  // The open map a layer belongs to; for a virtual sublayer, the map of the layer it is shown in.
  const mapFor = (id) => { const c = layerChain(id); return mapRootOf(c.length ? c[0].id : id); };
  const fileOf = (id) => app.vault.getAbstractFileByPath(realOf(id));
  const now = () => isoLocal(Date.now());
  function dest(linkpath, from) {
    const f = app.metadataCache.getFirstLinkpathDest(linkpath, from);
    const live = (x) => {
      for (let c = x; c.parent; c = c.parent) if (!c.parent.children.includes(c)) return false;
      return true;
    };
    if (f && live(f) && f.path.split('/')[0] !== '' && app.vault.getMarkdownFiles().includes(f)) return f;
    // The link cache can hold a stale entry (seen with Windows short paths); fall back to a name lookup.
    const want = linkpath.replace(/\.md$/, '');
    return app.vault.getMarkdownFiles().find((x) => x.path.replace(/\.md$/, '') === want || x.basename === want) || null;
  }
  function linkTo(targetId, fromPath) {
    const f = fileOf(targetId);
    if (!(f instanceof TFile)) return null;
    // Shortest form: the bare note name when it is unique in the vault, otherwise the full path.
    const unique = app.vault.getMarkdownFiles().filter((x) => x.basename === f.basename).length === 1;
    return `[[${unique ? f.basename : f.path.replace(/\.md$/, '')}]]`;
  }
  const pointsTo = (s, from, target) => linkTargets(s).some((t) => { const f = dest(t, from); return f && f.path === target; });
  const posNum = (v) => { const x = Number(v); return Number.isFinite(x) && x > 0 ? Math.round(x) : null; };
  function cleanEmpty(x) { for (const k of Object.keys(x)) if (Array.isArray(x[k]) && !x[k].length) delete x[k]; }
  async function bodyOf(f) {
    const c = bodyCache.get(f.path);
    if (c && c.mtime === f.stat.mtime) return c.body;
    const body = splitBody(await app.vault.cachedRead(f)).body.trim();
    bodyCache.set(f.path, { mtime: f.stat.mtime, body });
    return body;
  }
  async function trash(f) {
    if (app.fileManager.trashFile) await app.fileManager.trashFile(f);
    else await app.vault.trash(f, true);
  }

  /* ---------- reading the vault into a model ---------- */
  async function rebuild() {
    const m = { layers: {}, nodes: {}, links: {}, sessions: [] };
    const roots = openRoots();
    if (roots.length) {
      // Each open map is a layer; every folder inside a layer is its sublayer.
      const addL = (folder, parent, depth, guest = false) => {
        const lf = fileOf(folder.path + '/_layer.md');
        const fm = (lf instanceof TFile && app.metadataCache.getFileCache(lf)?.frontmatter) || {};
        const order = Number(fm['tm-order']);
        m.layers[folder.path] = {
          id: folder.path, name: folder.name, parent, depth, fm, frames: {}, guest,
          order: parent || guest ? (Number.isFinite(order) ? order : 999) : roots.indexOf(folder.path), color: fm['tm-color'] || null,
        };
        for (const ch of folder.children) {
          if (!(ch instanceof TFolder) || ch.name.startsWith('.') || ch.name.startsWith('_')) continue;
          addL(ch, folder.path, depth + 1, guest);
        }
      };
      for (const r of roots) addL(fileOf(r), null, 0);
      // Virtual sublayers: folders outside the open maps whose _layer.md has tm-also-in pointing at a layer here.
      // They load with their subfolders and notes, like any sublayer; the files stay where they are.
      m.guests = [];
      const outside = app.vault.getMarkdownFiles().filter((f) => f.name === '_layer.md' && f.parent && f.parent.path !== '/' && !m.layers[f.parent.path]);
      for (let grew = true; grew;) {
        grew = false;
        for (const lf of outside) {
          const p = lf.parent.path;
          if (m.layers[p] || Object.keys(m.layers).some((id) => isInside(id, p))) continue;
          const fm = app.metadataCache.getFileCache(lf)?.frontmatter || {};
          if (!fmList(fm['tm-also-in']).some((s) => m.layers[absPath(relOf(s))])) continue;
          addL(lf.parent, null, 1, true);
          m.guests.push(p);
          grew = true;
        }
      }
      const layerIds = Object.keys(m.layers);
      // One card's data from its note (layer null: a note outside the Thoughtmap folder).
      const mkNode = async (f, layer) => {
          const fm = app.metadataCache.getFileCache(f)?.frontmatter || {};
          const body = await bodyOf(f);
          let x = Number(fm['tm-x']), y = Number(fm['tm-y']);
          const pp = pendingFor(f.path, x, y, Number.isFinite(x) && Number.isFinite(y));
          if (pp) { x = pp.unset ? NaN : pp.x; y = pp.unset ? NaN : pp.y; }
          return {
            id: f.path, layer, fm, parent: null,
            x: Number.isFinite(x) ? x : 0, y: Number.isFinite(y) ? y : 0,
            placed: Number.isFinite(x) && Number.isFinite(y),
            text: body || f.basename, name: f.basename,
            status: STATUSES.some((s) => s.key === fm['tm-status']) ? fm['tm-status'] : 'active',
            reason: fm['tm-reason'] || '',
            priority: prioOf(fm['tm-priority']),
            created: toTime(fm['tm-created'], f.stat.ctime),
            touched: toTime(fm['tm-touched'], f.stat.mtime),
            tangent: fm['tm-tangent'] === true,
            w: posNum(fm['tm-w']), h: posNum(fm['tm-h']),
          };
      };
      for (const f of app.vault.getMarkdownFiles()) {
        if (f.name === '_layer.md' || f.name === '_sessions.md') continue;
        const layer = f.parent && m.layers[f.parent.path] ? f.parent.path : null;
        if (!layer) continue;
        m.nodes[f.path] = await mkNode(f, layer);
      }
      // Placed notes: a layer's _layer.md can show notes that live elsewhere,
      // tm-notes: ["[[Note]] :: x, y"]. The note itself is not moved.
      const refs = [], bases = {};
      for (const L of Object.values(m.layers)) {
        for (const s of fmList(L.fm['tm-notes'])) {
          const t = linkTargets(s)[0];
          const f = t && dest(t, L.id + '/_layer.md');
          if (!f || f.name === '_layer.md' || f.name === '_sessions.md') continue;
          if (m.nodes[f.path] && m.nodes[f.path].layer === L.id) continue; // already a thought here
          if (refs.some((r) => r.layer === L.id && r.path === f.path)) continue;
          const str = String(s), i = str.indexOf('::');
          refs.push({ layer: L.id, path: f.path, p: i >= 0 ? parseFrame(str.slice(i + 2)) : null });
          if (!m.nodes[f.path] && !bases[f.path]) bases[f.path] = await mkNode(f, null);
        }
      }
      const all = { ...m.nodes, ...bases };
      for (const n of Object.values(all)) {
        const pt = linkTargets(n.fm['tm-parent'])[0];
        const pf = pt && dest(pt, n.id);
        n.parent = pf && all[pf.path] && pf.path !== n.id ? pf.path : null;
        const why = {};
        for (const s of fmList(n.fm['tm-why'])) {
          const i = String(s).indexOf(' :: ');
          if (i > 0) why[String(s).slice(0, i).trim()] = String(s).slice(i + 4).trim();
        }
        for (const kind of KINDS) {
          for (const t of linkTargets(n.fm['tm-' + kind])) {
            const tf = dest(t, n.id);
            if (!tf || !all[tf.path] || tf.path === n.id) continue;
            if (m.links[n.id + '|' + tf.path] || m.links[tf.path + '|' + n.id]) continue;
            m.links[n.id + '|' + tf.path] = { id: n.id + '|' + tf.path, from: n.id, to: tf.path, kind, label: why[tf.basename] || '' };
          }
        }
      }
      placeNotes(m, all, refs);
      // Notes made in Obsidian without a position get a column at the left of their layer.
      for (const lid of layerIds) {
        const ns = Object.values(m.nodes).filter((n) => n.layer === lid);
        const placed = ns.filter((n) => n.placed);
        const loose = ns.filter((n) => !n.placed).sort((a, b) => a.created - b.created);
        const x0 = placed.length ? Math.min(...placed.map((n) => n.x)) - 340 : 0;
        const y0 = placed.length ? Math.min(...placed.map((n) => n.y)) : 0;
        loose.forEach((n, i) => { n.x = x0; n.y = y0 + i * 70; });
      }
      // Frames: where each sublayer is drawn inside its home parent, plus any linked appearances.
      for (const L of Object.values(m.layers)) {
        if (L.parent) {
          const f = parseFrame(L.fm['tm-frame']);
          L.frames[L.parent] = { parent: L.parent, linked: false, placed: !!f, ...(f || { x: 0, y: 0, k: FRAME_K }) };
        }
        for (const s of fmList(L.fm['tm-also-in'])) {
          const str = String(s), i = str.indexOf('::');
          const rel = (i >= 0 ? str.slice(0, i) : str).trim();
          const pid = absPath(rel);
          if (!m.layers[pid] || pid === L.id || pid.startsWith(L.id + '/') || L.frames[pid]) continue;
          const f = i >= 0 ? parseFrame(str.slice(i + 2)) : null;
          L.frames[pid] = { parent: pid, linked: true, placed: !!f, ...(f || { x: 0, y: 0, k: FRAME_K }) };
        }
      }
      // Frames without a saved position go in a column to the right of the parent's thoughts.
      const est = (ns) => ns.reduce((b, n) => ({
        x1: Math.min(b.x1, n.x), y1: Math.min(b.y1, n.y), x2: Math.max(b.x2, n.x + 220), y2: Math.max(b.y2, n.y + 50),
      }), { x1: Infinity, y1: Infinity, x2: -Infinity, y2: -Infinity });
      for (const pid of layerIds) {
        const todo = Object.values(m.layers).filter((L) => L.frames[pid] && !L.frames[pid].placed);
        if (!todo.length) continue;
        const pb = est(Object.values(m.nodes).filter((n) => n.layer === pid));
        let x = Number.isFinite(pb.x2) ? pb.x2 + 120 : 0;
        let y = Number.isFinite(pb.y1) ? pb.y1 : 0;
        for (const L of Object.values(m.layers)) {
          const fr = L.frames[pid];
          if (fr && fr.placed) x = Math.max(x, fr.x + 400);
        }
        for (const L of todo.sort((a, b) => a.order - b.order || a.name.localeCompare(b.name))) {
          const fr = L.frames[pid];
          const cb = est(Object.values(m.nodes).filter((n) => n.layer === L.id));
          if (Number.isFinite(cb.x1)) {
            fr.x = x - cb.x1 * fr.k; fr.y = y + FRAME_HEAD + FRAME_PAD - cb.y1 * fr.k;
            y += (cb.y2 - cb.y1) * fr.k + FRAME_HEAD + 2 * FRAME_PAD + 40;
          } else {
            fr.x = x; fr.y = y + FRAME_HEAD;
            y += FRAME_MIN_H + FRAME_HEAD + 40;
          }
        }
      }
      const sf = fileOf(rootPath() + '/_sessions.md');
      if (sf instanceof TFile) {
        const lines = (await app.vault.cachedRead(sf)).split('\n');
        for (const line of lines) {
          const mm = line.match(/^- (\d{4}-\d\d-\d\d \d\d:\d\d) — (.*?)(?: — \[\[([^\]|]+)(?:\|[^\]]*)?\]\])?\s*$/);
          if (mm) {
            const nf = mm[3] && dest(mm[3], sf.path);
            m.sessions.push({ t: Date.parse(mm[1].replace(' ', 'T')), text: mm[2], nodeId: nf ? nf.path : null });
          }
        }
      }
    }
    for (const d of drafts.values()) m.nodes[d.id] = d;
    model = m;
  }
  // A placed note is drawn as its own card on that layer (id "<layer>/@/<note path>", ref = the note).
  // Lineage and links are redrawn onto whichever card of a note is on the layer being shown.
  const proxyId = (layer, path) => `${layer}/@/${path}`;
  function placeNotes(m, all, refs) {
    const alias = {};
    m.placed = new Set();
    // Note-level view (by file path), for tracing connections whichever card is selected.
    m.notes = all;
    m.cards = {};
    for (const n of Object.values(m.nodes)) if (!n.draft) (m.cards[n.id] ||= []).push(n.id);
    for (const r of refs) {
      const src = all[r.path];
      if (!src) continue;
      const id = proxyId(r.layer, r.path);
      let p = r.p;
      const pp = pendingFor(id, p && p.x, p && p.y, !!p);
      if (pp) p = pp.unset ? null : { x: pp.x, y: pp.y };
      m.nodes[id] = {
        ...src, id, ref: r.path, layer: r.layer, virtual: true, home: src.layer,
        x: p ? p.x : 0, y: p ? p.y : 0, placed: !!p, parent: null,
      };
      (alias[r.layer] ||= {})[r.path] = id;
      m.placed.add(r.path);
      (m.cards[r.path] ||= []).push(id);
    }
    const onL = (path, L) => (m.nodes[path] && !m.nodes[path].virtual && m.nodes[path].layer === L ? path : (alias[L] && alias[L][path]) || null);
    const anyCard = (path) => (m.nodes[path] && !m.nodes[path].virtual ? path : Object.values(alias).map((a) => a[path]).find(Boolean) || null);
    const layersOf = (path) => {
      const out = [];
      if (m.nodes[path] && !m.nodes[path].virtual) out.push(m.nodes[path].layer);
      for (const L of Object.keys(alias)) if (alias[L][path]) out.push(L);
      return out;
    };
    // Lineage: a card hangs from its parent's card on the same layer when there is one.
    const rp = {};
    for (const [p, n] of Object.entries(all)) rp[p] = n.parent;
    for (const n of Object.values(m.nodes)) {
      const par = rp[n.ref || n.id] || null;
      n.realParent = par;
      if (!par) { n.parent = null; continue; }
      const d = onL(par, n.layer) || anyCard(par);
      n.parent = d && d !== n.id ? d : null;
    }
    // Links: drawn on every layer where both notes have a card, otherwise as a via between layers.
    const base = m.links;
    m.realLinks = Object.values(base);
    m.links = {};
    const add = (a, b, l) => {
      if (!a || !b || a === b || m.links[a + '|' + b] || m.links[b + '|' + a]) return;
      m.links[a + '|' + b] = { ...l, id: a + '|' + b, from: a, to: b };
    };
    for (const l of Object.values(base)) {
      const la = layersOf(l.from), lb = layersOf(l.to);
      const shared = la.filter((L) => lb.includes(L));
      for (const L of shared) add(onL(l.from, L), onL(l.to, L), l);
      if (!shared.length) add(anyCard(l.from), anyCard(l.to), l);
    }
  }
  /* Every connection of a note, by file path, across all layers:
     lineage (tm-parent), tm- links, and ordinary [[links]] in either direction. */
  const SKIP_SRC = (p) => p.endsWith('/_layer.md') || p === '_layer.md' || p.endsWith('/_sessions.md');
  function connectionsOf(path) {
    const N = model.notes || {}, out = [];
    const push = (p, rel, kind = '', label = '') => {
      if (!p || p === path || out.some((o) => o.path === p && o.rel === rel)) return;
      out.push({ path: p, rel, kind, label });
    };
    const me = N[path];
    if (me && me.parent) push(me.parent, 'parent');
    for (const [p, n] of Object.entries(N)) if (n.parent === path) push(p, 'child');
    for (const l of model.realLinks || []) {
      if (l.from === path) push(l.to, 'link', l.kind, l.label);
      else if (l.to === path) push(l.from, 'link', l.kind, l.label);
    }
    // Plain links: skip notes already listed (Obsidian also counts the tm- properties as links).
    const res = app.metadataCache.resolvedLinks || {};
    const plain = (p, rel) => { if (p.endsWith('.md') && !SKIP_SRC(p) && !out.some((o) => o.path === p)) push(p, rel); };
    for (const p of Object.keys(res[path] || {})) plain(p, 'links to');
    for (const [src, tg] of Object.entries(res)) if (tg[path]) plain(src, 'linked from');
    return out;
  }
  // Cards of a note: the thought itself and every layer it is placed on.
  const cardsOf = (path) => ((model.cards && model.cards[path]) || []).filter((id) => model.nodes[id]);
  // The best card to show for a note: one on this layer, else any.
  const cardFor = (path) => { const cs = cardsOf(path); return cs.find((id) => model.nodes[id].layer === ui.layer) || cs[0] || null; };
  // The note file behind a card (a placed card points at a note that lives elsewhere).
  const realOf = (id) => (model && model.nodes[id] && model.nodes[id].ref) || id;
  // One entry per note, for lists: prefer the thought itself, else its card on this layer.
  function uniqNotes(list) {
    const seen = new Map();
    for (const n of list) {
      const k = n.ref || n.id, cur = seen.get(k);
      if (!cur || (cur.virtual && (!n.virtual || n.layer === ui.layer))) seen.set(k, n);
    }
    return [...seen.values()];
  }
  let rebuilding = false, again = false;
  async function refresh() {
    if (rebuilding) { again = true; return; }
    rebuilding = true;
    try { do { again = false; await rebuild(); } while (again); }
    finally { rebuilding = false; }
    if (!model.layers[ui.layer]) {
      const first = layerList()[0];
      ui.layer = first ? first.id : null;
      if (ui.layer) setCamFor(ui.layer);
    }
    ui.trail = ui.trail.filter((l) => model.layers[l]);
    render();
  }
  const refreshSoon = debounce(refresh, 150, true);

  /* ---------- writing notes ---------- */
  function uniquePath(layer, base) {
    let p = normalizePath(`${layer}/${base}.md`), i = 2;
    while (fileOf(p) || model.nodes[p]) p = normalizePath(`${layer}/${base} ${i++}.md`);
    return p;
  }
  async function writeFm(id, fn, touch = true) {
    const f = fileOf(id);
    if (!(f instanceof TFile)) return;
    // Notes outside the Thoughtmap folder (placed notes) never get the tm-touched bookkeeping.
    const stamp = touch && inMaps(f.path);
    await app.fileManager.processFrontMatter(f, (x) => { fn(x); cleanEmpty(x); if (stamp) x['tm-touched'] = now(); });
  }
  async function createThought({ path, layer, parent, x, y, text, status = 'active', tangent = false, reason = '' }) {
    const p = path || uniquePath(layer, safeName(text));
    const lines = ['---', `tm-status: ${status}`];
    if (reason) lines.push(`tm-reason: ${JSON.stringify(reason)}`);
    const pl = parent && linkTo(parent, p);
    if (pl) lines.push(`tm-parent: "${pl}"`);
    lines.push(`tm-x: ${Math.round(x)}`, `tm-y: ${Math.round(y)}`, `tm-created: ${now()}`, `tm-touched: ${now()}`);
    if (tangent) lines.push('tm-tangent: true');
    lines.push('---', text.trim(), '');
    const f = await app.vault.create(p, lines.join('\n'));
    return f.path;
  }
  async function writeText(id, text) {
    const f = fileOf(id);
    if (!(f instanceof TFile)) return;
    await app.vault.process(f, (data) => {
      let { head } = splitBody(data);
      if (head) {
        head = /^tm-touched:.*$/m.test(head)
          ? head.replace(/^tm-touched:.*$/m, `tm-touched: ${now()}`)
          : head.replace(/\r?\n---[ \t]*(\r?\n|$)/, `\ntm-touched: ${now()}\n---$1`);
      }
      return head + text.trim() + '\n';
    });
  }
  async function writeLink(owner, target, kind) {
    owner = realOf(owner); target = realOf(target);
    await writeFm(owner, (x) => {
      for (const k of KINDS) x['tm-' + k] = fmList(x['tm-' + k]).filter((s) => !pointsTo(s, owner, target));
      x['tm-' + kind] = [...fmList(x['tm-' + kind]), linkTo(target, owner)];
    });
  }
  async function writeUnlink(owner, target) {
    owner = realOf(owner); target = realOf(target);
    const base = fileOf(target) ? fileOf(target).basename : null;
    await writeFm(owner, (x) => {
      for (const k of KINDS) x['tm-' + k] = fmList(x['tm-' + k]).filter((s) => !pointsTo(s, owner, target));
      if (base) x['tm-why'] = fmList(x['tm-why']).filter((s) => !String(s).startsWith(base + ' :: '));
    }, false);
  }
  async function writeLabel(owner, target, label) {
    owner = realOf(owner); target = realOf(target);
    const base = fileOf(target).basename;
    await writeFm(owner, (x) => {
      const list = fmList(x['tm-why']).filter((s) => !String(s).startsWith(base + ' :: '));
      if (label) list.push(`${base} :: ${label}`);
      x['tm-why'] = list;
    }, false);
  }
  async function ensureRoot() {
    if (!fileOf(rootPath())) await app.vault.createFolder(rootPath());
  }
  async function createLayer(name, order, parent = null, frame = null) {
    if (!parent) await ensureRoot();
    const p = normalizePath(`${parent || rootPath()}/${safeName(name)}`);
    // A new top-level layer is a new map: it gets a tab (unless the Thoughtmap folder itself is open).
    if (!parent && !mapRootOf(p)) { S.open = [...(S.open || []).filter((x) => x !== p), p]; plugin.saveSoon(); }
    const depth = parent && model.layers[parent] ? model.layers[parent].depth + 1 : 0;
    const blank = () => ({
      id: p, name: safeName(name), parent, depth, fm: {}, order: 999, color: null,
      frames: parent ? { [parent]: { parent, linked: false, placed: !!frame, ...(frame || { x: 0, y: 0, k: FRAME_K }) } } : {},
    });
    if (fileOf(p)) {
      if (!model.layers[p]) model.layers[p] = blank();
      return p;
    }
    const sibs = Object.values(model.layers).filter((l) => l.parent === parent);
    const o = order ?? Math.max(0, ...sibs.map((l) => (l.order < 999 ? l.order : 0))) + 1;
    await app.vault.createFolder(p);
    const lines = ['---', `tm-order: ${o}`];
    if (parent && frame) lines.push(`tm-frame: "${frameStr(frame)}"`);
    lines.push('---', parent
      ? 'Notes about this sublayer. tm-frame is where its frame sits in the parent layer (x, y, scale).'
      : 'Notes about this layer. Optional: add a tm-color property (for example "#3a63d8").', '');
    await app.vault.create(p + '/_layer.md', lines.join('\n'));
    model.layers[p] = { ...blank(), order: o };
    return p;
  }
  async function writeLayerFm(id, fn) {
    const p = id + '/_layer.md';
    let f = fileOf(p);
    if (!(f instanceof TFile)) {
      if (!(fileOf(id) instanceof TFolder)) return;
      f = await app.vault.create(p, '---\n---\n');
    }
    await app.fileManager.processFrontMatter(f, (x) => { fn(x); cleanEmpty(x); });
  }
  // Add, move or remove placed notes in a layer's _layer.md (tm-notes: "[[Note]] :: x, y").
  async function writePlacements(layer, items) {
    const lp = layer + '/_layer.md';
    await writeLayerFm(layer, (x) => {
      const list = fmList(x['tm-notes']).map(String);
      for (const it of items) {
        const i = list.findIndex((s) => { const t = linkTargets(s)[0]; const f = t && dest(t, lp); return f && f.path === it.path; });
        if (it.remove) { if (i >= 0) list.splice(i, 1); continue; }
        const entry = linkTo(it.path, lp) + (it.x != null ? ` :: ${Math.round(it.x)}, ${Math.round(it.y)}` : '');
        if (i >= 0) list[i] = entry; else list.push(entry);
      }
      x['tm-notes'] = list;
    });
  }
  // Show existing notes on a layer without moving them.
  async function placeFiles(files, layer, at) {
    const done = [], skipped = [];
    let k = 0;
    const items = [];
    for (const f of files) {
      if (!(f instanceof TFile) || f.extension !== 'md' || f.name === '_layer.md' || f.name === '_sessions.md') continue;
      const n = model.nodes[f.path];
      if ((n && n.layer === layer) || model.nodes[proxyId(layer, f.path)]) { skipped.push(f.basename); continue; }
      items.push({ path: f.path, x: at.x + k * 24, y: at.y + k * 60 });
      done.push(f.basename); k++;
    }
    if (items.length) { await writePlacements(layer, items); alignSoon(items.map((it) => proxyId(layer, it.path))); }
    if (done.length) toast(`${done.length > 1 ? done.length + ' notes' : '“' + done[0] + '”'} placed on ${layerPath(layer)}. The note${done.length > 1 ? 's stay' : ' stays'} where ${done.length > 1 ? 'they are' : 'it is'}.`);
    else if (skipped.length) toast(`Already on ${layerPath(layer)}`);
    refreshSoon();
  }
  // Pick a note from anywhere in the vault: show it here as a virtual note, or (move) bring its file into this layer's folder.
  function pickNoteToPlace(at, move = false) {
    const layer = ui.layer;
    if (!layer) return;
    const title = move ? `Move an existing note into “${layerName(layer)}” (its file moves to this folder)` : `Place a virtual note on “${layerName(layer)}” (its file stays where it is)`;
    new PickModal(app, title, 'Search notes in the vault…', (q) => {
      const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
      const out = [];
      for (const f of app.vault.getMarkdownFiles()) {
        if (f.name === '_layer.md' || f.name === '_sessions.md') continue;
        const n = model.nodes[f.path];
        if ((n && n.layer === layer) || (!move && model.nodes[proxyId(layer, f.path)])) continue;
        const hay = f.path.toLowerCase();
        if (!words.every((w) => hay.includes(w))) continue;
        out.push(f);
        if (out.length >= 60) break;
      }
      out.sort((a, b) => b.stat.mtime - a.stat.mtime);
      return out.map((f) => ({
        html: `<span class="pt">${esc(f.basename)}</span><span class="pa">${esc(f.parent && f.parent.path !== '/' ? f.parent.path : 'vault root')}</span>`,
        run: () => (move ? moveFileHere(f, layer, at || viewCenter()) : placeFiles([f], layer, at || viewCenter())),
      }));
    }).open();
  }
  async function moveFileHere(f, layer, at) {
    // Already here as a virtual note: the real card takes over, so that placement goes away.
    const card = model.nodes[proxyId(layer, f.path)], from = f.path;
    if (card) await writePlacements(layer, [{ path: from, remove: true }]);
    const arrived = await moveNotes([{ id: from, x: Math.round(at.x), y: Math.round(at.y) }], layer);
    if (arrived) alignSoon(arrived);
    // The file could not be moved: put the virtual card back.
    if (card && f.path === from) await writePlacements(layer, [{ path: from, x: card.x, y: card.y }]);
  }
  // tm-also-in paths: relative to the Thoughtmap folder, or "/full/path" for a folder elsewhere.
  const relPath = (id) => (inRoot(id) && id !== rootPath() ? id.slice(rootPath().length + 1) : '/' + id);
  const absPath = (rel) => (rel.startsWith('/') ? normalizePath(rel.slice(1)) : normalizePath(rootPath() + '/' + rel));
  const relOf = (s) => { const str = String(s), i = str.indexOf('::'); return (i >= 0 ? str.slice(0, i) : str).trim(); };
  async function saveFrame(cid, pid) {
    const fr = model.layers[cid] && model.layers[cid].frames[pid];
    if (!fr) return;
    fr.placed = true;
    await writeLayerFm(cid, (x) => {
      if (!fr.linked) { x['tm-frame'] = frameStr(fr); return; }
      x['tm-also-in'] = fmList(x['tm-also-in']).map((s) => (relOf(s) === relPath(pid) ? `${relPath(pid)} :: ${frameStr(fr)}` : s));
    });
  }

  /* ---------- model helpers ---------- */
  // Layers in tree order: each layer followed by its sublayers.
  function layerList() {
    const byParent = {};
    for (const L of Object.values(model.layers)) (byParent[L.parent || ''] ||= []).push(L);
    const out = [];
    const walk = (pid) => {
      for (const L of (byParent[pid] || []).sort((a, b) => a.order - b.order || a.name.localeCompare(b.name))) { out.push(L); walk(L.id); }
    };
    walk('');
    return out;
  }
  // The layer above this one: its folder's parent, or for a virtual sublayer the layer it was entered from
  // (else the first layer it is shown in).
  function hostOf(L) {
    if (L.parent) return L.parent;
    if (!L.guest) return null;
    for (let i = ui.trail.length - 1; i >= 0; i--) if (L.frames[ui.trail[i]]) return ui.trail[i];
    return Object.keys(L.frames)[0] || null;
  }
  function layerChain(id) {
    const out = [];
    for (let L = model.layers[id]; L && !out.includes(L); L = hostOf(L) ? model.layers[hostOf(L)] : null) out.unshift(L);
    return out;
  }
  const layerPath = (id) => layerChain(id).map((L) => L.name).join(' › ');
  const isInside = (id, anc) => id === anc || id.startsWith(anc + '/');
  // Sublayers drawn as frames inside layer pid (its own sublayers plus linked ones).
  const framesIn = (pid) => Object.values(model.layers).filter((L) => L.frames[pid]).map((L) => ({ L, fr: L.frames[pid] }));
  function layerColor(id) {
    const L = model.layers[id];
    if (L && L.color) return L.color;
    const i = layerList().findIndex((l) => l.id === id);
    return LAYER_COLORS[(i < 0 ? 0 : i) % LAYER_COLORS.length];
  }
  const layerName = (id) => (model.layers[id] ? model.layers[id].name : '?');
  const ltag = (id) => `<span class="tm-ltag" style="--c:${layerColor(id)}">${esc(layerName(id))}</span>`;
  const nodesIn = () => Object.values(model.nodes).filter((n) => n.layer === ui.layer);
  const children = (id) => Object.values(model.nodes).filter((n) => n.parent === id).sort((a, b) => a.y - b.y);
  // Children on the same layer (a child moved to a sublayer keeps its parent link but lives elsewhere).
  const kids = (id) => children(id).filter((c) => model.nodes[id] && c.layer === model.nodes[id].layer);
  const roots = () => nodesIn().filter((n) => !n.parent || !model.nodes[n.parent] || model.nodes[n.parent].layer !== n.layer).sort((a, b) => a.y - b.y);
  function ancestors(id) {
    const out = [];
    const seen = new Set();
    let n = model.nodes[id];
    while (n && !seen.has(n.id)) { out.unshift(n); seen.add(n.id); n = n.parent ? model.nodes[n.parent] : null; }
    return out;
  }
  function descendants(id, out = new Set()) {
    for (const c of children(id)) if (!out.has(c.id)) { out.add(c.id); descendants(c.id, out); }
    return out;
  }
  const linksOf = (id) => Object.values(model.links).filter((l) => l.from === id || l.to === id);
  const isVia = (l) => model.nodes[l.from] && model.nodes[l.to] && model.nodes[l.from].layer !== model.nodes[l.to].layer;
  function focusSet() {
    if (!ui.focus || !ui.sel || !model.nodes[ui.sel]) return null;
    const set = new Set(ancestors(ui.sel).map((n) => n.id));
    for (const d of descendants(ui.sel)) set.add(d);
    for (const l of linksOf(ui.sel)) set.add(l.from === ui.sel ? l.to : l.from);
    for (const c of connectionsOf(realOf(ui.sel))) for (const id of cardsOf(c.path)) set.add(id);
    return set;
  }
  const size = (id) => sizes[id] || { w: 160, h: 36 };
  const pos = (n) => (ui.dragPos && ui.dragPos[n.id]) || n;
  function center(n) {
    const p = pos(n), z = size(n.id);
    return { x: p.x + z.w / 2, y: p.y + z.h / 2, w: z.w, h: z.h };
  }
  function edgePoint(c, tx, ty) {
    const dx = tx - c.x, dy = ty - c.y;
    if (!dx && !dy) return { x: c.x, y: c.y };
    const k = 1 / Math.max(Math.abs(dx) / (c.w / 2 + 4), Math.abs(dy) / (c.h / 2 + 4));
    return { x: c.x + dx * k, y: c.y + dy * k };
  }

  /* ---------- frame geometry ---------- */
  // Yes/no settings in a layer's _layer.md:
  //   tm-closed      its frame is a small box with just the name and the number of notes
  //   tm-hide        its frame is left out when its parent is itself only seen as a frame (the high-level view)
  //   tm-hide-cards  its own cards are left out when it is seen as a frame; its sublayers stay
  const flag = (id, key) => !!model.layers[id] && model.layers[id].fm[key] === true;
  const cardsHidden = (id, depth) => depth > 0 && flag(id, 'tm-hide-cards');
  const ownCount = (id) => Object.values(model.nodes).filter((n) => n.layer === id).length;
  const deepCount = (id) => Object.values(model.nodes).filter((n) => isInside(n.layer, id)).length;
  // Notes left out of a frame by the hide settings.
  const hiddenCount = (id) => (flag(id, 'tm-hide-cards') ? ownCount(id) : 0) +
    framesIn(id).filter(({ L }) => flag(L.id, 'tm-hide')).reduce((s, { L }) => s + deepCount(L.id), 0);
  // A frame maps sublayer coordinates c to parent coordinates fr + c * fr.k.
  // Bounds of a layer's content in its own coordinates, when the layer is drawn at frame depth `depth`.
  function contentBox(lid, depth) {
    let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
    for (const n of Object.values(model.nodes)) {
      if (n.layer !== lid || cardsHidden(lid, depth)) continue;
      const p = pos(n), z = size(n.id);
      x1 = Math.min(x1, p.x); y1 = Math.min(y1, p.y); x2 = Math.max(x2, p.x + z.w); y2 = Math.max(y2, p.y + z.h);
    }
    if (depth + 1 <= MAX_FRAME_DEPTH) {
      for (const { L, fr } of framesIn(lid)) {
        if (depth > 0 && flag(L.id, 'tm-hide')) continue;
        const r = frameRect(L.id, fr, depth + 1);
        x1 = Math.min(x1, r.x); y1 = Math.min(y1, r.y); x2 = Math.max(x2, r.x + r.w); y2 = Math.max(y2, r.y + r.h);
      }
    }
    return x1 === Infinity ? null : { x1, y1, x2, y2 };
  }
  // The frame's box in parent coordinates: its content plus padding and a header.
  // Depth 0 is the layer we are in (always its full content); from 1 on it is seen as a frame, so the hide settings count.
  function frameRect(cid, fr, depth) {
    const b = contentBox(cid, depth);
    if (!b) return { x: fr.x, y: fr.y - FRAME_HEAD, w: FRAME_MIN_W, h: depth > 0 && flag(cid, 'tm-closed') ? FRAME_CLOSED_H : FRAME_MIN_H + FRAME_HEAD };
    const x1 = fr.x + b.x1 * fr.k - FRAME_PAD, y1 = fr.y + b.y1 * fr.k - FRAME_PAD - FRAME_HEAD;
    if (depth > 0 && flag(cid, 'tm-closed')) return { x: x1, y: y1, w: FRAME_MIN_W, h: FRAME_CLOSED_H };
    const x2 = fr.x + b.x2 * fr.k + FRAME_PAD, y2 = fr.y + b.y2 * fr.k + FRAME_PAD;
    return { x: x1, y: y1, w: Math.max(FRAME_MIN_W, x2 - x1), h: Math.max(FRAME_MIN_H, y2 - y1) };
  }
  // The deepest frame under a world point.
  function frameAt(wx, wy) {
    let best = null;
    for (const e of frameEntries) {
      const r = e.rect;
      if (wx >= r.x && wx <= r.x + r.w && wy >= r.y && wy <= r.y + r.h && (!best || e.depth >= best.depth)) best = e;
    }
    return best;
  }
  const entryOfEl = (el) => frameEntries.find((e) => e.el === el) || null;
  // Mapping from a layer's coordinates to world coordinates, if that layer is on screen.
  function mapOf(lid) {
    if (lid === ui.layer) return IDM;
    if (outer && lid === outer.layer) return outer.M;
    const e = frameEntries.find((x) => x.layer === lid);
    return e ? e.M : null;
  }

  // A layer with "tm-titles: true" in its _layer.md shows each card as just the note's title (for lists such as an inbox).
  const titlesOnly = (n) => !n.draft && !!n.name && !!model.layers[n.layer] && model.layers[n.layer].fm['tm-titles'] === true;
  const toggleFlag = async (id, key) => {
    const on = flag(id, key);
    await writeLayerFm(id, (x) => { if (on) delete x[key]; else x[key] = true; });
    refreshSoon();
  };

  /* ---------- web links in notes ---------- */
  // Web addresses in a note's text: bare ones and [text](url) links, each once.
  function webLinks(text) {
    const out = [];
    for (const m of String(text || '').matchAll(/https?:\/\/[^\s<>()\[\]"'`]+(?:\([^\s<>()]*\)[^\s<>()\[\]"'`]*)*/g)) {
      const u = m[0].replace(/[.,;:!?*_~]+$/, '');
      if (!out.includes(u)) out.push(u);
    }
    return out;
  }
  const shortUrl = (u) => snip(u.replace(/^https?:\/\/(www\.)?/, ''), 48);
  // Opens in the system browser (Obsidian hands window.open of a web address to it).
  const openWeb = (u) => window.open(u);
  async function copyText(text, what) {
    try { await navigator.clipboard.writeText(text); toast(`Copied ${what}`); }
    catch (err) { new Notice('Could not copy: ' + err.message); }
  }
  // The text of the selected notes, for pasting elsewhere (several notes: separated by a blank line).
  function copyNotes(ids) {
    const ns = [...new Set(ids.map(realOf))].map((p) => model.notes && model.notes[p] ? model.notes[p] : model.nodes[p]).filter(Boolean);
    if (!ns.length) return;
    copyText(ns.map((n) => n.text).join('\n\n'), ns.length > 1 ? `the text of ${ns.length} notes` : 'the note text');
  }
  // Open the web link of a card; with several, a menu to pick one.
  function openWebOf(id, at) {
    const n = model.nodes[id], urls = n ? webLinks(n.text) : [];
    if (!urls.length) { toast('This note has no web link'); return; }
    if (urls.length === 1) { openWeb(urls[0]); return; }
    const menu = new Menu();
    for (const u of urls) menu.addItem((i) => i.setTitle(shortUrl(u)).setIcon('globe').onClick(() => openWeb(u)));
    menu.showAtPosition(at);
  }

  /* ---------- checkboxes on cards ---------- */
  // Line numbers of the checkbox lines in a note's text, outside code blocks.
  const TASK = /^(\s*(?:>\s*)*(?:[-*+]|\d+[.)])\s+\[)(.)(\](?:\s|$))/;
  function taskLines(text) {
    const out = [];
    let fence = false;
    text.split('\n').forEach((l, i) => { if (/^\s*(```|~~~)/.test(l)) fence = !fence; else if (!fence && TASK.test(l)) out.push(i); });
    return out;
  }
  const cardTasks = (el) => [...el.querySelectorAll('input.task-list-item-checkbox')].filter((x) => !x.closest('.internal-embed'));
  // A title-only card whose note starts with its one checkbox shows that checkbox before the title.
  function titleHtml(n) {
    const t = taskLines(n.text);
    if (t.length !== 1 || t[0] !== 0) return null;
    const done = n.text.match(TASK)[2] !== ' ';
    return `<span class="tm-task${done ? ' done' : ''}"><input type="checkbox" class="task-list-item-checkbox"${done ? ' checked' : ''}> ${esc(n.name)}</span>`;
  }
  async function toggleTask(box) {
    const el = box.closest('.tm-node'), n = model.nodes[el.dataset.id];
    const f = n && fileOf(realOf(n.id));
    if (!(f instanceof TFile)) return;
    const boxes = cardTasks(el), i = boxes.indexOf(box);
    let ok = false;
    await app.vault.process(f, (data) => {
      const { body } = splitBody(data), head = data.slice(0, data.length - body.length), lines = body.split('\n');
      const at = taskLines(body);
      if (i < 0 || at.length !== boxes.length) return data;
      ok = true;
      lines[at[i]] = lines[at[i]].replace(TASK, (m, a, c, z) => a + (c === ' ' ? 'x' : ' ') + z);
      return head + lines.join('\n');
    });
    if (!ok) toast('This checkbox could not be matched to a line. Open the note to tick it.');
    refreshSoon();
  }

  /* ---------- markdown rendering, cached ---------- */
  function mdHtml(n) {
    if (n.draft) return null;
    const c = mdCache.get(n.id);
    if (c && c.text === n.text) return c.html;
    if (!mdPending.has(n.id)) {
      mdPending.add(n.id);
      const div = createDiv();
      const text = n.text;
      MarkdownRenderer.render(app, text, div, n.id, mdComp).then(() => {
        mdPending.delete(n.id);
        // The tick is a property, which innerHTML leaves out.
        for (const x of div.querySelectorAll('input.task-list-item-checkbox')) if (x.checked) x.setAttribute('checked', '');
        mdCache.set(n.id, { text, html: div.innerHTML });
        scheduleRender();
      }).catch(() => mdPending.delete(n.id));
    }
    return c ? c.html : null;
  }
  let renderRaf = 0;
  function scheduleRender() {
    if (renderRaf) return;
    renderRaf = requestAnimationFrame(() => { renderRaf = 0; render(); });
  }

  /* ---------- camera, one per layer ---------- */
  function setCamFor(id) {
    S.cams[id] ||= { x: 80, y: 120, z: 1 };
    ui.cam = S.cams[id];
  }
  function applyCam() {
    if (!ui.cam) return;
    const c = ui.cam;
    world.style.transform = `translate(${c.x}px, ${c.y}px) scale(${c.z})`;
    const g = 24 * c.z;
    viewport.style.backgroundSize = `${g}px ${g}px`;
    viewport.style.backgroundPosition = `${c.x}px ${c.y}px`;
    plugin.saveSoon();
    if (shown.cam !== c) Object.assign(shown, { cam: c, x: c.x, y: c.y, z: c.z });
    else if (shown.x !== c.x || shown.y !== c.y || shown.z !== c.z) { Object.assign(shown, { x: c.x, y: c.y, z: c.z }); markMoving(); }
    scheduleContext();
  }
  // While the camera moves, the graphics card moves the map as one picture and the side panel waits.
  // Once it rests, the map is drawn sharply again.
  const shown = { cam: null, x: 0, y: 0, z: 0 };
  let restTimer = 0;
  function markMoving() {
    if (restTimer) clearTimeout(restTimer); else world.classList.add('tm-moving');
    restTimer = setTimeout(() => { restTimer = 0; world.classList.remove('tm-moving'); scheduleContext(); }, 140);
  }
  // Mouse wheel steps glide: what is still to go is spread over the next frames (about 0.15 s).
  const GLIDE_MS = 45;
  const glide = { raf: 0, t: 0, dx: 0, dy: 0, zoom: 0, px: 0, py: 0, cam: null, x: 0, y: 0, z: 0 };
  function stopGlide() {
    cancelAnimationFrame(glide.raf);
    Object.assign(glide, { raf: 0, dx: 0, dy: 0, zoom: 0 });
  }
  function holdCam() { const c = ui.cam; Object.assign(glide, { cam: c, x: c.x, y: c.y, z: c.z }); }
  function glideBy(dx, dy, zoom, px, py) {
    glide.dx += dx; glide.dy += dy; glide.zoom += zoom;
    if (zoom) { glide.px = px; glide.py = py; }
    if (glide.raf) return;
    holdCam();
    glide.t = performance.now() - 8;
    glide.raf = requestAnimationFrame(glideStep);
  }
  function glideStep(t) {
    glide.raf = 0;
    const c = ui.cam;
    // Something else moved the camera (another layer, a jump, a drag): let it.
    if (!c || c !== glide.cam || c.x !== glide.x || c.y !== glide.y || c.z !== glide.z) { stopGlide(); return; }
    const dt = Math.min(50, Math.max(1, t - glide.t));
    glide.t = t;
    const last = Math.abs(glide.dx) < 0.5 && Math.abs(glide.dy) < 0.5 && Math.abs(glide.zoom) < 0.002;
    const part = last ? 1 : 1 - Math.exp(-dt / GLIDE_MS);
    const dx = glide.dx * part, dy = glide.dy * part, dz = glide.zoom * part;
    glide.dx -= dx; glide.dy -= dy; glide.zoom -= dz;
    if (dx || dy) { c.x += dx; c.y += dy; if (!dz) applyCam(); }
    if (dz) {
      const z0 = c.z, f = Math.exp(dz);
      zoomAt(f, glide.px, glide.py);
      if (ui.cam !== c) { stopGlide(); return; } // entered or left a layer
      // At the zoom limit: only a new wheel step goes on into (or out of) the layer.
      if (Math.abs(c.z / z0 - f) > 1e-6) glide.zoom = 0;
    }
    if (last) { stopGlide(); return; }
    holdCam();
    glide.raf = requestAnimationFrame(glideStep);
  }
  // A mouse wheel sends big separate steps; a touchpad sends a stream of small ones, which follow the fingers directly.
  let lastFine = -1e9;
  function isWheelStep(e, d) {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return false;
    const wd = e.wheelDeltaY || e.wheelDeltaX || 0;
    if (e.deltaMode === 1 || Math.abs(d) >= 50 || (wd && wd % 120 === 0)) return performance.now() - lastFine > 250;
    lastFine = performance.now();
    return false;
  }
  function toWorld(cx, cy) {
    const r = viewport.getBoundingClientRect();
    return { x: (cx - r.left - ui.cam.x) / ui.cam.z, y: (cy - r.top - ui.cam.y) / ui.cam.z };
  }
  // Share of the screen covered by a world-space rect (0..1).
  function coverage(rect) {
    const r = viewport.getBoundingClientRect(), c = ui.cam;
    if (!r.width || !r.height) return 0;
    const x1 = Math.max(0, rect.x * c.z + c.x), y1 = Math.max(0, rect.y * c.z + c.y);
    const x2 = Math.min(r.width, (rect.x + rect.w) * c.z + c.x), y2 = Math.min(r.height, (rect.y + rect.h) * c.z + c.y);
    return Math.max(0, x2 - x1) * Math.max(0, y2 - y1) / (r.width * r.height);
  }
  // Once a frame fills the screen, nothing of the outer layer is visible: become that sublayer.
  function coveringFrame() {
    let best = null;
    for (const e of frameEntries) if (coverage(e.rect) >= ENTER_COVER && (!best || e.depth > best.depth)) best = e;
    return best;
  }
  function zoomAt(f, cx, cy) {
    const r = viewport.getBoundingClientRect();
    const px = cx - r.left, py = cy - r.top;
    const atMin = ui.cam.z <= ZMIN + 1e-6;
    // Over a frame the zoom limit gives way, so you can always zoom on into the sublayer.
    const w0 = toWorld(cx, cy), over = f > 1 ? frameAt(w0.x, w0.y) : null;
    const zmax = over ? Math.max(ZMAX, ENTER_K / over.M.k + 0.01) : ZMAX;
    const atMax = ui.cam.z >= zmax - 1e-6;
    const z = Math.min(Math.max(zmax, ui.cam.z), Math.max(ZMIN, ui.cam.z * f));
    const k = z / ui.cam.z;
    ui.cam.x = px - (px - ui.cam.x) * k;
    ui.cam.y = py - (py - ui.cam.y) * k;
    ui.cam.z = z;
    applyCam();
    if (f < 1) {
      // Zoomed out until this sublayer's frame sits well inside the screen: become the parent layer.
      if (exitTarget() && outer && ((coverage(outer.rect) < EXIT_COVER && ui.cam.z < EXIT_K) || atMin)) exitLayer();
      return;
    }
    if (f > 1) {
      // A frame now fills the screen, or the frame under the pointer shows its cards at full size.
      let e = coveringFrame();
      if (!e) {
        const w = toWorld(cx, cy);
        const u = frameAt(w.x, w.y);
        if (u && (ui.cam.z * u.M.k >= ENTER_K || atMax)) e = u;
      }
      if (e) enterFrame(e);
    }
  }
  function exitTarget() {
    const L = model.layers[ui.layer];
    if (!L) return null;
    const t = ui.trail[ui.trail.length - 1];
    if (t && L.frames[t]) return t;
    const h = hostOf(L);
    return h && L.frames[h] ? h : null;
  }
  // Switch to the sublayer of frame e, keeping every card exactly where it is on screen.
  function enterFrame(e, after) {
    const c = ui.cam;
    S.cams[e.layer] = { x: c.x + e.M.fx * c.z, y: c.y + e.M.fy * c.z, z: c.z * e.M.k };
    ui.trail.push(...e.chain);
    switchLayer(e.layer, { keepTrail: true, noFit: true }).then(() => { if (after) after(); });
  }
  // Switch to the layer containing this one, keeping the view continuous.
  async function exitLayer(fly = false) {
    const pid = exitTarget();
    if (!pid) { toast('This is a top-level layer'); return; }
    const fr = model.layers[ui.layer].frames[pid];
    const c = ui.cam, z = c.z / fr.k;
    S.cams[pid] = { x: c.x - fr.x * z, y: c.y - fr.y * z, z };
    if (ui.trail[ui.trail.length - 1] === pid) ui.trail.pop();
    const from = ui.layer;
    await switchLayer(pid, { keepTrail: true, noFit: true });
    if (fly) {
      const e = frameEntries.find((x) => x.layer === from && x.depth === 1);
      if (e) flyTo(e.rect.x + e.rect.w / 2, e.rect.y + e.rect.h / 2, Math.min(1, Math.max(ZMIN, ui.cam.z)));
    }
  }
  let anim;
  function flyTo(wx, wy, z = ui.cam.z) {
    const r = viewport.getBoundingClientRect();
    const cam = ui.cam;
    const from = { ...cam };
    const to = { x: r.width / 2 - wx * z, y: r.height / 2 - wy * z, z };
    const t0 = performance.now(), D = 380;
    cancelAnimationFrame(anim);
    const step = (t) => {
      if (ui.cam !== cam) return;
      const k = Math.min(1, (t - t0) / D);
      const e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
      cam.x = from.x + (to.x - from.x) * e;
      cam.y = from.y + (to.y - from.y) * e;
      cam.z = from.z + (to.z - from.z) * e;
      applyCam();
      if (k < 1) anim = requestAnimationFrame(step);
    };
    anim = requestAnimationFrame(step);
  }
  function ensureVisible(id) {
    const n = model.nodes[id];
    if (!n) return;
    const r = viewport.getBoundingClientRect();
    const z = size(id), c = ui.cam, m = 60;
    const sx = n.x * c.z + c.x, sy = n.y * c.z + c.y;
    if (sx < m || sy < m || sx + z.w * c.z > r.width - m || sy + z.h * c.z > r.height - m) {
      const cc = center(n);
      flyTo(cc.x, cc.y, c.z);
    }
  }
  function goTo(id) {
    const n = model.nodes[id];
    if (!n) return;
    if (n.layer !== ui.layer) switchLayer(n.layer, true);
    ui.sel = id; ui.selLink = null;
    render();
    const c = center(n);
    flyTo(c.x, c.y, Math.max(ui.cam.z, 0.8));
  }
  function fit() {
    const b = contentBox(ui.layer, 0);
    if (!b) return;
    const r = viewport.getBoundingClientRect();
    const z = Math.min(1.2, Math.max(ZMIN, Math.min(r.width / (b.x2 - b.x1 + 160), r.height / (b.y2 - b.y1 + 160))));
    flyTo((b.x1 + b.x2) / 2, (b.y1 + b.y2) / 2, z);
  }

  /* ---------- layers ---------- */
  async function switchLayer(id, opts = {}) {
    const o = typeof opts === 'object' ? opts : { noFit: !!opts };
    if (!model.layers[id]) return;
    if (ui.editing) await commitEdit();
    endLinkMode();
    hidePeek();
    cancelAnimationFrame(anim);
    const fresh = !S.cams[id];
    if (!o.keepTrail) ui.trail = [];
    ui.layer = id;
    S.layer = id;
    setCamFor(id);
    ui.sel = null; ui.selLink = null; ui.multi.clear();
    resetContext();
    render();
    if (fresh && !o.noFit && contentBox(id, 0)) requestAnimationFrame(fit);
  }
  // Going to a map tab returns to the layer you were last on inside it.
  const tabTarget = (r) => {
    const l = S.last && S.last[r];
    return l && model.layers[l] && (isInside(l, r) || mapFor(l) === r) ? l : r;
  };
  function cycleLayer(d) {
    const ls = openRoots().filter((r) => model.layers[r]);
    if (!ls.length) return;
    const i = ls.indexOf(mapFor(ui.layer));
    switchLayer(tabTarget(ls[(i + d + ls.length) % ls.length]));
  }
  async function addLayer() {
    const name = await ask(`Name the new map (it becomes a folder in “${rootPath()}”)`, '', 'e.g. Research, Open questions, Project X');
    if (!name || !name.trim()) return;
    const p = await createLayer(name);
    await openFolder(p);
  }

  /* ---------- open and close maps ---------- */
  // Open any vault folder as a map. A folder inside an open map is just a sublayer: go there.
  // A folder that contains open maps takes them in as its sublayers.
  async function openFolder(path) {
    path = normalizePath(path);
    if (!(fileOf(path) instanceof TFolder) || path === '/') return;
    const holder = mapRootOf(path);
    if (!holder) {
      const absorbed = (S.open || []).filter((p) => p.startsWith(path + '/'));
      S.open = [...(S.open || []).filter((p) => !absorbed.includes(p)), path];
      S.recent = (S.recent || []).filter((p) => p !== path);
      plugin.saveSoon();
      await refresh();
      if (absorbed.length) toast(`${absorbed.map((p) => '“' + p.split('/').pop() + '”').join(', ')} now ${absorbed.length > 1 ? 'show' : 'shows'} as ${absorbed.length > 1 ? 'sublayers' : 'a sublayer'} of “${fileOf(path).name}”`);
    }
    if (model.layers[path]) await switchLayer(holder ? path : tabTarget(path));
  }
  // Close a map: its tab goes away; the folder and its notes are untouched.
  async function closeMap(r) {
    const open = openRoots();
    if (!open.includes(r)) return;
    if (open.length < 2) { new Notice('This is the only open map. Open another folder first.'); return; }
    const i = open.indexOf(r);
    const next = open[i + 1] || open[i - 1];
    S.open = (S.open || []).filter((p) => p !== r);
    S.recent = [r, ...(S.recent || []).filter((p) => p !== r)].slice(0, 20);
    plugin.saveSoon();
    const here = mapFor(ui.layer) === r;
    await refresh();
    if (here) await switchLayer(tabTarget(next));
  }
  // Every folder in the vault: recently closed maps first, then folders that already hold a map.
  function pickFolder() {
    const open = openRoots();
    const isMap = (f) => f.children.some((c) => c instanceof TFile && (c.name === '_layer.md' ||
      (c.extension === 'md' && app.metadataCache.getFileCache(c)?.frontmatter?.['tm-x'] != null)));
    // Walk the real folder tree (the file index can hold stale Windows short-path entries).
    const folders = [];
    const walk = (d) => { for (const c of d.children) if (c instanceof TFolder && !c.name.startsWith('.')) { folders.push(c); walk(c); } };
    walk(app.vault.getRoot());
    new PickModal(app, 'Open a folder as a map', 'Search folders…', (q) => {
      const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
      const rank = (f) => {
        const ri = (S.recent || []).indexOf(f.path);
        if (ri >= 0) return ri;
        if (mapRootOf(f.path)) return 300; // already open, or inside an open map
        return isMap(f) ? 100 : 200;
      };
      return folders
        .filter((f) => words.every((w) => f.path.toLowerCase().includes(w)))
        .map((f) => ({ f, r: rank(f) }))
        .sort((a, b) => a.r - b.r || a.f.path.localeCompare(b.f.path))
        .slice(0, 80)
        .map(({ f, r }) => {
          const where = open.includes(f.path) ? 'open' : mapRootOf(f.path) ? 'sublayer of an open map' : r < 100 ? 'closed recently' : r === 100 ? 'map' : '';
          const notes = f.children.filter((c) => c instanceof TFile && c.extension === 'md' && c.name !== '_layer.md').length;
          return {
            html: `<span class="pt">${esc(f.name)}</span><span class="pa">${esc(f.parent && f.parent.path !== '/' ? f.parent.path : 'vault root')} · ${notes} note${notes === 1 ? '' : 's'}${where ? ` · <b>${where}</b>` : ''}</span>`,
            run: () => openFolder(f.path),
          };
        });
    }).open();
  }
  async function addSublayer(pid = ui.layer, at = null) {
    if (!model.layers[pid]) return;
    const name = await ask(`New sublayer inside “${layerName(pid)}” (it becomes a subfolder)`, '', 'e.g. AI safety');
    if (!name || !name.trim()) return;
    let frame = null;
    if (at) frame = { x: at.x, y: at.y + FRAME_HEAD, k: FRAME_K }; // the new frame's corner goes to `at`
    else if (pid === ui.layer) { const c = viewCenter(); frame = { x: Math.round(c.x), y: Math.round(c.y), k: FRAME_K }; }
    await createLayer(name, undefined, pid, frame);
    render();
    toast('Sublayer created. Drag cards into its frame; zoom into the frame to enter it.');
  }
  async function renameLayer(id) {
    const L = model.layers[id];
    const folder = fileOf(id);
    if (!L || !(folder instanceof TFolder)) return;
    const name = await ask('Rename layer (renames the folder; Obsidian updates links)', L.name);
    if (!name || !name.trim() || safeName(name) === L.name) return;
    const up = folder.parent && folder.parent.path !== '/' ? folder.parent.path + '/' : '';
    const np = normalizePath(`${up}${safeName(name)}`);
    if (fileOf(np)) { new Notice('A folder with that name already exists'); return; }
    await app.fileManager.renameFile(folder, np);
  }
  async function deleteLayer(id) {
    const L = model.layers[id];
    if (!L) return;
    const others = openRoots().filter((r) => r !== id && model.layers[r]);
    if (!L.parent && !L.guest && !others.length) { new Notice('This is the only open map. Open another folder before deleting it.'); return; }
    const folder = fileOf(id);
    const count = Object.values(model.nodes).filter((n) => !n.virtual && isInside(n.layer, id)).length;
    const subs = Object.keys(model.layers).filter((l) => l !== id && isInside(l, id)).length;
    const what = `${count} notes${subs ? ` and ${subs} sublayer${subs > 1 ? 's' : ''}` : ''}`;
    if (!(await confirmBox(`Move layer “${layerName(id)}” with its ${what} to the trash? Vias into it are removed from the other notes.`, 'Move to trash'))) return;
    for (const l of Object.values(model.links)) {
      const a = model.nodes[l.from], b = model.nodes[l.to];
      if (a && b && !a.virtual && !b.virtual && !isInside(a.layer, id) && isInside(b.layer, id)) await writeUnlink(l.from, l.to);
    }
    if (isInside(ui.layer, id)) await switchLayer(hostOf(L) || tabTarget(others[0]));
    if (!L.parent && !L.guest) { S.open = (S.open || []).filter((p) => p !== id); plugin.saveSoon(); }
    if (folder) await trash(folder);
  }
  // Show a sublayer as a linked frame in another layer too. Its notes stay in its own folder.
  function pickAlsoIn(id) {
    const L = model.layers[id];
    if (!L) return;
    new PickModal(app, `Also show “${L.name}” as a frame inside…`, 'Pick a layer', (q) => {
      const w = q.trim().toLowerCase();
      return layerList()
        .filter((P) => !isInside(P.id, id) && !L.frames[P.id] && layerPath(P.id).toLowerCase().includes(w))
        .map((P) => ({
          html: `<span class="sw" style="background:${layerColor(P.id)}"></span><span class="pt">${esc(layerPath(P.id))}</span>`,
          run: () => addAlsoIn(id, P.id),
        }));
    }).open();
  }
  // The link is kept in the shown folder's _layer.md (tm-also-in), so it works for any folder in the vault.
  async function addAlsoIn(id, pid, at = null) {
    let entry = relPath(pid);
    if (!at && pid === ui.layer) at = viewCenter();
    if (at) entry += ` :: ${frameStr({ x: at.x, y: at.y, k: FRAME_K })}`;
    await writeLayerFm(id, (x) => { x['tm-also-in'] = [...fmList(x['tm-also-in']).filter((s) => relOf(s) !== relPath(pid)), entry]; });
    toast(`“${id.split('/').pop()}” now appears inside “${layerName(pid)}” as a virtual sublayer. Its notes stay in ${id}.`);
    refreshSoon();
  }
  async function removeAlsoIn(id, pid) {
    await writeLayerFm(id, (x) => { x['tm-also-in'] = fmList(x['tm-also-in']).filter((s) => relOf(s) !== relPath(pid)); });
    if (isInside(ui.layer, id) && !mapRootOf(id)) await switchLayer(pid);
    refreshSoon();
  }
  // Show a folder from anywhere in the vault (another map, or any folder) as a frame in layer pid.
  function pickVirtualSublayer(pid = ui.layer, at = null) {
    if (!model.layers[pid]) return;
    const folders = [];
    const walk = (d) => { for (const c of d.children) if (c instanceof TFolder && !c.name.startsWith('.') && !c.name.startsWith('_')) { folders.push(c); walk(c); } };
    walk(app.vault.getRoot());
    new PickModal(app, `Add a virtual sublayer to “${layerName(pid)}”`, 'Search folders… (the folder and its notes stay where they are)', (q) => {
      const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
      return folders
        .filter((f) => !isInside(f.path, pid) && !isInside(pid, f.path) && !(model.layers[f.path] && model.layers[f.path].frames[pid]))
        .filter((f) => words.every((w) => f.path.toLowerCase().includes(w)))
        .map((f) => ({ f, n: f.children.filter((c) => c instanceof TFile && c.extension === 'md' && c.name !== '_layer.md').length }))
        .sort((a, b) => (b.n > 0) - (a.n > 0) || a.f.path.localeCompare(b.f.path))
        .slice(0, 80)
        .map(({ f, n }) => ({
          html: `<span class="pt">${esc(f.name)}</span><span class="pa">${esc(f.parent && f.parent.path !== '/' ? f.parent.path : 'vault root')} · ${n} note${n === 1 ? '' : 's'}${mapRootOf(f.path) ? ' · <b>in an open map</b>' : ''}</span>`,
          run: () => addAlsoIn(f.path, pid, at),
        }));
    }).open();
  }
  function layerMenu(id, evt, frameCtx) {
    const L = model.layers[id];
    if (!L) return;
    const menu = new Menu();
    if (id !== ui.layer) menu.addItem((i) => i.setTitle('Open layer').setIcon('log-in').onClick(() => switchLayer(id)));
    favItem(menu, [id]);
    menu.addItem((i) => i.setTitle('Rename…').setIcon('pencil').onClick(() => renameLayer(id)));
    menu.addItem((i) => i.setTitle('Show only note titles').setIcon('heading').setChecked(flag(id, 'tm-titles')).onClick(() => toggleFlag(id, 'tm-titles')));
    menu.addItem((i) => i.setTitle('Show as a closed box (name and count)').setIcon('square').setChecked(flag(id, 'tm-closed')).onClick(() => toggleFlag(id, 'tm-closed')));
    menu.addItem((i) => i.setTitle('Hide on the high-level view').setIcon('eye-off').setChecked(flag(id, 'tm-hide')).onClick(() => toggleFlag(id, 'tm-hide')));
    menu.addItem((i) => i.setTitle('Hide its loose cards on the high-level view').setIcon('eye-off').setChecked(flag(id, 'tm-hide-cards')).onClick(() => toggleFlag(id, 'tm-hide-cards')));
    menu.addItem((i) => i.setTitle('New sublayer inside…').setIcon('folder-plus').onClick(() => addSublayer(id)));
    menu.addItem((i) => i.setTitle('Add a virtual sublayer (a folder from elsewhere)…').setIcon('folder-symlink').onClick(() => pickVirtualSublayer(id)));
    menu.addItem((i) => i.setTitle('Also show inside another layer…').setIcon('link').onClick(() => pickAlsoIn(id)));
    if (frameCtx && frameCtx.linked) {
      menu.addItem((i) => i.setTitle(`Remove this virtual sublayer from “${layerName(frameCtx.parent)}” (the folder stays)`).setIcon('unlink').onClick(() => removeAlsoIn(id, frameCtx.parent)));
    }
    if (!L.parent && !L.guest) {
      menu.addSeparator();
      menu.addItem((i) => i.setTitle('Close map').setIcon('x').onClick(() => closeMap(id)));
      if (openRoots().length > 1) menu.addItem((i) => i.setTitle('Close other maps').setIcon('x-circle').onClick(async () => {
        for (const r of openRoots()) if (r !== id) await closeMap(r);
        if (!isInside(ui.layer, id)) switchLayer(tabTarget(id));
      }));
    }
    menu.addSeparator();
    menu.addItem((i) => i.setTitle(L.parent || L.guest ? 'Delete layer…' : 'Delete map folder…').setIcon('trash').onClick(() => deleteLayer(id)));
    menu.showAtMouseEvent(evt);
  }

  /* ---------- side panel ---------- */
  function applySide() {
    $('.tm-side').hidden = !!S.sideHidden;
    $('.tm-btn-side').classList.toggle('is-on', !S.sideHidden);
  }
  function toggleSide() {
    S.sideHidden = !S.sideHidden;
    plugin.saveSoon();
    applySide();
    render();
    if (!ui.editing) viewport.focus();
  }
  applySide();

  /* ---------- tool panels: the icon strip at the left edge ---------- */
  // To add a tool: one more entry here. html() draws its panel, click(e) and menu(e) handle the mouse in it.
  const TOOLS = [
    { id: 'favorites', name: 'Favorites', icon: 'star', html: favoritesHTML, click: favoritesClick, menu: favoritesMenu },
    { id: 'actions', name: 'Action items', icon: 'list-checks', html: actionsHTML, click: actionsClick, menu: actionsMenu },
  ];
  const toolEl = $('.tm-tool'), railEl = $('.tm-rail');
  for (const t of TOOLS) {
    const b = railEl.createEl('button', { cls: 'clickable-icon', attr: { 'data-tool': t.id } });
    setIcon(b, t.icon);
  }
  let toolHtml = null;
  function renderTool() {
    const t = TOOLS.find((x) => x.id === S.tool);
    for (const b of railEl.children) {
      const x = TOOLS.find((y) => y.id === b.dataset.tool), on = x === t;
      b.classList.toggle('is-on', on);
      b.setAttribute('aria-expanded', String(on));
      b.setAttribute('aria-label', (on ? 'Hide ' : 'Show ') + x.name);
    }
    toolEl.hidden = !t;
    const h = t ? `<div class="tm-tool-head"><span>${esc(t.name)}</span><button class="clickable-icon" data-tool-close aria-label="Collapse">«</button></div><div class="tm-tool-body">${t.html()}</div>` : '';
    if (h === toolHtml) return;
    const top = toolEl.lastElementChild ? toolEl.lastElementChild.scrollTop : 0;
    toolEl.innerHTML = toolHtml = h;
    if (toolEl.lastElementChild) toolEl.lastElementChild.scrollTop = top;
  }
  function toggleTool(id) {
    S.tool = S.tool === id ? null : id;
    if (S.tool) S.lastTool = S.tool;
    plugin.saveSoon();
    renderTool();
    render();
  }
  railEl.addEventListener('click', (e) => { const b = e.target.closest('[data-tool]'); if (b) toggleTool(b.dataset.tool); });
  toolEl.addEventListener('click', (e) => {
    if (e.target.closest('[data-tool-close]')) { toggleTool(S.tool); return; }
    const t = TOOLS.find((x) => x.id === S.tool);
    if (t) t.click(e);
  });
  toolEl.addEventListener('contextmenu', (e) => {
    const t = TOOLS.find((x) => x.id === S.tool);
    if (t && t.menu) t.menu(e);
  });

  /* ---------- action items ---------- */
  // An action item: a note with an unchecked checkbox, or one marked "Return to", filtered by priority,
  // on this layer or also on its sublayers (the frames inside it, virtual ones too).
  let actSet = null, actList = [], actCounts = {};
  const actUid = Math.random().toString(36).slice(2, 8);
  const A = () => {
    const d = DEFAULTS.actions;
    if (!S.actions || typeof S.actions !== 'object') S.actions = {};
    for (const k of Object.keys(d)) if (S.actions[k] === undefined) S.actions[k] = Array.isArray(d[k]) ? [...d[k]] : d[k];
    return S.actions;
  };
  const openBoxes = (text) => taskLines(text || '').filter((i) => (text.split('\n')[i].match(TASK) || [])[2] === ' ').length;
  // Layers below lid, through its frames.
  function subtree(lid, out = new Set()) {
    if (out.has(lid)) return out;
    out.add(lid);
    for (const { L } of framesIn(lid)) subtree(L.id, out);
    return out;
  }
  function whyAction(n, a) {
    const why = [];
    if (a.boxes) { const k = openBoxes(n.text); if (k) why.push(k > 1 ? `${k} open checkboxes` : 'open checkbox'); }
    if (a.todo && n.status === 'todo') why.push('Return to');
    return why;
  }
  function computeActions() {
    actSet = null; actList = []; actCounts = {};
    if (S.tool !== 'actions' || !ui.layer || !model.layers[ui.layer]) return;
    const a = A(), layers = a.deep ? subtree(ui.layer) : new Set([ui.layer]);
    const hits = [];
    for (const n of Object.values(model.nodes)) {
      if (n.draft || !layers.has(n.layer)) continue;
      if (a.skipDone && (n.status === 'dead' || n.status === 'resolved')) continue;
      if (!a.prios.includes(n.priority || 'none')) continue;
      const why = whyAction(n, a);
      if (why.length) hits.push({ n, why });
    }
    actList = uniqNotes(hits.map((h) => h.n)).map((n) => hits.find((h) => h.n === n));
    const rank = (p) => ['high', 'medium', 'low'].indexOf(p) + 1 || 4;
    actList.sort((x, y) => rank(x.n.priority) - rank(y.n.priority) || (y.n.status === 'todo') - (x.n.status === 'todo') || y.n.touched - x.n.touched);
    if (a.highlight) actSet = new Set(hits.map((h) => h.n.id));
    for (const h of hits) actCounts[h.n.layer] = (actCounts[h.n.layer] || 0) + 1;
  }
  const actIn = (lid) => [...subtree(lid)].reduce((s, l) => s + (actCounts[l] || 0), 0);
  function actionsHTML() {
    if (!ui.layer) return '<div class="tm-empty-note">Open a map first.</div>';
    const a = A();
    const chk = (k, label) => `<label><input type="checkbox" data-act-opt="${k}"${a[k] ? ' checked' : ''}> ${label}</label>`;
    let h = `<div class="tm-act-opts">
      <div class="tm-act-h">Where</div>
      <label><input type="radio" name="tm-act-deep-${actUid}" data-act-deep="0"${a.deep ? '' : ' checked'}> This layer only</label>
      <label><input type="radio" name="tm-act-deep-${actUid}" data-act-deep="1"${a.deep ? ' checked' : ''}> This layer and its sublayers</label>
      <div class="tm-act-h">Counts as an action item</div>
      ${chk('boxes', 'Has an unchecked checkbox')}
      ${chk('todo', 'Marked “Return to”')}
      <div class="tm-act-h">Priority</div>
      <div class="tm-act-prios">${[...PRIOS, { key: 'none', label: 'Undefined' }].map((p) =>
        `<label class="tm-act-chip"><input type="checkbox" data-act-prio="${p.key}"${a.prios.includes(p.key) ? ' checked' : ''}><span class="dot pd-${p.key}"></span>${p.label}</label>`).join('')}</div>
      <div class="tm-act-h">Show</div>
      ${chk('skipDone', 'Leave out dead ends and resolved notes')}
      ${chk('highlight', 'Highlight on the map (others fade)')}
    </div>`;
    if (!a.boxes && !a.todo) return h + '<div class="tm-empty-note">Tick at least one kind of action item.</div>';
    h += `<div class="tm-act-sum">${actList.length ? `${actList.length} action item${actList.length > 1 ? 's' : ''}` : 'No action items here'}</div>`;
    let group = null;
    for (const { n, why } of actList) {
      const g = n.priority || 'none';
      if (g !== group) { group = g; h += `<div class="tm-act-group"><span class="dot pd-${g}"></span>${g === 'none' ? 'Undefined priority' : prioLabel(g)}</div>`; }
      const where = n.layer !== ui.layer ? layerName(n.layer) + ' · ' : '';
      h += `<div class="tm-fav tm-act-item${n.id === ui.sel ? ' on' : ''}" data-act-go="${esc(n.id)}" title="${esc(realOf(n.id))}"><span class="sdot sd-${n.status}"></span><span class="lt">${esc(snip(n.name || n.text, 60))}<span class="from">${esc(where + why.join(' · '))}</span></span></div>`;
    }
    return h;
  }
  function actionsClick(e) {
    const a = A(), t = e.target;
    if (t.matches('input[data-act-opt]')) a[t.dataset.actOpt] = t.checked;
    else if (t.matches('input[data-act-deep]')) a.deep = t.dataset.actDeep === '1';
    else if (t.matches('input[data-act-prio]')) {
      a.prios = a.prios.filter((p) => p !== t.dataset.actPrio);
      if (t.checked) a.prios.push(t.dataset.actPrio);
    } else {
      const it = t.closest('[data-act-go]');
      if (it) goTo(it.dataset.actGo);
      return;
    }
    plugin.saveSoon();
    render();
  }
  function actionsMenu(e) {
    const it = e.target.closest('[data-act-go]');
    if (!it) return;
    e.preventDefault();
    prioMenu([it.dataset.actGo], e);
  }

  /* ---------- favorites ---------- */
  // Kept in the plugin's settings as { path, map }: a note or a layer's folder, and the map it was on.
  const favs = () => (Array.isArray(S.favorites) ? S.favorites : (S.favorites = []));
  const isFav = (p) => favs().some((f) => f.path === p);
  const notePath = (n) => (n.virtual ? n.ref : n.id);
  function setFav(paths, on) {
    S.favorites = favs().filter((f) => !paths.includes(f.path) || (on && fileOf(f.path)));
    if (on) for (const path of paths) if (!isFav(path)) S.favorites.push({ path, map: mapFor(ui.layer) || null });
    plugin.saveSoon();
    renderTool();
  }
  function favItem(menu, paths) {
    if (!paths.length) return;
    const on = paths.every(isFav);
    menu.addItem((i) => i.setTitle(on ? 'Remove from favorites' : 'Add to favorites').setIcon(on ? 'star-off' : 'star').onClick(() => setFav(paths, !on)));
  }
  const favCard = (path) => { const id = cardFor(path); return id ? model.nodes[id] : null; };
  function favoritesHTML() {
    const L = ui.layer && model.layers[ui.layer], n = ui.sel && model.nodes[ui.sel];
    const add = (p, what) => (isFav(p) ? '' : `<button class="tm-fav-add" data-fav-add="${esc(p)}">☆ Add ${what}</button>`);
    let h = (L ? add(L.id, `layer “${esc(snip(L.name, 24))}”`) : '') + (n && !n.draft ? add(notePath(n), 'selected note') : '');
    const list = favs().map((f) => ({ ...f, file: fileOf(f.path) })).filter((f) => f.file);
    if (!list.length) return h + '<div class="tm-empty-note">Nothing here yet. Add this layer above, or right-click a note or a frame and choose “Add to favorites”.</div>';
    for (const { path, file } of list) {
      const dir = file instanceof TFolder, node = dir ? null : favCard(path);
      const on = dir ? path === ui.layer : n && notePath(n) === path;
      const mark = dir ? `<span class="swatch" style="background:${model.layers[path] ? layerColor(path) : 'var(--tm-muted)'}"></span>` : `<span class="sdot sd-${node ? node.status : 'parked'}"></span>`;
      const from = file.parent && file.parent.path !== '/' ? file.parent.path : 'vault root';
      h += `<div class="tm-fav${on ? ' on' : ''}" data-fav="${esc(path)}" title="${esc(path)}">${mark}<span class="lt">${esc(dir ? file.name : file.basename)}<span class="from">${dir ? 'Layer' : 'Note'} · ${esc(from)}</span></span><button class="clickable-icon" data-fav-x="${esc(path)}" aria-label="Remove from favorites">×</button></div>`;
    }
    return h;
  }
  function favoritesClick(e) {
    const a = e.target.closest('[data-fav-add]');
    if (a) { setFav([a.dataset.favAdd], true); return; }
    const x = e.target.closest('[data-fav-x]');
    if (x) { setFav([x.dataset.favX], false); return; }
    const f = e.target.closest('[data-fav]');
    if (f) openFav(f.dataset.fav);
  }
  function favoritesMenu(e) {
    const el = e.target.closest('[data-fav]');
    if (!el) return;
    e.preventDefault();
    const path = el.dataset.fav, list = favs();
    const shown = list.filter((f) => fileOf(f.path)), i = shown.findIndex((f) => f.path === path);
    const swap = (j) => {
      const a = list.indexOf(shown[i]), b = list.indexOf(shown[j]);
      [list[a], list[b]] = [list[b], list[a]];
      plugin.saveSoon();
      renderTool();
    };
    const menu = new Menu();
    if (i > 0) menu.addItem((m) => m.setTitle('Move up').setIcon('arrow-up').onClick(() => swap(i - 1)));
    if (i < shown.length - 1) menu.addItem((m) => m.setTitle('Move down').setIcon('arrow-down').onClick(() => swap(i + 1)));
    favItem(menu, [path]);
    menu.showAtMouseEvent(e);
  }
  // Go to a favorite. If it is on no open map, open the map it was added from, or else its own folder.
  async function openFav(path) {
    const file = fileOf(path), f = favs().find((x) => x.path === path);
    if (!file) return;
    if (ui.editing) await commitEdit();
    const dir = file instanceof TFolder;
    const there = () => (dir ? model.layers[path] : favCard(path));
    if (!there() && f && f.map && fileOf(f.map)) await openFolder(f.map);
    if (!there()) await openFolder(dir ? path : file.parent.path);
    if (!there()) { if (!dir) app.workspace.openLinkText(path, '', 'split'); return; }
    if (dir) { if (ui.layer !== path) await switchLayer(path); }
    else goTo(there().id);
    viewport.focus();
  }

  /* ---------- rendering ---------- */
  function render() {
    if (ui.editing || !ui.cam) {
      if (!ui.cam) renderLayers();
      return;
    }
    hidePeek();
    if (ui.sel && (!model.nodes[ui.sel] || model.nodes[ui.sel].layer !== ui.layer)) ui.sel = null;
    for (const id of ui.multi) if (!model.nodes[id] || model.nodes[id].layer !== ui.layer || model.nodes[id].draft) ui.multi.delete(id);
    if (ui.multi.size === 1 && !ui.sel) ui.sel = [...ui.multi][0];
    if (ui.multi.size < 2) ui.multi.clear();
    if (ui.selLink && !model.links[ui.selLink]) ui.selLink = null;
    computeActions();
    renderNodes();
    if (alignQueue.size) setTimeout(runAlignQueue, 0);
    renderOuter();
    renderFrames();
    renderEdges();
    renderInspector();
    renderPanel();
    renderTool();
    renderCrumbs();
    renderLayers();
    applyCam();
    $('.tm-empty').hidden = nodesIn().length > 0 || frameEntries.length > 0;
    $('.tm-btn-focus').classList.toggle('is-on', ui.focus);
    $('.tm-btn-tool').classList.toggle('is-on', ui.tool === 'select');
    viewport.classList.toggle('select-tool', ui.tool === 'select');
  }

  // Where a placed note really lives: its layer, or its folder outside the Thoughtmap.
  function homeOf(n) {
    const r = model.nodes[n.ref];
    if (r && !r.virtual) return layerPath(r.layer);
    const f = fileOf(n.id);
    return f && f.parent && f.parent.path !== '/' ? f.parent.path : 'vault root';
  }
  const cardSize = (n) => (n.w ? `width:${n.w}px;max-width:none;` : '');
  function renderNodes() {
    const t = Date.now();
    const fs = focusSet();
    const portals = {}, vias = {};
    for (const l of Object.values(model.links)) {
      const a = model.nodes[l.from], b = model.nodes[l.to];
      if (!a || !b) continue;
      if (a.layer === b.layer) {
        if (a.layer === ui.layer && l.kind === 'wormhole') {
          (portals[a.id] ||= []).push({ l, other: b });
          (portals[b.id] ||= []).push({ l, other: a });
        }
      } else {
        if (a.layer === ui.layer) (vias[a.id] ||= []).push({ l, other: b });
        if (b.layer === ui.layer) (vias[b.id] ||= []).push({ l, other: a });
      }
    }
    // A parent and child on different layers get tags pointing at each other.
    const famSeen = new Set();
    for (const n of Object.values(model.nodes)) {
      const p = n.parent && model.nodes[n.parent];
      if (!p || p.layer === n.layer) continue;
      if (n.layer === ui.layer) (vias[n.id] ||= []).push({ l: null, other: p, rel: '↰ ' });
      if (p.layer === ui.layer && !famSeen.has(p.id + '|' + n.layer)) {
        famSeen.add(p.id + '|' + n.layer);
        (vias[p.id] ||= []).push({ l: null, other: n, rel: '↳ ' });
      }
    }
    let html = '';
    for (const n of nodesIn()) {
      const p = pos(n);
      const days = (t - n.touched) / DAY;
      let style = `left:${p.x}px;top:${p.y}px;` + cardSize(n);
      if (n.status === 'parked') style += `opacity:${Math.max(0.45, 1 - (days / 30) * 0.55).toFixed(2)};`;
      const cls = ['tm-node', 's-' + n.status];
      if (n.id === ui.sel) cls.push('sel');
      if (ui.multi.has(n.id)) cls.push('msel');
      if (fs && !fs.has(n.id)) cls.push('dim');
      if (n.status === 'todo' && days > 7) cls.push('stale');
      if (!n.placed && !n.draft) cls.push('unplaced');
      if (n.virtual) cls.push('virtual');
      if (actSet) cls.push(actSet.has(n.id) ? 'act' : 'act-off');
      if (n.priority) cls.push('p-' + n.priority);
      html += `<div class="${cls.join(' ')}" data-id="${esc(n.id)}" style="${style}">`;
      if (n.priority) html += prioBadge(n);
      if (n.virtual) html += `<span class="tm-home" title="Placed here. The note lives in ${esc(homeOf(n))}">↗ ${esc(snip(homeOf(n), 28))}</span>`;
      if (n.status === 'todo') html += `<span class="tm-age" title="Waiting since ${fmt(n.touched)}">↩ ${ago(n.touched)}</span>`;
      const only = titlesOnly(n), md = only ? titleHtml(n) : mdHtml(n);
      if (only && webLinks(n.text).length) html += `<span class="tm-web" title="Open the web link in the browser">🌐</span>`;
      html += `<div class="tm-text${md ? ' md' : ''}"${n.h ? ` style="max-height:${n.h}px"` : ''}>${md || esc(only ? n.name : n.text)}</div>`;
      if (!n.draft) html += '<span class="tm-card-resize" title="Drag to resize the card"></span>';
      if (n.status === 'dead' && n.reason) html += `<div class="tm-reason">✕ ${esc(n.reason)}</div>`;
      if (vias[n.id]) {
        html += '<div class="tm-vias">' + vias[n.id].map(({ l, other, rel }) =>
          `<span class="tm-via${l && l.id === ui.selLink ? ' sel' : ''}" data-link="${l ? esc(l.id) : ''}" data-target="${esc(other.id)}" style="--c:${layerColor(other.layer)}" title="${rel ? (rel === '↰ ' ? 'Parent' : 'Children') + ' on ' + esc(layerPath(other.layer)) : esc(layerPath(other.layer))}"><i></i>${rel || ''}${esc(layerName(other.layer))}</span>`
        ).join('') + '</div>';
      }
      if (portals[n.id]) {
        html += '<div class="tm-portals">' + portals[n.id].map(({ l, other }) =>
          `<span class="tm-portal${l.id === ui.selLink ? ' sel' : ''}" data-link="${esc(l.id)}" data-target="${esc(other.id)}">◉</span>`).join('') + '</div>';
      }
      html += '</div>';
    }
    nodesEl.innerHTML = html;
    for (const el of nodesEl.children) sizes[el.dataset.id] = { w: el.offsetWidth, h: el.offsetHeight };
  }

  /* ---------- sublayer frames ---------- */
  function miniCardsHTML(lid) {
    let h = '';
    for (const n of Object.values(model.nodes)) {
      if (n.layer !== lid || n.draft) continue;
      const p = pos(n);
      const cls = ['tm-node', 'mini', 's-' + n.status];
      if (n.virtual) cls.push('virtual');
      if (n.status === 'todo' && (Date.now() - n.touched) / DAY > 7) cls.push('stale');
      if (actSet) cls.push(actSet.has(n.id) ? 'act' : 'act-off');
      if (n.priority) cls.push('p-' + n.priority);
      const only = titlesOnly(n), md = only ? titleHtml(n) : mdHtml(n);
      h += `<div class="${cls.join(' ')}" data-id="${esc(n.id)}" style="left:${p.x}px;top:${p.y}px;${cardSize(n)}">` + (n.priority ? prioBadge(n) : '') +
        (n.status === 'todo' ? `<span class="tm-age">↩ ${ago(n.touched)}</span>` : '') +
        `<div class="tm-text${md ? ' md' : ''}"${n.h ? ` style="max-height:${n.h}px"` : ''}>${md || esc(only ? n.name : n.text)}</div></div>`;
    }
    return h;
  }
  // On a virtual sublayer's frame: where its folder really is.
  const homeTag = (id) => {
    const i = id.lastIndexOf('/');
    return `<span class="lk" title="The folder lives in ${esc(i > 0 ? id.slice(0, i) : 'the vault root')}">↗ ${esc(snip(i > 0 ? id.slice(0, i) : 'vault root', 28))}</span>`;
  };
  function framesHTML(lid, depth, here = null) {
    if (depth + 1 > MAX_FRAME_DEPTH) return '';
    let h = '';
    for (const { L, fr } of framesIn(lid)) {
      if (L.id === here) {
        // The sublayer we are in: just its outline, its cards are the live ones.
        h += `<div class="tm-frame here${fr.linked ? ' linked' : ''}" data-frame="${esc(L.id)}" data-in="${esc(lid)}" style="--c:${layerColor(L.id)}">` +
          `<div class="tm-frame-head"><span class="swatch"></span><span class="fn">${esc(L.name)}</span>${fr.linked ? homeTag(L.id) : ''}</div><div class="tm-frame-inner"></div></div>`;
        continue;
      }
      if (depth > 0 && flag(L.id, 'tm-hide')) continue;
      const closed = flag(L.id, 'tm-closed'), count = closed ? deepCount(L.id) : ownCount(L.id);
      const subs = framesIn(L.id).length, hid = closed ? 0 : hiddenCount(L.id);
      h += `<div class="tm-frame${fr.linked ? ' linked' : ''}${closed ? ' closed' : ''}" data-frame="${esc(L.id)}" data-in="${esc(lid)}" style="--c:${layerColor(L.id)}">` +
        `<div class="tm-frame-head" title="${esc(fr.linked ? `Virtual sublayer: the folder ${L.id}` : layerPath(L.id))} · drag to move · double-click to enter · right-click for more">` +
        `<span class="swatch"></span><span class="fn">${esc(L.name)}</span>${fr.linked ? homeTag(L.id) : ''}` +
        (actSet && actIn(L.id) ? `<span class="tm-act-cnt" title="Action items in this sublayer and below">☐ ${actIn(L.id)}</span>` : '') +
        `<span class="cnt"${hid ? ' title="Open this layer to see them"' : ''}>${hid ? `${hid} hidden` : `${count}${subs && !closed ? ` · ${subs} sub` : ''}`}</span></div>` +
        `<div class="tm-frame-inner"><svg class="tm-edges" width="1" height="1" data-l="${esc(L.id)}"><g></g></svg>` +
        (closed ? '' : (cardsHidden(L.id, depth + 1) ? '' : miniCardsHTML(L.id)) + framesHTML(L.id, depth + 1)) + '</div>' +
        (count || subs || closed ? '' : '<div class="tm-frame-empty">Drag cards here</div>') +
        (closed ? '' : '<div class="tm-frame-corner" title="Drag to scale the frame"></div>') + '</div>';
    }
    return h;
  }
  // Position frames (sizes depend on measured cards) and record where each one is in world space.
  function layoutFrames(container, lid, depth, M, chain, out) {
    for (const el of container.querySelectorAll(':scope > .tm-frame')) {
      const L = model.layers[el.dataset.frame], fr = L && L.frames[lid];
      if (!fr) continue;
      const r = frameRect(L.id, fr, el.classList.contains('here') ? 0 : depth + 1);
      el.style.left = r.x + 'px'; el.style.top = r.y + 'px';
      el.style.width = r.w + 'px'; el.style.height = r.h + 'px';
      const inner = el.querySelector(':scope > .tm-frame-inner');
      inner.style.transform = `translate(${fr.x - r.x}px, ${fr.y - r.y}px) scale(${fr.k})`;
      const MC = { fx: M.fx + fr.x * M.k, fy: M.fy + fr.y * M.k, k: M.k * fr.k };
      out.push({
        layer: L.id, parent: lid, depth: depth + 1, el, M: MC, chain: [...chain, lid], linked: fr.linked, bare: flag(L.id, 'tm-closed') || cardsHidden(L.id, depth + 1),
        rect: { x: M.fx + r.x * M.k, y: M.fy + r.y * M.k, w: r.w * M.k, h: r.h * M.k },
      });
      layoutFrames(inner, L.id, depth + 1, MC, [...chain, lid], out);
    }
  }
  function layoutAll() {
    const out = [];
    if (ui.layer) layoutFrames(framesEl, ui.layer, 0, IDM, [], out);
    frameEntries = out;
  }
  function renderOuter() {
    outer = null;
    const pid = ui.layer && exitTarget();
    const fr = pid && model.layers[ui.layer].frames[pid];
    if (!fr) { outerEl.hidden = true; outerEl.innerHTML = ''; return; }
    const M = { fx: -fr.x / fr.k, fy: -fr.y / fr.k, k: 1 / fr.k };
    outerEl.hidden = false;
    outerEl.innerHTML = `<div class="tm-outer-inner" style="transform:translate(${M.fx}px, ${M.fy}px) scale(${M.k})">` +
      `<svg class="tm-edges" width="1" height="1" data-l="${esc(pid)}"><g></g></svg>` +
      miniCardsHTML(pid) + framesHTML(pid, 0, ui.layer) + '</div>';
    const inner = outerEl.firstElementChild;
    for (const el of inner.querySelectorAll('.tm-node')) sizes[el.dataset.id] = { w: el.offsetWidth, h: el.offsetHeight };
    for (const svg of inner.querySelectorAll('svg[data-l]')) if (svg.dataset.l === pid || (!flag(svg.dataset.l, 'tm-closed') && !cardsHidden(svg.dataset.l, 1))) svg.firstElementChild.innerHTML = edgesHTML(svg.dataset.l, false);
    layoutFrames(inner, pid, 0, M, [], []);
    const r = frameRect(ui.layer, fr, 0);
    // In here the layer shows everything, so it can be larger than its frame on the level above: leave out neighbours it would cover.
    for (const el of inner.children) {
      if (el.matches('.here, svg')) continue;
      const x = el.offsetLeft, y = el.offsetTop;
      if (x < r.x + r.w && r.x < x + el.offsetWidth && y < r.y + r.h && r.y < y + el.offsetHeight) el.style.visibility = 'hidden';
    }
    outer = { layer: pid, M, rect: { x: M.fx + r.x * M.k, y: M.fy + r.y * M.k, w: r.w * M.k, h: r.h * M.k } };
  }
  function renderFrames() {
    framesEl.innerHTML = ui.layer ? framesHTML(ui.layer, 0) : '';
    for (const el of framesEl.querySelectorAll('.tm-node')) sizes[el.dataset.id] = { w: el.offsetWidth, h: el.offsetHeight };
    for (const svg of framesEl.querySelectorAll('svg[data-l]')) if (!flag(svg.dataset.l, 'tm-closed') && !cardsHidden(svg.dataset.l, 1)) svg.firstElementChild.innerHTML = edgesHTML(svg.dataset.l, false);
    layoutAll();
  }

  function lineagePath(a, b) {
    if (b.x - b.w / 2 > a.x + a.w / 2 - 10) {
      const x1 = a.x + a.w / 2, x2 = b.x - b.w / 2, k = Math.max(24, (x2 - x1) / 2);
      return `M${x1},${a.y} C${x1 + k},${a.y} ${x2 - k},${b.y} ${x2},${b.y}`;
    }
    if (b.x + b.w / 2 < a.x - a.w / 2 + 10) {
      const x1 = a.x - a.w / 2, x2 = b.x + b.w / 2, k = Math.max(24, (x1 - x2) / 2);
      return `M${x1},${a.y} C${x1 - k},${a.y} ${x2 + k},${b.y} ${x2},${b.y}`;
    }
    const down = b.y > a.y;
    const y1 = down ? a.y + a.h / 2 : a.y - a.h / 2;
    const y2 = down ? b.y - b.h / 2 : b.y + b.h / 2;
    const k = Math.max(20, Math.abs(y2 - y1) / 2) * (down ? 1 : -1);
    return `M${a.x},${y1} C${a.x},${y1 + k} ${b.x},${y2 - k} ${b.x},${y2}`;
  }

  function renderEdges() {
    edgeLayer.innerHTML = edgesHTML(ui.layer, true) + crossEdgesHTML();
  }
  // Lines between cards that are on screen but on different layers (a layer and its frames).
  function crossEdgesHTML() {
    const drawn = (n) => !!mapOf(n.layer) && (n.layer === ui.layer || !(frameEntries.find((x) => x.layer === n.layer) || {}).bare);
    const wc = (n) => {
      const M = mapOf(n.layer), c = center(n);
      return { x: M.fx + c.x * M.k, y: M.fy + c.y * M.k, w: c.w * M.k, h: c.h * M.k };
    };
    let h = '';
    for (const n of Object.values(model.nodes)) {
      const p = n.parent && model.nodes[n.parent];
      if (!p || p.layer === n.layer || !drawn(n) || !drawn(p)) continue;
      h += `<path class="tm-edge lineage cross" d="${lineagePath(wc(p), wc(n))}"/>`;
    }
    for (const l of Object.values(model.links)) {
      const a = model.nodes[l.from], b = model.nodes[l.to];
      if (!a || !b || a.layer === b.layer || !drawn(a) || !drawn(b)) continue;
      const p1 = wc(a), p2 = wc(b);
      const s = edgePoint(p1, p2.x, p2.y), t = edgePoint(p2, p1.x, p1.y);
      h += `<path class="tm-edge cross-link" d="M${s.x},${s.y} L${t.x},${t.y}"/>`;
    }
    return h;
  }
  // Lineage lines and strong/loose links within one layer, in that layer's own coordinates.
  function edgesHTML(lid, main) {
    const fs = main ? focusSet() : null;
    let h = '';
    for (const n of Object.values(model.nodes)) {
      if (n.layer !== lid) continue;
      const p = n.parent && model.nodes[n.parent];
      if (!p || p.layer !== lid) continue;
      const dim = fs && !(fs.has(n.id) && fs.has(p.id)) ? ' dim' : '';
      h += `<path class="tm-edge lineage${n.tangent ? ' tangent' : ''}${dim}" d="${lineagePath(center(p), center(n))}"/>`;
    }
    for (const l of Object.values(model.links)) {
      if (l.kind === 'wormhole') continue;
      const from = model.nodes[l.from], to = model.nodes[l.to];
      if (!from || !to || from.layer !== lid || to.layer !== lid) continue;
      const a = center(from), b = center(to);
      const p1 = edgePoint(a, b.x, b.y), p2 = edgePoint(b, a.x, a.y);
      const mx = (p1.x + p2.x) / 2, my = (p1.y + p2.y) / 2;
      const dx = p2.x - p1.x, dy = p2.y - p1.y, len = Math.hypot(dx, dy) || 1;
      const off = Math.min(40, len * 0.12);
      const cx = mx - (dy / len) * off, cy = my + (dx / len) * off;
      const d = `M${p1.x},${p1.y} Q${cx},${cy} ${p2.x},${p2.y}`;
      const dim = fs && !(fs.has(l.from) && fs.has(l.to)) ? ' dim' : '';
      const sel = main && l.id === ui.selLink ? ' sel' : '';
      if (main) h += `<path class="tm-hit" data-link="${esc(l.id)}" d="${d}"/>`;
      h += `<path class="tm-edge ${l.kind}${sel}${dim}" d="${d}"${l.kind === 'strong' ? ' marker-end="url(#tm-arrow)"' : ''}/>`;
      if (l.label) {
        const lx = 0.25 * p1.x + 0.5 * cx + 0.25 * p2.x, ly = 0.25 * p1.y + 0.5 * cy + 0.25 * p2.y;
        h += `<text class="tm-edge-label${dim}" x="${lx}" y="${ly - 4}" text-anchor="middle">${esc(l.label)}</text>`;
      }
    }
    return h;
  }

  function renderCrumbs() {
    const el = $('.tm-crumbs');
    // The layer path: click a level to go there; the last one is where you are.
    const head = ui.layer ? layerChain(ui.layer).map((L) =>
      `<span class="tm-ltag tm-crumb-layer${L.id === ui.layer ? ' cur' : ''}" data-layer="${esc(L.id)}" style="--c:${layerColor(L.id)}">${esc(L.name)}</span>`
    ).join('<span class="sep">›</span>') : '';
    if (!ui.sel || !model.nodes[ui.sel]) { el.innerHTML = head; return; }
    el.innerHTML = head + ' ' + ancestors(ui.sel).map((n) =>
      `<a data-goto="${esc(n.id)}" class="${n.id === ui.sel ? 'cur' : ''}" title="${esc(n.text)}">${esc(snip(n.text, 32))}</a>`
    ).join('<span class="sep">›</span>');
  }

  function renderLayers() {
    // One tab per open map (sublayers are reached by zooming, the path at the top, or search).
    const roots = openRoots().filter((r) => model.layers[r]);
    const counts = {};
    for (const n of Object.values(model.nodes)) {
      if (n.virtual || n.draft) continue;
      const r = roots.find((x) => isInside(n.layer, x));
      if (r) counts[r] = (counts[r] || 0) + 1;
    }
    const cur = mapFor(ui.layer);
    if (cur && ui.layer) S.last[cur] = ui.layer;
    // Each tab is named after the layer you are on (or were last on) inside that map.
    const sig = roots.map((r) => r + '>' + (r === cur ? ui.layer : tabTarget(r)) + ':' + (counts[r] || 0)).join('|') + '#' + cur;
    const bar = $('.tm-layers');
    if (bar.dataset.sig === sig) return finishLayers();
    bar.dataset.sig = sig;
    bar.innerHTML = roots.map((r) => {
      const at = model.layers[r === cur ? ui.layer : tabTarget(r)] || model.layers[r];
      const deep = at.id !== r;
      const subs = Object.keys(model.layers).filter((l) => l !== r && isInside(l, r)).length;
      const where = fileOf(r).parent && fileOf(r).parent.path !== '/' ? fileOf(r).parent.path + '/' : '';
      return `<button class="tm-layer-tab${r === cur ? ' on' : ''}" data-layer="${esc(r)}" style="--c:${layerColor(at.id)}" title="${esc(where + layerPath(at.id))}${subs ? ` · map with ${subs} sublayer${subs > 1 ? 's' : ''}` : ''}${deep ? ' · click again for the top of the map' : ''} · right-click for more · drop a card here to move it"><span class="swatch"></span>${deep ? `<span class="tm-tab-up">${esc(model.layers[r].name)} ›</span>` : ''}<span class="tm-tab-name">${esc(at.name)}</span><span class="cnt">${counts[r] || 0}</span>${roots.length > 1 ? `<span class="tm-tab-x" data-close="${esc(r)}" title="Close this map (the folder and notes stay)">×</span>` : ''}</button>`;
    }).join('');
    finishLayers();
  }
  function finishLayers() {
    const onTab = $('.tm-layer-tab.on');
    if (onTab) onTab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    $('.tm-layer-label').textContent = ui.layer ? layerPath(ui.layer) : '';
    if (ui.layer) viewport.style.setProperty('--tm-layer', layerColor(ui.layer));
  }

  function statusButtons(n) {
    return '<div class="tm-statuses">' + STATUSES.map((st, i) =>
      `<button data-status="${st.key}" class="${n.status === st.key ? 'on' : ''}" title="Key ${i + 1}"><span class="dot sd-${st.key}"></span>${st.label}</button>`
    ).join('') + '</div>';
  }
  // Priority buttons in the side panel (current: a key, null = none, undefined = mixed selection).
  function prioButtons(cur) {
    return '<div class="tm-statuses tm-prios"><span class="tm-prios-l">Priority</span>' + [...PRIOS, { key: '', label: 'None' }].map((p) =>
      `<button data-prio="${p.key}" class="${cur !== undefined && (cur || '') === p.key ? 'on' : ''}">${p.key ? `<span class="dot pd-${p.key}"></span>` : ''}${p.label}</button>`).join('') + '</div>';
  }
  const prioBadge = (n) => `<span class="tm-prio pd-${n.priority}" title="Priority: ${prioLabel(n.priority)}">${prioLabel(n.priority)}</span>`;
  function kindControl(l) {
    if (isVia(l)) return '<span class="tm-ltag" style="--c:var(--tm-worm)">via</span>';
    return `<select data-kind="${esc(l.id)}" class="dropdown">` + KINDS.map((k) =>
      `<option value="${k}"${l.kind === k ? ' selected' : ''}>${KIND_NAMES[k]}</option>`).join('') + '</select>';
  }

  function renderInspector() {
    const el = $('.tm-inspector');
    const l = ui.selLink && model.links[ui.selLink];
    if (l) {
      const a = model.nodes[l.from], b = model.nodes[l.to];
      const via = isVia(l);
      el.innerHTML = `<h4>${via ? 'Via' : 'Link'}</h4>
        <div class="tm-meta"><a data-goto="${esc(a.id)}">${esc(snip(a.text, 30))}</a> ${via ? ltag(a.layer) : ''} ${l.kind === 'strong' && !via ? '→' : '↔'} <a data-goto="${esc(b.id)}">${esc(snip(b.text, 30))}</a> ${via ? ltag(b.layer) : ''}</div>
        <div class="tm-row">${kindControl(l)}<button data-del-link="${esc(l.id)}">Remove</button></div>
        <div class="tm-row"><input type="text" data-label="${esc(l.id)}" placeholder="Why are these connected?" value="${esc(l.label)}"></div>`;
      return;
    }
    if (ui.multi.size > 1) {
      const ns = [...ui.multi].map((id) => model.nodes[id]).filter(Boolean);
      const common = ns.every((x) => x.status === ns[0].status) ? ns[0] : { status: null };
      el.innerHTML = `<h4>${ns.length} thoughts selected</h4>
        ${statusButtons(common)}
        ${prioButtons(ns.every((x) => x.priority === ns[0].priority) ? ns[0].priority : undefined)}
        <div class="tm-row"><button data-act="sel-menu" class="mod-cta">Move to…</button><button data-act="sel-clear">Clear</button></div>
        <ul class="tm-sel-list">${ns.map((x) => `<li data-goto="${esc(x.id)}"><span class="sdot sd-${x.status}"></span>${esc(snip(x.text, 40))}</li>`).join('')}</ul>
        <div class="tm-empty-note">Drag one to move them all, drop into a frame to move them into that sublayer, or right-click for options. Ctrl+click adds or removes.</div>`;
      return;
    }
    const n = ui.sel && model.nodes[ui.sel];
    if (!n) { el.innerHTML = ''; return; }
    const items = linksOf(n.id).map((x) => {
      const other = model.nodes[x.from === n.id ? x.to : x.from];
      return `<li data-link-row="${esc(x.id)}" class="${x.id === ui.selLink ? 'sel' : ''}">
        <span class="sdot sd-${other.status}"></span>
        <span class="tgt" data-goto="${esc(other.id)}" title="${esc(other.text)}">${esc(snip(other.text, 32))}${x.label ? ` <span class="lbl">— ${esc(x.label)}</span>` : ''}</span>
        ${other.layer !== ui.layer ? ltag(other.layer) : ''}${kindControl(x)}<button class="x" data-del-link="${esc(x.id)}" title="Remove link">×</button></li>`;
    }).join('');
    el.innerHTML = `<h4>Thought <button class="tm-open" data-act="open" title="Open the note (O)">Open note</button></h4>
      <div class="tm-ins-text">${esc(snip(n.text, 220))}</div>
      ${statusButtons(n)}
      ${prioButtons(n.priority)}
      ${n.status === 'dead' ? `<div class="tm-row"><input type="text" data-reason="${esc(n.id)}" placeholder="Why was this a dead end?" value="${esc(n.reason)}"></div>` : ''}
      ${n.virtual ? `<div class="tm-row tm-placed-row"><span>Placed here · lives in <b>${esc(homeOf(n))}</b></span><button data-act="unplace">Take off layer</button></div>` : ''}
      ${webLinks(n.text).length ? `<div class="tm-weblinks">${webLinks(n.text).map((u) => `<div class="tm-weblink"><span class="u" title="${esc(u)}">🌐 ${esc(shortUrl(u))}</span><button data-web-open="${esc(u)}">Open</button><button data-web-copy="${esc(u)}">Copy</button></div>`).join('')}</div>` : ''}
      <div class="tm-meta">${esc(realOf(n.id))}<br>Created ${fmt(n.created)} · touched ${ago(n.touched)} ago${n.tangent ? ' · tangent' : ''}${n.placed ? '' : ' · no position yet: drag it to save one'}</div>
      <h4>Links</h4>
      ${items ? `<ul class="tm-links">${items}</ul>` : '<div class="tm-empty-note">None yet. <kbd>S</kbd> strong · <kbd>L</kbd> loose · <kbd>W</kbd> wormhole · <kbd>V</kbd> via</div>'}
      ${traceHTML(n)}`;
  }
  // "Appears on" plus every connected note, each with the layers where it has a card.
  function traceHTML(n) {
    const path = realOf(n.id);
    const chips = (p) => cardsOf(p).map((id) => {
      const c = model.nodes[id];
      return `<span class="tm-ltag tm-chip${c.layer === ui.layer ? ' here' : ''}${c.virtual ? ' placed' : ''}" data-goto="${esc(id)}" style="--c:${layerColor(c.layer)}" title="${c.virtual ? 'Placed on ' : 'Lives on '}${esc(layerPath(c.layer))}">${esc(layerName(c.layer))}</span>`;
    }).join('');
    const where = cardsOf(path).length > 1 || n.virtual
      ? `<div class="tm-trace-where"><span class="lbl">Appears on</span>${chips(path)}</div>` : '';
    const REL = { parent: '↰ parent', child: '↳ child', 'links to': '→ links to', 'linked from': '← linked from' };
    const conns = connectionsOf(path);
    const rows = conns.map((c) => {
      const t = model.notes && model.notes[c.path];
      const f = app.vault.getAbstractFileByPath(c.path);
      const name = t ? snip(t.text, 60) : f ? f.basename : c.path;
      const rel = c.rel === 'link' ? (KIND_NAMES[c.kind] || c.kind).toLowerCase() + ' link' : REL[c.rel] || c.rel;
      const ch = chips(c.path);
      return `<li data-trace="${esc(c.path)}"><span class="rel">${esc(rel)}</span>` +
        `<span class="tgt" title="${esc(c.path)}">${esc(name)}${c.label ? ` <span class="lbl">— ${esc(c.label)}</span>` : ''}</span>` +
        (ch || '<span class="tm-chip off" title="Not on the Thoughtmap: click to open the note">note</span>') + '</li>';
    }).join('');
    return `<h4>Connections <span class="tm-count">${conns.length}</span></h4>${where}` +
      (rows ? `<ul class="tm-trace">${rows}</ul><div class="tm-empty-note">Click a row to go to that note's card (on this layer if it has one). Click a layer to go to that card. <kbd>F</kbd> highlights all of them here.</div>`
        : '<div class="tm-empty-note">No connections yet.</div>');
  }
  // Go to a connected note: its card on this layer, else its first card, else open the note.
  function traceTo(path) {
    const id = cardFor(path);
    if (id) { goTo(id); return; }
    const f = app.vault.getAbstractFileByPath(path);
    if (f instanceof TFile) app.workspace.getLeaf('split').openFile(f);
  }

  function renderPanel() {
    for (const b of root.querySelectorAll('.tm-tabs button')) b.classList.toggle('on', b.dataset.tab === ui.tab);
    if (ui.tab === 'view') { renderContext(); return; }
    ctxEls.clear();
    if (ui.tab === 'loops') {
      const byAge = (a, b) => a.touched - b.touched;
      const all = uniqNotes(Object.values(model.nodes).filter((n) => !n.draft));
      const todo = all.filter((n) => n.status === 'todo').sort(byAge);
      const parked = all.filter((n) => n.status === 'parked').sort(byAge);
      const row = (n) => {
        const p = n.parent && model.nodes[n.parent];
        const stale = n.status === 'todo' && Date.now() - n.touched > 7 * DAY ? ' stale' : '';
        return `<div class="tm-loop${stale}" data-goto="${esc(n.id)}"><span class="sdot sd-${n.status}"></span>
          <span class="lt">${esc(snip(n.text, 80))}<span class="from">${n.layer !== ui.layer ? ltag(n.layer) + ' ' : ''}${p ? 'from: ' + esc(snip(p.text, 36)) : 'root thought'}</span></span>
          <span class="la" title="Untouched since ${fmt(n.touched)}">${ago(n.touched)}</span></div>`;
      };
      panel.innerHTML =
        `<div class="tm-group">Return to (${todo.length}) · all layers</div>` +
        (todo.length ? todo.map(row).join('') : '<div class="tm-empty-note">Nothing waiting. Press <kbd>3</kbd> on a thought, or <kbd>T</kbd> to capture a tangent.</div>') +
        `<div class="tm-group">Parked (${parked.length})</div>` +
        (parked.length ? parked.map(row).join('') : '<div class="tm-empty-note">No parked thoughts.</div>');
      return;
    }
    const marks = {};
    for (const l of Object.values(model.links)) {
      if (l.kind === 'wormhole' || isVia(l)) { marks[l.from] = (marks[l.from] || 0) + 1; marks[l.to] = (marks[l.to] || 0) + 1; }
    }
    const byCreated = (a, b) => a.created - b.created;
    const out = [];
    const seen = new Set();
    const walk = (n, depth) => {
      if (seen.has(n.id)) return;
      seen.add(n.id);
      out.push(`<div class="tm-tree-row s-${n.status}${n.id === ui.sel ? ' cur' : ''}" data-goto="${esc(n.id)}" style="padding-left:${6 + depth * 14}px">
        <span class="sdot sd-${n.status}"></span><span class="tt" title="${esc(n.text)}">${esc(snip(n.text, 60))}</span>
        ${marks[n.id] ? `<span class="worm">◉${marks[n.id]}</span>` : ''}<span class="td">${ago(n.created)}</span></div>`);
      kids(n.id).sort(byCreated).forEach((c) => walk(c, depth + 1));
    };
    roots().sort(byCreated).forEach((r) => walk(r, 0));
    panel.innerHTML = `<div class="tm-group">${esc(layerName(ui.layer))}</div>` + (out.length ? out.join('') : '<div class="tm-empty-note">No thoughts on this layer yet.</div>');
  }

  /* ---------- In view: a feed that follows the camera ---------- */
  const ctxEls = new Map();
  let ctxRaf = 0;
  function scheduleContext() {
    if (ctxRaf || restTimer || ui.tab !== 'view') return;
    ctxRaf = requestAnimationFrame(() => { ctxRaf = 0; if (ui.tab === 'view' && ui.cam) renderContext(); });
  }
  function resetContext() {
    ctxEls.clear();
    const list = panel.querySelector('.tm-ctx-list');
    if (list) list.innerHTML = '';
  }
  function visibleInOrder() {
    const r = viewport.getBoundingClientRect();
    const c = ui.cam;
    const x1 = -c.x / c.z, y1 = -c.y / c.z, x2 = (r.width - c.x) / c.z, y2 = (r.height - c.y) / c.z;
    const inView = (n) => {
      const z = size(n.id), p = pos(n);
      return p.x + z.w > x1 && p.x < x2 && p.y + z.h > y1 && p.y < y2;
    };
    const out = [];
    const seen = new Set();
    const walk = (n, depth) => {
      if (seen.has(n.id)) return;
      seen.add(n.id);
      if (inView(n)) out.push({ n, depth });
      for (const k of kids(n.id)) walk(k, depth + 1);
    };
    for (const r0 of roots()) walk(r0, 0);
    return out;
  }
  function ctxItemHTML(n) {
    const p = n.parent && model.nodes[n.parent];
    const ls = linksOf(n.id);
    const vias = ls.filter(isVia).map((l) => model.nodes[l.from === n.id ? l.to : l.from].layer);
    const worms = ls.filter((l) => !isVia(l) && l.kind === 'wormhole').length;
    const meta = [
      p ? '↳ ' + esc(snip(p.text, 32)) : 'root',
      n.status === 'todo' ? `<span class="tm-c-todo">↩ waiting ${ago(n.touched)}</span>` : '',
      worms ? `<span class="tm-c-worm">◉ ${worms}</span>` : '',
      ...vias.map(ltag),
    ].filter(Boolean).join(' · ');
    const md = mdHtml(n);
    return `<div class="ct${md ? ' md' : ''}">${md || esc(n.text)}</div>` +
      (n.status === 'dead' && n.reason ? `<div class="cr">✕ ${esc(n.reason)}</div>` : '') +
      `<div class="cm">${meta}</div>`;
  }
  function renderContext() {
    let list = panel.querySelector('.tm-ctx-list');
    if (!list) {
      panel.innerHTML = '<div class="tm-ctx-head"></div><div class="tm-ctx-list"></div><div class="tm-ctx-far"></div>';
      list = panel.querySelector('.tm-ctx-list');
      ctxEls.clear();
    }
    const vis = visibleInOrder();
    const total = nodesIn().length;
    const visIds = new Set(vis.map((v) => v.n.id));
    panel.querySelector('.tm-ctx-head').textContent = !total ? 'No thoughts on this layer yet.'
      : vis.length ? `In view: ${vis.length} of ${total} on ${layerName(ui.layer)}` : 'Nothing in view. Press Home to fit everything.';
    for (const [id, el] of ctxEls) {
      if (!visIds.has(id)) {
        ctxEls.delete(id);
        el.classList.add('leaving');
        setTimeout(() => el.remove(), 240);
      }
    }
    const minDepth = vis.length ? Math.min(...vis.map((v) => v.depth)) : 0;
    const added = [];
    let prev = null;
    for (const { n, depth } of vis) {
      let el = ctxEls.get(n.id);
      if (!el) {
        el = createDiv();
        el.dataset.goto = n.id;
        ctxEls.set(n.id, el);
        added.push(el);
      }
      const html = ctxItemHTML(n);
      if (el._html !== html) { el.innerHTML = html; el._html = html; }
      el.className = `tm-ctx-item s-${n.status}${n.virtual ? ' virtual' : ''}${n.id === ui.sel ? ' cur' : ''}${added.includes(el) ? ' entering' : ''}`;
      el.style.marginLeft = Math.min(5, depth - minDepth) * 10 + 'px';
      let want = prev ? prev.nextElementSibling : list.firstElementChild;
      while (want && want.classList.contains('leaving')) want = want.nextElementSibling;
      if (el !== want) list.insertBefore(el, want);
      prev = el;
    }
    if (added.length) {
      void list.offsetHeight;
      for (const el of added) el.classList.remove('entering');
    }
    const far = [];
    const seenFar = new Set();
    for (const { n } of vis) {
      for (const l of linksOf(n.id)) {
        const o = model.nodes[l.from === n.id ? l.to : l.from];
        if (!o || visIds.has(o.id) || seenFar.has(o.id)) continue;
        seenFar.add(o.id);
        far.push({ o, kind: isVia(l) ? 'via' : l.kind });
      }
    }
    const sym = { strong: '→', loose: '⋯', wormhole: '◉', via: '⊚' };
    const farHTML = far.length ? `<div class="tm-group">Connected beyond view (${far.length})</div>` + far.map(({ o, kind }) =>
      `<div class="tm-far" data-goto="${esc(o.id)}" title="${esc(o.text)}"><span class="k ${kind}">${sym[kind]}</span><span class="ft">${esc(snip(o.text, 60))}</span>${o.layer !== ui.layer ? ltag(o.layer) : ''}</div>`).join('') : '';
    const farEl = panel.querySelector('.tm-ctx-far');
    if (farEl._html !== farHTML) { farEl.innerHTML = farHTML; farEl._html = farHTML; }
  }
  panel.addEventListener('mouseover', (e) => {
    const g = e.target.closest('.tm-ctx-item');
    nodesEl.querySelectorAll('.hl').forEach((x) => x.classList.remove('hl'));
    if (g) { const el = nodesEl.querySelector(`[data-id="${CSS.escape(g.dataset.goto)}"]`); if (el) el.classList.add('hl'); }
  });
  panel.addEventListener('mouseleave', () => nodesEl.querySelectorAll('.hl').forEach((x) => x.classList.remove('hl')));

  /* ---------- banners, notices, peek, prompts ---------- */
  const banners = {};
  function setBanner(key, html) {
    if (html) banners[key] = html; else delete banners[key];
    const k = ['linking', 'resume'].find((x) => banners[x]);
    const b = $('.tm-banner');
    b.hidden = !k;
    if (k) { b.className = 'tm-banner ' + k; b.innerHTML = banners[k]; }
  }
  const toast = (msg) => new Notice(msg, 2500);
  let peekEl = null;
  function hidePeek() { if (peekEl) { peekEl.remove(); peekEl = null; } }
  const ask = (label, value = '', placeholder = '') => new Promise((r) => new AskModal(app, label, value, placeholder, r).open());
  const confirmBox = (text, okText) => new Promise((r) => new ConfirmModal(app, text, okText, r).open());

  /* ---------- creating and editing thoughts ---------- */
  function childSlot(pid) {
    const p = model.nodes[pid], ps = size(pid);
    const ks = kids(pid);
    if (!ks.length) return { x: Math.round(p.x + ps.w + 70), y: Math.round(p.y) };
    const last = ks[ks.length - 1];
    const bottom = Math.max(...ks.map((k) => k.y + size(k.id).h));
    return { x: Math.round(last.x), y: Math.round(bottom + 16) };
  }
  function viewCenter() {
    const r = viewport.getBoundingClientRect();
    return toWorld(r.left + r.width / 2 - 80, r.top + r.height / 2 - 20);
  }
  function newDraft(props, placeholder) {
    const id = 'draft:' + Math.random().toString(36).slice(2, 10);
    const t = Date.now();
    const d = { id, draft: true, text: '', status: 'active', reason: '', created: t, touched: t, tangent: false, placed: true, parent: null, ...props };
    d.x = Math.round(d.x); d.y = Math.round(d.y);
    if (autoAlign() && d.layer) {
      const p = freeSpot(d.x, d.y, 240, 44, obstacles(d.layer, new Set()));
      if (p) { d.x = p.x; d.y = p.y; }
    }
    drafts.set(id, d);
    model.nodes[id] = d;
    startEdit(id, placeholder);
  }
  function newRoot(at) {
    if (!ui.layer) return;
    const p = at || viewCenter();
    newDraft({ layer: ui.layer, x: p.x, y: p.y });
  }
  function newChild(pid) {
    const p = model.nodes[pid];
    if (!p || p.draft) return newRoot();
    newDraft({ layer: p.layer, parent: pid, ...childSlot(pid) });
  }
  function newSibling(id) {
    const n = model.nodes[id];
    if (!n) return newRoot();
    if (n.parent && model.nodes[n.parent] && model.nodes[n.parent].layer === n.layer) return newChild(n.parent);
    let bottom = n.y + size(n.id).h;
    for (const d of descendants(n.id)) if (model.nodes[d].layer === n.layer) bottom = Math.max(bottom, model.nodes[d].y + size(d).h);
    newRoot({ x: n.x, y: bottom + 50 });
  }

  /* Editing a note on the card itself, with Obsidian's own editor (the one Canvas uses).
     New thoughts still start in the quick text box, so Enter / Tab keep branching fast. */
  let noteEd = null; // { id, emb, el, host, ro, size }
  const canEmbed = () => !!(app.embedRegistry && app.embedRegistry.embedByExtension && app.embedRegistry.embedByExtension.md);
  async function startNoteEdit(id) {
    const n = model.nodes[id];
    const f = fileOf(id);
    if (!n || n.draft || !(f instanceof TFile) || !canEmbed()) return startEdit(id);
    if (ui.editing) await commitEdit();
    if (n.layer !== ui.layer) await switchLayer(n.layer, true);
    ui.sel = id; ui.selLink = null; ui.multi.clear();
    render();
    const el = nodesEl.querySelector(`[data-id="${CSS.escape(id)}"]`);
    if (!el) return;
    ui.editing = id;
    el.classList.add('editing', 'note-edit');
    el.style.width = (n.w || 380) + 'px';
    el.style.maxWidth = 'none';
    const host = createDiv({ cls: 'tm-note-host' });
    if (n.h) host.style.height = n.h + 'px';
    el.querySelector('.tm-text').replaceWith(host);
    const ed = { id, el, host, emb: null, ro: null, size: null, before: n.text };
    noteEd = ed;
    // Caught before the editor sees it: Obsidian's embed would otherwise turn Esc into reading mode.
    // An open suggestion popup ([[link]], tags, slash commands) still gets its Esc first.
    host.addEventListener('keydown', (e) => {
      if (e.isComposing) return;
      const popup = document.querySelector('.suggestion-container');
      if ((e.key === 'Escape' && !popup) || (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !popup)) {
        e.preventDefault(); e.stopPropagation();
        commitEdit().then(() => viewport.focus());
      }
    }, true);
    ed.ro = new ResizeObserver(() => {
      if (noteEd !== ed) return;
      sizes[id] = { w: el.offsetWidth, h: el.offsetHeight };
      renderEdges();
    });
    ed.ro.observe(el);
    if (ui.cam.z < 0.9) { const c = center(n); flyTo(c.x, c.y, 1); } else ensureVisible(id);
    try {
      const emb = app.embedRegistry.embedByExtension.md({ app, containerEl: host, state: {} }, f, '');
      ed.emb = emb;
      emb.editable = true;
      emb.load();
      await emb.loadFile(f);
      if (noteEd !== ed) { emb.unload(); return; }
      emb.showEditor();
      const cm = emb.editMode && emb.editMode.editor;
      if (cm) {
        const l = cm.lastLine();
        cm.focus();
        cm.setCursor(l, cm.getLine(l).length);
      }
    } catch (err) {
      console.error('Thoughtmap: the note editor could not open', err);
      noteEd = null; ed.ro.disconnect();
      try { if (ed.emb) ed.emb.unload(); } catch (_) {}
      ui.editing = null;
      render();
      startEdit(id);
    }
  }
  async function finishNoteEdit() {
    const ed = noteEd;
    noteEd = null;
    ui.editing = null;
    ed.ro.disconnect();
    try {
      if (ed.emb) {
        // Let the editor take in the last keystrokes, then save before it goes away.
        await new Promise((r) => setTimeout(r, 60)); // not rAF: it pauses while Obsidian is in the background
        const rs = ed.emb.requestSave;
        if (rs && rs.run) rs.run(); // flush the editor's pending autosave now
        if (ed.emb.savePromise) await ed.emb.savePromise;
        ed.emb.unload();
      }
    }
    catch (err) { console.error('Thoughtmap: saving from the note editor', err); }
    const f = fileOf(ed.id), n = model.nodes[ed.id];
    if (n && f instanceof TFile) {
      bodyCache.delete(ed.id);
      const body = splitBody(await app.vault.read(f)).body.trim();
      const changed = (body || f.basename) !== ed.before;
      n.text = body || f.basename;
      if (ed.size) { n.w = ed.size.w; n.h = ed.size.h; }
      if (changed || ed.size) {
        if (ed.size || inMaps(f.path)) await writeFm(ed.id, (x) => { if (ed.size) { x['tm-w'] = ed.size.w; x['tm-h'] = ed.size.h; } }, changed);
      }
    }
    render();
    return { removed: false, id: ed.id };
  }

  // Drag a card's bottom-right corner to resize it; the size is kept in tm-w / tm-h.
  function startCardResize(e, el) {
    e.preventDefault(); e.stopPropagation();
    const id = el.dataset.id, n = model.nodes[id];
    if (!n || n.draft) return;
    const editing = noteEd && noteEd.id === id;
    const textEl = editing ? noteEd.host : el.querySelector('.tm-text');
    const z = ui.cam.z, sx = e.clientX, sy = e.clientY;
    const w0 = el.offsetWidth, h0 = el.offsetHeight;
    const chrome = h0 - (textEl ? textEl.offsetHeight : 0);
    let last = null;
    el.classList.add('resizing');
    const mm = (ev) => {
      const w = Math.max(140, Math.round(w0 + (ev.clientX - sx) / z));
      const th = Math.max(24, Math.round(h0 + (ev.clientY - sy) / z - chrome));
      el.style.width = w + 'px';
      el.style.maxWidth = 'none';
      if (textEl) { if (editing) textEl.style.height = th + 'px'; else textEl.style.maxHeight = th + 'px'; }
      sizes[id] = { w: el.offsetWidth, h: el.offsetHeight };
      renderEdges();
      last = { w, h: th };
    };
    const mu = async () => {
      window.removeEventListener('mousemove', mm);
      el.classList.remove('resizing');
      if (!last) return;
      if (editing && noteEd && noteEd.id === id) { noteEd.size = last; return; }
      n.w = last.w; n.h = last.h;
      await writeFm(id, (x) => { x['tm-w'] = last.w; x['tm-h'] = last.h; }, false);
    };
    window.addEventListener('mousemove', mm);
    window.addEventListener('mouseup', mu, { once: true });
  }

  function startEdit(id, placeholder = 'Type a thought…') {
    const n = model.nodes[id];
    if (!n) return;
    if (n.layer !== ui.layer) { ui.layer = n.layer; S.layer = n.layer; setCamFor(n.layer); }
    ui.sel = id; ui.selLink = null; ui.editing = null;
    render();
    ui.editing = id;
    const el = nodesEl.querySelector(`[data-id="${CSS.escape(id)}"]`);
    if (!el) { ui.editing = null; return; }
    el.classList.add('editing');
    const ta = createEl('textarea');
    ta.value = n.draft ? '' : n.text;
    ta.rows = 1;
    ta.placeholder = placeholder;
    el.querySelector('.tm-text').replaceWith(ta);
    const autosize = () => {
      ta.style.height = 'auto';
      ta.style.height = Math.min(ta.scrollHeight, 400) + 'px';
      sizes[id] = { w: el.offsetWidth, h: el.offsetHeight };
      renderEdges();
    };
    ta.addEventListener('input', autosize);
    ta.addEventListener('keydown', onEditKey);
    ta.addEventListener('blur', () => { if (ui.editing === id) commitEdit(); });
    autosize();
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
    ensureVisible(id);
  }

  async function commitEdit() {
    if (noteEd) return finishNoteEdit();
    const id = ui.editing;
    if (!id) return { removed: false, id: null };
    const ta = nodesEl.querySelector('textarea');
    const text = ta ? ta.value.replace(/\s+$/, '') : '';
    ui.editing = null;
    const n = model.nodes[id];
    if (!n) { render(); return { removed: true }; }
    if (n.draft) {
      drafts.delete(id);
      delete model.nodes[id];
      if (!text.trim()) {
        ui.sel = n.parent || n.viaFrom || null;
        render();
        return { removed: true };
      }
      const path = uniquePath(n.layer, safeName(text));
      model.nodes[path] = { ...n, id: path, draft: false, text: text.trim(), name: path.split('/').pop().replace(/\.md$/, '') };
      ui.sel = path;
      render();
      const made = model.nodes[path];
      if (autoAlign()) {
        const z = size(path), p = freeSpot(made.x, made.y, z.w, z.h, obstacles(n.layer, new Set([path])));
        if (p && (p.x !== made.x || p.y !== made.y)) { made.x = p.x; made.y = p.y; render(); }
      }
      try {
        await createThought({ path, layer: n.layer, parent: n.parent, x: made.x, y: made.y, text });
        if (n.viaFrom) await writeLink(n.viaFrom, path, 'wormhole');
      } catch (err) {
        new Notice('Could not create the note: ' + err.message);
        delete model.nodes[path];
        render();
        return { removed: true };
      }
      return { removed: false, id: path };
    }
    if (text.trim() && text.trim() !== n.text) {
      n.text = text.trim();
      render();
      await writeText(id, text);
    } else render();
    return { removed: false, id };
  }

  async function onEditKey(e) {
    e.stopPropagation();
    if (e.isComposing) return;
    if (e.key === 'Escape') {
      e.preventDefault(); await commitEdit(); viewport.focus();
    } else if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      const r = await commitEdit();
      if (!r.removed) newSibling(r.id); else viewport.focus();
    } else if (e.key === 'Tab') {
      e.preventDefault();
      const r = await commitEdit();
      if (!r.removed) newChild(r.id); else viewport.focus();
    } else if (e.altKey && e.key.toLowerCase() === 't') {
      e.preventDefault();
      const r = await commitEdit();
      if (!r.removed) captureTangent(r.id, true);
    }
  }

  async function captureTangent(id, resumeEdit = false) {
    if (!ui.layer) return;
    const text = await ask('Tangent: park it without leaving your flow (it goes to Return to)', '', 'The thing that just popped up…');
    if (text && text.trim()) {
      const has = id && model.nodes[id] && !model.nodes[id].draft;
      const at = has ? childSlot(id) : viewCenter();
      const tp = await createThought({ layer: has ? model.nodes[id].layer : ui.layer, parent: has ? id : null, x: at.x, y: at.y, text, status: 'todo', tangent: true });
      alignSoon([tp]);
      toast('Tangent saved in Open loops');
    }
    if (resumeEdit && id) startEdit(id);
    else viewport.focus();
  }

  // The thoughts an action applies to: the multi-selection, or the single selected thought.
  const selection = () => (ui.multi.size > 1 ? [...ui.multi] : ui.sel ? [ui.sel] : [])
    .filter((id) => model.nodes[id] && !model.nodes[id].draft);
  async function setStatusMany(ids, status) {
    if (ids.length === 1) return setStatus(ids[0], status);
    let reason = '';
    if (status === 'dead') {
      reason = await ask(`Why are these ${ids.length} thoughts dead ends?`, '', 'e.g. superseded by X');
      if (reason === null) return;
    }
    for (const id of ids) { const n = model.nodes[id]; if (n) { n.status = status; n.reason = reason.trim(); n.touched = Date.now(); } }
    render();
    for (const id of ids) {
      await writeFm(id, (x) => {
        x['tm-status'] = status;
        if (status === 'dead' && reason.trim()) x['tm-reason'] = reason.trim(); else delete x['tm-reason'];
      });
    }
    viewport.focus();
  }
  // Priority is kept in the note itself (tm-priority), so every card of the note shows it.
  async function setPriority(ids, prio) {
    const paths = [...new Set(ids.filter((id) => model.nodes[id] && !model.nodes[id].draft).map(realOf))];
    for (const path of paths) for (const id of cardsOf(path)) model.nodes[id].priority = prio;
    if (model.notes) for (const path of paths) if (model.notes[path]) model.notes[path].priority = prio;
    render();
    await Promise.all(paths.map((path) => writeFm(path, (x) => { if (prio) x['tm-priority'] = prio; else delete x['tm-priority']; })));
  }
  function prioMenu(ids, evt) {
    const ns = ids.map((id) => model.nodes[id]).filter(Boolean);
    const cur = ns.length && ns.every((n) => n.priority === ns[0].priority) ? ns[0].priority : undefined;
    const menu = new Menu();
    for (const p of [...PRIOS, { key: null, label: 'None (undefined)' }]) {
      menu.addItem((i) => i.setTitle(p.label).setChecked(cur !== undefined && cur === p.key).onClick(() => setPriority(ids, p.key)));
    }
    menu.showAtPosition({ x: evt.clientX, y: evt.clientY });
  }
  async function setStatus(id, status) {
    const n = model.nodes[id];
    if (!n || n.draft) return;
    let reason = '';
    if (status === 'dead') {
      reason = await ask('Why is this a dead end? Future you will want to know.', n.reason || '', 'e.g. too slow, contradicts X, already solved by Y');
      if (reason === null) return;
    }
    n.status = status; n.reason = reason.trim(); n.touched = Date.now();
    render();
    await writeFm(id, (x) => {
      x['tm-status'] = status;
      if (status === 'dead' && reason.trim()) x['tm-reason'] = reason.trim(); else delete x['tm-reason'];
    });
    viewport.focus();
  }

  async function deleteSelected() {
    if (ui.selLink) {
      const l = model.links[ui.selLink];
      delete model.links[ui.selLink];
      ui.selLink = null;
      render();
      if (l) await writeUnlink(l.from, l.to);
      return;
    }
    let ids = selection();
    if (!ids.length) return;
    const virt = ids.filter((id) => model.nodes[id] && model.nodes[id].virtual);
    if (virt.length) {
      await unplace(virt);
      ids = ids.filter((id) => !virt.includes(id));
      if (!ids.length) return;
    }
    const n0 = model.nodes[ids[0]];
    const msg = ids.length > 1
      ? `Move these ${ids.length} notes to the trash? Their children move up a level.`
      : `Move “${n0.name}” to the trash? Its children move up a level. (Marking it a dead end instead keeps it.)`;
    if (!(await confirmBox(msg, 'Move to trash'))) return;
    ui.multi.clear();
    ui.sel = ids.length === 1 ? n0.parent || null : null;
    for (const id of ids) await trashThought(id);
    toast(ids.length > 1 ? `${ids.length} notes moved to trash.` : 'Moved to trash. Obsidian can restore it from the trash.');
  }
  // Take placed cards off their layer; the notes are not touched.
  async function unplace(ids) {
    const byLayer = {};
    for (const id of ids) { const n = model.nodes[id]; if (n && n.virtual) (byLayer[n.layer] ||= []).push(n.ref); }
    ui.multi.clear();
    if (ids.includes(ui.sel)) ui.sel = null;
    for (const [layer, paths] of Object.entries(byLayer)) await writePlacements(layer, paths.map((path) => ({ path, remove: true })));
    toast(ids.length > 1 ? `${ids.length} notes taken off this layer. The notes are unchanged.` : 'Taken off this layer. The note is unchanged.');
    refreshSoon();
  }
  async function trashThought(id) {
    const n = model.nodes[id];
    if (!n || n.draft || n.virtual) return;
    for (const k of Object.values(model.nodes).filter((c) => !c.virtual && c.realParent === n.id)) {
      await writeFm(k.id, (x) => {
        const pl = n.parent && linkTo(n.parent, k.id);
        if (pl) x['tm-parent'] = pl; else delete x['tm-parent'];
      }, false);
    }
    for (const l of linksOf(n.id)) if (l.from !== n.id) await writeUnlink(l.from, l.to);
    const f = fileOf(n.id);
    if (f) await trash(f);
  }

  /* ---------- moving a selection to another layer ---------- */
  function groupBox(ids) {
    let x1 = Infinity, y1 = Infinity;
    for (const id of ids) { const n = model.nodes[id]; x1 = Math.min(x1, n.x); y1 = Math.min(y1, n.y); }
    return { x1, y1 };
  }
  // Move the thoughts into an existing layer, keeping their arrangement, next to what is already there.
  async function moveSelectionTo(ids, layer) {
    if (!ids.length || !model.layers[layer]) return;
    const g = groupBox(ids);
    const there = Object.values(model.nodes).filter((n) => n.layer === layer && !ids.includes(n.id));
    let ox = 0, oy = 0;
    if (there.length) {
      ox = Math.max(...there.map((n) => n.x + size(n.id).w)) + 80;
      oy = Math.min(...there.map((n) => n.y));
    }
    ui.multi.clear();
    await moveNotes(ids.map((id) => ({ id, x: Math.round(model.nodes[id].x - g.x1 + ox), y: Math.round(model.nodes[id].y - g.y1 + oy) })), layer);
  }
  // Wrap the thoughts in a new sublayer of their layer: the frame appears where they were.
  async function moveSelectionToNewSublayer(ids) {
    if (!ids.length) return;
    const parent = model.nodes[ids[0]].layer;
    const name = await ask(`New sublayer inside “${layerName(parent)}” for ${ids.length > 1 ? `these ${ids.length} thoughts` : 'this thought'}`, '', 'e.g. AI safety');
    if (!name || !name.trim()) return;
    const g = groupBox(ids);
    const frame = { x: Math.round(g.x1 + FRAME_PAD), y: Math.round(g.y1 + FRAME_PAD + FRAME_HEAD), k: FRAME_K };
    const lid = await createLayer(name, undefined, parent, frame);
    ui.multi.clear();
    await moveNotes(ids.map((id) => ({ id, x: Math.round(model.nodes[id].x - g.x1), y: Math.round(model.nodes[id].y - g.y1) })), lid);
  }
  function pickLayerFor(ids) {
    const from = model.nodes[ids[0]].layer;
    new PickModal(app, `Move ${ids.length > 1 ? ids.length + ' thoughts' : 'thought'} to layer…`, 'Pick a layer', (q) => {
      const w = q.trim().toLowerCase();
      return layerList().filter((L) => L.id !== from && layerPath(L.id).toLowerCase().includes(w)).map((L) => ({
        html: `<span class="sw" style="background:${layerColor(L.id)}"></span><span class="pt">${esc(layerPath(L.id))}</span>`,
        run: () => moveSelectionTo(ids, L.id),
      }));
    }).open();
  }
  /* ---------- real notes to virtual ones ---------- */
  // Move the notes' files to another folder and leave virtual cards exactly where they were.
  async function makeVirtual(ids, folder) {
    const items = ids.map((id) => model.nodes[id]).filter((n) => n && !n.virtual && !n.draft)
      .map((n) => ({ f: fileOf(n.id), from: n.id, layer: n.layer, x: n.x, y: n.y })).filter((it) => it.f instanceof TFile);
    if (!items.length) return;
    const layer = items[0].layer;
    ui.multi.clear();
    const done = [];
    let failed = 0;
    for (const it of items) {
      try { await app.fileManager.renameFile(it.f, uniquePath(folder, it.f.basename)); }
      catch (err) { console.error('Thoughtmap: could not move', it.from, err); }
      // Obsidian can fail while updating links although the file itself has arrived.
      if (it.f.path === it.from) { failed++; continue; }
      done.push(it);
      await new Promise((r) => setTimeout(r, 250));
    }
    if (done.length) {
      try { await writePlacements(layer, done.map((it) => ({ path: it.f.path, x: it.x, y: it.y }))); }
      catch (err) {
        // No virtual cards: bring the files back rather than lose the thoughts from this layer.
        console.error('Thoughtmap: could not place virtual notes', err);
        for (const it of done) await app.fileManager.renameFile(it.f, it.from);
        new Notice('Could not make virtual notes. The files are back where they were.');
        refreshSoon();
        return;
      }
      // Their old position belongs to this layer; in a folder that is a layer too they get a fresh spot.
      for (const it of done) await writeFm(it.f.path, (x) => { delete x['tm-x']; delete x['tm-y']; }, false);
      setTimeout(() => done.forEach((it) => shortenLinks(it.f)), 600);
      toast(`${done.length > 1 ? done.length + ' notes are' : '“' + done[0].f.basename + '” is'} now virtual here. The file${done.length > 1 ? 's live' : ' lives'} in ${folder === '/' ? 'the vault root' : folder}.`);
    }
    if (failed) new Notice(`Could not move ${failed} note${failed > 1 ? 's' : ''}, so ${failed > 1 ? 'they stay' : 'it stays'} as before`);
    refreshSoon();
  }
  function pickHomeFor(ids) {
    const from = model.nodes[ids[0]].layer;
    const folders = [app.vault.getRoot()];
    const walk = (d) => { for (const c of d.children) if (c instanceof TFolder && !c.name.startsWith('.')) { folders.push(c); walk(c); } };
    walk(app.vault.getRoot());
    const many = ids.length > 1;
    new PickModal(app, `Convert to virtual: which folder should the file${many ? 's' : ''} live in?`, `Search folders… (the card${many ? 's stay' : ' stays'} here)`, (q) => {
      const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
      return folders
        .filter((f) => f.path !== from && words.every((w) => (f.path === '/' ? 'vault root' : f.path.toLowerCase()).includes(w)))
        .slice(0, 80)
        .map((f) => ({
          html: `<span class="pt">${f.path === '/' ? 'Vault root' : esc(f.name)}</span><span class="pa">${f.path === '/' ? '' : esc(f.parent && f.parent.path !== '/' ? f.parent.path : 'vault root')}${model.layers[f.path] ? ' · also shows there as a normal card' : ''}</span>`,
          run: () => makeVirtual(ids, f.path),
        }));
    }).open();
  }
  // Right-click menu for the selected thoughts.
  function thoughtMenu(evt) {
    const ids = selection();
    if (!ids.length) return;
    const from = model.nodes[ids[0]].layer;
    const what = ids.length > 1 ? `${ids.length} thoughts` : 'thought';
    const menu = new Menu();
    if (ids.length === 1 && model.nodes[ids[0]].virtual) {
      const f = fileOf(ids[0]);
      menu.addItem((i) => i.setTitle(`Placed here · lives in ${f && f.parent ? (f.parent.path === '/' ? 'vault root' : f.parent.path) : '?'}`).setIcon('map-pin').setDisabled(true));
      menu.addSeparator();
    }
    const subs = framesIn(from).map(({ L }) => L).sort((a, b) => a.name.localeCompare(b.name));
    for (const L of subs) {
      menu.addItem((i) => i.setTitle(`Move ${what} to sublayer “${L.name}”`).setIcon('folder-input').onClick(() => moveSelectionTo(ids, L.id)));
    }
    menu.addItem((i) => i.setTitle(`Move ${what} to a new sublayer…`).setIcon('folder-plus').onClick(() => moveSelectionToNewSublayer(ids)));
    const up = model.layers[from] && model.layers[from].parent;
    if (up) menu.addItem((i) => i.setTitle(`Move ${what} up to “${layerName(up)}”`).setIcon('arrow-up').onClick(() => moveSelectionTo(ids, up)));
    menu.addItem((i) => i.setTitle(`Move ${what} to another layer…`).setIcon('folder-tree').onClick(() => pickLayerFor(ids)));
    menu.addSeparator();
    if (ids.length === 1) menu.addItem((i) => i.setTitle('Open note').setIcon('file-text').onClick(() => openNote(ids[0])));
    const urls = ids.length === 1 ? webLinks(model.nodes[ids[0]].text) : [];
    for (const u of urls.slice(0, 5)) menu.addItem((i) => i.setTitle(`Open ${shortUrl(u)} in browser`).setIcon('globe').onClick(() => openWeb(u)));
    if (urls.length) menu.addItem((i) => i.setTitle(urls.length > 1 ? `Copy the ${urls.length} links` : 'Copy link address').setIcon('link').onClick(() => copyText(urls.join('\n'), urls.length > 1 ? 'the links' : 'the link')));
    menu.addItem((i) => i.setTitle(ids.length > 1 ? `Copy the text of ${ids.length} notes` : 'Copy note text').setIcon('copy').onClick(() => copyNotes(ids)));
    favItem(menu, [...new Set(ids.map((id) => notePath(model.nodes[id])))]);
    menu.addItem((i) => i.setTitle(ids.length > 1 ? `Priority of ${ids.length} notes…` : 'Priority…').setIcon('flag').onClick(() => setTimeout(() => prioMenu(ids, evt), 0)));
    menu.addItem((i) => i.setTitle(ids.length > 1 ? `Align ${ids.length} cards (grid, no overlaps)` : 'Align this card (grid, no overlaps)').setIcon('layout-grid').onClick(() => alignCards(from, ids)));
    if (ids.length > 1) menu.addItem((i) => i.setTitle('Clear selection').setIcon('x').onClick(() => { ui.multi.clear(); render(); }));
    const virt = ids.filter((id) => model.nodes[id].virtual), real = ids.filter((id) => !model.nodes[id].virtual);
    if (real.length) menu.addItem((i) => i.setTitle(real.length > 1 ? `Convert ${real.length} notes to virtual (move their files elsewhere)…` : 'Convert to virtual (move its file elsewhere)…').setIcon('map-pin').onClick(() => pickHomeFor(real)));
    if (virt.length) menu.addItem((i) => i.setTitle(virt.length > 1 ? `Take ${virt.length} placed notes off this layer` : 'Take off this layer (the note stays)').setIcon('eye-off').onClick(() => unplace(virt)));
    if (real.length) menu.addItem((i) => i.setTitle(real.length > 1 ? `Move ${real.length} notes to trash…` : 'Move note to trash…').setIcon('trash').onClick(() => { ui.multi = new Set(real); ui.sel = real[0]; deleteSelected(); }));
    menu.showAtMouseEvent(evt);
  }

  /* ---------- links, wormholes, vias ---------- */
  function startLinkMode(kind) {
    const n = ui.sel && model.nodes[ui.sel];
    if (!n) { toast('Select a thought first'); return; }
    ui.linkMode = kind;
    viewport.classList.add('linking');
    setBanner('linking', `<span><b>${KIND_NAMES[kind]} link</b> from “${esc(snip(n.text, 30))}”: click the target thought</span><button data-act="cancel-link">Cancel</button>`);
  }
  function endLinkMode() {
    ui.linkMode = null;
    viewport.classList.remove('linking');
    setBanner('linking', null);
  }
  async function addLink(from, to, kind) {
    if (!from || from === to || !model.nodes[from] || !model.nodes[to]) return;
    const ex = Object.values(model.links).find((l) => (l.from === from && l.to === to) || (l.from === to && l.to === from));
    const owner = ex ? ex.from : from, target = ex ? ex.to : to;
    const id = owner + '|' + target;
    model.links[id] = { id, from: owner, to: target, kind, label: ex ? ex.label : '' };
    render();
    await writeLink(owner, target, kind);
    if (model.nodes[owner].layer !== model.nodes[target].layer) toast(`Via to ${layerName(model.nodes[to].layer)} created`);
    else if (ex) toast('Link changed to ' + KIND_NAMES[kind].toLowerCase());
    else toast(kind === 'wormhole' ? 'Wormhole opened: look for the ◉ portals' : KIND_NAMES[kind] + ' link added. Double-click it to say why.');
  }
  async function drillVia(layerId, newName) {
    const n = ui.sel && model.nodes[ui.sel];
    if (!n || n.draft) return;
    const lid = layerId || (await createLayer(newName));
    await switchLayer(lid, true);
    ui.cam.x = viewport.clientWidth / 2 - (n.x + 100) * ui.cam.z;
    ui.cam.y = viewport.clientHeight / 2 - (n.y + 20) * ui.cam.z;
    newDraft({ layer: lid, x: n.x, y: n.y, viaFrom: n.id }, `Continue “${snip(n.text, 40)}” here…`);
  }
  async function labelLink(id) {
    const l = model.links[id];
    if (!l) return;
    const v = await ask('Why are these connected?', l.label, 'e.g. same mechanism, contradicts, example of');
    if (v === null) return;
    l.label = v.trim();
    render();
    await writeLabel(l.from, l.to, l.label);
  }

  /* ---------- pickers: search, wormhole, via ---------- */
  function openPicker(mode) {
    const n = ui.sel && model.nodes[ui.sel];
    if ((mode === 'wormhole' || mode === 'via') && (!n || n.draft)) { toast('Select a thought first'); return; }
    const title = mode === 'wormhole' ? `Connect “${snip(n.text, 40)}” to… (a thought on another layer becomes a via)`
      : mode === 'via' ? `Drill a via from “${snip(n.text, 40)}” into layer…` : 'Jump to thought (all layers)';
    const placeholder = mode === 'via' ? 'Pick a layer, or type a name for a new one' : 'Search…';
    new PickModal(app, title, placeholder, (q) => {
      const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
      const match = (t) => words.every((w) => t.toLowerCase().includes(w));
      if (mode === 'via') {
        const counts = {};
        for (const x of Object.values(model.nodes)) counts[x.layer] = (counts[x.layer] || 0) + 1;
        const items = layerList().filter((L) => L.id !== ui.layer && match(layerPath(L.id))).map((L) => ({
          html: `<span class="sw" style="background:${layerColor(L.id)}"></span><span class="pt">${esc(layerPath(L.id))}</span><span class="pa">${counts[L.id] || 0} thoughts</span>`,
          run: () => drillVia(L.id),
        }));
        const qn = q.trim();
        if (qn && !layerList().some((L) => L.name.toLowerCase() === safeName(qn).toLowerCase())) {
          items.push({ html: `<span class="pt">+ New layer “${esc(safeName(qn))}”</span>`, run: () => drillVia(null, qn) });
        }
        return items;
      }
      const list = uniqNotes(Object.values(model.nodes)).filter((x) => !x.draft && (mode !== 'wormhole' || x.id !== ui.sel) && match(x.text + ' ' + x.name));
      list.sort((a, b) => (b.layer === ui.layer) - (a.layer === ui.layer) || b.touched - a.touched);
      return list.slice(0, 50).map((x) => ({
        html: `<span class="sdot sd-${x.status}"></span><span class="pt">${esc(snip(x.text, 80))}</span>${x.layer !== ui.layer ? ltag(x.layer) : ''}<span class="pa">${ago(x.touched)}</span>`,
        run: () => (mode === 'wormhole' ? addLink(n.id, x.id, 'wormhole') : goTo(x.id)),
      }));
    }).open();
  }

  /* ---------- sessions ---------- */
  async function endSession() {
    const text = await ask('Before you go: what is the next step when you come back?', '', 'e.g. test whether X still holds for Y');
    if (text === null) return;
    await ensureRoot();
    const p = rootPath() + '/_sessions.md';
    const sel = ui.sel && model.nodes[ui.sel] && !model.nodes[ui.sel].draft ? linkTo(ui.sel, p) : null;
    const line = `- ${now().replace('T', ' ')} — ${text.trim().replace(/\n/g, ' ')}${sel ? ' — ' + sel : ''}\n`;
    const f = fileOf(p);
    if (f instanceof TFile) await app.vault.append(f, line);
    else await app.vault.create(p, '# Thoughtmap sessions\n\n' + line);
    toast('Session saved in _sessions.md. This note greets you next time.');
  }
  function showResume() {
    const last = model.sessions[model.sessions.length - 1];
    if (!last) return;
    setBanner('resume', `<span>Last session ended ${ago(last.t)} ago${last.text ? ': next step is <b>' + esc(last.text) + '</b>' : ''}</span>` +
      (last.nodeId ? `<button data-act="resume-go" data-id="${esc(last.nodeId)}">Go there</button>` : '') + '<button data-act="resume-dismiss" title="Dismiss">×</button>');
  }

  /* ---------- example ---------- */
  async function createExample() {
    const A = await createLayer('Example');
    const B = await createLayer('Example research', undefined, A, { x: 1320, y: 60, k: 0.45 });
    const mk = (layer, parent, x, y, text, extra = {}) => createThought({ layer, parent, x, y, text, ...extra });
    const r = await mk(A, null, 0, 0, 'How could a canvas support thinking better?');
    const a = await mk(A, r, 330, -140, 'Keep lineage separate from links');
    const a1 = await mk(A, a, 650, -190, 'Lineage is automatic: every branch remembers where it came from');
    const b = await mk(A, r, 330, 10, 'Make returning to old branches cheap');
    const b1 = await mk(A, b, 650, -10, 'Open loops panel, sorted by how long untouched');
    const b2 = await mk(A, b, 650, 70, 'Capture tangents with one key so flow is not broken');
    await mk(A, b1, 960, -20, 'Could stale loops be resurfaced like spaced repetition?', { status: 'todo', tangent: true });
    await mk(A, r, 330, 150, 'Let AI auto-arrange the whole canvas', { status: 'dead', reason: 'Auto-layout destroys the spatial memory you built by hand' });
    const d = await mk(B, null, 0, 0, 'Notes on **flow state**\n\nLonger notes can live in the body of each thought.');
    const d1 = await mk(B, d, 330, -40, 'Recovering from an interruption takes a long time');
    const d2 = await mk(B, d, 330, 50, 'Write distractions down instead of acting on them');
    await writeLink(a1, b, 'strong');
    await writeLabel(a1, b, 'enables');
    await writeLink(d2, b2, 'wormhole');
    await writeLabel(d2, b2, 'same mechanism');
    await writeLink(d1, b, 'loose');
    await refresh();
    S.cams[A] = undefined;
    delete S.cams[A];
    await switchLayer(A);
  }

  /* ---------- navigation ---------- */
  function nav(dir) {
    const n = ui.sel && model.nodes[ui.sel];
    if (!n) {
      const r = roots()[0];
      if (r) { ui.sel = r.id; render(); ensureVisible(r.id); }
      return;
    }
    let target = null;
    if (dir === 'left') {
      // The parent may live on a layer above: go there.
      if (n.parent && model.nodes[n.parent] && model.nodes[n.parent].layer !== n.layer) { goTo(n.parent); return; }
      target = n.parent;
    }
    if (dir === 'right') {
      const k = kids(n.id);
      if (k.length) target = k.reduce((a, b) => (Math.abs(b.y - n.y) < Math.abs(a.y - n.y) ? b : a)).id;
    }
    if (dir === 'up' || dir === 'down') {
      const sib = n.parent && model.nodes[n.parent] && model.nodes[n.parent].layer === n.layer ? kids(n.parent) : roots();
      const i = sib.findIndex((x) => x.id === n.id) + (dir === 'up' ? -1 : 1);
      if (sib[i]) target = sib[i].id;
    }
    if (target && model.nodes[target]) { ui.sel = target; ui.selLink = null; render(); ensureVisible(target); }
  }
  function openNote(id) {
    const f = id && fileOf(id);
    if (f instanceof TFile) app.workspace.getLeaf('split').openFile(f);
    else toast('Select a thought first');
  }

  /* ---------- keyboard (only while this view is active) ---------- */
  // Ctrl+O / Ctrl+W are Obsidian hotkeys (quick switcher, close tab); in this view they open and close maps.
  // The view's own scope runs before Obsidian's, so they never reach the app while the map has focus.
  view.scope = new Scope(app.scope);
  const mapKey = (fn) => () => {
    if (ui.editing || noteEd || document.querySelector('.modal-container')) return true; // let Obsidian have it
    fn();
    return false;
  };
  view.scope.register(['Mod'], 'o', mapKey(() => pickFolder()));
  view.scope.register(['Mod'], 'w', mapKey(() => {
    const r = mapFor(ui.layer);
    if (r && openRoots().length > 1) closeMap(r);
    else new Notice('This is the only open map. Ctrl+O opens another folder.');
  }));
  view.registerDomEvent(window, 'keydown', (e) => {
    if (app.workspace.getActiveViewOfType(ThoughtmapView) !== view) return;
    if (ui.editing || document.querySelector('.modal-container')) return;
    const t = e.target;
    if (t instanceof HTMLElement && (t.matches('input, textarea, select, [contenteditable="true"]') || !root.contains(t) && t !== document.body)) return;
    const k = e.key;
    const ctrl = e.ctrlKey || e.metaKey;
    const take = () => { e.preventDefault(); e.stopPropagation(); };
    if (ctrl && k.toLowerCase() === 'k') { take(); openPicker('jump'); return; }
    if (ctrl && !e.shiftKey && k.toLowerCase() === 'c' && selection().length && !String(window.getSelection() || '')) { take(); copyNotes(selection()); return; }
    if (ctrl && k.toLowerCase() === 'a') {
      take();
      ui.multi = new Set(nodesIn().filter((n) => !n.draft).map((n) => n.id));
      ui.sel = [...ui.multi].pop() || null;
      render();
      return;
    }
    if (e.altKey && k.toLowerCase() === 't') { take(); captureTangent(ui.sel); return; }
    if (ctrl || e.altKey) return;
    switch (k) {
      case 'Tab': take(); ui.sel ? newChild(ui.sel) : newRoot(); break;
      case 'Enter': take(); ui.sel ? newSibling(ui.sel) : newRoot(); break;
      case ' ': case 'F2': take(); if (ui.sel) startNoteEdit(ui.sel); break;
      case 'Escape': take(); if (ui.linkMode) endLinkMode(); else { ui.sel = null; ui.selLink = null; ui.multi.clear(); render(); } break;
      case 'p': case 'P': take(); pickNoteToPlace(); break;
      case 'm': case 'M': take(); ui.tool = ui.tool === 'select' ? 'pan' : 'select'; render(); break;
      case 'ArrowLeft': take(); nav('left'); break;
      case 'ArrowRight': take(); nav('right'); break;
      case 'ArrowUp': take(); nav('up'); break;
      case 'ArrowDown': take(); nav('down'); break;
      case '1': case '2': case '3': case '4': case '5': take(); { const ids = selection(); if (ids.length) setStatusMany(ids, STATUSES[+k - 1].key); } break;
      case 't': case 'T': take(); captureTangent(ui.sel); break;
      case 's': case 'S': take(); startLinkMode('strong'); break;
      case 'l': case 'L': take(); startLinkMode('loose'); break;
      case 'w': case 'W': take(); openPicker('wormhole'); break;
      case 'v': case 'V': take(); openPicker('via'); break;
      case 'o': case 'O': take(); openNote(ui.sel); break;
      case 'g': case 'G': {
        take();
        const el = ui.sel && nodesEl.querySelector(`[data-id="${CSS.escape(ui.sel)}"]`), r = el && el.getBoundingClientRect();
        if (ui.sel) openWebOf(ui.sel, r ? { x: r.left, y: r.bottom } : { x: 200, y: 200 });
        break;
      }
      case '[': take(); cycleLayer(-1); break;
      case ']': take(); cycleLayer(1); break;
      case 'u': case 'U': take(); exitLayer(true); break;
      case '/': take(); openPicker('jump'); break;
      case 'f': case 'F': take(); ui.focus = !ui.focus; if (ui.focus && !ui.sel) toast('Focus mode: select a thought to focus its path'); render(); break;
      case 'Home': take(); fit(); break;
      case '+': case '=': { take(); const r = viewport.getBoundingClientRect(); zoomAt(1.2, r.left + r.width / 2, r.top + r.height / 2); break; }
      case '-': case '_': { take(); const r = viewport.getBoundingClientRect(); zoomAt(1 / 1.2, r.left + r.width / 2, r.top + r.height / 2); break; }
      case 'Delete': case 'Backspace': take(); deleteSelected(); break;
      case 'b': case 'B': take(); toggleSide(); break;
      case '?': take(); new HelpModal(app).open(); break;
    }
  }, { capture: true });

  /* ---------- mouse on canvas ---------- */
  // Drag cards. src is the frame entry when the card is drawn inside a frame (null on the main layer).
  // Dropping into a frame, out of a frame, or onto a layer tab moves the notes to that layer's folder.
  function startDrag(e, id, src = null) {
    const M = src ? src.M : IDM;
    const box = src ? src.el.querySelector(':scope > .tm-frame-inner') : nodesEl;
    const srcLayer = model.nodes[id].layer;
    const start = toWorld(e.clientX, e.clientY);
    const group = !src && ui.multi.has(id) && ui.multi.size > 1 ? [...ui.multi] : [id];
    const idSet = new Set(group);
    if (e.shiftKey) for (const g of group) for (const d of descendants(g)) if (model.nodes[d].layer === srcLayer) idSet.add(d);
    const ids = [...idSet].filter((i) => model.nodes[i] && !model.nodes[i].draft && model.nodes[i].layer === srcLayer);
    const orig = {};
    for (const i of ids) orig[i] = { x: model.nodes[i].x, y: model.nodes[i].y };
    const els = ids.map((i) => box.querySelector(`:scope > .tm-node[data-id="${CSS.escape(i)}"]`));
    let moved = false, target = null, tabEl = null, outside = false;
    const clearMarks = () => {
      viewport.classList.remove('drop-up');
      framesEl.querySelectorAll('.tm-frame.drop').forEach((x) => x.classList.remove('drop'));
      root.querySelectorAll('.tm-layer-tab.drop').forEach((x) => x.classList.remove('drop'));
      viewport.classList.remove('drop-main');
    };
    if (src) src.el.classList.add('lifting');
    const mm = (ev) => {
      const p = toWorld(ev.clientX, ev.clientY);
      if (!moved && Math.hypot(p.x - start.x, p.y - start.y) * ui.cam.z < 4) return;
      moved = true;
      const dx = (p.x - start.x) / M.k, dy = (p.y - start.y) / M.k;
      ui.dragPos = {};
      ids.forEach((i, j) => {
        ui.dragPos[i] = { x: Math.round(orig[i].x + dx), y: Math.round(orig[i].y + dy) };
        if (els[j]) { els[j].style.left = ui.dragPos[i].x + 'px'; els[j].style.top = ui.dragPos[i].y + 'px'; }
      });
      const under = document.elementFromPoint(ev.clientX, ev.clientY);
      tabEl = under ? under.closest('.tm-layer-tab') : null;
      target = tabEl ? null : frameAt(p.x, p.y);
      const r = outer && outer.rect;
      outside = !tabEl && !target && !src && !!r && !(p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h);
      clearMarks();
      if (tabEl) { if (tabEl.dataset.layer !== srcLayer) tabEl.classList.add('drop'); }
      else if (target && target.layer !== srcLayer) target.el.classList.add('drop');
      else if (outside) viewport.classList.add('drop-up');
      else if (!target && srcLayer !== ui.layer) viewport.classList.add('drop-main');
      renderEdges();
      scheduleContext();
    };
    const mu = async () => {
      window.removeEventListener('mousemove', mm);
      if (src) src.el.classList.remove('lifting');
      clearMarks();
      const dp = ui.dragPos;
      ui.dragPos = null;
      if (!moved || !dp) return;
      const tl = tabEl ? tabEl.dataset.layer : target ? target.layer : outside ? outer.layer : ui.layer;
      if (tl === srcLayer || !model.layers[tl]) {
        await savePos(srcLayer, ids.map((i) => ({ id: i, ...dp[i] })));
        return;
      }
      // Keep the cards where they were dropped, in the target layer's coordinates.
      const T = tabEl ? null : target ? target.M : outside ? outer.M : IDM;
      const moves = ids.map((i) => (T
        ? { id: i, x: Math.round((M.fx + dp[i].x * M.k - T.fx) / T.k), y: Math.round((M.fy + dp[i].y * M.k - T.fy) / T.k) }
        : { id: i, x: orig[i].x, y: orig[i].y }));
      await moveNotes(moves, tl);
    };
    window.addEventListener('mousemove', mm);
    window.addEventListener('mouseup', mu, { once: true });
  }
  // Move notes into another layer's folder. Obsidian keeps links to them working.
  async function moveNotes(moves, layer) {
    const virt = moves.filter((m) => model.nodes[m.id] && model.nodes[m.id].virtual);
    if (virt.length) {
      const byFrom = {};
      for (const m of virt) (byFrom[model.nodes[m.id].layer] ||= []).push(model.nodes[m.id].ref);
      for (const [from, paths] of Object.entries(byFrom)) await writePlacements(from, paths.map((path) => ({ path, remove: true })));
      // Onto the layer where the note really lives: the placement just goes away.
      const add = virt.filter((m) => { const r = model.nodes[model.nodes[m.id].ref]; return !(r && !r.virtual && r.layer === layer); });
      if (add.length) await writePlacements(layer, add.map((m) => ({ path: model.nodes[m.id].ref, x: m.x, y: m.y })));
      moves = moves.filter((m) => !virt.includes(m));
      if (!moves.length) { toast(`Placed on ${layerPath(layer)}. The note${virt.length > 1 ? 's stay' : ' stays'} where ${virt.length > 1 ? 'they are' : 'it is'}.`); refreshSoon(); return; }
    }
    for (const m of moves) { const n = model.nodes[m.id]; if (n) { n.x = m.x; n.y = m.y; n.placed = true; n.layer = layer; } }
    render();
    let failed = 0;
    const pause = (ms) => new Promise((r) => setTimeout(r, ms));
    const moved = [];
    for (const m of moves) {
      const f = fileOf(m.id);
      if (!(f instanceof TFile)) { failed++; continue; }
      const to = uniquePath(layer, f.basename);
      try {
        await writeFm(m.id, (x) => { x['tm-x'] = m.x; x['tm-y'] = m.y; }, false);
        await app.fileManager.renameFile(f, to);
      } catch (err) {
        // Obsidian can fail while updating links in a note that just moved; the file itself may still have arrived.
        if (!(fileOf(to) instanceof TFile)) { failed++; console.error('Thoughtmap: could not move', m.id, err); continue; }
      }
      moved.push(f);
      // Let Obsidian finish updating links before the next move, so it never works from an old path.
      await pause(250);
    }
    setTimeout(() => moved.forEach(shortenLinks), 600);
    const arrived = moved.map((f) => f.path);
    if (failed) new Notice(`Could not move ${failed} note${failed > 1 ? 's' : ''}`);
    else toast(`Moved ${moves.length > 1 ? moves.length + ' notes' : 'note'} to ${layerPath(layer)}`);
    refreshSoon();
    return arrived;
  }
  // Obsidian may rewrite a moved note's own links as full paths; use plain note names where they are unique.
  async function shortenLinks(f) {
    if (!(f instanceof TFile) || !fileOf(f.path)) return;
    const keys = ['tm-parent', ...KINDS.map((k) => 'tm-' + k)];
    const fm = app.metadataCache.getFileCache(f)?.frontmatter || {};
    const fix = (s) => {
      if (typeof s !== 'string') return s;
      const t = linkTargets(s)[0];
      const d = t && t.includes('/') ? dest(t, f.path) : null;
      return d ? linkTo(d.path, f.path) || s : s;
    };
    if (!keys.some((k) => fmList(fm[k]).some((s) => fix(s) !== s))) return;
    await app.fileManager.processFrontMatter(f, (x) => {
      for (const k of keys) if (x[k] != null) x[k] = Array.isArray(x[k]) ? x[k].map(fix) : fix(x[k]);
    });
  }
  // Put frame cid (drawn in layer pid) into layer tl. A sublayer's folder moves into tl's folder;
  // a virtual sublayer only changes the layer it appears in. at = wanted top-left corner in tl's coordinates.
  async function moveFrame(cid, pid, tl, at, old) {
    const L = model.layers[cid], fr = L.frames[pid], name = L.name;
    const b = contentBox(cid, 1), k = fr.k;
    const r0 = frameRect(cid, { x: 0, y: 0, k }, 1);
    // Below anything already there.
    const boxes = [
      ...Object.values(model.nodes).filter((n) => n.layer === tl).map((n) => ({ x: n.x, y: n.y, ...size(n.id) })),
      ...framesIn(tl).filter((f) => f.L.id !== cid).map((f) => frameRect(f.L.id, f.fr, 1)),
    ];
    let y = at.y;
    for (let i = 0; i <= boxes.length; i++) {
      const hit = boxes.find((q) => at.x < q.x + q.w && q.x < at.x + r0.w && y < q.y + q.h && q.y < y + r0.h);
      if (!hit) break;
      y = hit.y + hit.h + 16;
    }
    const nf = { x: Math.round(at.x - r0.x), y: Math.round(y - r0.y), k };
    const lf = fileOf(cid + '/_layer.md');
    const before = fmList((lf instanceof TFile && app.metadataCache.getFileCache(lf)?.frontmatter || {})['tm-also-in']);
    const without = (x, ...ids) => fmList(x['tm-also-in']).filter((e) => !ids.some((id) => absPath(relOf(e)) === id));
    if (fr.linked) {
      const home = L.parent === tl; // onto the layer where the folder really is: the virtual frame just goes away
      await writeLayerFm(cid, (x) => { x['tm-also-in'] = [...without(x, pid, tl), ...(home ? [] : [`${relPath(tl)} :: ${frameStr(nf)}`])]; });
      refreshSoon();
      undoToast(`“${name}” now appears in ${layerPath(tl)}. Its folder stays where it is.`, async () => {
        await writeLayerFm(cid, (x) => { x['tm-also-in'] = before; });
        refreshSoon();
      });
      return;
    }
    const folder = fileOf(cid), to = normalizePath(`${tl}/${name}`);
    if (!(folder instanceof TFolder) || !(fileOf(tl) instanceof TFolder)) { refreshSoon(); return; }
    if (fileOf(tl).children.some((c) => c.name.toLowerCase() === name.toLowerCase())) {
      new Notice(`${layerPath(tl)} already has a folder “${name}”. Rename one of them first.`);
      refreshSoon();
      return;
    }
    const where = layerPath(tl), was = layerPath(pid);
    const move = async (path, frame) => {
      await writeLayerFm(folder.path, (x) => { x['tm-frame'] = frameStr(frame); });
      const from = folder.path;
      try { await app.fileManager.renameFile(folder, path); }
      catch (err) { console.error('Thoughtmap: could not move folder', from, err); }
      if (folder.path === path) return true;
      await writeLayerFm(folder.path, (x) => { x['tm-frame'] = frameStr(frame === nf ? old : nf); });
      new Notice(`Could not move “${name}”. It stays where it was.`);
      refreshSoon();
      return false;
    };
    if (!(await move(to, nf))) return;
    // It is a real sublayer there now, so a virtual frame in the same layer is not needed.
    if (before.some((e) => absPath(relOf(e)) === tl)) await writeLayerFm(to, (x) => { x['tm-also-in'] = without(x, tl); });
    refreshSoon();
    undoToast(`Moved “${name}” into ${where}`, async () => {
      if (fileOf(cid)) { new Notice(`${was} has a folder “${name}” again, so it cannot go back.`); return; }
      if (!(await move(cid, old))) return;
      if (before.some((e) => absPath(relOf(e)) === tl)) await writeLayerFm(cid, (x) => { x['tm-also-in'] = before; });
      refreshSoon();
      toast(`“${name}” is back in ${was}`);
    });
  }
  function undoToast(msg, undo) {
    const n = new Notice(msg, 10000);
    const b = n.noticeEl.createEl('button', { text: 'Undo', cls: 'tm-undo' });
    b.addEventListener('click', (e) => { e.stopPropagation(); n.hide(); undo(); });
  }

  /* ---------- aligning cards: on a grid, never on top of each other, close to where they were ---------- */
  const GRID = 20, GAP = 16, REACH = 800;
  const snap = (v) => Math.round(v / GRID) * GRID;
  const autoAlign = () => S.autoAlign !== false;
  // Boxes on layer lid that cards keep clear of: its sublayer frames and its cards (except the ids in skip).
  function obstacles(lid, skip) {
    const out = [];
    for (const n of Object.values(model.nodes)) {
      if (n.layer !== lid || n.draft || skip.has(n.id)) continue;
      const z = size(n.id);
      out.push({ x: n.x, y: n.y, w: z.w, h: z.h });
    }
    for (const { L, fr } of framesIn(lid)) out.push(frameRect(L.id, fr, 1));
    return out;
  }
  const clashes = (x, y, w, h, b) => x < b.x + b.w + GAP && b.x < x + w + GAP && y < b.y + b.h + GAP && b.y < y + h + GAP;
  // The free grid spot closest to (x, y) for a w×h card; a step of one card width costs as much as one card height.
  // null when there is none within REACH.
  function freeSpot(x, y, w, h, boxes) {
    const hit = (px, py) => boxes.some((b) => clashes(px, py, w, h, b));
    const x0 = snap(x), y0 = snap(y);
    if (!hit(x0, y0)) return { x: x0, y: y0 };
    const steps = Math.ceil(REACH / GRID), cand = [];
    for (let i = -steps; i <= steps; i++) {
      for (let j = -steps; j <= steps; j++) {
        if (!i && !j) continue;
        const px = x0 + i * GRID, py = y0 + j * GRID;
        if (Math.hypot(px - x, py - y) > REACH) continue;
        cand.push({ px, py, c: ((px - x) / (w + GAP)) ** 2 + ((py - y) / (h + GAP)) ** 2 });
      }
    }
    cand.sort((a, b) => a.c - b.c);
    const best = cand.find((p) => !hit(p.px, p.py));
    return best ? { x: best.px, y: best.py } : null;
  }
  // Save card positions: real notes in their own properties, virtual cards in the layer's _layer.md.
  // unset: the note had no position before (an undo takes it away again).
  async function savePos(lid, moves) {
    const until = Date.now() + 6000;
    for (const m of moves) {
      const n = model.nodes[m.id];
      if (!n) continue;
      n.x = m.x; n.y = m.y; n.placed = !m.unset;
      pendingPos.set(m.id, { x: m.x, y: m.y, unset: !!m.unset, until });
    }
    render();
    const virt = moves.filter((m) => model.nodes[m.id] && model.nodes[m.id].virtual);
    const real = moves.filter((m) => model.nodes[m.id] && !virt.includes(m));
    // Different files, so they can be written at the same time.
    await Promise.all([
      virt.length ? writePlacements(lid, virt.map((m) => ({ path: model.nodes[m.id].ref, x: m.unset ? null : m.x, y: m.y }))) : null,
      ...real.map((m) => writeFm(m.id, (x) => { if (m.unset) { delete x['tm-x']; delete x['tm-y']; } else { x['tm-x'] = m.x; x['tm-y'] = m.y; } }, false)),
    ]);
  }
  // Align cards of layer lid (ids: only these, the others stay put; none: every card).
  // Cards that are clear after snapping to the grid stay there; the others move to the nearest free spot,
  // top to bottom. Cards keep clear of the layer's sublayer frames too.
  async function alignCards(lid, ids = null, quiet = false) {
    const all = Object.values(model.nodes).filter((n) => n.layer === lid && !n.draft);
    const pick = new Set(ids ? ids.filter((id) => model.nodes[id] && model.nodes[id].layer === lid) : all.map((n) => n.id));
    if (!pick.size) return 0;
    const boxes = obstacles(lid, pick);
    const cards = all.filter((n) => pick.has(n.id)).map((n) => {
      const z = size(n.id);
      return { n, x: snap(n.x), y: snap(n.y), w: z.w, h: z.h };
    }).sort((a, b) => a.n.y - b.n.y || a.n.x - b.n.x);
    const busy = (c) => boxes.some((b) => clashes(c.x, c.y, c.w, c.h, b)) ||
      cards.some((o) => o !== c && clashes(c.x, c.y, c.w, c.h, o));
    const clear = cards.filter((c) => !busy(c));
    const rest = cards.filter((c) => !clear.includes(c));
    for (const c of clear) boxes.push(c);
    let stuck = 0;
    for (const c of rest) {
      const p = freeSpot(c.n.x, c.n.y, c.w, c.h, boxes);
      if (p) { c.x = p.x; c.y = p.y; } else { c.x = c.n.x; c.y = c.n.y; stuck++; }
      boxes.push(c);
    }
    const moved = cards.filter((c) => c.x !== c.n.x || c.y !== c.n.y || !c.n.placed);
    if (!moved.length) { if (!quiet) toast(stuck ? 'No free space nearby' : 'Already aligned'); return 0; }
    const before = moved.map((c) => ({ id: c.n.id, x: c.n.x, y: c.n.y, unset: !c.n.placed }));
    await savePos(lid, moved.map((c) => ({ id: c.n.id, x: c.x, y: c.y })));
    if (!quiet) {
      const msg = `Aligned ${moved.length > 1 ? moved.length + ' cards' : '1 card'}` + (stuck ? ` · ${stuck} had no free space nearby and stayed` : '');
      undoToast(msg, () => savePos(lid, before.filter((b) => model.nodes[b.id])));
    }
    return moved.length;
  }
  // New cards (placed notes, tangents, notes moved here) are aligned once they are drawn and have a size.
  const alignQueue = new Map(); // card id → until when it may still be aligned
  function alignSoon(ids) {
    if (!autoAlign()) return;
    for (const id of ids) alignQueue.set(id, Date.now() + 8000);
  }
  function runAlignQueue() {
    const t = Date.now(), now = [];
    for (const [id, until] of alignQueue) {
      if (until < t) { alignQueue.delete(id); continue; }
      const n = model.nodes[id];
      if (n && !n.draft && n.layer === ui.layer && sizes[id]) { now.push(id); alignQueue.delete(id); }
    }
    if (now.length) alignCards(ui.layer, now, true);
  }
  // Move a frame by its header, or scale it by its corner (top-left corner stays put).
  // Dropped with the mouse over another frame, it goes into that layer; a frame inside a frame can be dragged out.
  function startFrameDrag(e, el, scaling) {
    const cid = el.dataset.frame, pid = el.dataset.in;
    const fr = model.layers[cid] && model.layers[cid].frames[pid];
    if (!fr) return;
    const pe = el.parentElement ? entryOfEl(el.parentElement.closest('.tm-frame')) : null;
    const PM = pe ? pe.M : IDM;
    const depth = (entryOfEl(el) || { depth: 1 }).depth;
    const start = toWorld(e.clientX, e.clientY);
    const o = { x: fr.x, y: fr.y, k: fr.k };
    const r0 = frameRect(cid, fr, depth);
    const b = contentBox(cid, depth);
    // Frames it can be dropped into, as they were when the drag began (its own sublayers are left out).
    const targets = frameEntries.filter((t) => !isInside(t.layer, cid) && !el.contains(t.el));
    const targetAt = (p) => targets.reduce((best, t) => {
      const r = t.rect;
      return p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h && (!best || t.depth >= best.depth) ? t : best;
    }, null);
    let moved = false, target = null;
    const clearMarks = () => {
      framesEl.querySelectorAll('.tm-frame.drop').forEach((x) => x.classList.remove('drop'));
      viewport.classList.remove('drop-main');
    };
    const mm = (ev) => {
      const p = toWorld(ev.clientX, ev.clientY);
      const dx = (p.x - start.x) / PM.k, dy = (p.y - start.y) / PM.k;
      if (!moved && Math.hypot(dx, dy) * PM.k * ui.cam.z < 4) return;
      moved = true;
      if (scaling) {
        fr.k = Math.min(1.5, Math.max(0.05, o.k * Math.max(0.1, (r0.w + dx) / r0.w)));
        if (b) { fr.x = r0.x + FRAME_PAD - b.x1 * fr.k; fr.y = r0.y + FRAME_PAD + FRAME_HEAD - b.y1 * fr.k; }
      } else {
        fr.x = Math.round(o.x + dx); fr.y = Math.round(o.y + dy);
        el.classList.add('lifting');
        target = targetAt(p);
        clearMarks();
        if (target && target.layer !== pid) target.el.classList.add('drop');
        else if (!target && pid !== ui.layer) viewport.classList.add('drop-main');
        // Inside another frame only this frame moves, so the one around it does not grow along with it.
        if (pe) {
          pe.el.classList.add('lifting');
          el.style.left = r0.x + dx + 'px'; el.style.top = r0.y + dy + 'px';
          return;
        }
      }
      layoutAll();
      renderEdges();
    };
    const mu = async (ev) => {
      window.removeEventListener('mousemove', mm);
      viewport.classList.remove('panning');
      el.classList.remove('lifting');
      if (pe) pe.el.classList.remove('lifting');
      clearMarks();
      if (!moved) return;
      const tl = scaling ? pid : target ? target.layer : ui.layer;
      if (tl !== pid && model.layers[tl] && model.layers[cid]) {
        // Keep the header under the mouse.
        const p = toWorld(ev.clientX, ev.clientY), T = target ? target.M : IDM;
        const at = { x: (p.x - T.fx) / T.k - ((start.x - PM.fx) / PM.k - r0.x), y: (p.y - T.fy) / T.k - ((start.y - PM.fy) / PM.k - r0.y) };
        Object.assign(fr, o);
        render();
        await moveFrame(cid, pid, tl, at, o);
        return;
      }
      render();
      await saveFrame(cid, pid);
    };
    viewport.classList.add('panning');
    window.addEventListener('mousemove', mm);
    window.addEventListener('mouseup', mu, { once: true });
  }
  function startPan(e) {
    const sx = e.clientX, sy = e.clientY, cx = ui.cam.x, cy = ui.cam.y;
    let moved = false;
    cancelAnimationFrame(anim);
    viewport.classList.add('panning');
    const mm = (ev) => {
      if (Math.abs(ev.clientX - sx) + Math.abs(ev.clientY - sy) > 3) moved = true;
      ui.cam.x = cx + ev.clientX - sx;
      ui.cam.y = cy + ev.clientY - sy;
      applyCam();
    };
    const mu = () => {
      window.removeEventListener('mousemove', mm);
      viewport.classList.remove('panning');
      if (!moved && (ui.sel || ui.selLink || ui.multi.size)) { ui.sel = null; ui.selLink = null; ui.multi.clear(); render(); }
    };
    window.addEventListener('mousemove', mm);
    window.addEventListener('mouseup', mu, { once: true });
  }

  // A checkbox on a card (not in the note editor, which handles its own).
  const taskBox = (e) => (e.target.matches('.tm-node input.task-list-item-checkbox') && !e.target.closest('.tm-note-host') ? e.target : null);
  viewport.addEventListener('mousedown', async (e) => {
    if (e.button !== 0 && e.button !== 1) return;
    if (e.target.closest('.tm-banner, .tm-empty button, .tm-portal, .tm-via, a.internal-link, a.external-link, .tm-web')) return;
    if (e.button === 0 && taskBox(e)) return;
    const nodeEl = e.target.closest('.tm-node');
    if (e.button === 0 && nodeEl && e.target.closest('.tm-card-resize') && !nodeEl.closest('.tm-frame, .tm-outer')) { startCardResize(e, nodeEl); return; }
    if (ui.editing && nodeEl && nodeEl.dataset.id === ui.editing) return;
    e.preventDefault();
    viewport.focus();
    if (ui.editing) await commitEdit();
    if (!ui.cam) return;
    if (e.button === 1) { startPan(e); return; }
    const hit = e.target.closest('.tm-hit');
    if (hit) { ui.selLink = hit.dataset.link; render(); return; }
    const frameEl = e.target.closest('.tm-frame');
    if (frameEl && nodeEl && model.nodes[nodeEl.dataset.id]) {
      // A card inside a sublayer frame: drag it (also out of the frame), or finish a link to it.
      const id = nodeEl.dataset.id;
      if (ui.linkMode) { const kind = ui.linkMode; endLinkMode(); addLink(ui.sel, id, kind); return; }
      if (e.altKey) { openNote(id); return; }
      startDrag(e, id, entryOfEl(frameEl));
      return;
    }
    if (frameEl && !nodeEl) {
      if (ui.linkMode) endLinkMode();
      if (e.target.closest('.tm-frame-corner')) { startFrameDrag(e, frameEl, true); return; }
      if (e.target.closest('.tm-frame-head')) { startFrameDrag(e, frameEl, false); return; }
    }
    if (nodeEl && model.nodes[nodeEl.dataset.id]) {
      const id = nodeEl.dataset.id;
      if (ui.linkMode) {
        const kind = ui.linkMode;
        endLinkMode();
        addLink(ui.sel, id, kind);
        return;
      }
      if (e.altKey) { openNote(id); return; }
      if (e.ctrlKey || e.metaKey) { toggleSelect(id); return; }
      // The first press re-renders the card, so the browser never sends its dblclick: catch the second press here.
      if (e.detail >= 2) { if (ui.editing !== id) startNoteEdit(id); return; }
      if (!ui.multi.has(id)) ui.multi.clear();
      ui.sel = id; ui.selLink = null;
      render();
      startDrag(e, id);
      return;
    }
    if (ui.linkMode) endLinkMode();
    if (ui.tool === 'select' || e.ctrlKey || e.metaKey) { startMarquee(e); return; }
    startPan(e);
  });
  // Ctrl+click adds a thought to the selection, or takes it out.
  function toggleSelect(id) {
    if (!ui.multi.size && ui.sel && ui.sel !== id && model.nodes[ui.sel] && !model.nodes[ui.sel].draft) ui.multi.add(ui.sel);
    if (ui.multi.has(id)) {
      ui.multi.delete(id);
      if (ui.sel === id) ui.sel = [...ui.multi].pop() || null;
    } else { ui.multi.add(id); ui.sel = id; }
    ui.selLink = null;
    render();
  }
  // Drag a box on empty canvas to select every thought it touches (Ctrl adds to the selection).
  function startMarquee(e) {
    const vr = viewport.getBoundingClientRect();
    const sx = e.clientX, sy = e.clientY;
    const add = e.ctrlKey || e.metaKey || e.shiftKey;
    const base = new Set(add ? [...ui.multi, ...(ui.sel ? [ui.sel] : [])] : []);
    const box = viewport.createDiv({ cls: 'tm-marquee' });
    let moved = false, hits = new Set(base);
    const mm = (ev) => {
      if (!moved && Math.abs(ev.clientX - sx) + Math.abs(ev.clientY - sy) < 4) return;
      moved = true;
      const x1 = Math.min(sx, ev.clientX), y1 = Math.min(sy, ev.clientY), x2 = Math.max(sx, ev.clientX), y2 = Math.max(sy, ev.clientY);
      Object.assign(box.style, { left: x1 - vr.left + 'px', top: y1 - vr.top + 'px', width: x2 - x1 + 'px', height: y2 - y1 + 'px' });
      const a = toWorld(x1, y1), b = toWorld(x2, y2);
      hits = new Set(base);
      for (const n of nodesIn()) {
        if (n.draft) continue;
        const z = size(n.id);
        if (n.x < b.x && n.x + z.w > a.x && n.y < b.y && n.y + z.h > a.y) hits.add(n.id);
      }
      for (const el of nodesEl.children) el.classList.toggle('msel', hits.has(el.dataset.id));
    };
    const mu = () => {
      window.removeEventListener('mousemove', mm);
      box.remove();
      if (!moved) {
        if (!add) { ui.multi.clear(); ui.sel = null; ui.selLink = null; render(); }
        return;
      }
      ui.multi = hits;
      ui.sel = hits.size ? [...hits].pop() : null;
      ui.selLink = null;
      render();
      if (hits.size > 1) toast(`${hits.size} thoughts selected. Drag one to move them all, or right-click for options.`);
    };
    window.addEventListener('mousemove', mm);
    window.addEventListener('mouseup', mu, { once: true });
  }
  viewport.addEventListener('dblclick', (e) => {
    if (!ui.cam || e.target.closest('.tm-banner, .tm-empty button, .tm-portal, .tm-via') || taskBox(e)) return;
    const hit = e.target.closest('.tm-hit');
    if (hit) { labelLink(hit.dataset.link); return; }
    const nodeEl = e.target.closest('.tm-node');
    const frameEl = e.target.closest('.tm-frame');
    if (frameEl) {
      // Double-click a frame to enter that sublayer; double-click a card in it to enter and edit that card.
      const entry = entryOfEl(frameEl);
      if (!entry || e.target.closest('.tm-frame-corner')) return;
      const id = nodeEl && nodeEl.dataset.id;
      enterFrame(entry, () => (id && model.nodes[id] ? startNoteEdit(id) : fit()));
      return;
    }
    if (nodeEl) { if (ui.editing !== nodeEl.dataset.id) startNoteEdit(nodeEl.dataset.id); return; }
    const p = toWorld(e.clientX, e.clientY);
    newRoot({ x: p.x - 20, y: p.y - 16 });
  });
  viewport.addEventListener('contextmenu', (e) => {
    const card = e.target.closest('.tm-node');
    if (card && !card.closest('.tm-frame') && model.nodes[card.dataset.id] && !model.nodes[card.dataset.id].draft) {
      e.preventDefault();
      const wl = e.target.closest('a.external-link');
      if (wl && /^https?:/i.test(wl.getAttribute('href') || '')) {
        const u = wl.getAttribute('href'), menu = new Menu();
        menu.addItem((i) => i.setTitle('Open in browser').setIcon('globe').onClick(() => openWeb(u)));
        menu.addItem((i) => i.setTitle('Copy link address').setIcon('link').onClick(() => copyText(u, 'the link')));
        menu.addItem((i) => i.setTitle('Copy note text').setIcon('copy').onClick(() => copyNotes([card.dataset.id])));
        menu.showAtMouseEvent(e);
        return;
      }
      // Right-click outside the selection selects just that thought.
      if (!ui.multi.has(card.dataset.id)) { ui.multi.clear(); ui.sel = card.dataset.id; ui.selLink = null; render(); }
      thoughtMenu(e);
      return;
    }
    if (!card && !e.target.closest('.tm-frame') && ui.multi.size > 1) { e.preventDefault(); thoughtMenu(e); return; }
    if (!card && !e.target.closest('.tm-frame') && ui.layer) {
      e.preventDefault();
      const w = toWorld(e.clientX, e.clientY);
      const at = { x: Math.round(w.x - 20), y: Math.round(w.y - 16) };
      const menu = new Menu();
      menu.addItem((i) => i.setTitle('New thought here').setIcon('plus').onClick(() => newRoot(at)));
      menu.addItem((i) => i.setTitle('Move an existing note here (moves its file)…').setIcon('folder-input').onClick(() => pickNoteToPlace(at, true)));
      menu.addItem((i) => i.setTitle('Place a virtual note here (its file stays where it is)…').setIcon('map-pin').onClick(() => pickNoteToPlace(at)));
      menu.addItem((i) => i.setTitle('New sublayer here (a subfolder)…').setIcon('folder-plus').onClick(() => addSublayer(ui.layer, at)));
      menu.addItem((i) => i.setTitle('Add a virtual sublayer here (a folder from elsewhere)…').setIcon('folder-symlink').onClick(() => pickVirtualSublayer(ui.layer, at)));
      menu.addSeparator();
      menu.addItem((i) => i.setTitle('Align the cards on this layer (grid, no overlaps)').setIcon('layout-grid').onClick(() => alignCards(ui.layer)));
      menu.addItem((i) => i.setTitle('Align new cards automatically').setIcon('magnet').setChecked(autoAlign()).onClick(() => { S.autoAlign = !autoAlign(); plugin.saveSoon(); toast(autoAlign() ? 'New cards will be aligned' : 'New cards stay where they are put'); }));
      menu.showAtMouseEvent(e);
      return;
    }
    const head = e.target.closest('.tm-frame-head');
    if (!head) return;
    e.preventDefault();
    const el = head.closest('.tm-frame');
    const fr = model.layers[el.dataset.frame] && model.layers[el.dataset.frame].frames[el.dataset.in];
    layerMenu(el.dataset.frame, e, { linked: fr && fr.linked, parent: el.dataset.in });
  });
  viewport.addEventListener('click', (e) => {
    if (taskBox(e)) { e.preventDefault(); toggleTask(e.target); return; }
    const link = e.target.closest('a.internal-link');
    if (link) { e.preventDefault(); app.workspace.openLinkText(link.dataset.href || link.getAttribute('href'), '', 'split'); return; }
    const web = e.target.closest('a.external-link');
    if (web) { e.preventDefault(); if (/^https?:/i.test(web.getAttribute('href') || '')) openWeb(web.getAttribute('href')); return; }
    const wb = e.target.closest('.tm-web');
    if (wb) { e.preventDefault(); const r = wb.getBoundingClientRect(); openWebOf(wb.closest('.tm-node').dataset.id, { x: r.left, y: r.bottom }); return; }
    const p = e.target.closest('.tm-portal, .tm-via');
    if (!p) return;
    hidePeek();
    const viaTrip = p.classList.contains('tm-via');
    goTo(p.dataset.target);
    toast(viaTrip ? `Through the via to ${layerName(ui.layer)}` : 'Travelled through wormhole');
  });
  viewport.addEventListener('mouseover', (e) => {
    const p = e.target.closest('.tm-portal, .tm-via');
    if (!p) return;
    const n = model.nodes[p.dataset.target], l = model.links[p.dataset.link];
    if (!n) return;
    hidePeek();
    const via = p.classList.contains('tm-via');
    peekEl = document.body.createDiv({ cls: 'tm-peek' });
    peekEl.innerHTML = `<div class="tm-peek-h">${via ? 'Via to ' + esc(layerName(n.layer)) : 'Wormhole'}${l && l.label ? ': ' + esc(l.label) : ''} · click to travel</div>${esc(snip(n.text, 220))}`;
    const r = p.getBoundingClientRect();
    peekEl.style.left = r.right + 8 + 'px';
    peekEl.style.top = r.top + 'px';
  });
  viewport.addEventListener('mouseout', (e) => { if (e.target.closest('.tm-portal, .tm-via')) hidePeek(); });
  // Drag notes from Obsidian's file explorer (or search, links…) onto the canvas to place them here.
  const draggedFiles = () => {
    const d = app.dragManager && app.dragManager.draggable;
    if (!d) return [];
    const fs = d.type === 'file' ? [d.file] : d.type === 'files' ? d.files : d.type === 'link' && d.file ? [d.file] : [];
    return (fs || []).filter((f) => f instanceof TFile && f.extension === 'md');
  };
  viewport.addEventListener('dragover', (e) => {
    if (!ui.cam || !draggedFiles().length) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'link';
    viewport.classList.add('drop-place');
  });
  viewport.addEventListener('dragleave', (e) => { if (!viewport.contains(e.relatedTarget)) viewport.classList.remove('drop-place'); });
  viewport.addEventListener('drop', (e) => {
    viewport.classList.remove('drop-place');
    const files = draggedFiles();
    if (!ui.cam || !files.length) return;
    e.preventDefault();
    const w = toWorld(e.clientX, e.clientY);
    const fe = frameAt(w.x, w.y);
    const layer = fe ? fe.layer : ui.layer;
    const M = fe ? fe.M : IDM;
    placeFiles(files, layer, { x: Math.round((w.x - M.fx) / M.k - 20), y: Math.round((w.y - M.fy) / M.k - 16) });
  });
  // Clicking elsewhere in this view (sidebar, layer bar…) closes the note editor first.
  root.addEventListener('mousedown', (e) => {
    if (noteEd && !noteEd.el.contains(e.target) && !viewport.contains(e.target)) commitEdit();
  }, true);
  viewport.addEventListener('mousedown', stopGlide, true);
  viewport.addEventListener('wheel', (e) => {
    if (!ui.cam) return;
    // Scrolling inside an open note scrolls the note, not the canvas.
    if (!e.ctrlKey && !e.metaKey && e.target.closest && e.target.closest('.tm-note-host')) return;
    e.preventDefault();
    const unit = e.deltaMode === 1 ? 30 : 1;
    cancelAnimationFrame(anim); // the wheel takes over from a flight to a card
    const step = isWheelStep(e, e.deltaY || e.deltaX);
    if (!step) stopGlide();
    if (e.ctrlKey || e.metaKey) {
      const zoom = -e.deltaY * unit * 0.0015;
      if (step) glideBy(0, 0, zoom, e.clientX, e.clientY); else zoomAt(Math.exp(zoom), e.clientX, e.clientY);
    } else {
      // Shift+wheel moves sideways (some systems already report it as deltaX).
      const side = e.shiftKey && !e.deltaX;
      const dx = -(side ? e.deltaY : e.deltaX) * unit, dy = side ? 0 : -e.deltaY * unit;
      if (step) glideBy(dx, dy, 0); else { ui.cam.x += dx; ui.cam.y += dy; applyCam(); }
    }
  }, { passive: false });

  /* ---------- buttons, sidebar, layer bar ---------- */
  root.addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (btn) btn.blur();
    const internal = e.target.closest('.tm-side a.internal-link');
    if (internal) { e.preventDefault(); app.workspace.openLinkText(internal.dataset.href || internal.getAttribute('href'), '', 'split'); return; }
    const closer = e.target.closest('[data-close]');
    if (closer) { closeMap(closer.dataset.close); return; }
    const layerBtn = e.target.closest('[data-layer]');
    if (layerBtn) {
      let id = layerBtn.dataset.layer;
      // A map tab: back to where you were inside it; clicked again, to the map's top.
      if (layerBtn.classList.contains('tm-layer-tab')) id = mapFor(ui.layer) === id ? id : tabTarget(id);
      if (id !== ui.layer) switchLayer(id);
      return;
    }
    const go = e.target.closest('[data-goto]');
    if (go && !e.target.closest('select, button')) { goTo(go.dataset.goto); return; }
    const tr = e.target.closest('[data-trace]');
    if (tr) { traceTo(tr.dataset.trace); return; }
    const st = e.target.closest('[data-status]');
    if (st && ui.sel) { setStatusMany(selection(), st.dataset.status); return; }
    const wo = e.target.closest('[data-web-open]');
    if (wo) { openWeb(wo.dataset.webOpen); return; }
    const wc = e.target.closest('[data-web-copy]');
    if (wc) { copyText(wc.dataset.webCopy, 'the link'); return; }
    const pr = e.target.closest('[data-prio]');
    if (pr && ui.sel) { setPriority(selection(), pr.dataset.prio || null); return; }
    const del = e.target.closest('[data-del-link]');
    if (del) {
      const l = model.links[del.dataset.delLink];
      if (l) { delete model.links[l.id]; ui.selLink = null; render(); writeUnlink(l.from, l.to); }
      return;
    }
    const tab = e.target.closest('[data-tab]');
    if (tab) { ui.tab = tab.dataset.tab; render(); return; }
    const row = e.target.closest('[data-link-row]');
    if (row && !e.target.closest('select')) { ui.selLink = row.dataset.linkRow; render(); return; }
    const act = e.target.closest('[data-act]');
    if (!act) return;
    switch (act.dataset.act) {
      case 'search': openPicker('jump'); break;
      case 'focus': ui.focus = !ui.focus; render(); break;
      case 'tool': ui.tool = ui.tool === 'select' ? 'pan' : 'select'; render(); break;
      case 'sel-menu': thoughtMenu(e); break;
      case 'sel-clear': ui.multi.clear(); render(); break;
      case 'fit': fit(); break;
      case 'open': openNote(ui.sel); break;
      case 'unplace': if (ui.sel) unplace([ui.sel]); break;
      case 'session': endSession(); break;
      case 'help': new HelpModal(app).open(); break;
      case 'side': toggleSide(); break;
      case 'example': createExample(); break;
      case 'add-layer': addLayer(); break;
      case 'open-folder': pickFolder(); break;
      case 'add-sublayer': addSublayer(ui.layer); break;
      case 'add-virtual': pickVirtualSublayer(ui.layer); break;
      case 'cancel-link': endLinkMode(); break;
      case 'resume-go': setBanner('resume', null); goTo(act.dataset.id); break;
      case 'resume-dismiss': setBanner('resume', null); break;
    }
  });
  $('.tm-layers').addEventListener('auxclick', (e) => {
    const b = e.target.closest('[data-layer]');
    if (b && e.button === 1) { e.preventDefault(); closeMap(b.dataset.layer); }
  });
  $('.tm-layers').addEventListener('mousedown', (e) => { if (e.button === 1) e.preventDefault(); });
  $('.tm-layers').addEventListener('dblclick', (e) => {
    const b = e.target.closest('[data-layer]');
    if (b) renameLayer(b.dataset.layer);
  });
  $('.tm-layers').addEventListener('contextmenu', (e) => {
    const b = e.target.closest('[data-layer]');
    if (!b) return;
    e.preventDefault();
    layerMenu(b.dataset.layer, e);
  });
  const side = $('.tm-side');
  side.addEventListener('change', (e) => {
    const t = e.target;
    if (t.dataset.kind) { const l = model.links[t.dataset.kind]; if (l) addLink(l.from, l.to, t.value); }
    else if (t.dataset.label) { const l = model.links[t.dataset.label]; if (l) { l.label = t.value.trim(); writeLabel(l.from, l.to, l.label); render(); } }
    else if (t.dataset.reason) {
      const n = model.nodes[t.dataset.reason];
      if (n) { n.reason = t.value.trim(); writeFm(n.id, (x) => { x['tm-status'] = 'dead'; if (n.reason) x['tm-reason'] = n.reason; else delete x['tm-reason']; }); }
    }
  });
  side.addEventListener('keydown', (e) => {
    if (e.target.matches('input') && (e.key === 'Enter' || e.key === 'Escape')) { e.target.blur(); viewport.focus(); }
  });

  /* ---------- vault events ---------- */
  // Any _layer.md counts: one outside the maps may just have gained or lost a tm-also-in (a virtual sublayer).
  const watched = (p) => inMaps(p) || p.endsWith('/_layer.md') || !!(model.placed && model.placed.has(p));
  view.registerEvent(app.metadataCache.on('changed', (f) => { if (watched(f.path)) { bodyCache.delete(f.path); refreshSoon(); } }));
  // New notes are picked up by 'changed' once their properties are parsed; folders need this.
  view.registerEvent(app.vault.on('create', (f) => { if (f instanceof TFolder && inMaps(f.path)) refreshSoon(); }));
  view.registerEvent(app.vault.on('delete', (f) => {
    const was = watched(f.path) || (f instanceof TFolder && (S.open || []).includes(f.path));
    if (f instanceof TFolder) {
      // A deleted map folder closes its tab.
      const gone = (p) => p === f.path || p.startsWith(f.path + '/');
      if ((S.open || []).some(gone)) { S.open = S.open.filter((p) => !gone(p)); plugin.saveSoon(); }
      S.recent = (S.recent || []).filter((p) => !gone(p));
    }
    if (was) { bodyCache.delete(f.path); mdCache.delete(f.path); refreshSoon(); }
  }));
  view.registerEvent(app.vault.on('rename', (f, old) => {
    if (ui.sel === old) ui.sel = f.path;
    let hit = watched(old);
    if (f instanceof TFolder) {
      // A renamed or moved folder carries its sublayers, and its map tab, with it.
      const mv = (p) => (p === old ? f.path : p && p.startsWith(old + '/') ? f.path + p.slice(old.length) : p);
      if ((S.open || []).some((p) => mv(p) !== p)) { S.open = S.open.map(mv); hit = true; }
      S.recent = (S.recent || []).map(mv);
      for (const k of Object.keys(S.last || {})) { const v = S.last[k]; delete S.last[k]; S.last[mv(k)] = mv(v); }
      for (const k of Object.keys(S.cams)) if (mv(k) !== k) { S.cams[mv(k)] = S.cams[k]; delete S.cams[k]; }
      if (mv(ui.layer) !== ui.layer) { ui.layer = mv(ui.layer); S.layer = ui.layer; setCamFor(ui.layer); }
      ui.trail = ui.trail.map(mv);
      if (ui.sel) ui.sel = mv(ui.sel);
      plugin.saveSoon();
      setTimeout(() => repairLayerRefs(old, f.path), 800);
    }
    if (f instanceof TFile && f.extension === 'md') setTimeout(() => repairLinks(f, old), 800);
    if (hit || inMaps(f.path)) setTimeout(refreshSoon, 300);
  }));
  // Obsidian may not update links inside properties (depends on a setting), and never updates
  // tm-why labels, so after a rename we point any stale tm- links at the note's new name.
  async function repairLinks(file, oldPath) {
    const oldBase = oldPath.split('/').pop().replace(/\.md$/, '');
    const oldNoExt = oldPath.replace(/\.md$/, '');
    const keys = ['tm-parent', ...KINDS.map((k) => 'tm-' + k)];
    for (const g of app.vault.getMarkdownFiles()) {
      if (g.path === file.path) continue;
      const fm = app.metadataCache.getFileCache(g)?.frontmatter;
      if (!fm || !Object.keys(fm).some((k) => k.startsWith('tm-'))) continue;
      const stale = (s) => typeof s === 'string' && linkTargets(s).some((t) => (t === oldBase || t === oldNoExt) && !dest(t, g.path));
      const linkStale = keys.some((k) => fmList(fm[k]).some(stale));
      const whyStale = fmList(fm['tm-why']).some((s) => String(s).startsWith(oldBase + ' :: '));
      const notesStale = fmList(fm['tm-notes']).some(stale); // virtual cards: "[[Note]] :: x, y"
      if (!linkStale && !whyStale && !notesStale) continue;
      const nl = linkTo(file.path, g.path);
      await app.fileManager.processFrontMatter(g, (x) => {
        for (const k of keys) {
          if (x[k] == null) continue;
          x[k] = Array.isArray(x[k]) ? x[k].map((s) => (stale(s) ? nl : s)) : stale(x[k]) ? nl : x[k];
        }
        if (notesStale) x['tm-notes'] = fmList(x['tm-notes']).map((s) => (stale(s) ? String(s).replace(/\[\[[^\]]*\]\]/, () => nl) : s));
        if (whyStale) x['tm-why'] = fmList(x['tm-why']).map((s) => (String(s).startsWith(oldBase + ' :: ') ? file.basename + String(s).slice(oldBase.length) : s));
      });
    }
  }
  // tm-also-in stores layer paths, so point them at a renamed folder.
  async function repairLayerRefs(oldPath, newPath) {
    const oldRel = relPath(oldPath), newRel = relPath(newPath);
    const fix = (s) => {
      const rel = relOf(s);
      if (rel !== oldRel && !rel.startsWith(oldRel + '/')) return s;
      return newRel + rel.slice(oldRel.length) + String(s).slice(String(s).indexOf(rel) + rel.length);
    };
    for (const g of app.vault.getMarkdownFiles()) {
      if (g.name !== '_layer.md') continue;
      const list = fmList(app.metadataCache.getFileCache(g)?.frontmatter?.['tm-also-in']);
      if (!list.some((s) => fix(s) !== s)) continue;
      await app.fileManager.processFrontMatter(g, (x) => { x['tm-also-in'] = fmList(x['tm-also-in']).map(fix); });
    }
  }
  view.registerDomEvent(window, 'resize', scheduleContext);

  /* ---------- start ---------- */
  async function start() {
    // First run with map tabs: open the layers that already sit in the Thoughtmap folder.
    if (!Array.isArray(S.open)) {
      const rf = fileOf(rootPath());
      S.open = rf instanceof TFolder ? rf.children
        .filter((c) => c instanceof TFolder && !c.name.startsWith('.') && !c.name.startsWith('_'))
        .map((c) => {
          const lf = fileOf(c.path + '/_layer.md');
          const o = Number(lf instanceof TFile ? app.metadataCache.getFileCache(lf)?.frontmatter?.['tm-order'] : NaN);
          return { p: c.path, o: Number.isFinite(o) ? o : 999, n: c.name };
        })
        .sort((a, b) => a.o - b.o || a.n.localeCompare(b.n)).map((x) => x.p) : [];
      plugin.saveSoon();
    }
    await rebuild();
    if (!Object.keys(model.layers).length) {
      S.open = [await createLayer('Main', 0)];
      plugin.saveSoon();
      await rebuild();
    }
    if (!model.layers[ui.layer]) ui.layer = layerList()[0].id;
    S.layer = ui.layer;
    const fresh = !S.cams[ui.layer];
    setCamFor(ui.layer);
    render();
    if (fresh && nodesIn().length) requestAnimationFrame(fit);
    showResume();
    // The view may have had no size yet on the first render: list what is in view once it does.
    setTimeout(scheduleContext, 300);
    api.ready = true;
  }

  const api = {
    start,
    // A note in a closed map, or in a folder that is no map yet: open its folder first.
    async reveal(path) {
      const f = fileOf(path);
      if (!model.nodes[path] && cardFor(path)) { goTo(cardFor(path)); return; }
      if (!model.nodes[path] && f && f.parent && f.parent.path !== '/' && !inMaps(path)) {
        // Reopen the closed map it belongs to; otherwise its own folder becomes a map.
        const home = (S.recent || []).find((r) => isInside(f.parent.path, r) && fileOf(r) instanceof TFolder);
        await openFolder(home || f.parent.path);
      }
      if (model.nodes[path]) goTo(path); else refresh().then(() => goTo(path));
    },
    openFolder,
    pickFolder,
    toggleSide,
    alignLayer() { if (ui.layer) alignCards(ui.layer); },
    toggleActions() { toggleTool('actions'); },
    toggleTool() { toggleTool(S.tool || (TOOLS.some((t) => t.id === S.lastTool) ? S.lastTool : TOOLS[0].id)); },
    renderTool,
    closeCurrent() { const r = mapFor(ui.layer); if (r) closeMap(r); },
    reload() { bodyCache.clear(); mdCache.clear(); S.cams = S.cams || {}; return refresh(); },
    destroy() { stopGlide(); clearTimeout(restTimer); if (noteEd) finishNoteEdit(); hidePeek(); mdComp.unload(); },
    debug() { return { ui, model, drafts, sizes, S }; },
    // Place notes on the layer that is open now (from the command palette or the file menu).
    place(files) { if (ui.layer) placeFiles(files, ui.layer, viewCenter()); return layerName(ui.layer); },
  };
  return api;
}

/* ---------- the Obsidian view and plugin ---------- */
class ThoughtmapView extends ItemView {
  constructor(leaf, plugin) { super(leaf); this.plugin = plugin; this.tm = null; }
  getViewType() { return VIEW_TYPE; }
  getDisplayText() { return 'Thoughtmap'; }
  getIcon() { return 'brain-circuit'; }
  async onOpen() {
    this.tm = mountThoughtmap(this);
    this.app.workspace.onLayoutReady(() => this.tm.start());
  }
  async onClose() { if (this.tm) this.tm.destroy(); }
}

class ThoughtmapSettings extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }
  display() {
    const { containerEl } = this;
    containerEl.empty();
    new Setting(containerEl)
      .setName('Folder for new maps')
      .setDesc('Where “+ Map” creates new maps (a folder each). Any other folder can be opened as a map too: “Open folder…” in the map, or right-click a folder.')
      .addText((t) => t.setPlaceholder('Thoughtmap').setValue(this.plugin.settings.root).onChange(async (v) => {
        this.plugin.settings.root = normalizePath(v.trim() || 'Thoughtmap');
        this.plugin.settings.layer = null;
        await this.plugin.saveData(this.plugin.settings);
        this.plugin.reopenViews();
      }));
    new Setting(containerEl)
      .setName('Align new cards')
      .setDesc('New thoughts and notes placed or moved onto a layer snap to a grid and to the nearest free spot, so they never land on top of another card or a frame. Existing cards are aligned only when you ask: right-click the canvas or a card.')
      .addToggle((t) => t.setValue(this.plugin.settings.autoAlign !== false).onChange(async (v) => {
        this.plugin.settings.autoAlign = v;
        await this.plugin.saveData(this.plugin.settings);
      }));
  }
}

class ThoughtmapPlugin extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULTS, await this.loadData());
    this.settings.cams = this.settings.cams || {};
    this.saveSoon = debounce(() => this.saveData(this.settings), 800, true);
    // Favorites follow renamed and moved notes and folders, also while no map is open.
    this.registerEvent(this.app.vault.on('rename', (f, old) => {
      const mv = (p) => (p === old ? f.path : p && p.startsWith(old + '/') ? f.path + p.slice(old.length) : p);
      const list = this.settings.favorites || [];
      if (!list.some((x) => mv(x.path) !== x.path || mv(x.map) !== x.map)) return;
      for (const x of list) { x.path = mv(x.path); x.map = mv(x.map); }
      this.saveSoon();
      for (const l of this.app.workspace.getLeavesOfType(VIEW_TYPE)) if (l.view.tm) l.view.tm.renderTool();
    }));
    this.registerView(VIEW_TYPE, (leaf) => new ThoughtmapView(leaf, this));
    this.addRibbonIcon('brain-circuit', 'Open Thoughtmap', () => this.activate());
    this.addCommand({ id: 'open', name: 'Open Thoughtmap', callback: () => this.activate() });
    this.addCommand({
      id: 'reveal',
      name: 'Show current note on the Thoughtmap',
      checkCallback: (checking) => {
        const f = this.app.workspace.getActiveFile();
        if (!f || f.extension !== 'md') return false;
        if (!checking) this.activate(f.path);
        return true;
      },
    });
    this.addCommand({ id: 'open-folder', name: 'Open a folder as a map…', callback: () => this.withMap((tm) => tm.pickFolder()) });
    this.addCommand({ id: 'toggle-tools', name: 'Show or hide the tool panel (favorites)', callback: () => this.withMap((tm) => tm.toggleTool()) });
    this.addCommand({ id: 'toggle-panel', name: 'Show or hide the side panel', callback: () => this.withMap((tm) => tm.toggleSide()) });
    this.addCommand({ id: 'toggle-actions', name: 'Show or hide action items', callback: () => this.withMap((tm) => tm.toggleActions()) });
    this.addCommand({ id: 'align', name: 'Align the cards on this layer (grid, no overlaps)', callback: () => this.withMap((tm) => tm.alignLayer()) });
    this.addCommand({ id: 'close-map', name: 'Close the current map', callback: () => this.withMap((tm) => tm.closeCurrent()) });
    // File explorer: right-click a folder → open it as a map.
    this.registerEvent(this.app.workspace.on('file-menu', (menu, file) => {
      if (!(file instanceof TFolder) || file.path === '/') return;
      menu.addItem((i) => i.setTitle('Open as Thoughtmap').setIcon('brain-circuit').onClick(() => this.withMap((tm) => tm.openFolder(file.path))));
    }));
    this.addCommand({
      id: 'place-note',
      name: 'Place the current note on the open Thoughtmap layer (without moving it)',
      checkCallback: (checking) => {
        const f = this.app.workspace.getActiveFile();
        const leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0];
        if (!f || f.extension !== 'md' || !leaf || !leaf.view.tm) return false;
        if (!checking) leaf.view.tm.place([f]);
        return true;
      },
    });
    // File explorer: right-click notes → place them on the open layer.
    const placeItem = (menu, files) => {
      const leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0];
      const md = files.filter((f) => f instanceof TFile && f.extension === 'md');
      if (!leaf || !leaf.view.tm || !md.length) return;
      menu.addItem((i) => i.setTitle(md.length > 1 ? `Place ${md.length} notes on the Thoughtmap layer` : 'Place on the Thoughtmap layer').setIcon('map-pin')
        .onClick(() => leaf.view.tm.place(md)));
    };
    this.registerEvent(this.app.workspace.on('file-menu', (menu, file) => placeItem(menu, [file])));
    this.registerEvent(this.app.workspace.on('files-menu', (menu, files) => placeItem(menu, files)));
    this.addSettingTab(new ThoughtmapSettings(this.app, this));
  }
  async onunload() { await this.saveData(this.settings); }
  async activate(path) {
    let leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0];
    if (!leaf) {
      leaf = this.app.workspace.getLeaf('tab');
      await leaf.setViewState({ type: VIEW_TYPE, active: true });
    }
    this.app.workspace.revealLeaf(leaf);
    if (path && leaf.view && leaf.view.tm) setTimeout(() => leaf.view.tm.reveal(path), 300);
  }
  // Open the Thoughtmap view, wait until it has started, then act on it.
  async withMap(fn) {
    await this.activate();
    const leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0];
    for (let i = 0; i < 40 && !(leaf && leaf.view.tm && leaf.view.tm.ready); i++) await new Promise((r) => setTimeout(r, 50));
    if (leaf && leaf.view.tm) fn(leaf.view.tm);
  }
  reopenViews() {
    if (this._reopen) clearTimeout(this._reopen);
    this._reopen = setTimeout(async () => {
      for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
        await leaf.setViewState({ type: 'empty' });
        await leaf.setViewState({ type: VIEW_TYPE });
      }
    }, 800);
  }
}

module.exports = ThoughtmapPlugin;
