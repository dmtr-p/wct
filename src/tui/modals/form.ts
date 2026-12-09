// effect/ui and @effect/ui-opentui are @stability experimental throughout.
import type { OpenTui } from "@effect/ui-opentui";
import { TextAttributes } from "@opentui/core";
import { Schema } from "effect";
import { wheelDirection } from "../input/mouse";

export const ACCENT = "cyan";
export const MUTED = "gray";
export const LIST_MAX_VISIBLE = 5;

export interface ListItem {
  readonly label: string;
  readonly value: string;
  readonly description?: string | undefined;
}

export function filterItems(
  items: readonly ListItem[],
  query: string,
): readonly ListItem[] {
  if (!query) return items;
  const lower = query.toLowerCase();
  return items.filter((item) => item.label.toLowerCase().includes(lower));
}

export const Direction = Schema.Literals([-1, 1]);
export type Direction = typeof Direction.Type;

/** Cycles through `fields`; a missing current field enters from either end. */
export function cycleField<Field extends string>(
  fields: readonly Field[],
  current: Field,
  direction: Direction,
): Field {
  const index = fields.indexOf(current);
  if (index < 0) {
    return (direction === 1 ? fields[0] : fields.at(-1)) ?? current;
  }
  return fields[(index + direction + fields.length) % fields.length] ?? current;
}

/** Keeps a focused field valid after the field list changes. */
export function resolveField<Field extends string>(
  fields: readonly Field[],
  current: Field,
): Field {
  return fields.includes(current) ? current : (fields[0] ?? current);
}

// List selection. Items come from props or command results, so the stored
// index and scroll offset are clamped against the current count when read.

export const ListState = Schema.Struct({
  query: Schema.String,
  index: Schema.Int,
  scroll: Schema.Int,
});
export type ListState = typeof ListState.Type;

export const emptyList: ListState = { query: "", index: 0, scroll: 0 };

export function clampIndex(index: number, count: number): number {
  if (count <= 0) return 0;
  return Math.max(0, Math.min(index, count - 1));
}

export function clampScroll(
  scroll: number,
  count: number,
  maxVisible = LIST_MAX_VISIBLE,
): number {
  return Math.max(0, Math.min(scroll, Math.max(0, count - maxVisible)));
}

export function revealIndex(
  scroll: number,
  index: number,
  count: number,
  maxVisible = LIST_MAX_VISIBLE,
): number {
  const clamped = clampScroll(scroll, count, maxVisible);
  if (index < clamped) return Math.max(0, index);
  if (index >= clamped + maxVisible) {
    return clampScroll(index - maxVisible + 1, count, maxVisible);
  }
  return clamped;
}

/** Selects `index` within `count` rows and scrolls it into view. */
export function selectListIndex(
  list: ListState,
  index: number,
  count: number,
): ListState {
  const next = clampIndex(index, count);
  return {
    ...list,
    index: next,
    scroll: revealIndex(list.scroll, next, count),
  };
}

export function moveListIndex(
  list: ListState,
  direction: Direction,
  count: number,
): ListState {
  return selectListIndex(
    list,
    clampIndex(list.index, count) + direction,
    count,
  );
}

export function scrollList(
  list: ListState,
  delta: number,
  count: number,
): ListState {
  return { ...list, scroll: clampScroll(list.scroll + delta, count) };
}

// Session options: profile selection and the Auto-switch toggle.

export const SessionOptions = Schema.Struct({
  profile: ListState,
  autoSwitch: Schema.Boolean,
});
export type SessionOptions = typeof SessionOptions.Type;

export const initialSessionOptions: SessionOptions = {
  profile: emptyList,
  autoSwitch: true,
};

export function buildProfileItems(
  profileNames: readonly string[],
): readonly ListItem[] {
  return [
    { label: "(default)", value: "" },
    ...profileNames.map((name) => ({ label: name, value: name })),
  ];
}

export function filteredProfiles(
  profileNames: readonly string[],
  options: SessionOptions,
): readonly ListItem[] {
  return filterItems(buildProfileItems(profileNames), options.profile.query);
}

export interface SessionOptionsSubmitState {
  readonly canSubmit: boolean;
  readonly profile: string | undefined;
}

/**
 * Without configured profiles nothing is required. With profiles, a filter
 * that matches nothing blocks submission and the default option omits
 * `--profile`.
 */
export function resolveSessionSubmit(
  profileNames: readonly string[],
  options: SessionOptions,
): SessionOptionsSubmitState {
  if (profileNames.length === 0) return { canSubmit: true, profile: undefined };
  const profiles = filteredProfiles(profileNames, options);
  const selected = profiles[clampIndex(options.profile.index, profiles.length)];
  if (selected === undefined) return { canSubmit: false, profile: undefined };
  return { canSubmit: true, profile: selected.value || undefined };
}

/** A profile filter edit keeps the selection, clamped to the matches. */
export function updateProfileQuery(
  profileNames: readonly string[],
  options: SessionOptions,
  query: string,
): SessionOptions {
  const profile = { ...options.profile, query };
  const count = filteredProfiles(profileNames, { ...options, profile }).length;
  return {
    ...options,
    profile: selectListIndex(profile, profile.index, count),
  };
}

export function moveProfile(
  profileNames: readonly string[],
  options: SessionOptions,
  direction: Direction,
): SessionOptions {
  const count = filteredProfiles(profileNames, options).length;
  return {
    ...options,
    profile: moveListIndex(options.profile, direction, count),
  };
}

export function selectProfile(
  profileNames: readonly string[],
  options: SessionOptions,
  index: number,
): SessionOptions {
  const count = filteredProfiles(profileNames, options).length;
  return {
    ...options,
    profile: selectListIndex(options.profile, index, count),
  };
}

export function scrollProfiles(
  profileNames: readonly string[],
  options: SessionOptions,
  delta: number,
): SessionOptions {
  const count = filteredProfiles(profileNames, options).length;
  return { ...options, profile: scrollList(options.profile, delta, count) };
}

export type SessionField = "profile" | "autoSwitch" | "submit";

export function sessionFields(
  profileNames: readonly string[],
): readonly SessionField[] {
  return profileNames.length > 0
    ? ["profile", "autoSwitch", "submit"]
    : ["autoSwitch", "submit"];
}

export function isSessionField(field: string): field is SessionField {
  return field === "profile" || field === "autoSwitch" || field === "submit";
}

// Keys

export function isSubmitShortcut(key: OpenTui.KeyPayload): boolean {
  return key.key === "return" && key.ctrl;
}

export function isPlainEnter(key: OpenTui.KeyPayload): boolean {
  return key.key === "return" && !key.ctrl && !key.meta && !key.option;
}

export function isSpace(key: OpenTui.KeyPayload): boolean {
  return key.key === "space" || key.sequence === " ";
}

// View helpers

const highlight = (active: boolean) => ({
  fg: active ? ACCENT : undefined,
  attributes: active ? TextAttributes.BOLD : TextAttributes.DIM,
});

/** Text input colors; a transparent background keeps the box's own. */
export const INPUT_STYLE = {
  textColor: MUTED,
  focusedTextColor: "white",
  backgroundColor: "transparent",
  focusedBackgroundColor: "transparent",
} as const;

/** The outer frame of a modal: a focused rounded box with a title. */
export const ModalFrame = <M>(
  h: OpenTui.H<M>,
  options: { readonly title: string; readonly width: number },
) =>
  h.box
    .style({
      border: true,
      borderStyle: "rounded",
      borderColor: ACCENT,
      titleColor: ACCENT,
      flexDirection: "column",
      width: Math.max(options.width, 4),
      paddingLeft: 1,
      paddingRight: 1,
      flexShrink: 0,
    })
    .title(options.title);

/** A rounded box section with a title and an optional footer. */
export const TitledBox = <M>(
  h: OpenTui.H<M>,
  options: {
    readonly title?: string | undefined;
    readonly footer?: string | undefined;
    readonly focused: boolean;
  },
) =>
  h.box
    .style({
      border: true,
      borderStyle: "rounded",
      borderColor: options.focused ? ACCENT : MUTED,
      titleColor: options.focused ? ACCENT : MUTED,
      bottomTitle: options.footer,
      bottomTitleAlignment: "right",
      flexDirection: "column",
      flexShrink: 0,
    })
    .title(options.title);

/**
 * A titled single-line input. The box gets the click so the field focuses
 * through the Model instead of OpenTUI's own click focus.
 */
export const TextField = <M>(
  h: OpenTui.H<M>,
  options: {
    readonly label: string;
    readonly value: string;
    readonly focused: boolean;
    readonly onInput: (value: string) => M;
    readonly onClick: M;
  },
) =>
  TitledBox(h, { title: options.label, focused: options.focused })
    .on("mousedown", options.onClick)
    .children(
      h.input
        .style(INPUT_STYLE)
        .value(options.value)
        .focused(options.focused)
        .on("input", ({ value }) => options.onInput(value)),
    );

/**
 * A titled list whose title doubles as a filter input: the input sits over
 * the top border and shows the title as its placeholder until a query is
 * typed.
 */
export const FilterBox = <M>(
  h: OpenTui.H<M>,
  options: {
    readonly title: string;
    readonly footer: string;
    readonly focused: boolean;
    readonly query: string;
    readonly onQuery: (query: string) => M;
    readonly onScroll?: ((delta: number) => M) | undefined;
  },
) =>
  TitledBox(h, {
    footer: options.footer,
    focused: options.focused,
  })
    .on("mousescroll", ({ scroll }) => {
      const direction = wheelDirection(scroll);
      return options.onScroll === undefined ||
        scroll === undefined ||
        direction === undefined
        ? undefined
        : options.onScroll(direction * scroll.delta);
    })
    .children(
      h.box
        .style({
          position: "absolute",
          top: -1,
          left: 1,
          height: 1,
          zIndex: 1,
        })
        .children(
          h.input
            .style({
              placeholderColor: options.focused ? ACCENT : MUTED,
              textColor: options.focused ? ACCENT : MUTED,
              focusedTextColor: ACCENT,
              backgroundColor: "transparent",
              focusedBackgroundColor: "transparent",
              width: Math.max(options.query.length + 1, options.title.length),
            })
            // A transparent space shows the border beneath it, so the title
            // keeps its gaps with no-break spaces.
            .placeholder(options.title.replaceAll(" ", "\u00a0"))
            .value(options.query)
            .focused(options.focused)
            .on("input", ({ value }) => options.onQuery(value)),
        ),
    );

/** Thumb rows of a list's scrollbar, or null when every item fits. */
export function scrollbarThumb(
  totalItems: number,
  visibleItems: number,
  windowStart: number,
): { start: number; end: number } | null {
  if (totalItems <= visibleItems || visibleItems <= 0) return null;
  const size = Math.max(
    1,
    Math.round((visibleItems / totalItems) * visibleItems),
  );
  const maxThumbStart = visibleItems - size;
  const maxWindowStart = totalItems - visibleItems;
  const start = Math.round((windowStart / maxWindowStart) * maxThumbStart);
  return { start, end: start + size };
}

export function positionFooter(index: number, count: number): string {
  return count > 0 ? `${clampIndex(index, count) + 1} of ${count}` : "0 of 0";
}

/** The visible rows of a list, with the selection marker and click handling. */
export const ListRows = <M>(
  h: OpenTui.H<M>,
  options: {
    readonly items: readonly ListItem[];
    readonly list: ListState;
    readonly focused: boolean;
    readonly onClick: (index: number) => M;
    readonly suffix?: string | undefined;
    readonly emptyLabel?: string | undefined;
    readonly maxVisible?: number | undefined;
  },
) => {
  const maxVisible = options.maxVisible ?? LIST_MAX_VISIBLE;
  const count = options.items.length;
  const index = clampIndex(options.list.index, count);
  // Selection changes reveal through `selectListIndex`, so the stored scroll
  // is used as is: re-revealing here would undo wheel scrolling.
  const scroll = clampScroll(options.list.scroll, count, maxVisible);
  const visible = options.items.slice(scroll, scroll + maxVisible);
  const thumb = scrollbarThumb(count, maxVisible, scroll);
  const rows = visible.map((item, offset) => {
    const rowIndex = scroll + offset;
    const selected = rowIndex === index;
    const onThumb =
      thumb !== null && offset >= thumb.start && offset < thumb.end;
    return h.box
      .key(`${rowIndex}:${item.value}`)
      .style({ flexDirection: "row", height: 1, flexShrink: 0 })
      .on("mousedown", options.onClick(rowIndex))
      .children(
        h.text
          .style({
            fg: selected && options.focused ? ACCENT : undefined,
            wrapMode: "none",
          })
          .children(selected ? "▸ " : "  "),
        h.text
          .style({
            ...highlight(selected),
            fg: undefined,
            wrapMode: "none",
            flexShrink: 1,
          })
          .children(`${item.label}${options.suffix ?? ""}`),
        item.description
          ? h.text
              // The description gives way before the label.
              .style({
                attributes: TextAttributes.DIM,
                wrapMode: "none",
                flexShrink: 100,
              })
              .children(` ${item.description}`)
          : null,
        // Drawn over the enclosing box's right border.
        onThumb
          ? h.box
              .style({ position: "absolute", right: -1, width: 1, height: 1 })
              .children(h.text.style({ fg: ACCENT }).children("█"))
          : null,
      );
  });
  const showEmpty = count === 0 && options.emptyLabel !== undefined;
  // Pad to a fixed height so the controls below don't jump while filtering.
  const padding = Math.max(0, maxVisible - (showEmpty ? 1 : visible.length));
  return [
    ...rows,
    showEmpty
      ? h.text
          .key("empty")
          .style({ attributes: TextAttributes.DIM, height: 1 })
          .children(options.emptyLabel)
      : null,
    padding > 0 ? h.box.key("padding").style({ height: padding }) : null,
  ];
};

export const ToggleRow = <M>(
  h: OpenTui.H<M>,
  options: {
    readonly label: string;
    readonly checked: boolean;
    readonly focused: boolean;
    readonly onClick: M;
  },
) =>
  h.box
    .style({ height: 1, flexShrink: 0 })
    .on("mousedown", options.onClick)
    .children(
      h.text
        .style(highlight(options.focused))
        .children(`${options.checked ? "[x]" : "[ ]"} ${options.label}`),
    );

export const SubmitButton = <M>(
  h: OpenTui.H<M>,
  options: {
    readonly focused: boolean;
    readonly disabled: boolean;
    readonly onClick: M;
  },
) =>
  h.box
    .style({ height: 1, marginTop: 1, flexShrink: 0 })
    .on("mousedown", options.onClick)
    .children(
      h.text
        .style({
          fg: !options.disabled && options.focused ? ACCENT : undefined,
          attributes:
            (options.focused ? TextAttributes.BOLD : 0) |
            (options.disabled || !options.focused ? TextAttributes.DIM : 0),
        })
        .children(`${options.focused ? "▸ " : "  "}Submit`),
    );

/** The footer hint row with a clickable Esc shortcut. */
export const HintRow = <M>(
  h: OpenTui.H<M>,
  options: {
    readonly hints: string;
    readonly escLabel: string;
    readonly onEsc: M;
  },
) =>
  h.box
    .style({ flexDirection: "row", height: 1, marginTop: 1, flexShrink: 0 })
    .children(
      h.text
        .style({
          attributes: TextAttributes.DIM,
          wrapMode: "none",
          flexShrink: 1,
        })
        .children(options.hints),
      h.box
        .style({ flexShrink: 0 })
        .on("mousedown", options.onEsc)
        .children(
          h.text
            .style({ attributes: TextAttributes.DIM, wrapMode: "none" })
            .children(options.escLabel),
        ),
    );

export const Subtitle = <M>(h: OpenTui.H<M>, text: string) =>
  h.text
    .style({ attributes: TextAttributes.DIM, marginBottom: 1, height: 1 })
    .children(text);

/** Profile list, Auto-switch toggle and Submit button shared by the forms. */
export const SessionOptionsSection = <M>(
  h: OpenTui.H<M>,
  options: {
    readonly profileNames: readonly string[];
    readonly state: SessionOptions;
    readonly focusedField: string;
    readonly canSubmit: boolean;
    readonly onProfileQuery: (query: string) => M;
    readonly onProfileClick: (index: number) => M;
    readonly onProfileScroll: (delta: number) => M;
    readonly onAutoSwitchClick: M;
    readonly onSubmitClick: M;
  },
) => {
  const profiles = filteredProfiles(options.profileNames, options.state);
  const profileFocused = options.focusedField === "profile";
  return [
    options.profileNames.length > 0
      ? FilterBox(h, {
          title: "Profile",
          footer: positionFooter(options.state.profile.index, profiles.length),
          focused: profileFocused,
          query: options.state.profile.query,
          onQuery: options.onProfileQuery,
          onScroll: options.onProfileScroll,
        })
          .key("profile")
          .children(
            ListRows(h, {
              items: profiles,
              list: options.state.profile,
              focused: profileFocused,
              onClick: options.onProfileClick,
              emptyLabel: " No matches",
            }),
          )
      : null,
    h.box.key("spacer").style({ height: 1, flexShrink: 0 }),
    ToggleRow(h, {
      label: "Auto-switch",
      checked: options.state.autoSwitch,
      focused: options.focusedField === "autoSwitch",
      onClick: options.onAutoSwitchClick,
    }).key("autoSwitch"),
    SubmitButton(h, {
      focused: options.focusedField === "submit",
      disabled: !options.canSubmit,
      onClick: options.onSubmitClick,
    }).key("submit"),
  ];
};
