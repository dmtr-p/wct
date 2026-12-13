import {
  mergeEligibility,
  type MergeSnapshot,
  mergeSnapshotFingerprint,
} from "../../../services/pr-merge-service";
import { workspaceIdentityKey } from "../../lifecycle";
import {
  type AssociatedTarget,
  type MergeChoice,
  type PrActionTarget,
  prMenuOptions,
  type PrMenuState,
} from "../../pr-actions";
import { Mode, type TreeItem } from "../../types";
import {
  type AssociationWrite,
  FetchMergeSnapshot,
  OpenPrInBrowser,
  RefreshPrs,
  SubmitMerge,
  WritePrAssociation,
} from "../commands";
import { derive } from "../derive";
import {
  type AppModel,
  beginWork,
  endWork,
  type PrMenuModel,
  withError,
  withMode,
  withReport,
  withReturnMode,
} from "../model";
import { type Handlers, to, type Transition } from "./transition";

function firstEnabled(state: PrMenuState): number {
  return Math.max(
    0,
    prMenuOptions(state).findIndex((option) => !option.disabled),
  );
}

function withMenu(
  model: AppModel,
  state: PrMenuState,
  overrides: Partial<Pick<PrMenuModel, "token" | "pendingChoice">> = {},
): AppModel {
  const previous = model.prMenu;
  // A new screen starts at its first enabled option.
  const selected =
    previous && previous.state.screen === state.screen
      ? Math.min(previous.selected, prMenuOptions(state).length - 1)
      : firstEnabled(state);
  return {
    ...model,
    nextId:
      overrides.token === undefined
        ? model.nextId
        : Math.max(model.nextId, overrides.token + 1),
    prMenu: {
      state,
      selected: Math.max(0, selected),
      token: overrides.token ?? previous?.token ?? 0,
      pendingChoice:
        overrides.pendingChoice === undefined
          ? (previous?.pendingChoice ?? null)
          : overrides.pendingChoice,
    },
  };
}

/**
 * Request tokens come from the model-wide id counter, so a result for a
 * dismissed menu never matches a menu opened later.
 */
const nextToken = (model: AppModel) => model.nextId;

function openPrMenu(model: AppModel, target: PrActionTarget): Transition {
  if (model.prMenu?.state.screen === "submitting") return to(model);
  const base = model.prMenu
    ? model
    : withReturnMode(model, "prMenu", model.mode);
  const token = nextToken(base);
  const state: PrMenuState =
    target.kind === "pr"
      ? { screen: "actions", target, mergeCheck: { status: "refreshing" } }
      : { screen: "actions", target };
  const opened = withMode(
    withMenu({ ...base, prMenu: null, prOutcome: null }, state, {
      token,
      pendingChoice: null,
    }),
    Mode.PrMenu,
  );
  return target.kind === "pr"
    ? to(
        opened,
        FetchMergeSnapshot.make({
          token,
          purpose: "load",
          repoPath: target.repoPath,
          baseRepository: target.pr.baseRepository,
          number: target.pr.number,
        }),
      )
    : to(opened);
}

/** Resolve the PR actions target for a selected PR or candidate row. */
export function openPrActionsForItem(
  model: AppModel,
  item: Extract<TreeItem, { type: "detail" }>,
): Transition {
  const relevant = [
    "pr",
    "pr-title",
    "pr-fact",
    "candidate-group",
    "candidate",
  ].includes(item.detailKind);
  if (!relevant) return to(model);
  const { filteredRepos, treeItems } = derive(model);
  const repo = filteredRepos[item.repoIndex];
  const wt = repo?.worktrees[item.worktreeIndex];
  if (!repo || !wt) return to(model);
  const association = model.pr.associations.get(
    workspaceIdentityKey(repo.repoPath, wt.branch),
  );
  const target = {
    repoPath: repo.repoPath,
    branch: wt.branch,
    candidates: association?.candidates ?? [],
    explicit: association?.explicit === true,
  };
  if (item.detailKind === "candidate-group")
    return openPrMenu(model, { ...target, kind: "group" });
  if (
    item.detailKind === "candidate" ||
    (item.detailKind === "pr-fact" && item.meta.factKey === "newer")
  ) {
    const pr =
      item.detailKind === "candidate" ? item.meta.pr : item.meta.candidate;
    return pr
      ? openPrMenu(model, { ...target, kind: "candidate", pr })
      : to(model);
  }
  const prRow =
    item.detailKind === "pr-title" || item.detailKind === "pr-fact"
      ? treeItems.find(
          (candidate) =>
            candidate.type === "detail" &&
            candidate.detailKind === "pr" &&
            candidate.meta.prKey === item.meta.prKey &&
            candidate.repoIndex === item.repoIndex &&
            candidate.worktreeIndex === item.worktreeIndex,
        )
      : item;
  if (prRow?.type !== "detail" || prRow.detailKind !== "pr") return to(model);
  return openPrMenu(model, { ...target, kind: "pr", pr: prRow.meta.pr });
}

export function closePrMenu(model: AppModel): AppModel {
  if (!model.prMenu || model.prMenu.state.screen === "submitting") return model;
  return withMode({ ...model, prMenu: null }, model.returnModes.prMenu);
}

function prepareConfirmation(
  model: AppModel,
  target: AssociatedTarget,
  choice: MergeChoice,
): Transition {
  const token = nextToken(model);
  return to(
    withMenu(
      model,
      { screen: "actions", target, mergeCheck: { status: "refreshing" } },
      { token, pendingChoice: choice },
    ),
    FetchMergeSnapshot.make({
      token,
      purpose: "confirm",
      repoPath: target.repoPath,
      baseRepository: choice.snapshot.pr.baseRepository,
      number: choice.snapshot.pr.number,
    }),
  );
}

function writeAssociation(
  model: AppModel,
  write: AssociationWrite,
  outcome: string,
): Transition {
  if (model.quitting) return to(model);
  return to(beginWork(model), WritePrAssociation.make({ write, outcome }));
}

function choosePrMenuOption(model: AppModel, id: string): Transition {
  const menu = model.prMenu?.state;
  if (model.quitting || !menu || menu.screen === "submitting") return to(model);
  if (id === "cancel") return to(closePrMenu(model));
  if (
    !prMenuOptions(menu).some((option) => option.id === id && !option.disabled)
  )
    return to(model);
  const { target } = menu;
  if (menu.screen === "confirm") {
    const token = nextToken(model);
    return to(
      beginWork(
        withMenu(
          model,
          { screen: "submitting", target: menu.target },
          { token },
        ),
      ),
      SubmitMerge.make({
        token,
        repoPath: menu.target.repoPath,
        snapshot: menu.snapshot,
        ...(menu.route === "direct" ? { method: menu.method } : {}),
      }),
    );
  }
  if (menu.screen === "methods") {
    const method = menu.merge.methods.find((m) => `method:${m}` === id);
    return method
      ? prepareConfirmation(model, menu.target, {
          route: "direct",
          snapshot: menu.merge.snapshot,
          method,
        })
      : to(model);
  }
  if (
    menu.screen === "actions" &&
    "mergeCheck" in menu &&
    menu.mergeCheck.status === "ready"
  ) {
    const snapshot = menu.mergeCheck.snapshot;
    const eligibility = mergeEligibility(snapshot);
    if (id === "merge" && eligibility.route === "direct") {
      const [method] = eligibility.methods;
      if (method && eligibility.methods.length === 1)
        return prepareConfirmation(model, menu.target, {
          route: "direct",
          snapshot,
          method,
        });
      return to(
        withMenu(model, {
          screen: "methods",
          target: menu.target,
          merge: { route: "direct", snapshot, methods: eligibility.methods },
        }),
      );
    }
    if (id === "queue" && eligibility.route === "queue")
      return prepareConfirmation(model, menu.target, {
        route: "queue",
        snapshot,
      });
  }
  if (id === "choose")
    return to(
      withMenu(
        model,
        { screen: "choose", target },
        { token: nextToken(model) },
      ),
    );
  if (id === "open" && target.kind !== "group")
    return to(
      closePrMenu(model),
      OpenPrInBrowser.make({
        repoPath: target.repoPath,
        number: target.pr.number,
        ...(target.pr.url ? { url: target.pr.url } : {}),
      }),
    );
  if (id === "refresh")
    return to(
      closePrMenu(model),
      RefreshPrs.make({ kind: "manual", repoPath: target.repoPath }),
    );
  if (id === "clear") {
    const written = writeAssociation(
      closePrMenu(model),
      { type: "clear", repoPath: target.repoPath, branch: target.branch },
      `Cleared PR association for '${target.branch}'`,
    );
    return written;
  }
  const selected =
    id === "use" && target.kind === "candidate"
      ? target.pr
      : target.candidates.find((pr) => `use:${pr.number}` === id);
  if (!selected) return to(model);
  return writeAssociation(
    closePrMenu(model),
    {
      type: "set",
      repoPath: target.repoPath,
      branch: target.branch,
      pr: selected,
    },
    `Associated PR #${selected.number} with '${target.branch}'`,
  );
}

export function movePrMenuSelection(
  model: AppModel,
  direction: 1 | -1,
): AppModel {
  const menu = model.prMenu;
  if (!menu) return model;
  const options = prMenuOptions(menu.state);
  if (options.length === 0) return model;
  let next = menu.selected;
  for (let i = 0; i < options.length; i++) {
    next = (next + direction + options.length) % options.length;
    if (!options[next]?.disabled)
      return { ...model, prMenu: { ...menu, selected: next } };
  }
  return model;
}

export function chooseSelectedPrMenuOption(model: AppModel): Transition {
  const menu = model.prMenu;
  const option = menu ? prMenuOptions(menu.state)[menu.selected] : undefined;
  return option && !option.disabled
    ? choosePrMenuOption(model, option.id)
    : to(model);
}

function checkedConfirmation(
  model: AppModel,
  snapshot: MergeSnapshot | null,
  error: string | null,
): Transition {
  const menu = model.prMenu;
  const choice = menu?.pendingChoice;
  if (!menu || !choice || menu.state.screen === "submitting") return to(model);
  const target = menu.state.target;
  if (target.kind !== "pr") return to(model);
  if (!snapshot)
    return to(
      withMenu(
        model,
        {
          screen: "actions",
          target,
          mergeCheck: { status: "error", reason: error ?? "unknown error" },
        },
        { pendingChoice: null },
      ),
    );
  const eligibility = mergeEligibility(snapshot);
  const changed =
    mergeSnapshotFingerprint(snapshot) !==
      mergeSnapshotFingerprint(choice.snapshot) ||
    eligibility.route !== choice.route ||
    (choice.route === "direct" &&
      eligibility.route === "direct" &&
      !eligibility.methods.includes(choice.method));
  if (changed)
    return to(
      withMenu(
        model,
        {
          screen: "actions",
          target,
          mergeCheck: { status: "ready", snapshot },
          notice: "PR eligibility or routing changed; choose the action again",
        },
        { pendingChoice: null },
      ),
      RefreshPrs.make({ kind: "action", repoPath: target.repoPath }),
    );
  return to(
    withMenu(
      model,
      { screen: "confirm", target, ...choice, snapshot },
      { pendingChoice: null },
    ),
  );
}

export const prMenuHandlers = {
  LoadedMergeSnapshot: (model, { token, snapshot, error }) => {
    const menu = model.prMenu;
    if (
      !menu ||
      menu.token !== token ||
      menu.state.screen !== "actions" ||
      menu.state.target.kind !== "pr"
    )
      return model;
    return withMenu(model, {
      screen: "actions",
      target: menu.state.target,
      mergeCheck: snapshot
        ? { status: "ready", snapshot }
        : { status: "error", reason: error ?? "unknown error" },
    });
  },
  CheckedMergeConfirmation: (model, { token, snapshot, error }) =>
    model.prMenu?.token === token
      ? checkedConfirmation(model, snapshot, error)
      : model,
  CompletedMerge: (model, { token, repoPath, outcome, error }) => {
    let next = endWork(model);
    const current = next.prMenu?.token === token;
    if (next.quitting) next = withReport(next, outcome ?? error ?? "");
    else if (error && current) next = withError(next, error);
    if (current)
      next = withMode(
        { ...next, prMenu: null, prOutcome: outcome ?? next.prOutcome },
        next.returnModes.prMenu,
      );
    return next.quitting
      ? next
      : to(next, RefreshPrs.make({ kind: "action", repoPath }));
  },
  CompletedAssociationWrite: (model, { outcome, error }) => {
    const next = endWork(model);
    if (next.quitting) return withReport(next, error ?? outcome);
    return error ? withError(next, error) : next;
  },
  ClickedPrMenuOption: (model, { index }) => {
    const menu = model.prMenu;
    const option = menu ? prMenuOptions(menu.state)[index] : undefined;
    if (!menu || !option || option.disabled) return model;
    return chooseSelectedPrMenuOption({
      ...model,
      prMenu: { ...menu, selected: index },
    });
  },
} satisfies Partial<Handlers>;
