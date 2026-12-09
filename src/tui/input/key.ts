import type { KeyPayload } from "@effect/ui-opentui/OpenTui";

/** The keyboard facts the TUI routes on, independent of the terminal host. */
export interface Key {
  upArrow?: boolean;
  downArrow?: boolean;
  leftArrow?: boolean;
  rightArrow?: boolean;
  pageUp?: boolean;
  pageDown?: boolean;
  home?: boolean;
  end?: boolean;
  return?: boolean;
  escape?: boolean;
  tab?: boolean;
  backspace?: boolean;
  delete?: boolean;
  ctrl?: boolean;
  shift?: boolean;
  meta?: boolean;
}

export interface KeyInput {
  input: string;
  key: Key;
}

const NAMED: Record<string, keyof Key> = {
  up: "upArrow",
  down: "downArrow",
  left: "leftArrow",
  right: "rightArrow",
  pageup: "pageUp",
  pagedown: "pageDown",
  home: "home",
  end: "end",
  return: "return",
  enter: "return",
  escape: "escape",
  tab: "tab",
  backspace: "backspace",
  delete: "delete",
};

/** Translate an OpenTUI key payload into the routed input and key flags. */
export function toKeyInput(
  payload: Pick<KeyPayload, "key" | "ctrl" | "shift" | "meta">,
): KeyInput {
  const named = NAMED[payload.key];
  const key: Key = {
    ctrl: payload.ctrl,
    shift: payload.shift,
    meta: payload.meta,
  };
  if (named) key[named] = true;
  const input =
    payload.key === "space"
      ? " "
      : named
        ? ""
        : payload.key.length === 1
          ? payload.key
          : "";
  return { input, key };
}
