export interface MouseClickHistory {
  targetId: string;
  timestamp: number;
}

const DOUBLE_CLICK_INTERVAL_MS = 400;

/**
 * The vertical direction of a wheel event. Terminals report horizontal
 * wheels and touchpad swipes as left and right, which must not scroll lists.
 */
export function wheelDirection(
  scroll: { readonly direction: string } | undefined,
): -1 | 1 | undefined {
  if (scroll?.direction === "up") return -1;
  if (scroll?.direction === "down") return 1;
  return undefined;
}

export function mouseClickTargetId(itemId: string, rowIndex: number): string {
  return `${itemId}:row:${rowIndex}`;
}

export function detectDoubleClick(
  previous: MouseClickHistory | null,
  targetId: string,
  timestamp: number,
): { isDoubleClick: boolean; history: MouseClickHistory | null } {
  const elapsed = previous ? timestamp - previous.timestamp : -1;
  const isDoubleClick =
    previous?.targetId === targetId &&
    elapsed >= 0 &&
    elapsed <= DOUBLE_CLICK_INTERVAL_MS;
  return {
    isDoubleClick,
    history: isDoubleClick ? null : { targetId, timestamp },
  };
}
