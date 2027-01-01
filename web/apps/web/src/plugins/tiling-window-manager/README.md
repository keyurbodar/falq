# Tiling Window Manager plugin

Drag any sidebar thread row over the edge (left, right, top, or bottom) of a chat pane and drop it
to split that pane in half and open the dragged thread in the new tile. Drop onto an edge of any
tile to keep splitting recursively. Dropping on the middle of a tile opens the dragged thread in
that tile instead of splitting it; drops on the composer still attach the thread to the message.

- Click a tile to make it the routed/active pane.
- Drag the divider between tiles to resize; double-click it to reset to 50/50.
- Use the tile header to close it or open it in the single view (which clears the tiling layout).
- The layout is stored in `localStorage` under `falq:plugin:tiling-window-manager:v1`.
- Toggle the plugin off in Settings → Labs → Tiling window manager.

Manifest: `falq.plugin.json` (`id: falq.tiling-window-manager`, slot: `workspace`).
