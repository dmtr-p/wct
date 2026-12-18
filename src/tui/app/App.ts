import { OpenTui } from "@effect/ui-opentui";
import { Schema } from "effect";
import { AddProjectModal } from "../modals/AddProjectModal";
import { OpenModal } from "../modals/OpenModal";
import { UpModal } from "../modals/UpModal";
import { DiscoverClients, ScanRepositories, ScanSessions } from "./commands";
import { AppEvents, AppMessage } from "./messages";
import { type AppModel, AppModelSchema, initialModel } from "./model";
import { subscriptions } from "./subscriptions";
import { update } from "./update";
import {
  bodyView,
  footerView,
  headerView,
  loadingView,
  quittingView,
} from "./view";

const AppDef = OpenTui.component({
  name: "WctTui",
  props: Schema.Struct({
    width: Schema.Int,
    height: Schema.Int,
    nerdFont: Schema.optional(Schema.Boolean),
  }),
  model: AppModelSchema,
  message: AppMessage,
  events: AppEvents,
});

/** Form modals own their input; mounting one opens it. */
const modals = AppDef.fragment((h, model: AppModel) => {
  const width = Math.min(model.width, 60);
  const { mode } = model;
  if (mode.type === "OpenModal") {
    const context = model.openModal;
    if (!context) return null;
    const picker = model.pr.picker?.get(context.repoPath);
    return OpenModal(h, {
      key: `open-${context.instance}`,
      props: {
        width,
        defaultBase: context.base,
        profileNames: context.profileNames,
        repoPath: context.repoPath,
        hasMore: picker?.hasMore ?? false,
        pickerError: picker?.error,
        prList: model.pr.openPrs.get(context.repoPath) ?? [],
        isRefreshing: picker?.loading ?? false,
      },
      onEmit: {
        Submitted: ({ result }) => AppMessage.SubmittedOpenModal({ result }),
        Cancelled: () => AppMessage.CancelledOpenModal(),
        RequestedPrRefresh: ({ full, more }) =>
          AppMessage.RequestedOpenModalPrRefresh({ full, more }),
      },
    });
  }
  if (mode.type === "UpModal")
    return UpModal(h, {
      key: `up-${model.modeId}`,
      props: { width, profileNames: mode.profileNames },
      onEmit: {
        Submitted: ({ profile, autoSwitch }) =>
          AppMessage.SubmittedUpModal({
            ...(profile ? { profile } : {}),
            autoSwitch,
          }),
        Cancelled: () => AppMessage.CancelledUpModal(),
      },
    });
  if (mode.type === "AddProjectModal")
    return AddProjectModal(h, {
      key: `add-${model.modeId}`,
      props: { width },
      onEmit: {
        Submitted: ({ path, name, nameManuallyEdited }) =>
          AppMessage.SubmittedAddProjectModal({
            path,
            name,
            nameManuallyEdited,
          }),
        Cancelled: () => AppMessage.CancelledAddProjectModal(),
      },
    });
  return null;
});

export const App = AppDef.make({
  init: ($) =>
    $.set(initialModel($.props.width, $.props.height, $.props.nerdFont)).run(
      ScanRepositories.make(),
      ScanSessions.make(),
      DiscoverClients.make(),
    ),
  update: ($, message) => {
    const { model, commands } = update($.model, message);
    const reports = model.reports;
    const step = $.set(reports.length > 0 ? { ...model, reports: [] } : model)
      .run(...commands)
      .emit(...reports.map((message) => AppEvents.Reported({ message })));
    return step;
  },
  subscriptions,
  view: (h, model) =>
    model.loading
      ? loadingView(h)
      : model.quitting
        ? quittingView(h)
        : h.box
            .style({
              flexDirection: "column",
              width: model.width,
              height: model.height,
            })
            .children(
              headerView(h, model),
              bodyView(h, model),
              footerView(h, model),
              modals(h, model),
            ),
});
