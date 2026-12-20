# Thoughtmap

An [Obsidian](https://obsidian.md) plugin: a layered canvas for thinking. Every thought is a normal Markdown note, and everything the canvas knows about it is stored in the note's properties.

## What it does

- **Maps and layers.** Any folder can be opened as a map. Its subfolders are sublayers, drawn as frames. Zoom into a frame to enter it, zoom out to go back up. Drag a frame by its header onto another frame to move its folder in there.
- **Links.** Parent and child branches, strong and loose links, wormholes, and vias between layers.
- **Virtual notes and sublayers.** Show a note or folder from elsewhere on a layer without moving its files. They are drawn with dotted lines.
- **Statuses.** Active, parked, return to, dead end, resolved.
- **Checkboxes.** `- [ ]` lines can be ticked on the card.
- **Side panel** with the selected thought, open loops and the tree. Hide it with the Panel button or `B`.
- **Tool panels** at the left edge: each icon opens or collapses one. The first is Favorites, for notes and layers you come back to.
- **Editing on the card**, with Obsidian's own editor.
- **Web links.** Click a web address on a card to open it in your browser; right-click it to copy it. `G` opens the selected note's link, `Ctrl+C` copies its text, and the side panel lists its links with Open and Copy.
- **Aligning.** New cards snap to a grid and to the nearest free spot, never on top of another card or a frame. Right-click the canvas or a card to align existing ones; they stay close to where they were. Turn the automatic part off in the right-click menu or the plugin settings.

Press `?` in the map for all keys.

## Install

1. Create the folder `<your vault>/.obsidian/plugins/thoughtmap`.
2. Copy `main.js`, `manifest.json` and `styles.css` into it.
3. In Obsidian, open Settings → Community plugins and turn on **Thoughtmap**.

There is no build step: `main.js` is the source.

## How it is stored

- Thoughts: `tm-` properties in each note (status, position, parent, links).
- Layers: `_layer.md` in the layer's folder (order, colour, frame position, virtual notes). `tm-titles: true` shows only note titles on that layer. `tm-closed: true` draws its frame as a small box with the name and count. `tm-hide: true` leaves its frame out of the high-level view (when its parent is only seen as a frame), and `tm-hide-cards: true` leaves out only its own cards.
