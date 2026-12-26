// SPDX-License-Identifier: Apache-2.0

import { notificationTypeValues, runAlertStatusValues } from "@appstrate/db/schema";
import { CREDENTIAL_DEATH_CAUSES } from "@appstrate/core/sidecar-types";
import { STD_RESPONSE_HEADERS } from "../headers.ts";
import { ORG_READ_REACH } from "../parameters.ts";
import { APPEARANCE_PROPERTIES, MODEL_ERROR_SCHEMA } from "../schemas.ts";

/** The package a notification is about, resolved when it is read. */
const notificationSubject = {
  type: ["object", "null"],
  additionalProperties: false,
  required: ["packageId", "type", "display_name", "icon", "color"],
  description:
    "The package the notification is about, as it is named and drawn today; null when it names none. A package that no longer exists, or an agent that is in none of the spaces read, has no `icon` and no `color`, and an integration never has a `color`.",
  properties: {
    packageId: { type: "string", description: "The package id (`@scope/name`)." },
    type: { type: "string", enum: ["agent", "integration"] },
    display_name: {
      type: "string",
      description:
        "The package's current display name. When the package no longer exists, or is an agent that is in none of the spaces read, the name the payload stamped, else the package id.",
    },
    ...APPEARANCE_PROPERTIES,
  },
};

/**
 * One notification kind. `type` is a `const`, which discriminates the `oneOf`
 * below by itself — a `discriminator` over inline branches selects nothing.
 */
function notificationOf(kind: string, payload: Record<string, unknown>) {
  return {
    type: "object",
    required: ["id", "spaceId", "type", "runId", "payload", "subject", "read_at", "createdAt"],
    properties: {
      id: { type: "string", format: "uuid", description: "Notification id" },
      spaceId: {
        type: "string",
        description:
          "The space it was written in: its run, and its own read (`GET /api/notifications/{id}`), are that space's.",
      },
      type: { type: "string", const: kind },
      runId: {
        type: ["string", "null"],
        description: "Originating run id, when the notification references one",
      },
      payload: {
        type: ["object", "null"],
        additionalProperties: false,
        description: "Render-without-join data.",
        ...payload,
      },
      subject: notificationSubject,
      read_at: {
        type: ["string", "null"],
        format: "date-time",
        description: "When the recipient marked it read; null if unread",
      },
      createdAt: { type: "string", format: "date-time" },
    },
  };
}

/**
 * The feed's entries: what needs the recipient's attention, decided when it is
 * written. A finished run is notified only when it failed, timed out or asked something; its
 * read state (`unread` on a run) is served with the runs.
 */
const notificationObject = {
  oneOf: [
    notificationOf("run_failed", {
      required: ["packageId", "agent_name", "status"],
      properties: {
        packageId: {
          type: ["string", "null"],
          description: "The run's agent; null once the agent is deleted.",
        },
        agent_name: {
          type: ["string", "null"],
          description:
            "The agent's name as stamped on the run, for display when the agent is no longer listed (switched off in the space, deleted).",
        },
        status: { type: "string", enum: [...runAlertStatusValues] },
        error: {
          type: ["string", "null"],
          maxLength: 300,
          description:
            "The run's `error`, cut to 300 characters. Absent, like every field below, from a notice written before it was recorded.",
        },
        model_error: {
          description:
            "The run's `model_error`, its `message` cut to 300 characters; null when the run did not fail on a model call.",
          ...MODEL_ERROR_SCHEMA,
        },
        failures: {
          type: "integer",
          minimum: 1,
          description:
            "How many failures of this agent in this space the notice counts. While it is unread, the next failure adds one and makes it its own: `runId`, `createdAt` and the rest of the payload are the latest run's.",
        },
        first_failed_at: {
          type: "string",
          format: "date-time",
          description: "When the first of those failures was notified.",
        },
      },
    }),
    notificationOf("run_input_required", {
      required: ["packageId", "agent_name", "question", "questions_count"],
      properties: {
        packageId: {
          type: ["string", "null"],
          description: "The run's agent; null when the run no longer references its agent.",
        },
        agent_name: {
          type: ["string", "null"],
          description:
            "The agent's name as stamped on the run, for display when the agent is not listed (an inline run, an agent switched off in the space or deleted).",
        },
        question: {
          type: ["string", "null"],
          maxLength: 300,
          description:
            "The first question the agent asks, cut to 300 characters; all of them, with their choices, are in the `question` of `runId`. Null when the run recorded none.",
        },
        questions_count: {
          type: "integer",
          minimum: 0,
          description: "How many questions the agent asks.",
        },
      },
    }),
    notificationOf("integration_tools_review", {
      required: ["packageId", "integration_name"],
      properties: {
        packageId: { type: "string", description: "The remote integration whose tools to review." },
        integration_name: {
          type: "string",
          description: "The integration's display name as stamped when the notice was written.",
        },
        tools: {
          type: "array",
          items: { type: "string" },
          maxItems: 20,
          description:
            "The tools waiting for the organization's decision when the notice was last written, sorted, the first 20. A listing that brings one refreshes an unread notice; the notice is read for everyone once no tool waits. Absent, with `tools_count`, from a notice written before it was recorded.",
        },
        tools_count: {
          type: "integer",
          minimum: 1,
          description: "How many tools were waiting, those `tools` leaves out included.",
        },
      },
    }),
    notificationOf("connection_scopes_requested", {
      required: ["packageId", "integration_name", "connection_id", "label"],
      properties: {
        packageId: { type: "string" },
        integration_name: {
          type: "string",
          description: "The integration's display name when the notice was written.",
        },
        connection_id: {
          type: "string",
          description:
            "The recipient's connection a server asked for scopes it does not hold (`insufficient_scope`); the scopes are its `requested_scopes`. One unread notice per connection.",
        },
        label: { type: "string" },
      },
    }),
    notificationOf("connection_requested", {
      required: [
        "packageId",
        "integration_name",
        "request_id",
        "auth_key",
        "scope_set_id",
        "scope_set_name",
        "requested_by_name",
      ],
      properties: {
        packageId: { type: "string" },
        integration_name: {
          type: "string",
          description: "The integration's display name when the notice was written.",
        },
        request_id: {
          type: "string",
          format: "uuid",
          description:
            "The connection request (`GET /api/connection-requests/received`). One unread notice per recipient and request.",
        },
        auth_key: { type: "string" },
        scope_set_id: { type: "string", format: "uuid" },
        scope_set_name: {
          type: "string",
          description: "The scope set's name when the notice was written.",
        },
        requested_by_name: { type: "string" },
      },
    }),
    notificationOf("agent_message", {
      required: ["packageId", "agent_name", "title", "message"],
      properties: {
        packageId: {
          type: ["string", "null"],
          description:
            "The agent of the run that sent it; null when the run no longer references its agent.",
        },
        agent_name: {
          type: ["string", "null"],
          description:
            "The agent's name as stamped on the run, for display when the agent is not listed (an inline run, an agent switched off in the space or deleted).",
        },
        title: { type: "string", description: "Headline the agent wrote (`notify` tool)." },
        message: { type: "string", description: "Body the agent wrote (`notify` tool)." },
      },
    }),
    notificationOf("credential_needs_reconnection", {
      required: ["packageId", "integration_name", "label", "cause"],
      properties: {
        packageId: { type: "string", description: "The connection's integration (`@scope/name`)." },
        integration_name: {
          type: "string",
          description: "The integration's display name as stamped when the notice was written.",
        },
        label: { type: "string", description: "The connection's label." },
        connection_id: {
          type: "string",
          description:
            "The dead connection; the notice is read when it is reconnected. Absent from notices written before it was recorded.",
        },
        cause: {
          type: "string",
          enum: [...CREDENTIAL_DEATH_CAUSES],
          description: "Why the credential is dead.",
        },
      },
    }),
  ],
};

/** The query of `GET /api/notifications` and `GET /api/orgs/{orgId}/notifications`. */
const notificationListQueryParameters = [
  {
    name: "unread",
    in: "query",
    required: false,
    schema: { type: "boolean" },
    description:
      "When true, only unread notifications are returned. A value that is neither `true` nor `false` is rejected with `400`, as is any parameter this list does not name.",
  },
  {
    name: "type",
    in: "query",
    required: false,
    style: "form",
    explode: false,
    schema: { type: "array", items: { type: "string", enum: [...notificationTypeValues] } },
    description:
      "Only the notifications of these types, comma-separated on the wire (`type=run_failed,agent_message` returns both), combined with every other filter. Omit (or send an empty value) for every type. An unknown type is rejected with `400` for the whole list, never dropped.",
  },
  {
    name: "limit",
    in: "query",
    required: false,
    schema: { type: "integer", minimum: 1, maximum: 100, default: 20 },
  },
  {
    name: "startingAfter",
    in: "query",
    required: false,
    schema: { type: "string", format: "uuid" },
    description:
      'Keyset cursor — return notifications after this id (newest-first order). Supplied by the `Link: rel="next"` header.',
  },
];

/** One page of the feed, the answer of both list routes. */
const notificationListPageResponses = {
  "200": {
    description: "Notification list",
    headers: {
      ...STD_RESPONSE_HEADERS,
      Link: { $ref: "#/components/headers/Link" },
    },
    content: {
      "application/json": {
        schema: {
          type: "object",
          required: ["object", "data", "hasMore"],
          properties: {
            object: { type: "string", enum: ["list"] },
            data: { type: "array", items: notificationObject },
            hasMore: {
              type: "boolean",
              description: "True when another page follows — page via the Link header cursor",
            },
          },
        },
        example: {
          object: "list",
          data: [
            {
              id: "550e8400-e29b-41d4-a716-446655440000",
              spaceId: "spc_8f14e45fceea167a5a36dedd4bea2543",
              type: "agent_message",
              runId: "run_8f14e45fceea167a5a36dedd4bea2543",
              payload: {
                packageId: "@acme/email-sorter",
                agent_name: "Email sorter",
                title: "Inbox sorted",
                message: "42 messages filed.",
              },
              subject: {
                packageId: "@acme/email-sorter",
                type: "agent",
                display_name: "Email sorter",
                icon: "lucide:inbox",
                color: "blue",
              },
              read_at: null,
              createdAt: "2026-01-15T10:31:12Z",
            },
          ],
          hasMore: false,
        },
      },
    },
  },
  "400": { $ref: "#/components/responses/ValidationError" },
  "401": { $ref: "#/components/responses/Unauthorized" },
  "403": { $ref: "#/components/responses/Forbidden" },
};

/** The unread count, the answer of both count routes. */
const unreadCountResponse = {
  "200": {
    description: "Unread count",
    headers: STD_RESPONSE_HEADERS,
    content: {
      "application/json": {
        schema: {
          type: "object",
          properties: {
            count: { type: "integer", description: "Number of unread notifications" },
          },
          required: ["count"],
        },
        example: { count: 5 },
      },
    },
  },
  "400": { $ref: "#/components/responses/ValidationError" },
  "401": { $ref: "#/components/responses/Unauthorized" },
  "403": { $ref: "#/components/responses/Forbidden" },
};

/** One notification, the answer of both single reads. */
const notificationResponse = {
  "200": {
    description: "The notification",
    headers: STD_RESPONSE_HEADERS,
    content: {
      "application/json": {
        schema: notificationObject,
        example: {
          id: "550e8400-e29b-41d4-a716-446655440000",
          spaceId: "spc_8f14e45fceea167a5a36dedd4bea2543",
          type: "agent_message",
          runId: "run_9cd174b7-2dfe-404a-a3f1-cf5efadc9543",
          payload: {
            packageId: "@acme/weekly-report",
            agent_name: "Weekly report",
            title: "Report ready",
            message: "This week's report is in the shared drive.",
          },
          subject: {
            packageId: "@acme/weekly-report",
            type: "agent",
            display_name: "Weekly report",
            icon: "emoji:📊",
            color: null,
          },
          read_at: null,
          createdAt: "2026-01-15T10:31:12Z",
        },
      },
    },
  },
  "400": { $ref: "#/components/responses/ValidationError" },
  "401": { $ref: "#/components/responses/Unauthorized" },
  "403": { $ref: "#/components/responses/Forbidden" },
  "404": { $ref: "#/components/responses/NotFound" },
};

/** What both reads answer of the one kind they do not read. */
const HELD_QUESTION =
  "A `run_input_required` notification stays unread while its run waits for the recipient, who may run agents in the space: answering the run (`POST /api/runs/{id}/answer`), continuing it or abandoning it (`POST /api/runs/{id}/abandon`) reads it.";

/** The `id` path parameter of a notification. */
const notificationIdParameter = {
  name: "id",
  in: "path",
  required: true,
  schema: { type: "string", format: "uuid" },
  description: "Notification id",
};

export const notificationsPaths = {
  "/api/notifications": {
    get: {
      operationId: "listNotifications",
      tags: ["Notifications"],
      summary: "List notifications",
      description:
        'Keyset-paginated list of the current recipient\'s notifications, newest first. Follow the `Link: rel="next"` header (`?startingAfter=<id>`) to page. `?unread=true` returns unread only, `?type=` some types only. A finished run is in it only when it failed, timed out or waits for an answer of the recipient (`run_input_required`); every unread run is `GET /api/runs?unread=true`. No role permission is asked; an API key or other delegated credential needs `runs:read`.',
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        ...notificationListQueryParameters,
      ],
      responses: notificationListPageResponses,
    },
  },
  "/api/orgs/{orgId}/notifications": {
    get: {
      operationId: "listOrgNotifications",
      "x-appstrate-space": { kind: "aggregate" },
      tags: ["Notifications"],
      summary: "List notifications across the organization's spaces",
      description:
        "The current recipient's notifications in every space of the organization where they hold a role, in one keyset-paginated page, newest first. The rule of `GET /api/notifications` holds in each space: the caller's own notifications, no role grant asked. Each item carries its `spaceId`: read one with `GET /api/notifications/{id}` and mark it read with `PUT /api/notifications/{id}/read`, both in that space; `PUT /api/notifications/read-all` reads one space's feed. Takes the query of `GET /api/notifications`.\n\n" +
        ORG_READ_REACH,
      parameters: [
        { $ref: "#/components/parameters/OrgIdPath" },
        ...notificationListQueryParameters,
      ],
      responses: notificationListPageResponses,
    },
  },
  "/api/orgs/{orgId}/notifications/unread-count": {
    get: {
      operationId: "getOrgUnreadNotificationCount",
      "x-appstrate-space": { kind: "aggregate" },
      tags: ["Notifications"],
      summary: "Get unread notification count across the organization's spaces",
      description:
        "The number of unread notifications of the current recipient in every space of the organization where they hold a role — the spaces `GET /api/orgs/{orgId}/notifications` lists.\n\n" +
        ORG_READ_REACH,
      parameters: [{ $ref: "#/components/parameters/OrgIdPath" }],
      responses: unreadCountResponse,
    },
  },
  "/api/notifications/unread-count": {
    get: {
      operationId: "getUnreadNotificationCount",
      tags: ["Notifications"],
      summary: "Get unread notification count",
      description:
        "Returns the number of unread notifications in the current recipient's feed. Unread runs are counted by `GET /api/runs?unread=true`.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
      ],
      responses: {
        ...unreadCountResponse,
        "404": { $ref: "#/components/responses/NotFound" },
      },
    },
  },
  "/api/notifications/{id}": {
    get: {
      operationId: "getNotification",
      tags: ["Notifications"],
      summary: "Get a notification",
      description:
        "Returns one notification of the current recipient. A pure read: marking it read is `PUT /api/notifications/{id}/read`. Returns 404 when the notification does not belong to the caller.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        notificationIdParameter,
      ],
      responses: notificationResponse,
    },
  },
  "/api/orgs/{orgId}/notifications/{id}": {
    get: {
      operationId: "getOrgNotification",
      "x-appstrate-space": { kind: "aggregate" },
      tags: ["Notifications"],
      summary: "Get a notification in any space of the organization",
      description:
        "One notification of the current recipient, in whichever space of the organization they hold a role in — `GET /api/notifications/{id}` without naming the space. The item carries its `spaceId`, where its page opens and where `PUT /api/notifications/{id}/read` marks it read. 404, the same as for an unknown id, when it is another recipient's or lies in a space the caller does not reach.\n\n" +
        ORG_READ_REACH,
      parameters: [{ $ref: "#/components/parameters/OrgIdPath" }, notificationIdParameter],
      responses: notificationResponse,
    },
  },
  "/api/notifications/{id}/read": {
    put: {
      operationId: "markNotificationReadById",
      tags: ["Notifications"],
      summary: "Mark a notification as read",
      description:
        "Marks a single notification read for the current recipient. Idempotent (204 even if already read); returns 404 when the notification does not belong to the caller.\n\n" +
        HELD_QUESTION +
        " The answer is `204` all the same, and `read_at` stays null.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        notificationIdParameter,
      ],
      responses: {
        "204": {
          description:
            "Notification marked as read (idempotent — 204 even if it was already read), or left unread while its run waits for an answer",
          headers: STD_RESPONSE_HEADERS,
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
      },
    },
  },
  "/api/notifications/read-all": {
    put: {
      operationId: "markAllNotificationsRead",
      tags: ["Notifications"],
      summary: "Mark all notifications as read",
      description:
        "Marks every unread notification of the current recipient's feed read, but the questions of runs that wait (`run_input_required`). It leaves the runs unread: `PUT /api/runs/read-all` reads them, and their failure notices with them. Bulk mutation — returns a documented operation result ({ updated_count }), not a resource.\n\n" +
        HELD_QUESTION +
        " `updated_count` does not count it.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
      ],
      responses: {
        "200": {
          description: "Update result",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  updated_count: {
                    type: "integer",
                    description: "Number of notifications marked as read",
                  },
                },
                required: ["updated_count"],
              },
            },
          },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
      },
    },
  },
};
