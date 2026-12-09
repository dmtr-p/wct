export function clampListScrollOffset(
  offset: number,
  totalItems: number,
  maxVisible: number,
): number {
  return Math.max(0, Math.min(offset, Math.max(0, totalItems - maxVisible)));
}

export function scrollToRevealListItem(
  offset: number,
  selectedIndex: number,
  totalItems: number,
  maxVisible: number,
): number {
  const clamped = clampListScrollOffset(offset, totalItems, maxVisible);
  if (selectedIndex < clamped) return Math.max(0, selectedIndex);
  if (selectedIndex >= clamped + maxVisible) {
    return clampListScrollOffset(
      selectedIndex - maxVisible + 1,
      totalItems,
      maxVisible,
    );
  }
  return clamped;
}
