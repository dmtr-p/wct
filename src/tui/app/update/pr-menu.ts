import type { WorkspaceIdentityKey } from "../../../services/identities";
import {
  mergeBlocker,
  mergeEligibility,
} from "../../../services/pr-merge-service";
import {
  type PrFacts,
  prIdentity,
  retainReviewDetails,
} from "../../../services/pr-model";
import type { AgentListItem } from "../../agent-view";
import { workspaceIdentityKey, worktreeLifecycleTarget } from "../../lifecycle";
import {
  type PrActionTarget,
  type PrMenuOption,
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
  RefreshPrMenu,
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
import { prStateForRepositories } from "../pr-hydration";
import { capturePosition, restorePosition } from "./helpers";
import { type Handlers, to, type Transition } from "./transition";

/**
 * The first option that can be chosen, or one in progress. A menu waiting for
 * its merge check starts there, so the selection never moves between actions.
 */
function firstOption(state: PrMenuState): number {
  return Math.max(0, prMenuOptions(state).findIndex(isSelectable));
}

const isSelectable = ({ disabled, progress }: PrMenuOption) =>
  !disabled || progress === true;

/**
 * Follow the selected option when others move. The merge check keeps its place
 * as it becomes the merge action. A candidate that disappears leaves nothing
 * selected, so Enter cannot link its neighbor.
 */
function keepSelection(
  { state, selected }: PrMenuModel,
  options: readonly PrMenuOption[],
): number | undefined {
  const current = prMenuOptions(state)[selected];
  const moved = options.findIndex((option) => option.id === current?.id);
  if (state.screen === "choose")
    return selected < 0 || current ? moved : undefined;
  const index = moved < 0 && current?.progress ? selected : moved;
  const option = options[index];
  return option && isSelectable(option) ? index : undefined;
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
    ? (keepSelection(previous, prMenuOptions(state)) ?? firstOption(state))
    : firstOption(state);
  return {
    ...model,
    nextId:
      token === undefined ? model.nextId : Math.max(model.nextId, token + 1),
    prMenu: {
      ...previous,
      state,
      hovered: sameScreen ? previous.hovered : null,
      selected,
      token: token ?? previous.token,
    },
  };
}

/**
 * Request tokens come from the model-wide id counter, so a result for a
 * dismissed menu never matches a menu opened later.
 */
const nextToken = (model: AppModel) => model.nextId;

/** The actions screen for a target, and the merge rule lookup it needs. */
function actionsScreen(target: PrActionTarget, token: number) {
  const blocker = target.kind === "pr" ? mergeBlocker(target.pr) : null;
  const state: Extract<PrMenuState, { screen: "actions" }> =
    target.kind === "pr"
      ? {
          screen: "actions",
          target,
          mergeCheck: blocker
            ? { status: "blocked", reason: blocker }
            : { status: "refreshing" },
        }
      : { screen: "actions", target };
  return {
    state,
    commands:
      target.kind === "pr" && !blocker
        ? [
            FetchMergeSnapshot.make({
              token,
              repoPath: target.repoPath,
              pr: target.pr,
            }),
          ]
        : [],
  };
}

function openPrMenu(
  model: AppModel,
  target: PrActionTarget,
  anchor: PrMenuAnchor,
): Transition {
  if (model.prMenu?.state.screen === "submitting") return to(model);
  const token = nextToken(model);
  const { state, commands } = actionsScreen(target, token);
  const captured = model.agentsView ? model : capturePosition(model, "pr-menu");
  const opened = withMode(
    {
      ...withReturnMode(captured, "prMenu", model.mode),
      nextId: token + 1,
      prOutcome: null,
      prMenu: {
        state,
        anchor,
        selected: firstOption(state),
        hovered: null,
        pauses: { enter: null, click: null },
        token,
      },
    },
    Mode.PrMenu,
  );
  return to(opened, ...commands);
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

function refreshingScreen(
  target: PrActionTarget,
): Extract<PrMenuState, { screen: "actions" }> {
  return target.kind === "pr"
    ? {
        screen: "actions",
        target,
        refreshing: true,
        mergeCheck: { status: "refreshing" },
      }
    : { screen: "actions", target, refreshing: true };
}

/** Follow PR data published while the menu is open. */
export function trackPrMenuAssociation(
  previous: AppModel,
  model: AppModel,
): Transition {
  if (!model.prMenu || previous.pr === model.pr) return to(model);
  const followed = followAssociation(previous, model, model.prMenu.state);
  return previous.prMenu &&
    followed.model.prMenu &&
    replacesOptions(previous.prMenu.state, followed.model.prMenu.state)
    ? { ...followed, model: pausePrMenu(followed.model) }
    : followed;
}

/** Whether input meant for one option would now reach a different one. */
function replacesOptions(previous: PrMenuState, state: PrMenuState): boolean {
  if (previous.screen !== state.screen) return true;
  const options = prMenuOptions(state);
  return prMenuOptions(previous).some((option, index) => {
    const current = options[index];
    return (
      !option.disabled &&
      current !== undefined &&
      !current.disabled &&
      current.id !== option.id
    );
  });
}

function followAssociation(
  previous: AppModel,
  model: AppModel,
  state: PrMenuState,
): Transition {
  // Another session saved a link. Show it instead of offering to replace it.
  const { repoPath, branch } = state.target;
  const key = workspaceIdentityKey(repoPath, branch);
  const link = linkId(model, key);
  const relinked = link !== undefined && link !== linkId(previous, key);
  const target = refreshedTarget(model, state.target, relinked);
  // The row can change before the refresh ends, so its actions change too.
  if (state.screen === "actions" && state.refreshing)
    return to(withMenu(model, refreshingScreen(target)));
  if (state.screen === "choose" && !relinked)
    return to(withMenu(model, { screen: "choose", target }));
  // `isPrMenuObsolete` closes the screens that act on a replaced PR.
  if (
    state.screen !== "choose" &&
    (state.screen !== "actions" || "mergeCheck" in state)
  )
    return to(model);
  if (state.screen === "actions" && target.kind !== "pr")
    return to(withMenu(model, { ...state, target }));
  const token = nextToken(model);
  const screen = actionsScreen(target, token);
  return to(withMenu(model, screen.state, { token }), ...screen.commands);
}

function linkId(model: AppModel, key: WorkspaceIdentityKey) {
  const link = model.pr.associations.get(key)?.link;
  return link && `${link.baseRepository.toLowerCase()}#${link.number}`;
}

/** Whether the menu's checkout is gone or no longer has the menu's PR. */
export function isPrMenuObsolete(model: AppModel): boolean {
  if (!model.prMenu) return false;
  const { anchor, state } = model.prMenu;
  const { target } = state;
  const repo = model.repos.find((item) => item.repoPath === target.repoPath);
  if (repo && repo.id !== target.registrationId) return true;
  // A failed scan lists no worktrees, so it says nothing about the checkout.
  if (!repo?.error && !resolveWorktreeTarget(model.repos, anchor.workspace))
    return true;
  // A refreshing menu follows the PR, and choosing one only needs the
  // Workspace.
  if (
    target.kind !== "pr" ||
    state.screen === "choose" ||
    (state.screen === "actions" && state.refreshing)
  )
    return false;
  const association = model.pr.associations.get(
    workspaceIdentityKey(target.repoPath, target.branch),
  );
  if (!association) return !repo?.error;
  return (
    !association.pr || prIdentity(association.pr) !== prIdentity(target.pr)
  );
}

function associationTarget(model: AppModel, repo: RepoInfo, branch: string) {
  const association = model.pr.associations.get(
    workspaceIdentityKey(repo.repoPath, branch),
  );
  return {
    registrationId: repo.id,
    repoPath: repo.repoPath,
    branch,
    candidates: association?.candidates ?? [],
    explicit: association?.explicit === true,
    clearTarget: association?.link
      ? { registrationId: repo.id, link: association.link }
      : undefined,
  };
}

/**
 * What the menu acts on after PR data changes. A candidate stays the target
 * until another PR is linked.
 */
function refreshedTarget(
  model: AppModel,
  previous: PrActionTarget,
  relinked = false,
): PrActionTarget {
  const { repoPath, branch } = previous;
  const repo = model.repos.find((item) => item.repoPath === repoPath);
  const association = model.pr.associations.get(
    workspaceIdentityKey(repoPath, branch),
  );
  if (repo?.id !== previous.registrationId || (!association && repo.error))
    return previous;
  const target = associationTarget(model, repo, branch);
  const linked = association?.pr;
  const isPrevious = (pr: PrFacts) =>
    previous.kind !== "group" && prIdentity(pr) === prIdentity(previous.pr);
  const keepCandidate = previous.kind === "candidate" && !relinked;
  if (linked && (!keepCandidate || isPrevious(linked)))
    return {
      ...target,
      kind: "pr",
      pr: { ...linked, lastError: association.lastError ?? linked.lastError },
    };
  return keepCandidate
    ? {
        ...target,
        kind: "candidate",
        pr: target.candidates.find(isPrevious) ?? previous.pr,
      }
    : { ...target, kind: "group" };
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
    return to(model);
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
  if (id === "refresh") {
    // The new token drops a merge rule lookup for the old facts.
    const token = nextToken(model);
    return to(
      withMenu(model, refreshingScreen(target), { token }),
      RefreshPrMenu.make({ token, repoPath: target.repoPath }),
    );
  }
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
      registrationId: target.registrationId,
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
  // Without a selection, Up starts from the last option.
  let next = menu.selected < 0 && direction < 0 ? 0 : menu.selected;
  for (let i = 0; i < options.length; i++) {
    next = (next + direction + options.length) % options.length;
    if (!options[next]?.disabled)
      return { ...model, prMenu: { ...menu, selected: next } };
  }
  return model;
}

function chooseSelectedPrMenuOption(model: AppModel): Transition {
  const menu = model.prMenu;
  const option = menu ? prMenuOptions(menu.state)[menu.selected] : undefined;
  return option && !option.disabled
    ? choosePrMenuOption(model, option.id)
    : to(model);
}

function confirmPrMerge(model: AppModel): Transition {
  const menu = model.prMenu?.state;
  if (model.quitting || menu?.screen !== "confirm") return to(model);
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

type MenuInput = keyof PrMenuModel["pauses"];

/**
 * Run an action from Enter or a click. When it changes the screen, ignore both
 * until they stop: a held Enter or a double-click would otherwise reach the new
 * screen's action, which can submit a merge. Refresh keeps the screen but can
 * move other actions under the pointer, so it only ignores clicks.
 */
function actInPrMenu(
  model: AppModel,
  input: MenuInput,
  act: (model: AppModel) => Transition,
): Transition {
  const menu = model.prMenu;
  if (!menu) return to(model);
  if (menu.pauses[input] !== null) return to(startPause(model, input));
  const next = act(model);
  const state = next.model.prMenu?.state;
  if (!state || state === menu.state || state.screen === "submitting")
    return next;
  return {
    ...next,
    model:
      state.screen === menu.state.screen
        ? startPause(next.model, "click")
        : pausePrMenu(next.model),
  };
}

const startPause = (model: AppModel, input: MenuInput): AppModel => ({
  ...withPause(model, input, model.nextId),
  nextId: model.nextId + 1,
});

const pausePrMenu = (model: AppModel) =>
  startPause(startPause(model, "enter"), "click");

function withPause(
  model: AppModel,
  input: MenuInput,
  id: number | null,
): AppModel {
  const menu = model.prMenu;
  return menu
    ? { ...model, prMenu: { ...menu, pauses: { ...menu.pauses, [input]: id } } }
    : model;
}

export function pressEnterInPrMenu(model: AppModel): Transition {
  return actInPrMenu(
    model,
    "enter",
    model.prMenu?.state.screen === "confirm"
      ? confirmPrMerge
      : chooseSelectedPrMenuOption,
  );
}

export const releasePrMenuInput = (model: AppModel) =>
  model.prMenu?.pauses.enter != null ? withPause(model, "enter", null) : model;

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
      ...menu.state,
      mergeCheck: snapshot
        ? { status: "ready", snapshot }
        : { status: "error", reason: error ?? "unknown error" },
    });
  },
  CompletedPrMenuRefresh: (model, { token, state }) => {
    const menu = model.prMenu;
    if (
      menu?.token !== token ||
      menu.state.screen !== "actions" ||
      !menu.state.refreshing
    )
      return model;
    const next = state
      ? { ...model, pr: prStateForRepositories(state, model.repos) }
      : model;
    const { repoPath, branch } = menu.state.target;
    const key = workspaceIdentityKey(repoPath, branch);
    const checkToken = nextToken(next);
    const screen = actionsScreen(
      refreshedTarget(next, menu.state.target),
      checkToken,
    );
    // The repository error can come from another Workspace.
    const association = next.pr.associations.get(key);
    const error = association
      ? (association.lastError ?? association.pr?.lastError)
      : next.pr.errors.get(repoPath);
    return to(
      withMenu(
        next,
        {
          ...screen.state,
          ...(error ? { notice: `Refresh failed: ${error}` } : {}),
        },
        { token: checkToken },
      ),
      ...screen.commands,
    );
  },
  ResumedPrMenuInput: (model, { id }) => {
    const menu = model.prMenu;
    if (menu?.pauses.enter === id) return withPause(model, "enter", null);
    if (menu?.pauses.click === id) return withPause(model, "click", null);
    return model;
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
          ? `Nothing submitted. Head changed: ${old.slice(0, 7)} → ${head.slice(0, 7)}.`
          : "Nothing submitted. PR status or merge settings changed. Review again.";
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
  ClickedPrMenuOption: (model, { index }) => {
    const menu = model.prMenu;
    const option = menu ? prMenuOptions(menu.state)[index] : undefined;
    if (!menu || !option || option.disabled) return model;
    const act = (current: AppModel) =>
      choosePrMenuOption(
        { ...current, prMenu: { ...menu, selected: index } },
        option.id,
      );
    // Changing the merge method is harmless.
    return option.id.startsWith("method:")
      ? act(model)
      : actInPrMenu(model, "click", act);
  },
  HoveredPrMenuAction: (model, { target }) =>
    model.prMenu
      ? { ...model, prMenu: { ...model.prMenu, hovered: target } }
      : model,
  ClickedPrMenuAction: (model, { target }) =>
    actInPrMenu(
      model,
      "click",
      target === "confirm"
        ? confirmPrMerge
        : (current) => to(closePrMenu(current)),
    ),
} satisfies Partial<Handlers>;
