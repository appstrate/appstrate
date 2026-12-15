// SPDX-License-Identifier: Apache-2.0

/**
 * Shared Zod schemas for the realtime SSE boundary — the single source of
 * truth for every `event: …` frame the platform broadcasts.
 *
 * These describe the **post-camelize wire shape** the client receives, NOT
 * the upstream PG NOTIFY payload. `apps/api/src/services/realtime.ts`
 * shallow-camelizes the NOTIFY JSON (top-level keys only) before sending, so:
 *   - top-level keys are camelCase (`packageId`, `startedAt`, `tokenUsage`)
 *   - inner objects keep their snake_case keys (`token_usage` →
 *     `tokenUsage: { input_tokens, … }`) because the camelize is shallow.
 *
 * The server validates each payload against these on emit (drift in a
 * trigger/broadcaster surfaces as a logged error, never a silent client
 * cast failure); the client `safeParse`s them on receipt (no more
 * hand-written event types drifting from the wire).
 */
import { z } from "zod";
import { tokenUsageSchema } from "@appstrate/core/token-usage";
// Import-free literal tuple, NOT the Drizzle `pgEnum` — this schema module is
// bundled into the SPA and a value import from `@appstrate/db/schema` drags
// drizzle-orm + the whole table schema into the browser.
import { runStatusValues } from "@appstrate/core/run-status";
import { pricingStatusValues } from "@appstrate/db/pricing-status";
import { runModelErrorWire, type RunWireDto } from "./index.ts";
import { MODEL_ERROR_CATEGORIES } from "@appstrate/core/model-error";

/** `run_update` — emitted by the `notify_run_change` trigger (14 fields). */
export const runUpdateEventSchema = z.object({
  operation: z.enum(["INSERT", "UPDATE"]),
  id: z.string(),
  packageId: z.string().nullable(),
  status: z.enum(runStatusValues),
  userId: z.string().nullable(),
  endUserId: z.string().nullable(),
  orgId: z.string(),
  spaceId: z.string(),
  scheduleId: z.string().nullable(),
  error: z.string().nullable(),
  // The `model_error_*` columns, when the run failed on a model call (`RunModelError`).
  modelError: z
    .object({
      category: z.enum(MODEL_ERROR_CATEGORIES),
      status: z.number().int().nullable(),
      message: z.string().nullable(),
    })
    .nullable(),
  startedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  duration: z.number().nullable(),
});
export type RunUpdateEvent = z.infer<typeof runUpdateEventSchema>;

/**
 * `run_log` — emitted by the `notify_run_log_insert` trigger. `data` is the
 * log's JSONB, or the literal string `"[payload too large]"` when the row
 * exceeds the NOTIFY size budget, or omitted for non-verbose subscribers
 * (the server strips it via `stripPayload`).
 */
export const runLogEventSchema = z.object({
  id: z.number(),
  runId: z.string(),
  orgId: z.string(),
  spaceId: z.string().nullable(),
  type: z.string(),
  level: z.enum(["debug", "info", "warn", "error"]),
  event: z.string().nullable(),
  message: z.string().nullable(),
  data: z
    .union([z.record(z.string(), z.unknown()), z.string()])
    .nullable()
    .optional(),
  createdAt: z.string(),
});
export type RunLogEvent = z.infer<typeof runLogEventSchema>;

/** `run_metric` — application-emitted running cost + cumulative token usage. */
export const runMetricEventSchema = z.object({
  runId: z.string(),
  orgId: z.string(),
  spaceId: z.string(),
  packageId: z.string(),
  // Inner object keeps snake_case keys (shallow camelize). Reuse the
  // canonical token-usage schema rather than redefining it.
  tokenUsage: tokenUsageSchema.nullable(),
  costSoFar: z.number(),
  /**
   * Provenance of `costSoFar`. Required (the single producer always emits it)
   * but nullable — `null` means no ledger row of the run carries a status, and
   * must NOT be read as `"priced"`. Without this field a live run on a model
   * the platform cannot price streams a confident `$0.0000`.
   */
  costPricingStatus: z.enum(pricingStatusValues).nullable(),
});
export type RunMetricEvent = z.infer<typeof runMetricEventSchema>;

/** `connection_update` — `integration_connections` INSERT/UPDATE/DELETE. */
export const connectionUpdateEventSchema = z.object({
  operation: z.enum(["INSERT", "UPDATE", "DELETE"]),
  id: z.string(),
  integrationPackageId: z.string(),
  authKey: z.string(),
  userId: z.string().nullable(),
  endUserId: z.string().nullable(),
  orgId: z.string(),
  // NULL for an org-scoped connection, which serves every space of its org.
  spaceId: z.string().nullable(),
  // NULL on DELETE (the OLD row carries no live reconnection flag).
  needsReconnection: z.boolean().nullable(),
  deleted: z.boolean(),
});
/**
 * Only ever named as the `connection_update` arm of `RealtimeEvent` below —
 * no consumer imports it, they narrow the union on `event` and read `data`.
 * Part of that union's contract rather than an independent export; see
 * `knip.config.ts` on `@typeContract`.
 *
 * @typeContract
 */
export type ConnectionUpdateEvent = z.infer<typeof connectionUpdateEventSchema>;

/**
 * `chat_session_update` — application-emitted by the chat module whenever a
 * session row changes (message persisted, read-marker advanced, rename,
 * delete, create, `generating` flip). A change SIGNAL, not event-carried
 * state: the payload identifies the owner for fan-out filtering and the
 * consumer refetches the session list (stale-while-revalidate), so the DTO
 * stays single-sourced in the chat routes. The payload deliberately omits
 * `space_id` — `chat_sessions` is org+user scoped, not space scoped.
 */
export const chatSessionUpdateEventSchema = z.object({
  sessionId: z.string(),
  orgId: z.string(),
  userId: z.string(),
});
/**
 * Same position as `ConnectionUpdateEvent` above: the `chat_session_update`
 * arm of `RealtimeEvent`, reached by narrowing rather than by name.
 *
 * @typeContract
 */
export type ChatSessionUpdateEvent = z.infer<typeof chatSessionUpdateEventSchema>;

/**
 * The resources the change feed names (`resource_change`), each with the path parameter that
 * carries its id in the API's routes (`/api/me/connections/{connectionId}`): the client finds the
 * reads of one resource by that parameter, and every read of a type by the `x-resource` /
 * `x-resource-reads` annotations of the OpenAPI spec (`apps/web/src/api/resource-reads.ts`).
 * The server's tables map onto these types in `packages/db/src/notify.ts` (`RESOURCE_TABLES`).
 */
export const RESOURCE_TYPES = {
  connection: { pathParam: "connectionId" },
  // `/api/notifications/{id}`: a bare `id`, unambiguous since the ids are UUIDs.
  notification: { pathParam: "id" },
} as const;
export type ResourceType = keyof typeof RESOURCE_TYPES;
const resourceTypeValues = Object.keys(RESOURCE_TYPES) as [ResourceType, ...ResourceType[]];

/**
 * `resource_change` — a change HINT, not event-carried state: one committed statement wrote rows
 * of `type`, and every read of that type may have moved. Emitted by the `notify_resource_change`
 * statement trigger after the write commits; the client re-reads through the API, whose RBAC
 * decides what it sees. `ids` lists the resources the statement touched, `null` when there were
 * too many to list (re-read the type, drop nothing). `DELETE` means the resources are gone;
 * a statement on a table describing an aspect of a resource (a connection's shares) is an
 * `UPDATE` of that resource whatever its own operation. `operation` is the vocabulary of
 * `run_update` and `connection_update` (Postgres `TG_OP`). `orgId` is the organization the rows
 * belong to: a read scoped to another organization (its `X-Org-Id`) cannot have moved.
 */
export const resourceChangeEventSchema = z
  .object({
    type: z.enum(resourceTypeValues),
    orgId: z
      .string()
      .describe(
        "The organization the resources belong to: a read scoped to another organization (its `X-Org-Id`) cannot have moved.",
      ),
    operation: z.enum(["INSERT", "UPDATE", "DELETE"]),
    ids: z
      .array(z.string())
      .nullable()
      .describe(
        "The resources the statement touched. `null` when there were too many to list (more than 100): re-read the type, drop nothing. A `DELETE` means they are gone.",
      ),
  })
  .describe(
    "A change HINT, not the resource's state: one committed statement wrote resources of `type`; every read of that type may have moved, and the client re-reads it through the API, whose permissions decide what it sees. A statement on a table describing an aspect of a resource (a connection's shares) is an `UPDATE` of that resource whatever its own operation. Carries the `orgId` of the organization the resources belong to, and no space or user id.",
  );
export type ResourceChangeEvent = z.infer<typeof resourceChangeEventSchema>;

/**
 * `request_done` — the caller's mutating request `requestId` (its `Request-Id` response header)
 * has answered. Emitted after the request's writes committed, so every `resource_change` frame
 * those writes caused reached the same stream before it: Postgres delivers notifications in
 * commit order.
 */
export const requestDoneEventSchema = z
  .object({
    requestId: z.string().describe("The request's `Request-Id` response header (`req_` prefix)."),
  })
  .describe(
    "The caller's mutating request `requestId` has answered. Sent after the request's writes committed, so every `resource_change` frame they caused reached the stream before it. Announced exactly for the responses carrying `Appstrate-Echo: request_done`.",
  );
/** @typeContract */
export type RequestDoneEvent = z.infer<typeof requestDoneEventSchema>;

/**
 * Discriminated union of every typed SSE frame. (`ping` is intentionally
 * absent — its `data` is an empty string, not JSON, and no consumer parses
 * it; it exists only as a keep-alive.)
 */
export type RealtimeEvent =
  | { event: "run_update"; data: RunUpdateEvent }
  | { event: "run_log"; data: RunLogEvent }
  | { event: "run_metric"; data: RunMetricEvent }
  | { event: "connection_update"; data: ConnectionUpdateEvent }
  | { event: "chat_session_update"; data: ChatSessionUpdateEvent }
  | { event: "resource_change"; data: ResourceChangeEvent }
  | { event: "request_done"; data: RequestDoneEvent };

/** The `data` schema of each named frame: what the OpenAPI spec publishes under `x-sse-events`. */
export const REALTIME_EVENT_SCHEMAS = {
  run_update: runUpdateEventSchema,
  run_log: runLogEventSchema,
  run_metric: runMetricEventSchema,
  connection_update: connectionUpdateEventSchema,
  chat_session_update: chatSessionUpdateEventSchema,
  resource_change: resourceChangeEventSchema,
  request_done: requestDoneEventSchema,
} as const satisfies {
  [E in RealtimeEvent["event"]]: z.ZodType<Extract<RealtimeEvent, { event: E }>["data"]>;
};

/**
 * Translate a `run_update` SSE frame into a `RunWireDto` patch.
 *
 * Required because the wire frame is camelCase (`startedAt`/`completedAt`)
 * but `RunWireDto` keeps those two timestamps snake_case (`started_at`/
 * `completed_at`) per the casing carve-out. A naive `{...prev, ...frame}`
 * spread would write NEW `startedAt`/`completedAt` keys alongside the stale
 * snake ones, so the cached row's timestamps/duration would never update
 * mid-run. This maps the overlapping fields onto their `RunWireDto` names.
 */
export function runUpdateToRunPatch(evt: RunUpdateEvent): Partial<RunWireDto> {
  return {
    id: evt.id,
    packageId: evt.packageId,
    status: evt.status,
    userId: evt.userId,
    endUserId: evt.endUserId,
    orgId: evt.orgId,
    spaceId: evt.spaceId,
    scheduleId: evt.scheduleId,
    error: evt.error,
    model_error: runModelErrorWire({
      terminalError: evt.error,
      category: evt.modelError?.category ?? null,
      status: evt.modelError?.status ?? null,
      message: evt.modelError?.message ?? null,
    }),
    started_at: evt.startedAt,
    completed_at: evt.completedAt,
    duration: evt.duration,
  };
}
