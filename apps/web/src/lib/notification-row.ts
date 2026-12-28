// SPDX-License-Identifier: Apache-2.0

import type { TFunction } from "i18next";
import {
  Bell,
  CircleHelp,
  Clock,
  KeyRound,
  MessageSquare,
  Plug,
  Unplug,
  Wrench,
  X,
  type LucideIcon,
} from "lucide-react";
import {
  accountPath,
  isSpaceId,
  notificationRest,
  orgPath,
  packageRest,
  runRest,
  RUN_THREAD_HASH,
  sheetRest,
  studioPath,
  type StudioScope,
} from "./addresses";
import { linkedSpacePath } from "./across-spaces";
import { connectRequestParams } from "./connect-request-params";
import { formatRelativeTime } from "./format-date";
import { runErrorText } from "./run-error";
import i18n from "../i18n";
import type { paths } from "../api/client";

/** One notification as returned by `GET /api/notifications`. */
export type NotificationItem =
  paths["/api/notifications"]["get"]["responses"]["200"]["content"]["application/json"]["data"][number];

/** A run's page shows the agent's message this parameter names (`?notification=<id>`). */
export const NOTIFICATION_PARAM = "notification";

/** « Mes connexions » opens on the connection this parameter names (`?connection=<id>`). */
export const CONNECTION_PARAM = "connection";

/** The tools a row names before it counts the others; the notification's own page names all it was given. */
const ROW_TOOLS = 2;

/** What a notification is, whatever package it is about: its glyph, tone and name. */
interface NotificationKind {
  icon: LucideIcon;
  tone: "destructive" | "warning" | "info";
  /** Locale key: what a screen reader hears for the glyph. */
  label: string;
}

const KINDS = {
  run_failed: { icon: X, tone: "destructive", label: "notifications.kind.runFailed" },
  run_timeout: { icon: Clock, tone: "warning", label: "notifications.kind.runTimeout" },
  run_input_required: {
    icon: CircleHelp,
    tone: "warning",
    label: "notifications.kind.runInputRequired",
  },
  agent_message: { icon: MessageSquare, tone: "info", label: "notifications.kind.agentMessage" },
  credential_needs_reconnection: {
    icon: Unplug,
    tone: "destructive",
    label: "notifications.kind.credentialNeedsReconnection",
  },
  connection_scopes_requested: {
    icon: KeyRound,
    tone: "warning",
    label: "notifications.kind.connectionScopesRequested",
  },
  connection_requested: {
    icon: Plug,
    tone: "info",
    label: "notifications.kind.connectionRequested",
  },
  integration_tools_review: {
    icon: Wrench,
    tone: "warning",
    label: "notifications.kind.integrationToolsReview",
  },
  unknown: { icon: Bell, tone: "info", label: "notifications.kind.unknown" },
} as const satisfies Record<NotificationItem["type"] | "run_timeout" | "unknown", NotificationKind>;

/** What a notification says and where it leads, drawn alike by a row and by its own page. */
export interface NotificationRow {
  kind: NotificationKind;
  title: string;
  detail: string | null;
  /** What its own page says instead, where a row shortens `detail`. */
  fullDetail?: string;
  /** The agent that wrote it, for an agent's message: a row's `detail` starts with it. */
  sender: string | null;
  /** Where it is answered; `null` when that page is closed to the reader. */
  target: string | null;
  /** The locale key naming what `target` is for. */
  action: string;
  /** The target's address for a colleague; `null` where it is the recipient's own business. */
  link: string | null;
}

/**
 * One row per kind; each target is asked of `canReach` (the session's ceiling, not the space's
 * reads). A run stays in the page's scope; a package page opens in the notification's space. `now`:
 * what a count of failures is dated from.
 */
export function notificationRow(
  notification: NotificationItem,
  canReach: (target: string) => boolean,
  t: Translate,
  scope: StudioScope,
  now: number,
): NotificationRow {
  const reachable = (href: string | null) => (href && canReach(href) ? href : null);
  const about = notification.subject?.display_name;
  const ownScope: StudioScope = isSpaceId(notification.spaceId)
    ? { org: scope.org, space: notification.spaceId }
    : scope;
  switch (notification.type) {
    case "credential_needs_reconnection": {
      const kind = KINDS.credential_needs_reconnection;
      const dead = notification.payload;
      return {
        kind,
        title: about
          ? t("notifications.credentialNeedsReconnection", { integration: about })
          : t(kind.label),
        detail: dead && joined(dead.label, t(`notifications.credentialCause.${dead.cause}`)),
        sender: null,
        // The owner's own connections: where a connection is reconnected.
        target: reachable(connectionPath(dead?.connection_id)),
        action: "notifications.reconnect",
        link: null,
      };
    }
    case "connection_scopes_requested": {
      const kind = KINDS.connection_scopes_requested;
      return {
        kind,
        title: about
          ? t("notifications.connectionScopesRequested", { integration: about })
          : t(kind.label),
        detail: joined(
          notification.payload?.label,
          t("notifications.connectionScopesRequestedHint"),
        ),
        sender: null,
        target: reachable(connectionPath(notification.payload?.connection_id)),
        action: "notifications.grantScopes",
        link: null,
      };
    }
    case "connection_requested": {
      const kind = KINDS.connection_requested;
      const asked = notification.payload;
      return {
        kind,
        title:
          about && asked
            ? t("notifications.connectionRequested", {
                name: asked.requested_by_name,
                integration: about,
              })
            : t(kind.label),
        detail: asked && t("notifications.connectionRequestedSet", { name: asked.scope_set_name }),
        sender: null,
        // The integration's Connexions tab holds the connect dialog: it opens on the requested set.
        target: reachable(
          asked &&
            `${studioPath(ownScope, packageRest("integration", asked.packageId))}?${connectRequestParams("", asked.auth_key, asked.request_id).toString()}#connections`,
        ),
        action: "notifications.connectIntegration",
        link: null,
      };
    }
    case "integration_tools_review": {
      const kind = KINDS.integration_tools_review;
      const review = notification.payload;
      const sheet = reachable(review && `${orgPath(scope.org, sheetRest(review.packageId))}#tools`);
      return {
        kind,
        title: about
          ? t("notifications.integrationToolsReview", { integration: about })
          : t(kind.label),
        detail: toolNames(review, t, ROW_TOOLS) ?? null,
        fullDetail: toolNames(review, t),
        sender: null,
        // The organization decides on the tools on the integration's sheet, its « Outils » tab.
        target: sheet,
        action: "notifications.reviewTools",
        link: sheet,
      };
    }
    case "agent_message": {
      const sent = notification.payload;
      const agent = about ?? t("runs.deletedAgent", { ns: "agents" });
      const run = runPath(notification, scope);
      const target = reachable(
        run && `${run}?${new URLSearchParams({ [NOTIFICATION_PARAM]: notification.id })}`,
      );
      return {
        kind: KINDS.agent_message,
        title: sent?.title ?? agent,
        detail: sent && joined(agent, sent.message),
        fullDetail: sent?.message,
        sender: agent,
        // The run's page shows the message in full.
        target,
        action: "notifications.readMessage",
        link: target && runPath(notification, ownScope),
      };
    }
    case "run_input_required": {
      const kind = KINDS.run_input_required;
      const asked = notification.payload;
      const run = runPath(notification, scope);
      const target = reachable(run && run + RUN_THREAD_HASH);
      return {
        kind,
        title: about ?? t("runs.deletedAgent", { ns: "agents" }),
        detail: joined(
          asked?.question ?? t("notifications.runInputRequired"),
          asked && asked.questions_count > 1
            ? t("notifications.otherQuestions", { count: asked.questions_count - 1 })
            : undefined,
        ),
        sender: null,
        target,
        action: "notifications.openRun",
        // Its reader alone answers it.
        link: null,
      };
    }
    case "run_failed": {
      const timedOut = notification.payload?.status === "timeout";
      const target = reachable(runPath(notification, scope));
      return {
        kind: timedOut ? KINDS.run_timeout : KINDS.run_failed,
        title: about ?? t("runs.deletedAgent", { ns: "agents" }),
        detail: joined(
          failureCount(notification.payload, t, now),
          (notification.payload && runErrorText(notification.payload, t)) ||
            t(timedOut ? "notifications.runTimedOut" : "notifications.runFailed"),
        ),
        sender: null,
        target,
        action: "notifications.openRun",
        link: target && runPath(notification, ownScope),
      };
    }
    default: {
      // A kind newer than this tab, left open across a release; one the build knows fails here.
      notification satisfies never;
      return {
        kind: KINDS.unknown,
        title: t(KINDS.unknown.label),
        detail: null,
        sender: null,
        target: null,
        action: "notifications.openPage",
        link: null,
      };
    }
  }
}

function joined(...parts: (string | undefined)[]): string {
  return parts.filter(Boolean).join(" · ");
}

function connectionPath(connectionId: string | undefined): string {
  const path = accountPath("connections");
  return connectionId
    ? `${path}?${new URLSearchParams({ [CONNECTION_PARAM]: connectionId })}`
    : path;
}

type Translate = TFunction<["common", "agents"]>;
type PayloadOf<K extends NotificationItem["type"]> = Extract<
  NotificationItem,
  { type: K }
>["payload"];

/** « 3 échecs, le premier il y a 3 heures »: nothing for a single failure. */
function failureCount(
  payload: PayloadOf<"run_failed">,
  t: Translate,
  now: number,
): string | undefined {
  const count = payload?.failures ?? 1;
  if (count < 2) return undefined;
  const first = payload?.first_failed_at;
  // Under a minute the relative date reads « maintenant », which says nothing of a first one.
  return first && now - Date.parse(first) >= 60_000
    ? t("notifications.failuresSince", { count, when: formatRelativeTime(first, now, "long") })
    : t("notifications.failures", { count });
}

/** The first `max` tools, then how many others wait (« search, create_page et 4 autres »). */
function toolNames(
  payload: PayloadOf<"integration_tools_review">,
  t: Translate,
  max?: number,
): string | undefined {
  if (!payload?.tools?.length) return undefined;
  const shown = payload.tools.slice(0, max);
  const others = (payload.tools_count ?? payload.tools.length) - shown.length;
  return new Intl.ListFormat(i18n.language, { style: "long", type: "conjunction" }).format(
    others > 0 ? [...shown, t("notifications.otherTools", { count: others })] : shown,
  );
}

function runPath(
  {
    payload,
    runId,
  }: Pick<
    Extract<NotificationItem, { type: "run_failed" | "run_input_required" | "agent_message" }>,
    "payload" | "runId"
  >,
  scope: StudioScope,
): string | null {
  return payload?.packageId && runId ? studioPath(scope, runRest(payload.packageId, runId)) : null;
}

/** Where a row leads: its target, or the notification's own page when that is closed to the reader. */
export function notificationHref(
  notification: NotificationItem,
  target: string | null,
  scope: StudioScope,
): string {
  return target
    ? linkedSpacePath(target, notification.spaceId)
    : notificationPagePath(notification, scope);
}

/** The notification's own page, in its space (`linkedSpacePath`). */
export function notificationPagePath(
  { id, spaceId }: Pick<NotificationItem, "id" | "spaceId">,
  scope: StudioScope,
): string {
  return linkedSpacePath(studioPath(scope, notificationRest(id)), spaceId);
}
