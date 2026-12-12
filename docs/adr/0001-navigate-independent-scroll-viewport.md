---
status: accepted
---

# Tree and modal lists use independent scroll offsets

The worktree tree tracks its viewport offset independently of its selection.
The mouse wheel scrolls content without moving the selected item; keyboard
navigation moves the viewport only far enough to reveal the selected item.

`src/tui/tree-navigation.ts` owns the tree's selection, viewport, and saved
return positions. `buildTreeRows` in `src/tui/tree-helpers.ts` supplies the
visual rows shared by rendering and windowing. A logical tree item can occupy
multiple terminal rows, each with its own mouse target.

The form modals in `src/tui/modals/form.ts` also track an independent offset
for their lists. Wheel scrolling leaves selection unchanged. Selection or
filter changes reveal the selected item; list size changes clamp the offset.
The Agents view applies `scrollToRevealListItem` and `clampListScrollOffset`
from `src/tui/utils/list-scroll.ts` the same way.

Keeping viewport and selection separate lets users browse with the wheel
without changing the target of a keyboard action. Both tree and modal lists
must clamp offsets when their contents or available height change.
