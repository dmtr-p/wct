import {
  mergeBlocker,
  mergeEligibility,
} from "../../../services/pr-merge-service";
import { prIdentity, retainReviewDetails } from "../../../services/pr-model";
import type { AgentListItem } from "../../agent-view";
import { detectDoubleClick } from "../../input/mouse";
import { workspaceIdentityKey, worktreeLifecycleTarget } from "../../lifecycle";
import {
  type PrActionTarget,
  prMenuOptions,
  type PrMenuState,
} from "../../pr-actions";
import type { PrMenuAnchor } from "../../pr-menu-layout";
import { resolveWorktreeTarget, treeItemId } from "../../tree-helpers";
import { Mode, type RepoInfo, type TreeItem } from "../../types";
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
  withError,
  withMode,
  withReport,
  withReturnMode,
} from "../model";
import { capturePosition, restorePosition } from "./helpers";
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
  { token }: { token?: number } = {},
): AppModel {
  const previous = model.prMenu;
  if (!previous) return model;
  const sameScreen = previous.state.screen === state.screen;
  const selected = sameScreen
    ? Math.min(previous.selected, prMenuOptions(state).length - 1)
    : firstEnabled(state);
  return {
    ...model,
    nextId:
      token === undefined ? model.nextId : Math.max(model.nextId, token + 1),
    prMenu: {
      ...previous,
      state,
      hovered: sameScreen ? previous.hovered : null,
      selected: Math.max(0, selected),
      token: token ?? previous.token,
    },
  };
}

/**
 * Request tokens come from the model-wide id counter, so a result for a
 * dismissed menu never matches a menu opened later.
 */
const nextToken = (model: AppModel) => model.nextId;

function openPrMenu(
  model: AppModel,
  target: PrActionTarget,
  anchor: PrMenuAnchor,
): Transition {
  if (model.prMenu?.state.screen === "submitting") return to(model);
  const token = nextToken(model);
  const blocker = target.kind === "pr" ? mergeBlocker(target.pr) : null;
  const state: PrMenuState =
    target.kind === "pr"
      ? {
          screen: "actions",
          target,
          mergeCheck: blocker
            ? { status: "blocked", reason: blocker }
            : { status: "refreshing" },
        }
      : { screen: "actions", target };
  const captured = model.agentsView ? model : capturePosition(model, "pr-menu");
  const opened = withMode(
    {
      ...withReturnMode(captured, "prMenu", model.mode),
      nextId: token + 1,
      prOutcome: null,
      prMenu: {
        state,
        anchor,
        unlinked: false,
        selected: firstEnabled(state),
        hovered: null,
        token,
      },
    },
    Mode.PrMenu,
  );
  return target.kind === "pr" && !blocker
    ? to(
        opened,
        FetchMergeSnapshot.make({
          token,
          repoPath: target.repoPath,
          pr: target.pr,
        }),
      )
    : to(opened);
}

/** Close the menu from any screen and return to the list position it opened at. */
export function dismissPrMenu(model: AppModel): AppModel {
  const { agentNav } = model;
  // Clearing the return offset here skips revealing an agent that the user
  // had scrolled away from.
  const restored = model.agentsView
    ? {
        ...model,
        agentNav: {
          ...agentNav,
          scrollOffset:
            agentNav.confirmationReturnOffset ?? agentNav.scrollOffset,
          confirmationReturnOffset: null,
        },
      }
    : restorePosition(model, "pr-menu", "current");
  return withMode({ ...restored, prMenu: null }, model.returnModes.prMenu);
}

/**
 * A missing association alone is ambiguous: PR data also reloads after a
 * failed scan recovers. Record the removal when it happens.
 */
export function markPrMenuUnlinked(
  previous: AppModel,
  model: AppModel,
): AppModel {
  const menu = model.prMenu;
  if (!menu || previous.pr === model.pr) return model;
  const { repoPath, branch } = menu.state.target;
  const key = workspaceIdentityKey(repoPath, branch);
  return previous.pr.associations.has(key) &&
    !model.pr.associations.has(key) &&
    !model.repos.find((repo) => repo.repoPath === repoPath)?.error
    ? { ...model, prMenu: { ...menu, unlinked: true } }
    : model;
}

/** Whether the menu's checkout is gone or no longer has the menu's PR. */
export function isPrMenuObsolete(model: AppModel): boolean {
  if (!model.prMenu) return false;
  const { anchor, state, unlinked } = model.prMenu;
  const { target } = state;
  const repo = model.repos.find((item) => item.repoPath === target.repoPath);
  // A failed scan lists no worktrees, so it says nothing about the checkout.
  if (!repo?.error && !resolveWorktreeTarget(model.repos, anchor.workspace))
    return true;
  if (target.kind !== "pr") return false;
  const association = model.pr.associations.get(
    workspaceIdentityKey(target.repoPath, target.branch),
  );
  if (!association) return unlinked;
  return (
    !association.pr || prIdentity(association.pr) !== prIdentity(target.pr)
  );
}

function associationTarget(model: AppModel, repo: RepoInfo, branch: string) {
  const association = model.pr.associations.get(
    workspaceIdentityKey(repo.repoPath, branch),
  );
  return {
    repoPath: repo.repoPath,
    branch,
    candidates: association?.candidates ?? [],
    explicit: association?.explicit === true,
    clearTarget: association?.link
      ? { registrationId: repo.id, link: association.link }
      : undefined,
  };
}

/** Agents share their Workspace's PR, or its candidates when none is linked. */
export function openPrActionsForAgent(
  model: AppModel,
  item: AgentListItem,
): Transition {
  const repo = model.repos.find(
    (candidate) => candidate.repoPath === item.repoPath,
  );
  if (!repo || item.isDetached) return to(model);
  const { project, repoPath, worktreePath, branch, pr } = item;
  const anchor = {
    workspace: {
      project,
      repoPath,
      worktreePath,
      branch,
      ...(pr ? { pr } : {}),
    },
  };
  const target = associationTarget(model, repo, branch);
  if (pr) return openPrMenu(model, { ...target, kind: "pr", pr }, anchor);
  return target.candidates.length > 0 || target.clearTarget
    ? openPrMenu(model, { ...target, kind: "group" }, anchor)
    : to(model);
}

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
  const target = associationTarget(model, repo, wt.branch);
  const itemId = treeItemId(item, filteredRepos);
  const anchor: PrMenuAnchor = {
    workspace: {
      project: repo.project,
      ...worktreeLifecycleTarget(repo.repoPath, wt),
    },
    ...(itemId ? { itemId } : {}),
  };
  if (item.detailKind === "candidate-group")
    return openPrMenu(model, { ...target, kind: "group" }, anchor);
  if (
    item.detailKind === "candidate" ||
    (item.detailKind === "pr-fact" && item.meta.factKey === "newer")
  ) {
    const pr =
      item.detailKind === "candidate" ? item.meta.pr : item.meta.candidate;
    return pr
      ? openPrMenu(model, { ...target, kind: "candidate", pr }, anchor)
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
  return openPrMenu(
    model,
    { ...target, kind: "pr", pr: prRow.meta.pr },
    anchor,
  );
}

export function closePrMenu(model: AppModel): AppModel {
  if (!model.prMenu || model.prMenu.state.screen === "submitting") return model;
  const menu = model.prMenu.state;
  if (menu.screen === "confirm")
    return withMenu(model, {
      screen: "actions",
      target: menu.target,
      mergeCheck: { status: "ready", snapshot: menu.snapshot },
    });
  return dismissPrMenu(model);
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
    if (menu.route === "direct") {
      const method = menu.snapshot.methods?.find((m) => id === `method:${m}`);
      if (method) return to(withMenu(model, { ...menu, method }));
    }
    if (id !== "confirm") return to(model);
    const token = nextToken(model);
    return to(
      beginWork(
        withMenu(
          model,
          {
            screen: "submitting",
            target: { ...menu.target, pr: menu.snapshot.pr },
            phase: "verifying",
            route: menu.route,
          },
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
  if (
    menu.screen === "actions" &&
    "mergeCheck" in menu &&
    menu.mergeCheck.status === "ready"
  ) {
    const snapshot = menu.mergeCheck.snapshot;
    const eligibility = mergeEligibility(snapshot);
    if (id === "merge" && eligibility.route === "direct") {
      const [method] = eligibility.methods;
      if (method)
        return to(
          withMenu(model, {
            screen: "confirm",
            target: menu.target,
            route: "direct",
            snapshot,
            method,
          }),
        );
    }
    if (id === "queue" && eligibility.route === "queue")
      return to(
        withMenu(model, {
          screen: "confirm",
          target: menu.target,
          route: "queue",
          snapshot,
        }),
      );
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
      RefreshPrs.make({ kind: "action", repoPath: target.repoPath }),
    );
  if (id === "clear") {
    if (!target.clearTarget)
      return to(
        withError(
          closePrMenu(model),
          "Refresh before clearing the PR association.",
        ),
      );
    const written = writeAssociation(
      closePrMenu(model),
      {
        type: "clear",
        repoPath: target.repoPath,
        branch: target.branch,
        target: target.clearTarget,
      },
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
  if (menu.state.screen === "confirm") {
    const state = menu.state;
    if (state.route === "queue") return model;
    const methods = state.snapshot.methods;
    if (!methods?.length) return model;
    const method =
      methods[
        (methods.indexOf(state.method) + direction + methods.length) %
          methods.length
      ];
    return method ? withMenu(model, { ...state, method }) : model;
  }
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
  if (menu?.state.screen === "confirm") return to(model);
  const option = menu ? prMenuOptions(menu.state)[menu.selected] : undefined;
  return option && !option.disabled
    ? choosePrMenuOption(model, option.id)
    : to(model);
}

export function confirmPrMerge(model: AppModel): Transition {
  return model.prMenu?.state.screen === "confirm"
    ? choosePrMenuOption(model, "confirm")
    : to(model);
}

export const prMenuHandlers = {
  LoadedMergeSnapshot: (model, { token, snapshot, error }) => {
    const menu = model.prMenu;
    if (
      !menu ||
      menu.token !== token ||
      menu.state.screen !== "actions" ||
      menu.state.target.kind !== "pr" ||
      !("mergeCheck" in menu.state) ||
      menu.state.mergeCheck.status !== "refreshing"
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
  VerifiedMerge: (model, { token }) => {
    const menu = model.prMenu;
    if (menu?.token !== token || menu.state.screen !== "submitting")
      return model;
    return withMenu(model, {
      ...menu.state,
      phase: menu.state.route === "queue" ? "queueing" : "merging",
    });
  },
  CompletedMerge: (model, { token, repoPath, outcome, error, changed }) => {
    let next = endWork(model);
    const menu = next.prMenu;
    if (
      !next.quitting &&
      changed &&
      menu?.token === token &&
      menu.state.screen === "submitting"
    ) {
      const previous = menu.state.target.pr;
      const pr = retainReviewDetails(changed.pr, previous);
      const old = previous.headOid;
      const head = pr.headOid;
      const notice =
        old && head && old !== head
          ? `Head changed: ${old.slice(0, 7)} → ${head.slice(0, 7)}. Nothing submitted.`
          : "PR status or merge settings changed. Nothing submitted. Review again.";
      return to(
        isPrMenuObsolete(next)
          ? withError(dismissPrMenu(next), notice)
          : withMenu(next, {
              screen: "actions",
              target: { ...menu.state.target, pr },
              mergeCheck: { status: "ready", snapshot: { ...changed, pr } },
              notice,
            }),
        RefreshPrs.make({ kind: "action", repoPath }),
      );
    }
    const current = next.prMenu?.token === token;
    if (next.quitting) next = withReport(next, outcome ?? error ?? "");
    else if (error && current) next = withError(next, error);
    if (current)
      next = dismissPrMenu({ ...next, prOutcome: outcome ?? next.prOutcome });
    return next.quitting
      ? next
      : to(next, RefreshPrs.make({ kind: "action", repoPath }));
  },
  CompletedAssociationWrite: (model, { outcome, error }) => {
    const next = endWork(model);
    if (next.quitting) return withReport(next, error ?? outcome);
    return error ? withError(next, error) : next;
  },
  HoveredPrMenuOption: (model, { index }) => {
    const menu = model.prMenu;
    if (!menu || menu.hovered === index) return model;
    const option =
      index === null ? undefined : prMenuOptions(menu.state)[index];
    return {
      ...model,
      prMenu: { ...menu, hovered: option && !option.disabled ? index : null },
    };
  },
  ClickedPrMenuOption: (model, { index, at }) => {
    const menu = model.prMenu;
    const option = menu ? prMenuOptions(menu.state)[index] : undefined;
    if (!menu || !option || option.disabled) return model;
    // Keep a burst of clicks from activating a control on the new screen.
    // Changing the merge method is harmless.
    const history = { targetId: "pr-menu-screen", timestamp: at };
    if (
      !option.id.startsWith("method:") &&
      detectDoubleClick(model.lastClick, history.targetId, at).isDoubleClick
    )
      return { ...model, lastClick: history };
    const next = choosePrMenuOption(
      { ...model, lastClick: null, prMenu: { ...menu, selected: index } },
      option.id,
    );
    const screen = next.model.prMenu?.state.screen;
    return screen && screen !== menu.state.screen
      ? { ...next, model: { ...next.model, lastClick: history } }
      : next;
  },
} satisfies Partial<Handlers>;
