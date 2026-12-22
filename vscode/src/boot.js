/* Starts the map, and turns everything that would edit into viewing.
   The listeners here are registered on window before the map's own, so they run first. */
(function () {
  const { app, leaf, post, Menu, Modal, Notice, TFile, TFolder } = window.TM;
  const Thoughtmap = window.TM.module.exports;
  const view = document.getElementById('view');
  const tm = () => leaf.view && leaf.view.tm;
  const ui = () => tm().debug().ui;
  const stop = (e) => { e.preventDefault(); e.stopImmediatePropagation(); };
  let said = 0;
  const viewOnly = () => { if (Date.now() - said > 4000) { said = Date.now(); new Notice('View only for now. Press O to open the note beside the map and edit it there.', 4000); } };
  const openCard = (id) => {
    const n = tm().debug().model.nodes[id], f = n && app.vault.getAbstractFileByPath(n.ref || n.id);
    if (f) post({ type: 'open', path: f.path });
  };

  /* ---------- menus and help ---------- */
  const SAFE = /^(Open layer|Close map|Close other maps|Open note|Open in browser|Open .+ in browser|Copy .+|Clear selection|Add to favorites|Remove from favorites|Move up|Move down|Placed here · .*)$/;
  Menu.allow = (i) => i.icon === 'globe' || SAFE.test(i.title);
  Modal.opened = (m) => {
    const dl = m.contentEl.querySelector('.tm-help');
    if (!dl) return;
    const rows = [
      ['O / double-click a card', 'Open the note beside the map'], ['Click a web link / G', 'Open it in the browser'],
      ['Ctrl+C', 'Copy the text of the selected notes'], ['Arrows', '← parent, → child, ↑↓ siblings'],
      ['Wheel / Shift+wheel', 'Move up and down / left and right'], ['Ctrl+wheel / + −', 'Zoom; into a frame to enter it, far out to go up'],
      ['Double-click a frame', 'Enter that sublayer'], ['U', 'Up one layer'], ['[ ]', 'Previous / next open map'], ['Home', 'Fit everything'],
      ['Ctrl+K or /', 'Search all layers'], ['F', 'Focus mode'], ['B', 'Show or hide the side panel'],
      ['Ctrl+click, Ctrl+drag, M, Ctrl+A', 'Select several thoughts'], ['☆ and ☑ at the left', 'Favorites and action items'],
      ['Right-click a folder in the Explorer', 'Open it as a map'],
    ];
    dl.replaceChildren();
    for (const [k, v] of rows) { dl.createEl('dt').createEl('kbd', { text: k }); dl.createEl('dd', { text: v }); }
    const foot = m.contentEl.querySelector('.tm-help-foot');
    if (foot) foot.textContent = 'View only: the map never changes your notes. Notes you edit and save in VS Code update here.';
  };

  /* ---------- mouse ---------- */
  let holding = false; // a card or frame header is pressed: without mouse moves the map sees a click, not a drag
  window.addEventListener('mousedown', (e) => {
    holding = false;
    if (!tm() || !e.target.closest || !e.target.closest('.tm-viewport')) return;
    if (e.target.closest('.tm-card-resize, .tm-frame-corner')) { stop(e); return; }
    if (e.button !== 0) return;
    const card = e.target.closest('.tm-node');
    if (e.target.closest('a, .tm-web, .tm-via, .tm-portal, input')) return;
    if (card && e.detail >= 2) { stop(e); openCard(card.dataset.id); return; }
    holding = !!card || !!e.target.closest('.tm-frame-head');
  }, true);
  window.addEventListener('mousemove', (e) => { if (holding && e.buttons !== 0) e.stopImmediatePropagation(); }, true);
  window.addEventListener('mouseup', () => { holding = false; }, true);
  window.addEventListener('dblclick', (e) => {
    if (!e.target.closest) return;
    if (e.target.closest('.tm-layers')) { e.stopImmediatePropagation(); return; } // would rename a layer
    if (!e.target.closest('.tm-viewport')) return;
    // Double-clicking a frame enters it; a card was opened by the second press; empty space would add a note.
    if (e.target.closest('.tm-frame') && !e.target.closest('.tm-node')) return;
    stop(e);
  }, true);
  window.addEventListener('click', (e) => {
    if (e.target.closest && e.target.closest('.tm-node input.task-list-item-checkbox')) { stop(e); viewOnly(); }
  }, true);
  for (const t of ['dragstart', 'dragover', 'drop']) window.addEventListener(t, (e) => { e.preventDefault(); e.stopImmediatePropagation(); }, true);

  /* ---------- keys ---------- */
  window.addEventListener('keydown', (e) => {
    if (!tm() || document.querySelector('.modal-container, .menu') || e.target.matches('input, textarea, select')) return;
    if (!view.contains(e.target) && e.target !== document.body) return;
    const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    if (e.altKey && k === 't') { stop(e); viewOnly(); return; }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (k === ' ' || k === 'F2') { stop(e); if (ui().sel) openCard(ui().sel); return; }
    if (e.target.matches('button, a') && (k === 'Enter' || k === 'Tab')) { e.stopImmediatePropagation(); return; } // normal keyboard use of buttons
    if (['Tab', 'Enter', 'Delete', 'Backspace', 'p', 't', 's', 'l', 'w', 'v', '1', '2', '3', '4', '5'].includes(k)) { stop(e); viewOnly(); }
  }, true);

  /* ---------- start ---------- */
  // The maps to open: the saved tabs that still exist, else the topmost folders that hold a map, else the first folder with notes.
  function startMaps(saved) {
    const dir = (p) => app.vault.getAbstractFileByPath(p) instanceof TFolder;
    const ok = (saved || []).filter((p) => p && p !== '/' && dir(p));
    if (ok.length) return ok;
    const maps = [];
    const isMap = (d) => d.children.some((c) => c instanceof TFile && (c.name === '_layer.md' || (c.extension === 'md' && (app.metadataCache.getFileCache(c).frontmatter || {})['tm-x'] != null)));
    const walk = (d) => { for (const c of d.children) if (c instanceof TFolder) { if (isMap(c)) maps.push(c.path); else walk(c); } };
    walk(app.vault.getRoot());
    if (maps.length) return maps.sort((a, b) => a.localeCompare(b)).slice(0, 8);
    const count = (d) => d.children.reduce((s, c) => s + (c instanceof TFolder ? count(c) : c.extension === 'md' ? 1 : 0), 0);
    const best = app.vault.getRoot().children.filter((c) => c instanceof TFolder && count(c)).sort((a, b) => count(b) - count(a))[0];
    return best ? [best.path] : [];
  }
  const say = (title, text) => { view.replaceChildren(); const d = view.createDiv({ cls: 'vs-wait' }); d.createEl('strong', { text: title }); d.createEl('p', { text }); };
  let started = false, starting = false;
  async function start({ settings, imported, first }) {
    if (started || starting) return;
    const open = startMaps(settings && settings.open);
    if (!open.length) { say('No folder with notes yet', 'Thoughtmap shows each folder of Markdown notes as a map. Open the folder that contains your note folders; loose notes at the top level are not shown.'); return; }
    starting = true;
    window.TM.settings = { ...(settings || {}), open };
    // A VS Code tab is often narrow: leave the room to the map until a panel is asked for.
    if (first && view.clientWidth < 1100) Object.assign(window.TM.settings, { tool: null, lastTool: 'favorites', sideHidden: true });
    const plugin = new Thoughtmap(app);
    await plugin.onload();
    const v = plugin.make_(leaf);
    leaf.view = v;
    v.tm = null;
    const empty = view.ownerDocument;
    await v.onOpen();
    for (let i = 0; i < 200 && !tm().ready; i++) await new Promise((r) => setTimeout(r, 25));
    started = true;
    empty.querySelector('.tm-empty').innerHTML = '<p><strong>No notes on this layer.</strong></p>';
    empty.querySelector('.tm-hint').innerHTML = '<kbd>[</kbd> <kbd>]</kbd> switch · <kbd>U</kbd> up a level · zoom into a frame to enter it · view only';
    if (imported) new Notice('Opened with your tabs and favorites from Obsidian.', 5000);
    window.addEventListener('blur', () => { if (plugin.saveSoon) plugin.saveSoon(); });
  }

  /* ---------- messages from VS Code ---------- */
  function take(m) {
    const { vault, metadataCache } = app, made = [], changed = [], gone = [];
    for (const p of m.gone || []) { gone.push(...vault.drop_(p)); }
    for (const p of m.folders) if (!vault.map.has(p)) made.push(vault.folder_(p));
    for (const e of m.files) {
      const is = vault.map.has(e.path);
      const f = vault.put_(e);
      metadataCache.forget_(e.path);
      (is ? changed : made).push(f);
    }
    for (const f of gone) metadataCache.forget_(f.path);
    metadataCache.forget_();
    return { made, changed, gone };
  }
  // One message at a time and in order: the map may still be starting when a change arrives.
  let line = Promise.resolve();
  window.addEventListener('message', (e) => {
    const m = e.data;
    if (m.type === 'init') line = line.then(async () => {
      take(m);
      window.TM.initial = m;
      await start(m);
      if (m.unread.length) new Notice(`${m.unread.length} item${m.unread.length > 1 ? 's' : ''} could not be read, for example ${m.unread[0]}`, 8000);
      post({ type: 'started' });
    }).catch((err) => { console.error(err); say('The map could not start', err.message); post({ type: 'started' }); });
    else if (m.type === 'changes') line = line.then(async () => {
      const { made, changed, gone } = take(m);
      if (!started) { await start(window.TM.initial || {}); return; }
      for (const f of gone) app.vault.trigger('delete', f);
      for (const f of made) app.vault.trigger('create', f);
      for (const f of [...made, ...changed]) if (f instanceof TFile && f.extension === 'md') app.metadataCache.trigger('changed', f);
    }).catch((err) => console.error(err));
    else if (m.type === 'openFolder') line = line.then(async () => {
      if (!m.path) { new Notice('This is the top folder. Choose one of the folders inside it.'); return; }
      if (tm()) await tm().openFolder(m.path);
    });
    else if (m.type === 'reveal') line = line.then(async () => {
      if (!tm()) return;
      if (!m.path.includes('/')) { new Notice('This note is not in a folder, so it is on no map.'); return; }
      await tm().reveal(m.path);
    });
  });
  post({ type: 'hello' });
})();
