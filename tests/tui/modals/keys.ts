/**
 * OpenTUI's mock `pressEnter({ ctrl: true })` writes a bare carriage return,
 * so Ctrl+Enter is sent as its kitty keyboard sequence.
 */
export const CTRL_ENTER = "\x1b[13;5u";
export const TAB = "\t";
export const SHIFT_TAB = "\x1b[Z";
export const BACKSPACE = "\x7f";
