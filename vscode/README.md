# Thoughtmap for VS Code (view only)

Shows folders of Markdown notes as a zoomable map: folders are layers, subfolders are frames, notes are cards. It reads the same files and `tm-` properties as the Thoughtmap plugin for Obsidian, and it never changes them.

## Use

1. Open the folder that holds your notes in VS Code (File → Open Folder).
2. Press `F1` and run **Thoughtmap: Open Map**, or right-click a folder in the Explorer → **Open Folder as a Map**.
3. Double-click a card (or press `O`) to open the note beside the map. When you save it, the map updates.

Press `?` on the map for all keys. If the folder was used with the Obsidian plugin, your tabs and favorites are taken over the first time.

## Try it with the sample

The [repository](https://github.com/VSkachkov/thoughtmap-obsidian/tree/vscode/vscode/sample) has a small made-up set of notes in `vscode/sample`. Open that folder itself in VS Code (not the whole repository) and run **Thoughtmap: Open Map**.

## What is different from Obsidian

- Nothing can be moved, added, ticked or edited on the map.
- Embedded notes (`![[Note]]`) show as links, and Obsidian plugins such as Dataview do nothing here.
- Tabs, favorites and view positions are kept in VS Code, not in your notes folder.
- It makes no network requests. Web links open in your browser when you click them.

## Build

`python build.py` makes the `.vsix`. The map is `../main.js` and `../styles.css`, unchanged; `src/shim.js` stands in for Obsidian and `src/boot.js` blocks editing.
