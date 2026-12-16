# Thoughtmap

An [Obsidian](https://obsidian.md) plugin: a layered canvas for thinking. Every thought is a normal Markdown note, and everything the canvas knows about it is stored in the note's properties.

## What it does

- **Maps and layers.** Any folder can be opened as a map. Its subfolders are sublayers, drawn as frames. Zoom into a frame to enter it, zoom out to go back up.
- **Links.** Parent and child branches, strong and loose links, wormholes, and vias between layers.
- **Virtual notes and sublayers.** Show a note or folder from elsewhere on a layer without moving its files. They are drawn with dotted lines.
- **Statuses.** Active, parked, return to, dead end, resolved.
- **Editing on the card**, with Obsidian's own editor.

Press `?` in the map for all keys.

## Install

1. Create the folder `<your vault>/.obsidian/plugins/thoughtmap`.
2. Copy `main.js`, `manifest.json` and `styles.css` into it.
3. In Obsidian, open Settings → Community plugins and turn on **Thoughtmap**.

There is no build step: `main.js` is the source.

## How it is stored

- Thoughts: `tm-` properties in each note (status, position, parent, links).
- Layers: `_layer.md` in the layer's folder (order, colour, frame position, virtual notes).
