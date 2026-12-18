import {
  mergeBlocker,
  mergeEligibility,
} from "../../../services/pr-merge-service";
import { retainReviewDetails } from "../../../services/pr-model";
import { detectDoubleClick } from "../../input/mouse";
import { workspaceIdentityKey } from "../../lifecycle";
import {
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
  { token }: { token?: number } = {},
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
      token === undefined ? model.nextId : Math.max(model.nextId, token + 1),
    prMenu: {
      state,
      selected: Math.max(0, selected),
      token: token ?? previous?.token ?? 0,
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
  const opened = withMode(
    withMenu({ ...base, prMenu: null, prOutcome: null }, state, {
      token,
    }),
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
    clearTarget: association?.link
      ? { registrationId: repo.id, link: association.link }
      : undefined,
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
  const menu = model.prMenu.state;
  if (menu.screen === "confirm")
    return withMenu(model, {
      screen: "actions",
      target: menu.target,
      mergeCheck: { status: "ready", snapshot: menu.snapshot },
    });
  return withMode({ ...model, prMenu: null }, model.returnModes.prMenu);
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
        withMenu(next, {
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
  ClickedPrMenuOption: (model, { index, at }) => {
    const menu = model.prMenu;
    const option = menu ? prMenuOptions(menu.state)[index] : undefined;
    if (!menu || !option || option.disabled) return model;
    // Keep a burst of clicks from activating a control on the new screen.
    const targetId = `pr-review:${menu.token}`;
    if (
      menu.state.screen === "confirm" &&
      (option.id === "confirm" || option.id === "cancel") &&
      detectDoubleClick(model.lastClick, targetId, at).isDoubleClick
    )
      return { ...model, lastClick: { targetId, timestamp: at } };
    const lastClick =
      option.id === "merge" || option.id === "queue"
        ? { targetId, timestamp: at }
        : null;
    return choosePrMenuOption(
      { ...model, lastClick, prMenu: { ...menu, selected: index } },
      option.id,
    );
  },
} satisfies Partial<Handlers>;
