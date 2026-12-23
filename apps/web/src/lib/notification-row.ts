// SPDX-License-Identifier: Apache-2.0

import type { MouseEvent } from "react";
import type { TFunction } from "i18next";
import {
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
  sheetRest,
  studioPath,
  type StudioScope,
} from "./addresses";
import { linkedSpacePath } from "./across-spaces";
import { connectRequestParams } from "./connect-request-params";
import type { paths } from "../api/client";

/** One notification as returned by `GET /api/notifications`. */
export type NotificationItem =
  paths["/api/notifications"]["get"]["responses"]["200"]["content"]["application/json"]["data"][number];

/** A run's page shows the agent's message this parameter names (`?notification=<id>`). */
export const NOTIFICATION_PARAM = "notification";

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
} as const satisfies Record<NotificationItem["type"] | "run_timeout", NotificationKind>;

/** What a notification says and where it leads, drawn alike by a row and by its own page. */
export interface NotificationRow {
  kind: NotificationKind;
  title: string;
  detail: string | null;
  /** The agent that wrote it, for an agent's message. */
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
 * reads). A run stays in the page's scope; a package page opens in the notification's space.
 */
export function notificationRow(
  notification: NotificationItem,
  canReach: (target: string) => boolean,
  t: TFunction<["common", "agents"]>,
  scope: StudioScope,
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
        target: reachable(accountPath("connections")),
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
        target: reachable(accountPath("connections")),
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
        detail: null,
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
        detail: sent?.message ?? null,
        sender: agent,
        // The run's page shows the message in full.
        target,
        action: "notifications.readMessage",
        link: target && runPath(notification, ownScope),
      };
    }
    case "run_failed": {
      const timedOut = notification.payload?.status === "timeout";
      const target = reachable(runPath(notification, scope));
      return {
        kind: timedOut ? KINDS.run_timeout : KINDS.run_failed,
        title: about ?? t("runs.deletedAgent", { ns: "agents" }),
        detail: t(timedOut ? "notifications.runTimedOut" : "notifications.runFailed"),
        sender: null,
        target,
        action: "notifications.openRun",
        link: target && runPath(notification, ownScope),
      };
    }
  }
}

function joined(...parts: (string | undefined)[]): string {
  return parts.filter(Boolean).join(" · ");
}

function runPath(
  {
    payload,
    runId,
  }: Pick<Extract<NotificationItem, { type: "run_failed" | "agent_message" }>, "payload" | "runId">,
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

type PressedKeys = Pick<MouseEvent, "metaKey" | "ctrlKey" | "shiftKey" | "altKey">;

/**
 * A row's handlers: following it reads the notification however it opens, and `onLeave` runs only
 * when this tab goes there. A keyboard activation and a click with a modifier both fire `click`;
 * a middle click fires `auxclick`, as does a right click, which follows nothing.
 */
export function followHandlers(onRead: () => void, onLeave?: () => void) {
  return {
    onClick: (event: PressedKeys) => {
      onRead();
      if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) onLeave?.();
    },
    onAuxClick: (event: Pick<MouseEvent, "button">) => {
      if (event.button === 1) onRead();
    },
  };
}
