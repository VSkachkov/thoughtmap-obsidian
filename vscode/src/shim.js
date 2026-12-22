/* A stand-in for the parts of Obsidian that Thoughtmap uses, on top of messages to extension.js.
   View only: every function that would change a file refuses. */
(function () {
  const api = acquireVsCodeApi();
  const post = (m) => api.postMessage(m);

  /* ---------- small DOM helpers Obsidian adds ---------- */
  function build(tag, o, into) {
    const el = document.createElement(tag);
    if (typeof o === 'string') o = { cls: o };
    o = o || {};
    if (o.cls) el.className = Array.isArray(o.cls) ? o.cls.join(' ') : o.cls;
    if (o.text != null) el.textContent = o.text;
    if (o.type) el.setAttribute('type', o.type);
    if (o.title) el.title = o.title;
    if (o.placeholder) el.placeholder = o.placeholder;
    if (o.value != null) el.value = o.value;
    for (const [k, v] of Object.entries(o.attr || {})) if (v != null) el.setAttribute(k, v);
    if (into) into.appendChild(el);
    return el;
  }
  Object.assign(HTMLElement.prototype, {
    createEl(t, o) { return build(t, o, this); },
    createDiv(o) { return build('div', o, this); },
    createSpan(o) { return build('span', o, this); },
    empty() { this.replaceChildren(); },
    setText(t) { this.textContent = t; },
    addClass(...c) { this.classList.add(...c.join(' ').split(/\s+/).filter(Boolean)); },
    removeClass(...c) { this.classList.remove(...c); },
    toggleClass(c, on) { this.classList.toggle(c, on); },
  });
  window.createEl = (t, o) => build(t, o);
  window.createDiv = (o) => build('div', o);
  window.createSpan = (o) => build('span', o);

  /* ---------- basics ---------- */
  const normalizePath = (p) => String(p).replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\/|\/$/g, '').trim() || '/';
  function debounce(fn, ms, reset) {
    let t = null, args;
    const f = (...a) => {
      args = a;
      if (t && !reset) return f;
      clearTimeout(t);
      t = setTimeout(() => { t = null; fn(...args); }, ms);
      return f;
    };
    f.cancel = () => { clearTimeout(t); t = null; return f; };
    f.run = () => { if (t) { clearTimeout(t); t = null; fn(...args); } };
    return f;
  }
  class Events {
    constructor() { this.on_ = {}; }
    on(name, cb) { (this.on_[name] ||= []).push(cb); return { off: () => { this.on_[name] = this.on_[name].filter((x) => x !== cb); } }; }
    offref(r) { if (r) r.off(); }
    trigger(name, ...a) { for (const cb of [...(this.on_[name] || [])]) try { cb(...a); } catch (e) { console.error(e); } }
  }
  class Component {
    constructor() { this.offs_ = []; }
    load() { if (this.onload) return this.onload(); }
    unload() { for (const f of this.offs_.splice(0)) f(); if (this.onunload) this.onunload(); }
    register(f) { this.offs_.push(f); }
    registerEvent(r) { if (r) this.register(() => r.off()); }
    registerDomEvent(el, type, cb, o) { el.addEventListener(type, cb, o); this.register(() => el.removeEventListener(type, cb, o)); }
    addChild(c) { return c; }
  }

  /* ---------- note properties: the plain YAML that Obsidian writes ---------- */
  function scalar(s) {
    s = s.trim();
    if (s[0] === '"') { const m = s.match(/^"(?:[^"\\]|\\.)*"/); if (m) try { return JSON.parse(m[0]); } catch (_) { return m[0].slice(1, -1); } }
    if (s[0] === "'") { const m = s.match(/^'((?:[^']|'')*)'/); if (m) return m[1].replace(/''/g, "'"); }
    s = s.replace(/\s+#.*$/, '');
    if (s === '' || s === '~' || s === 'null') return null;
    if (/^(true|false)$/i.test(s)) return s.toLowerCase() === 'true';
    if (/^[-+]?(\d+(\.\d*)?|\.\d+)(e[-+]?\d+)?$/i.test(s)) return Number(s);
    return s;
  }
  function inlineList(s) {
    const out = [];
    let cur = '', q = null, depth = 0;
    for (const c of s) {
      if (q) { cur += c; if (c === q) q = null; continue; }
      if ((c === '"' || c === "'") && !cur.trim()) { q = c; cur += c; continue; }
      if (c === '[') depth++; else if (c === ']') depth--;
      if (c === ',' && !depth) { out.push(cur); cur = ''; } else cur += c;
    }
    if (cur.trim()) out.push(cur);
    return out.map(scalar);
  }
  function frontmatter(text) {
    const m = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)(?:^|\r?\n)---[ \t]*(?:\r?\n|$)/.exec(text);
    if (!m) return null;
    const out = {}, lines = m[1].split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const kv = /^("[^"]+"|'[^']+'|[^\s#:-][^:]*?|-[^\s:][^:]*?)\s*:(?:\s+(.*)|)$/.exec(lines[i]);
      if (!kv) continue;
      const key = kv[1].replace(/^["']|["']$/g, '');
      const v = (kv[2] || '').trim();
      if (/^[|>][-+]?\d*$/.test(v)) {
        const block = [];
        while (i + 1 < lines.length && (/^\s/.test(lines[i + 1]) || !lines[i + 1])) block.push(lines[++i].trim());
        out[key] = block.join(v[0] === '|' ? '\n' : ' ').trim();
      } else if (v[0] === '[' && v[1] !== '[' && v.endsWith(']')) out[key] = inlineList(v.slice(1, -1));
      else if (v && v[0] !== '#') out[key] = scalar(v);
      else {
        const list = [];
        while (i + 1 < lines.length && /^\s*-(\s|$)/.test(lines[i + 1])) list.push(scalar(lines[++i].replace(/^\s*-\s*/, '')));
        out[key] = list.length ? list : null;
      }
    }
    return out;
  }

  /* ---------- files ---------- */
  class TAbstractFile {}
  class TFile extends TAbstractFile {
    constructor(path) {
      super();
      this.path = path; this.name = path.split('/').pop();
      const i = this.name.lastIndexOf('.');
      this.basename = i > 0 ? this.name.slice(0, i) : this.name;
      this.extension = i > 0 ? this.name.slice(i + 1).toLowerCase() : '';
      this.stat = { ctime: 0, mtime: 0, size: 0 };
    }
  }
  class TFolder extends TAbstractFile {
    constructor(path) { super(); this.path = path; this.name = path === '/' ? '' : path.split('/').pop(); this.children = []; }
    isRoot() { return this.path === '/'; }
  }

  // Anything that would change files ends here. refused counts attempts, for the tests.
  const refused = [];
  let lastSaid = 0;
  function refuse(what) {
    refused.push(what);
    if (Date.now() - lastSaid > 3000) { lastSaid = Date.now(); new Notice('View only: Thoughtmap for VS Code does not change your notes yet.'); }
    return Promise.reject(new Error('View only: ' + what));
  }

  class Vault extends Events {
    constructor() { super(); this.root = new TFolder('/'); this.root.parent = null; this.map = new Map([['/', this.root]]); this.text = new Map(); this.md = null; }
    getRoot() { return this.root; }
    getAbstractFileByPath(p) { return p ? this.map.get(normalizePath(p)) || null : null; }
    getMarkdownFiles() { return this.md || (this.md = [...this.map.values()].filter((f) => f instanceof TFile && f.extension === 'md')); }
    async read(f) { return this.text.get(f.path) || ''; }
    async cachedRead(f) { return this.text.get(f.path) || ''; }
    create(p) { return refuse('create ' + p); }
    createFolder(p) { return refuse('create folder ' + p); }
    process(f) { return refuse('change ' + f.path); }
    append(f) { return refuse('append to ' + f.path); }
    trash(f) { return refuse('trash ' + f.path); }
    // Below: only the copy in memory.
    folder_(p) {
      if (this.map.has(p)) return this.map.get(p);
      const i = p.lastIndexOf('/'), up = i < 0 ? this.root : this.folder_(p.slice(0, i));
      const d = new TFolder(p); d.parent = up; up.children.push(d); this.map.set(p, d);
      return d;
    }
    put_(e) {
      let f = this.map.get(e.path);
      if (!(f instanceof TFile)) {
        f = new TFile(e.path);
        const i = e.path.lastIndexOf('/');
        f.parent = i < 0 ? this.root : this.folder_(e.path.slice(0, i));
        f.parent.children.push(f); this.map.set(e.path, f); this.md = null;
      }
      f.stat = { ctime: e.ctime, mtime: e.mtime, size: e.size };
      if (e.text != null) this.text.set(e.path, e.text);
      return f;
    }
    drop_(p) {
      const f = this.map.get(p);
      if (!f || f === this.root) return [];
      const all = [f];
      if (f instanceof TFolder) for (const c of [...f.children]) all.push(...this.drop_(c.path));
      f.parent.children = f.parent.children.filter((c) => c !== f);
      this.map.delete(p); this.text.delete(p); this.md = null;
      return all;
    }
  }
  class MetadataCache extends Events {
    constructor(vault) { super(); this.vault = vault; this.fm = new Map(); this.links_ = null; this.names = null; }
    getFileCache(f) {
      if (!this.fm.has(f.path)) this.fm.set(f.path, { frontmatter: frontmatter(this.vault.text.get(f.path) || '') || undefined });
      return this.fm.get(f.path);
    }
    forget_(p) { if (p) this.fm.delete(p); this.links_ = null; this.names = null; }
    index_() {
      if (this.names) return this.names;
      const n = this.names = { path: new Map(), base: new Map() };
      for (const f of this.vault.map.values()) {
        if (!(f instanceof TFile)) continue;
        const keys = f.extension === 'md' ? [f.path, f.path.slice(0, -3)] : [f.path];
        for (const k of keys) n.path.set(k.toLowerCase(), f);
        for (const k of new Set(f.extension === 'md' ? [f.basename, f.name] : [f.name])) {
          const l = k.toLowerCase();
          if (!n.base.has(l)) n.base.set(l, []);
          n.base.get(l).push(f);
        }
      }
      return n;
    }
    getFirstLinkpathDest(link, from) {
      let want = String(link).split('#')[0].trim().replace(/\\/g, '/');
      if (!want) return this.vault.getAbstractFileByPath(from);
      const n = this.index_(), dir = (from || '').includes('/') ? from.slice(0, from.lastIndexOf('/')) : '';
      if (/^\.\.?\//.test(want)) {
        const parts = dir ? dir.split('/') : [];
        for (const s of want.split('/')) { if (s === '..') parts.pop(); else if (s !== '.') parts.push(s); }
        want = parts.join('/');
      }
      want = want.replace(/^\//, '').toLowerCase();
      if (n.path.has(want)) return n.path.get(want);
      const near = dir && n.path.get(dir.toLowerCase() + '/' + want);
      if (near) return near;
      let c = n.base.get(want.split('/').pop()) || [];
      if (want.includes('/')) c = c.filter((f) => ('/' + f.path.toLowerCase()).endsWith('/' + want) || ('/' + f.path.toLowerCase().replace(/\.md$/, '')).endsWith('/' + want));
      return [...c].sort((a, b) => ((b.parent.path === dir) - (a.parent.path === dir)) || a.path.length - b.path.length)[0] || null;
    }
    get resolvedLinks() {
      if (this.links_) return this.links_;
      const out = this.links_ = {};
      for (const f of this.vault.getMarkdownFiles()) {
        const o = out[f.path] = {};
        const text = (this.vault.text.get(f.path) || '').replace(/^\s*(```|~~~)[\s\S]*?^\s*\1/gm, '').replace(/`[^`\n]*`/g, '');
        const add = (l) => { const d = this.getFirstLinkpathDest(l, f.path); if (d) o[d.path] = (o[d.path] || 0) + 1; };
        for (const m of text.matchAll(/\[\[([^\[\]|#]+)[^\[\]]*\]\]/g)) add(m[1]);
        for (const m of text.matchAll(/\]\((?![a-z][a-z0-9+.-]*:)<?([^)>#\s]+)[^)]*\)/gi)) { try { add(decodeURIComponent(m[1])); } catch (_) {} }
      }
      return out;
    }
  }

  /* ---------- messages, dialogs, menus ---------- */
  class Notice {
    constructor(text, ms = 5000) {
      let box = document.querySelector('.notice-container');
      if (!box) box = document.body.createDiv({ cls: 'notice-container' });
      this.noticeEl = box.createDiv({ cls: 'notice', text });
      this.noticeEl.addEventListener('click', () => this.hide());
      if (ms) setTimeout(() => this.hide(), ms);
    }
    hide() { this.noticeEl.remove(); }
  }
  class Modal {
    constructor(app) {
      this.app = app;
      this.containerEl = build('div', { cls: 'modal-container' });
      this.containerEl.createDiv({ cls: 'modal-bg' }).addEventListener('mousedown', (e) => { e.preventDefault(); this.close(); });
      this.modalEl = this.containerEl.createDiv({ cls: 'modal', attr: { role: 'dialog', 'aria-modal': 'true' } });
      const x = this.modalEl.createEl('button', { cls: 'modal-close clickable-icon', text: '×', attr: { 'aria-label': 'Close' } });
      x.addEventListener('click', () => this.close());
      this.titleEl = this.modalEl.createDiv({ cls: 'modal-title' });
      this.contentEl = this.modalEl.createDiv({ cls: 'modal-content' });
      this.key_ = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); this.close(); } };
    }
    onOpen() {} onClose() {}
    open() {
      this.back_ = document.activeElement;
      document.body.appendChild(this.containerEl);
      window.addEventListener('keydown', this.key_, true);
      this.onOpen();
      if (Modal.opened) Modal.opened(this);
      const x = this.modalEl.querySelector('.modal-close');
      if (x && !this.containerEl.contains(document.activeElement)) x.focus();
    }
    close() {
      if (!this.containerEl.isConnected) return;
      window.removeEventListener('keydown', this.key_, true);
      this.containerEl.remove();
      this.onClose();
      if (this.back_ && this.back_.isConnected) this.back_.focus();
    }
  }
  class SuggestModal extends Modal {
    constructor(app) {
      super(app);
      this.modalEl.addClass('prompt');
      this.modalEl.querySelector('.modal-close').remove(); this.titleEl.remove(); this.contentEl.remove();
      this.inputEl = this.modalEl.createEl('input', { cls: 'prompt-input', type: 'text' });
      this.resultsEl = this.modalEl.createDiv({ cls: 'prompt-results' });
      this.inputEl.addEventListener('input', () => this.fill_());
      this.inputEl.addEventListener('keydown', (e) => {
        if (e.isComposing) return;
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); this.mark_(this.at_ + (e.key === 'ArrowDown' ? 1 : -1)); }
        else if (e.key === 'Enter') { e.preventDefault(); this.choose_(this.at_, e); }
      });
    }
    setPlaceholder(t) { this.inputEl.placeholder = t; }
    open() { super.open(); this.inputEl.focus(); this.fill_(); }
    fill_() {
      this.items_ = this.getSuggestions(this.inputEl.value) || [];
      this.resultsEl.replaceChildren();
      this.items_.forEach((it, i) => {
        const el = this.resultsEl.createDiv({ cls: 'suggestion-item' });
        this.renderSuggestion(it, el);
        el.addEventListener('mousemove', () => this.mark_(i, true));
        el.addEventListener('click', (e) => this.choose_(i, e));
      });
      if (!this.items_.length) this.resultsEl.createDiv({ cls: 'suggestion-empty', text: 'No match' });
      this.mark_(0);
    }
    mark_(i, still) {
      const n = this.items_.length;
      this.at_ = n ? (i + n) % n : -1;
      [...this.resultsEl.children].forEach((el, j) => el.classList.toggle('is-selected', j === this.at_));
      if (!still && n) this.resultsEl.children[this.at_].scrollIntoView({ block: 'nearest' });
    }
    choose_(i, e) { const it = this.items_[i]; if (!it) return; this.close(); this.onChooseSuggestion(it, e); }
  }
  class MenuItem {
    setTitle(t) { this.title = t; return this; }
    setIcon(i) { this.icon = i; return this; }
    setChecked(c) { this.checked = c; return this; }
    setDisabled(d) { this.disabled = d; return this; }
    onClick(f) { this.click = f; return this; }
  }
  class Menu {
    constructor() { this.items = []; }
    addItem(f) { const i = new MenuItem(); f(i); if (!Menu.allow || Menu.allow(i)) this.items.push(i); return this; }
    addSeparator() { if (this.items.length && this.items[this.items.length - 1] !== '-') this.items.push('-'); return this; }
    showAtMouseEvent(e) { return this.showAtPosition({ x: e.clientX, y: e.clientY }); }
    showAtPosition({ x, y }) {
      if (Menu.current) Menu.current.hide();
      while (this.items[this.items.length - 1] === '-') this.items.pop();
      if (!this.items.length) return this;
      Menu.current = this;
      const el = this.el = document.body.createDiv({ cls: 'menu', attr: { role: 'menu' } });
      for (const i of this.items) {
        if (i === '-') { el.createDiv({ cls: 'menu-separator' }); continue; }
        const r = el.createDiv({ cls: 'menu-item' + (i.disabled ? ' is-disabled' : ''), text: i.title, attr: { role: 'menuitem', tabindex: '-1' } });
        if (i.checked) r.addClass('is-checked');
        if (!i.disabled) r.addEventListener('click', (e) => { this.hide(); if (i.click) i.click(e); });
      }
      const b = el.getBoundingClientRect();
      el.style.left = Math.max(4, Math.min(x, innerWidth - b.width - 4)) + 'px';
      el.style.top = Math.max(4, Math.min(y, innerHeight - b.height - 4)) + 'px';
      this.out_ = (e) => { if (!el.contains(e.target)) this.hide(); };
      this.key_ = (e) => {
        const rows = [...el.querySelectorAll('.menu-item:not(.is-disabled)')], at = rows.indexOf(document.activeElement);
        if (e.key === 'Escape') this.hide();
        else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { if (rows.length) rows[(at + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length].focus(); }
        else if (e.key === 'Enter' && at >= 0) rows[at].click();
        else return;
        e.preventDefault(); e.stopImmediatePropagation();
      };
      window.addEventListener('mousedown', this.out_, true);
      window.addEventListener('keydown', this.key_, true);
      window.addEventListener('blur', this.gone_ = () => this.hide());
      return this;
    }
    hide() {
      if (!this.el) return;
      this.el.remove(); this.el = null;
      window.removeEventListener('mousedown', this.out_, true);
      window.removeEventListener('keydown', this.key_, true);
      window.removeEventListener('blur', this.gone_);
      if (Menu.current === this) Menu.current = null;
    }
  }
  const ICONS = {
    star: '<path d="M12 3l2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3l-5.6 2.9 1.1-6.2L3 9.6l6.2-.9z"/>',
    'list-checks': '<path d="M11 6h10M11 12h10M11 18h10M3 6l1.5 1.5L7.5 4.5M3 12l1.5 1.5 3-3M3 18l1.5 1.5 3-3"/>',
  };
  function setIcon(el, name) {
    if (ICONS[name]) el.innerHTML = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;
  }

  /* ---------- showing note text: VS Code's own Markdown, then the Obsidian extras ---------- */
  let rid = 0, base = '';
  const waiting = new Map();
  const asHtml = (text) => new Promise((r) => { const id = ++rid; waiting.set(id, r); post({ type: 'render', id, text }); });
  const uriOf = (f) => base.replace(/\/$/, '') + '/' + f.path.split('/').map(encodeURIComponent).join('/');
  function extras(el, from, app) {
    for (const x of el.querySelectorAll('script, style, iframe, object, embed, form, link, meta, base')) x.remove();
    for (const x of el.querySelectorAll('[id^="markdown-"]')) if (!x.textContent.trim()) x.remove();
    for (const x of el.querySelectorAll('*')) { x.removeAttribute('id'); x.removeAttribute('data-line'); x.classList.remove('code-line'); if (!x.classList.length) x.removeAttribute('class'); }
    const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT), nodes = [];
    while (w.nextNode()) if (!w.currentNode.parentElement.closest('pre, code, a, .katex')) nodes.push(w.currentNode);
    for (const t of nodes) {
      const li = t.parentElement.closest('li');
      const first = li && [...li.childNodes].find((c) => c.nodeType === 1 || c.data.trim());
      const box = li && (first === t || (first && first.nodeName === 'P' && first.firstChild === t)) && /^\s*\[(.)\](?=\s|$)/.exec(t.data);
      if (box) {
        const i = build('input', { type: 'checkbox', cls: 'task-list-item-checkbox' });
        if (box[1] !== ' ') i.setAttribute('checked', '');
        li.classList.add('task-list-item');
        li.dataset.task = box[1];
        t.data = t.data.slice(box[0].length);
        t.before(i);
      }
      const inP = t.parentElement.closest('p, li, td, th, h1, h2, h3, h4, h5, h6') && !/^(UL|OL|TABLE|TR|BLOCKQUOTE)$/.test(t.parentElement.nodeName);
      const parts = t.data.split(/(!?\[\[[^\[\]]+\]\]|==[^=\n]+==|\n)/);
      if (parts.length < 2) continue;
      const frag = document.createDocumentFragment();
      parts.forEach((s, k) => {
        const l = /^(!?)\[\[([^\[\]|]+)(?:\|([^\[\]]*))?\]\]$/.exec(s);
        if (l) {
          const f = app.metadataCache.getFirstLinkpathDest(l[2], from);
          if (l[1] && f && f.extension !== 'md') { const im = build('img', { attr: { src: uriOf(f), alt: f.name } }); if (/^\d+$/.test(l[3] || '')) im.width = +l[3]; frag.append(im); }
          else frag.append(build('a', { cls: 'internal-link' + (f ? '' : ' is-unresolved'), text: l[3] && !l[1] ? l[3] : l[2].replace(/^.*\//, '').replace('#', ' > '), attr: { href: l[2], 'data-href': l[2] } }));
        } else if (/^==.+==$/.test(s)) frag.append(build('mark', { text: s.slice(2, -2) }));
        else if (s === '\n' && inP && (parts[k + 1] || '').trim() && (parts.slice(0, k).join('').trim() || t.previousSibling)) frag.append(document.createElement('br'));
        else frag.append(s);
      });
      t.replaceWith(frag);
    }
    for (const a of el.querySelectorAll('a[href]:not(.internal-link)')) {
      const h = a.getAttribute('href');
      if (/^[a-z][a-z0-9+.-]*:/i.test(h)) { a.classList.add('external-link'); if (!/^(https?|mailto):/i.test(h)) a.removeAttribute('href'); }
      else { let d = h; try { d = decodeURIComponent(h); } catch (_) {} a.classList.add('internal-link'); a.dataset.href = d; }
    }
    for (const im of el.querySelectorAll('img')) {
      const s = im.getAttribute('src') || '';
      if (s.startsWith(base) || s.startsWith('data:')) continue;
      let d = s; try { d = decodeURIComponent(s); } catch (_) {}
      const f = !/^[a-z][a-z0-9+.-]*:/i.test(s) && app.metadataCache.getFirstLinkpathDest(d, from);
      if (f) im.src = uriOf(f); else im.replaceWith(build('span', { cls: 'vs-noimg', text: `[image: ${im.alt || s}]` }));
    }
    for (const q of el.querySelectorAll('blockquote')) {
      const p = q.querySelector('p'), t = p && p.firstChild;
      const m = t && t.nodeType === 3 && /^\[!([\w-]+)\][-+]?\s*/.exec(t.data);
      if (m) { t.data = t.data.slice(m[0].length); q.classList.add('callout'); q.prepend(build('div', { cls: 'callout-title', text: m[1][0].toUpperCase() + m[1].slice(1) })); }
    }
  }
  const MarkdownRenderer = {
    async render(app, text, el, path) {
      const h = await asHtml(text);
      if (h == null) { el.createEl('p', { text }); return; }
      // Parsed in an inert document: nothing in a note loads or runs before it is cleaned.
      const doc = new DOMParser().parseFromString(h, 'text/html');
      const at = String(path).split('/@/').pop();
      const box = document.createElement('div');
      extras(doc.body, at, app);
      box.append(...doc.body.childNodes);
      el.append(...box.childNodes);
    },
  };

  /* ---------- app, view, plugin ---------- */
  const vault = new Vault(), metadataCache = new MetadataCache(vault);
  const leaf = { view: null };
  const openFile = (f) => post({ type: 'open', path: f.path });
  const workspace = Object.assign(new Events(), {
    getLeavesOfType: () => (leaf.view ? [leaf] : []),
    getLeaf: () => ({ openFile: async (f) => openFile(f) }),
    getActiveFile: () => null,
    getActiveViewOfType: () => leaf.view,
    onLayoutReady: (f) => f(),
    revealLeaf() {},
    openLinkText(link, from) {
      const at = from || (leaf.view && leaf.view.tm && leaf.view.tm.debug().ui.sel) || '';
      const f = metadataCache.getFirstLinkpathDest(link, String(at).split('/@/').pop());
      if (f) openFile(f); else new Notice(`There is no note “${link}”.`);
    },
  });
  const app = {
    vault, metadataCache, workspace, scope: null,
    fileManager: {
      processFrontMatter: (f) => refuse('change properties of ' + f.path),
      renameFile: (f, to) => refuse(`move ${f.path} to ${to}`),
      trashFile: (f) => refuse('trash ' + f.path),
    },
  };
  class ItemView extends Component { constructor(l) { super(); this.leaf = l; this.app = app; this.contentEl = document.getElementById('view'); this.containerEl = this.contentEl; } }
  class Plugin extends Component {
    constructor(a) { super(); this.app = a; }
    loadData() { return Promise.resolve(window.TM.settings); }
    saveData(d) { post({ type: 'settings', data: JSON.parse(JSON.stringify(d)) }); return Promise.resolve(); }
    registerView(t, make) { this.make_ = make; }
    addRibbonIcon() {} addCommand() {} addSettingTab() {}
  }
  class Scope { register() {} }

  window.open = (u) => { if (/^https?:/i.test(u)) post({ type: 'external', url: u }); return null; };
  try { Object.defineProperty(navigator.clipboard, 'writeText', { value: async (t) => post({ type: 'copy', text: t }) }); } catch (_) {}

  window.addEventListener('message', (e) => {
    const m = e.data;
    if (m.type === 'rendered') { const r = waiting.get(m.id); waiting.delete(m.id); if (r) r(m.html); }
    else if (m.type === 'init') base = m.base;
  });

  window.TM = { app, leaf, post, refused, settings: null, Notice, Menu, Modal, TFile, TFolder, frontmatter };
  const obsidian = { Plugin, ItemView, Modal, SuggestModal, Notice, PluginSettingTab: class {}, Setting: class {}, TFile, TFolder, MarkdownRenderer, Component, normalizePath, debounce, Menu, Scope, setIcon };
  window.TM.require = (n) => { if (n === 'obsidian') return obsidian; throw new Error('No module ' + n); };
  window.TM.module = { exports: {} };
})();
