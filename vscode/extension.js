/* Thoughtmap for VS Code, view only.
   This side reads notes and hands them to the map. It contains no code that writes, moves or deletes files. */
const vscode = require('vscode');

const SKIP = (name) => name.startsWith('.') || name === 'node_modules';
const IMAGE = /\.(png|jpe?g|gif|svg|webp|bmp|avif)$/i;
let panel = null, ready = null, watcher = null;

const relOf = (root, uri) => {
  const base = root.path.endsWith('/') ? root.path : root.path + '/';
  // Windows paths can differ in case only (C: and c:).
  const same = process.platform === 'win32' ? (x) => x.toLowerCase() : (x) => x;
  return same(uri.path).startsWith(same(base)) ? uri.path.slice(base.length) : null;
};
const skipped = (rel) => rel.split('/').some(SKIP);

async function readNote(uri, rel) {
  const st = await vscode.workspace.fs.stat(uri);
  const e = { path: rel, ctime: st.ctime, mtime: st.mtime, size: st.size };
  if (/\.md$/i.test(rel)) e.text = new TextDecoder('utf-8').decode(await vscode.workspace.fs.readFile(uri));
  return e;
}
// Folders, notes (with text) and image names below dir. Links to other folders are not followed.
async function scan(root, dir, rel, out) {
  let list;
  try { list = await vscode.workspace.fs.readDirectory(dir); } catch (_) { out.unread.push(rel || '/'); return; }
  const files = [];
  for (const [name, type] of list) {
    if (SKIP(name)) continue;
    const p = rel ? rel + '/' + name : name, uri = vscode.Uri.joinPath(dir, name);
    if (type === vscode.FileType.Directory) { out.folders.push(p); await scan(root, uri, p, out); }
    else if ((type & vscode.FileType.File) && (/\.md$/i.test(name) || IMAGE.test(name))) files.push([uri, p]);
  }
  for (let i = 0; i < files.length; i += 40) {
    await Promise.all(files.slice(i, i + 40).map(async ([uri, p]) => {
      try { out.files.push(await readNote(uri, p)); } catch (_) { out.unread.push(p); }
    }));
  }
}
const newScan = () => ({ folders: [], files: [], unread: [] });

// First time in this workspace: take over tabs and favorites from the Obsidian plugin, if it was used here.
async function obsidianSettings(root) {
  try {
    const u = vscode.Uri.joinPath(root, '.obsidian', 'plugins', 'thoughtmap', 'data.json');
    return JSON.parse(new TextDecoder().decode(await vscode.workspace.fs.readFile(u)));
  } catch (_) { return null; }
}

function html(webview, ext) {
  const m = (f) => webview.asWebviewUri(vscode.Uri.joinPath(ext, 'media', f));
  const nonce = require('crypto').randomBytes(16).toString('hex');
  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource} 'unsafe-inline'; font-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<link rel="stylesheet" href="${m('base.css')}"><link rel="stylesheet" href="${m('thoughtmap.css')}"><link rel="stylesheet" href="${m('viewonly.css')}">
</head><body><div id="view"><div class="vs-wait">Reading notes…</div></div>
${['shim.js', 'thoughtmap.js', 'boot.js'].map((f) => `<script nonce="${nonce}" src="${m(f)}"></script>`).join('\n')}
</body></html>`;
}

function setUp(context, p, root) {
  panel = p;
  p.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media'), root] };
  let done;
  ready = new Promise((r) => { done = r; });
  const post = (m) => p.webview.postMessage(m);

  p.webview.onDidReceiveMessage(async (m) => {
    try {
      if (m.type === 'hello') {
        const out = newScan();
        // The second one wakes VS Code's Markdown part up, so cards are formatted from the start.
        await Promise.all([scan(root, root, '', out), vscode.commands.executeCommand('markdown.api.render', ' ').then(() => {}, () => {})]);
        const saved = context.workspaceState.get('settings');
        let settings = saved, imported = false;
        if (!settings) { settings = await obsidianSettings(root); imported = !!settings; }
        post({ type: 'init', ...out, settings: settings || null, imported, first: !saved, base: p.webview.asWebviewUri(root).toString() });
      } else if (m.type === 'started') done();
      else if (m.type === 'settings') await context.workspaceState.update('settings', m.data); // VS Code's own storage, not a file in your notes
      else if (m.type === 'render') {
        let h = null;
        try { h = await vscode.commands.executeCommand('markdown.api.render', m.text); } catch (_) {}
        post({ type: 'rendered', id: m.id, html: typeof h === 'string' ? h : null });
      } else if (m.type === 'open') {
        const uri = vscode.Uri.joinPath(root, m.path), rel = relOf(root, uri);
        if (!rel || skipped(rel)) return;
        const other = vscode.window.tabGroups.all.find((g) => g.viewColumn !== p.viewColumn);
        const column = other ? other.viewColumn : vscode.ViewColumn.Beside;
        await vscode.commands.executeCommand('vscode.open', uri, { viewColumn: column, preview: true });
      } else if (m.type === 'external') {
        if (/^https?:\/\//i.test(m.url)) await vscode.env.openExternal(vscode.Uri.parse(m.url, true));
      } else if (m.type === 'copy') await vscode.env.clipboard.writeText(String(m.text));
    } catch (err) { vscode.window.showErrorMessage('Thoughtmap: ' + err.message); }
  });

  // Saved changes show up on the map.
  const dirty = new Map();
  let timer = null;
  const flush = async () => {
    timer = null;
    const uris = [...dirty.values()]; dirty.clear();
    const out = { type: 'changes', ...newScan(), gone: [] };
    for (const uri of uris) {
      const rel = relOf(root, uri);
      if (!rel || skipped(rel)) continue;
      try {
        const st = await vscode.workspace.fs.stat(uri);
        if (st.type === vscode.FileType.Directory) { out.folders.push(rel); await scan(root, uri, rel, out); }
        else if (/\.md$/i.test(rel) || IMAGE.test(rel)) out.files.push(await readNote(uri, rel));
      } catch (_) { out.gone.push(rel); }
    }
    if (out.folders.length || out.files.length || out.gone.length) post(out);
  };
  const touch = (uri) => { dirty.set(uri.toString(), uri); clearTimeout(timer); timer = setTimeout(flush, 250); };
  watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(root, '**/*'));
  watcher.onDidCreate(touch); watcher.onDidChange(touch); watcher.onDidDelete(touch);
  const w = watcher;
  p.onDidDispose(() => { clearTimeout(timer); w.dispose(); if (panel === p) { panel = null; ready = null; } });
  p.webview.html = html(p.webview, context.extensionUri);
}

const rootFor = (uri) => {
  const f = (uri && vscode.workspace.getWorkspaceFolder(uri)) || (vscode.workspace.workspaceFolders || [])[0];
  return f ? f.uri : null;
};
let shownRoot = null;
async function show(context, uri) {
  const root = rootFor(uri);
  if (!root) {
    const pick = await vscode.window.showInformationMessage('Open the folder with your notes first. Thoughtmap shows its subfolders as maps.', 'Open Folder…');
    if (pick) vscode.commands.executeCommand('vscode.openFolder');
    return false;
  }
  if (panel && shownRoot && shownRoot.toString() !== root.toString()) panel.dispose();
  shownRoot = root;
  if (panel) panel.reveal();
  else setUp(context, vscode.window.createWebviewPanel('thoughtmap', 'Thoughtmap', vscode.ViewColumn.Active, { enableScripts: true, retainContextWhenHidden: true }), root);
  await ready;
  return true;
}

function activate(context) {
  const target = (uri) => uri || (vscode.window.activeTextEditor && vscode.window.activeTextEditor.document.uri);
  const at = (type) => async (uri) => {
    uri = target(uri);
    if (!uri || !(await show(context, uri))) return;
    panel.webview.postMessage({ type, path: relOf(shownRoot, uri) || '' });
  };
  context.subscriptions.push(
    vscode.commands.registerCommand('thoughtmap.open', () => show(context, target())),
    vscode.commands.registerCommand('thoughtmap.openFolder', at('openFolder')),
    vscode.commands.registerCommand('thoughtmap.reveal', at('reveal')),
    vscode.window.registerWebviewPanelSerializer('thoughtmap', {
      async deserializeWebviewPanel(p) {
        const root = rootFor();
        if (!root || panel) { p.dispose(); return; }
        shownRoot = root;
        setUp(context, p, root);
      },
    }),
  );
}
module.exports = { activate, deactivate() {} };
