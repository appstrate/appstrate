// SPDX-License-Identifier: Apache-2.0

/**
 * Webhooks service — CRUD, signing (Standard Webhooks), and queue-based delivery.
 */

import { z } from "zod";
import { and, eq, or, desc, isNull, sql, type InferSelectModel } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { webhooks, webhookDeliveries } from "@appstrate/db/schema";
import { logger } from "../../lib/logger.ts";
import { notFound, invalidRequest, ApiError } from "../../lib/errors.ts";
import { CURRENT_API_VERSION } from "../../lib/api-versions.ts";
import type {
  WebhookInfo,
  WebhookCreateResponse,
  WebhookDelivery as WebhookDeliveryInfo,
} from "@appstrate/shared-types";
import { getErrorMessage } from "@appstrate/core/errors";

/**
 * Row types inferred directly from the module's Drizzle schema. Used as
 * input types to DTO mappers (`toWebhookResponse`, `toWebhookDeliveryResponse`)
 * so that any schema change — renamed column, dropped field, type mismatch —
 * breaks the mapper at typecheck time.
 */
type WebhookRow = InferSelectModel<typeof webhooks>;
type WebhookDeliveryRow = InferSelectModel<typeof webhookDeliveries>;
import {
  isBlockedUrl,
  guardedFetch,
  SsrfBlockedError,
  type HostResolver,
} from "@appstrate/core/ssrf";
import { toISORequired } from "../../lib/date-helpers.ts";
import { buildUpdateSet, scopedWhere } from "../../lib/db-helpers.ts";
import type { SpaceScope, OrgScope } from "../../lib/scope.ts";
import type {
  CredentialNeedsReconnectionParams,
  RunStatusChangeParams,
} from "@appstrate/core/module";
import { createQueue, PermanentJobError } from "../../infra/queue/index.ts";
import type { JobQueue, QueueJob } from "../../infra/queue/index.ts";
import { getPackage } from "../../services/package-catalog.ts";
import { isDevEnvironment, LOCALHOST_HOSTS } from "../../services/redirect-validation.ts";
import { prefixedId } from "@appstrate/db/ids";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const webhookEventSchema = z.enum([
  "run.started",
  "run.success",
  // The run ended on a question to the person: its `questions` are in the payload.
  "run.input_required",
  "run.failed",
  "run.timeout",
  "run.cancelled",
  // Fired by `onRunConnectionMissing` when run kickoff is rejected because
  // the actor is missing or under-scoped on one or more integration
  // connections. No run row exists when this fires.
  "run.connection_missing",
  // Fired by `onCredentialNeedsReconnection` when a stored credential dies. No run row.
  "credential.needs_reconnection",
]);

type WebhookEventType = z.infer<typeof webhookEventSchema>;

/** Delays per attempt (attempt 1 = immediate, attempt 2 = 30s, etc.) */
const RETRY_DELAYS_MS = [30_000, 300_000, 1_800_000, 3_600_000, 7_200_000, 10_800_000, 14_400_000];
const MAX_ATTEMPTS = 8;
/**
 * A DNS miss is retryable only on a delivery's first attempts (now, +30 s,
 * +5 min). Bounds the TOTAL attempt number: a first miss on attempt 3+ is final.
 */
const MAX_UNRESOLVED_ATTEMPTS = 3;
const DELIVERY_TIMEOUT_MS = 15_000;
const MAX_WEBHOOKS_PER_SCOPE = 20;
const MAX_PAYLOAD_SIZE = 256 * 1024; // 256KB

/** Default dual-signature rotation window. Consumers have this long to
 * accept the new secret before the old one is retired. 7 days mirrors
 * Stripe / Standard Webhooks reference deployments. */
const DEFAULT_ROTATION_WINDOW_SECONDS = 7 * 24 * 60 * 60;
/** Hard ceiling on caller-requested rotation windows. */
const MAX_ROTATION_WINDOW_SECONDS = 30 * 24 * 60 * 60;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface DeliveryJobData {
  webhookId: string;
  eventId: string;
  eventType: string;
  payload: string; // JSON string
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function generateSecret(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  // Standard Webhooks libraries decode what follows the prefix as standard base64.
  return `whsec_${Buffer.from(bytes).toString("base64")}`;
}

/**
 * Convert a webhook_deliveries row to the public API DTO. Narrows `status`
 * (`text` in the schema, restricted set at runtime) and serializes
 * `createdAt`. Anchored to the Drizzle schema via `WebhookDeliveryRow`.
 */
function toWebhookDeliveryResponse(row: WebhookDeliveryRow): WebhookDeliveryInfo {
  return {
    id: row.id,
    eventId: row.eventId,
    eventType: row.eventType,
    status: row.status as "success" | "failed",
    statusCode: row.statusCode,
    latency: row.latency,
    attempt: row.attempt,
    error: row.error,
    createdAt: toISORequired(row.createdAt),
  };
}

/**
 * Convert a webhooks row to the public API DTO. Strips sensitive fields
 * (`orgId`, `secret`), narrows `payloadMode`, and serializes dates. The
 * input type is anchored to the Drizzle schema — drop or rename a column
 * and this function fails to typecheck.
 */
function toWebhookResponse(row: WebhookRow): WebhookInfo {
  return {
    id: row.id,
    object: "webhook",
    level: row.level,
    spaceId: row.spaceId,
    url: row.url,
    events: row.events,
    packageId: row.packageId,
    payloadMode: row.payloadMode as "summary" | "full",
    enabled: row.enabled,
    createdAt: toISORequired(row.createdAt),
    updatedAt: toISORequired(row.updatedAt),
  };
}

/**
 * Validate webhook URL — must be HTTPS (http://localhost in dev), not SSRF.
 */
function validateWebhookUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw invalidRequest("Malformed URL", "url");
  }

  if (parsed.protocol !== "https:") {
    if (!(
      parsed.protocol === "http:" &&
      LOCALHOST_HOSTS.has(parsed.hostname) &&
      isDevEnvironment()
    )) {
      throw invalidRequest("Only https:// URLs are allowed", "url");
    }
  }

  if (isBlockedUrl(url)) {
    throw new ApiError({
      status: 400,
      code: "blocked_url",
      title: "Invalid Request",
      detail: "URL resolves to a private or reserved network address",
      param: "url",
    });
  }
}

/** Refuse a package filter that names none of the organization's or the system's packages. */
async function assertPackageFilter(orgId: string, packageId?: string | null): Promise<void> {
  if (packageId == null || (await getPackage(packageId, orgId))) return;
  throw notFound(`Package '${packageId}' not found`);
}

// ---------------------------------------------------------------------------
// Standard Webhooks signing
// ---------------------------------------------------------------------------

async function sign(secret: string, content: string): Promise<string> {
  // `Buffer` reads the standard and the URL-safe alphabet alike: a stored secret may use either.
  const key = Buffer.from(secret.replace("whsec_", ""), "base64");
  const hasher = new Bun.CryptoHasher("sha256", key);
  hasher.update(content);
  return `v1,${Buffer.from(hasher.digest()).toString("base64")}`;
}

/**
 * Build the `webhook-signature` header value for a delivery, signing
 * with one or more secrets. During a rotation window the header carries
 * both signatures separated by a single space — Standard Webhooks
 * verifiers iterate the list and accept the first match, giving
 * consumers a buffer to migrate to the new secret.
 */
async function buildSignatureHeader(
  eventId: string,
  timestamp: number,
  body: string,
  secrets: readonly string[],
): Promise<string> {
  const content = `${eventId}.${timestamp}.${body}`;
  const signatures = await Promise.all(secrets.map((s) => sign(s, content)));
  return signatures.join(" ");
}

async function buildSignedHeaders(
  eventId: string,
  timestamp: number,
  body: string,
  secrets: readonly string[],
): Promise<Record<string, string>> {
  const signature = await buildSignatureHeader(eventId, timestamp, body, secrets);

  return {
    "webhook-id": eventId,
    "webhook-timestamp": String(timestamp),
    "webhook-signature": signature,
    "content-type": "application/json",
  };
}

// ---------------------------------------------------------------------------
// Polymorphic CRUD — level: "org" | "space"
// ---------------------------------------------------------------------------
//
// Org-level webhooks subscribe to events from any space in the org.
// Space-level webhooks are pinned to a single space at creation.
// `spaceId` is nullable — the CHECK constraint in the initial
// migration enforces exactly one shape per row.

/**
 * Webhook creation input. The scope type on the route side determines which
 * variant is used: org-level webhooks require only an `OrgScope` (they span
 * every space in the org), while space-level webhooks require the
 * stricter `SpaceScope` — preventing a session from minting a space-level
 * webhook without first pinning a space.
 */
type CreateWebhookInput =
  | {
      level: "org";
      scope: OrgScope;
      url: string;
      events: string[];
      packageId?: string | null;
      payloadMode?: string;
      enabled?: boolean;
    }
  | {
      level: "space";
      scope: SpaceScope;
      url: string;
      events: string[];
      packageId?: string | null;
      payloadMode?: string;
      enabled?: boolean;
    };

export async function createWebhook(params: CreateWebhookInput): Promise<WebhookCreateResponse> {
  // Per-scope limit (per space for space-level, per org for org-level).
  const scopeFilter =
    params.level === "space"
      ? scopedWhere(webhooks, {
          orgId: params.scope.orgId,
          spaceId: params.scope.spaceId,
        })
      : scopedWhere(webhooks, {
          orgId: params.scope.orgId,
          extra: [isNull(webhooks.spaceId)],
        });
  const existing = await db.select({ id: webhooks.id }).from(webhooks).where(scopeFilter);
  if (existing.length >= MAX_WEBHOOKS_PER_SCOPE) {
    throw new ApiError({
      status: 400,
      code: "webhook_limit_reached",
      title: "Webhook Limit Reached",
      detail: `Maximum ${MAX_WEBHOOKS_PER_SCOPE} webhooks per ${params.level === "org" ? "organization" : "space"}`,
    });
  }

  validateWebhookUrl(params.url);
  await assertPackageFilter(params.scope.orgId, params.packageId);

  const id = prefixedId("wh");
  const secret = generateSecret();

  const [created] = await db
    .insert(webhooks)
    .values({
      id,
      level: params.level,
      orgId: params.scope.orgId,
      spaceId: params.level === "space" ? params.scope.spaceId : null,
      url: params.url,
      events: params.events,
      packageId: params.packageId ?? null,
      payloadMode: params.payloadMode ?? "full",
      enabled: params.enabled ?? true,
      secret,
    })
    .returning();

  return { ...toWebhookResponse(created!), secret };
}

/**
 * Build the SQL extra-conditions list from the caller's scope. An `SpaceScope`
 * narrows the query to webhooks pinned to that space (and rejects
 * org-level webhooks, whose `spaceId IS NULL`); an `OrgScope` adds no
 * space-level constraint — the session caller can see the whole org.
 *
 * This is the compile-time replacement for the
 * original `spaceIdScope?: string` parameter. Taking a `Scope` union
 * forces every caller to construct a scope object (via `getSpaceScope(c)` or
 * `getOrgScope(c)`), and the type system now rejects the old bug of
 * forgetting to pass the spaceId from an API-key-authenticated route.
 */
function scopeExtras(scope: OrgScope | SpaceScope) {
  return "spaceId" in scope ? [eq(webhooks.spaceId, scope.spaceId)] : [];
}

/**
 * List webhooks visible to the caller.
 *
 * With `SpaceScope` (API key caller): returns only webhooks pinned to that
 * space. `opts` is ignored — a scoped key cannot escape its space.
 *
 * With `OrgScope` (session caller): behaviour is filtered by `opts`:
 * - `all: true`: every webhook in the org (org-level + all space-level).
 * - `spaceId` set: org-level + webhooks pinned to that space.
 * - Neither: org-level only.
 */
export async function listWebhooks(
  scope: OrgScope | SpaceScope,
  opts: { spaceId?: string; all?: boolean } = {},
): Promise<WebhookInfo[]> {
  if ("spaceId" in scope) {
    const filter = scopedWhere(webhooks, {
      orgId: scope.orgId,
      spaceId: scope.spaceId,
    });
    const rows = await db.select().from(webhooks).where(filter).orderBy(desc(webhooks.createdAt));
    return rows.map(toWebhookResponse);
  }

  const { spaceId, all } = opts;
  const filter = all
    ? scopedWhere(webhooks, { orgId: scope.orgId })
    : spaceId
      ? scopedWhere(webhooks, {
          orgId: scope.orgId,
          extra: [or(isNull(webhooks.spaceId), eq(webhooks.spaceId, spaceId))],
        })
      : scopedWhere(webhooks, { orgId: scope.orgId, extra: [isNull(webhooks.spaceId)] });

  const rows = await db.select().from(webhooks).where(filter).orderBy(desc(webhooks.createdAt));
  return rows.map(toWebhookResponse);
}

export async function getWebhook(
  scope: OrgScope | SpaceScope,
  webhookId: string,
): Promise<WebhookInfo> {
  const [row] = await db
    .select()
    .from(webhooks)
    .where(
      scopedWhere(webhooks, {
        orgId: scope.orgId,
        extra: [eq(webhooks.id, webhookId), ...scopeExtras(scope)],
      }),
    )
    .limit(1);

  if (!row) throw notFound(`Webhook '${webhookId}' not found`);
  return toWebhookResponse(row);
}

export async function updateWebhook(
  scope: OrgScope | SpaceScope,
  webhookId: string,
  params: {
    url?: string;
    events?: string[];
    packageId?: string | null;
    payloadMode?: string;
    enabled?: boolean;
  },
): Promise<WebhookInfo> {
  await getWebhook(scope, webhookId);

  if (params.url) validateWebhookUrl(params.url);
  await assertPackageFilter(scope.orgId, params.packageId);

  // Keys of `updateWebhookSchema` (routes.ts).
  const updates = buildUpdateSet(params, ["url", "events", "packageId", "payloadMode", "enabled"]);

  const [updated] = await db
    .update(webhooks)
    .set(updates)
    .where(
      scopedWhere(webhooks, {
        orgId: scope.orgId,
        extra: [eq(webhooks.id, webhookId), ...scopeExtras(scope)],
      }),
    )
    .returning();

  return toWebhookResponse(updated!);
}

export async function deleteWebhook(
  scope: OrgScope | SpaceScope,
  webhookId: string,
): Promise<void> {
  await getWebhook(scope, webhookId);
  await db.delete(webhooks).where(
    scopedWhere(webhooks, {
      orgId: scope.orgId,
      extra: [eq(webhooks.id, webhookId), ...scopeExtras(scope)],
    }),
  );
}

/**
 * Rotate the webhook signing secret.
 *
 * Stages the new secret in `secret_next` and opens a dual-signature
 * delivery window. During the window, every delivery is signed with
 * BOTH secrets so consumers can swap to the new value without dropping
 * a single event. After `secret_next_expires_at`, the next delivery or
 * rotation promotes `secret_next` → `secret` and the old secret is
 * retired.
 *
 * | Stored state                | Becomes `secret` | Becomes `secret_next` |
 * | --------------------------- | ---------------- | --------------------- |
 * | no `secret_next`            | `secret`         | the new secret        |
 * | `secret_next`, window open  | `secret`         | the new secret        |
 * | `secret_next`, window over  | `secret_next`    | the new secret        |
 *
 * With the window open, the replaced `secret_next` stops signing: rotate
 * again when the new secret leaked before consumers started using it.
 *
 * `windowSeconds` is bounded to {@link MAX_ROTATION_WINDOW_SECONDS}.
 */
export async function rotateSecret(
  scope: OrgScope | SpaceScope,
  webhookId: string,
  opts: { windowSeconds?: number } = {},
): Promise<{
  secret: string;
  secretPrevious: string;
  rotationWindowEndsAt: string;
}> {
  const requested = opts.windowSeconds ?? DEFAULT_ROTATION_WINDOW_SECONDS;
  if (!Number.isFinite(requested) || requested <= 0) {
    throw invalidRequest("windowSeconds must be a positive integer", "windowSeconds");
  }
  const windowSeconds = Math.min(requested, MAX_ROTATION_WINDOW_SECONDS);

  const newSecret = generateSecret();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + windowSeconds * 1000);
  const target = scopedWhere(webhooks, {
    orgId: scope.orgId,
    extra: [eq(webhooks.id, webhookId), ...scopeExtras(scope)],
  });

  // Locked: a delivery may promote, and another caller rotate, the row being read.
  const secretPrevious = await db.transaction(async (tx) => {
    const [row] = await tx
      .select({
        secret: webhooks.secret,
        secretNext: webhooks.secretNext,
        secretNextExpiresAt: webhooks.secretNextExpiresAt,
      })
      .from(webhooks)
      .where(target)
      .limit(1)
      .for("update");
    if (!row) throw notFound(`Webhook '${webhookId}' not found`);

    const windowClosed = row.secretNextExpiresAt !== null && row.secretNextExpiresAt <= now;
    const current = windowClosed && row.secretNext ? row.secretNext : row.secret;
    await tx
      .update(webhooks)
      .set({
        secret: current,
        secretNext: newSecret,
        secretNextExpiresAt: expiresAt,
        updatedAt: now,
      })
      .where(target);
    return current;
  });

  return {
    secret: newSecret,
    secretPrevious,
    rotationWindowEndsAt: toISORequired(expiresAt),
  };
}

/**
 * One page of a webhook's deliveries, newest first, keyset-paginated on
 * `(createdAt, id)`. The cursor row is compared in SQL: a JS `Date` would
 * truncate `created_at`'s microseconds and skip rows.
 */
export async function listDeliveries(
  scope: OrgScope | SpaceScope,
  webhookId: string,
  params: { limit?: number; startingAfter?: string } = {},
): Promise<{ data: WebhookDeliveryInfo[]; hasMore: boolean }> {
  await getWebhook(scope, webhookId);
  const limit = Math.min(Math.max(params.limit ?? 20, 1), 100);

  const ownDelivery = eq(webhookDeliveries.webhookId, webhookId);
  const conditions = [ownDelivery];
  if (params.startingAfter !== undefined) {
    const cursorId = params.startingAfter;
    const [cursor] = z.uuid().safeParse(cursorId).success
      ? await db
          .select({ id: webhookDeliveries.id })
          .from(webhookDeliveries)
          .where(and(ownDelivery, eq(webhookDeliveries.id, cursorId)))
          .limit(1)
      : [];
    if (!cursor) {
      throw invalidRequest(
        "startingAfter must be the id of a delivery of this webhook",
        "startingAfter",
      );
    }
    conditions.push(
      sql`(${webhookDeliveries.createdAt}, ${webhookDeliveries.id}) < (select cur.created_at, cur.id from ${webhookDeliveries} cur where cur.id = ${cursorId})`,
    );
  }

  const rows = await db
    .select()
    .from(webhookDeliveries)
    .where(and(...conditions))
    .orderBy(desc(webhookDeliveries.createdAt), desc(webhookDeliveries.id))
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  return { data: rows.slice(0, limit).map(toWebhookDeliveryResponse), hasMore };
}

// ---------------------------------------------------------------------------
// Event envelope builder
// ---------------------------------------------------------------------------

export function buildEventEnvelope(params: {
  eventType: string;
  subject: Record<string, unknown>;
  payloadMode: "full" | "summary";
}): { eventId: string; payload: Record<string, unknown> } {
  const eventId = prefixedId("evt");

  // The inner `object` discriminator defaults to "run"; callers for non-run events (e.g.
  // `dispatchRunConnectionMissingWebhook`) set their own on `params.subject`.
  const execObj: Record<string, unknown> = { object: "run", ...params.subject };

  if (params.payloadMode === "summary") {
    delete execObj.result;
    delete execObj.questions;
  }

  // `result` is the one unbounded field; it remains recoverable via the API.
  if (JSON.stringify(execObj).length > MAX_PAYLOAD_SIZE && execObj.result) {
    delete execObj.result;
    execObj.resultTruncated = true;
  }

  return {
    eventId,
    payload: {
      id: eventId,
      object: "event",
      type: params.eventType,
      apiVersion: CURRENT_API_VERSION,
      // Standard Webhooks' payload field: when the event occurred, ISO 8601.
      timestamp: new Date().toISOString(),
      data: { object: execObj },
    },
  };
}

// ---------------------------------------------------------------------------
// Delivery queue
// ---------------------------------------------------------------------------

let deliveryQueue: JobQueue<DeliveryJobData> | null = null;

async function getDeliveryQueue(): Promise<JobQueue<DeliveryJobData>> {
  if (!deliveryQueue) {
    deliveryQueue = await createQueue<DeliveryJobData>("webhook-delivery", {
      attempts: MAX_ATTEMPTS,
      backoff: { type: "custom" },
      removeOnComplete: 1000,
      removeOnFail: 5000,
    });
  }
  return deliveryQueue;
}

/**
 * Queue a delivery of `eventType` to every matching webhook. `subject` is the event's `data.object`
 * (a run, a run attempt, a credential…): the caller sets its `object` discriminator, which defaults
 * to `run`.
 *
 * Fires both **org-level** webhooks (pinned to the org, `space_id IS NULL`)
 * and **space-level** webhooks pinned to the event's space. A `null` `spaceId` (an event with no
 * space) reaches org-level webhooks only. A webhook's package filter is matched against
 * `subject.packageId`; absent, only webhooks without a filter receive the event.
 */
export async function dispatchWebhookEvents(
  scope: { orgId: string; spaceId: string | null },
  eventType: WebhookEventType,
  subject: Record<string, unknown>,
): Promise<void> {
  const rows = await db
    .select({
      id: webhooks.id,
      events: webhooks.events,
      packageId: webhooks.packageId,
      payloadMode: webhooks.payloadMode,
    })
    .from(webhooks)
    .where(
      scopedWhere(webhooks, {
        orgId: scope.orgId,
        extra: [
          eq(webhooks.enabled, true),
          scope.spaceId === null
            ? isNull(webhooks.spaceId)
            : or(isNull(webhooks.spaceId), eq(webhooks.spaceId, scope.spaceId)),
        ],
      }),
    );

  const queue = await getDeliveryQueue();

  for (const wh of rows) {
    if (!wh.events?.includes(eventType)) continue;
    if (wh.packageId !== null && wh.packageId !== subject.packageId) continue;

    const { eventId, payload } = buildEventEnvelope({
      eventType,
      subject,
      payloadMode: wh.payloadMode as "full" | "summary",
    });

    await queue.add("deliver", {
      webhookId: wh.id,
      eventId,
      eventType,
      payload: JSON.stringify(payload),
    });
  }
}

/** Queue a signed `test.ping` on the real delivery path — one attempt, never retried. */
export async function sendTestPing(
  webhook: Pick<WebhookInfo, "id" | "payloadMode">,
): Promise<{ eventId: string; payload: Record<string, unknown> }> {
  const eventType = "test.ping";
  const envelope = buildEventEnvelope({
    eventType,
    subject: { id: "run_test", packageId: "test", status: "success" },
    payloadMode: webhook.payloadMode,
  });
  const queue = await getDeliveryQueue();
  await queue.add(
    "deliver",
    {
      webhookId: webhook.id,
      eventId: envelope.eventId,
      eventType,
      payload: JSON.stringify(envelope.payload),
    },
    { attempts: 1 },
  );
  return envelope;
}

/**
 * Process a single webhook delivery attempt.
 * Throws on failure — queue handles retry scheduling via backoffStrategy.
 * Throws PermanentJobError for permanent failures (4xx except 408/429, a
 * blocked target, a DNS miss from attempt MAX_UNRESOLVED_ATTEMPTS).
 * Exported for tests; `resolve` is their DNS seam.
 */
export async function processDelivery(
  job: QueueJob<DeliveryJobData>,
  resolve?: HostResolver,
): Promise<void> {
  const { webhookId, eventId, eventType, payload } = job.data;
  const attempt = job.attemptsMade + 1; // attemptsMade is 0-based before this attempt

  const [wh] = await db
    .select({
      url: webhooks.url,
      secret: webhooks.secret,
      secretNext: webhooks.secretNext,
      secretNextExpiresAt: webhooks.secretNextExpiresAt,
    })
    .from(webhooks)
    .where(eq(webhooks.id, webhookId))
    .limit(1);

  if (!wh) {
    logger.warn("Webhook deleted before delivery", { webhookId, eventId });
    return; // Don't retry — webhook is gone
  }

  // Resolve the active secret set + handle inline promotion when the
  // rotation window has expired.
  const now = Date.now();
  let activeSecrets: string[] = [wh.secret];
  if (wh.secretNext && wh.secretNextExpiresAt) {
    if (wh.secretNextExpiresAt.getTime() > now) {
      // Rotation window still open — sign with both.
      activeSecrets = [wh.secret, wh.secretNext];
    } else {
      // Window expired — promote and continue with the new secret only. A rotation since the
      // read has promoted this secret itself and staged another: matching the value read keeps it.
      const promoted = await db
        .update(webhooks)
        .set({
          secret: wh.secretNext,
          secretNext: null,
          secretNextExpiresAt: null,
          updatedAt: new Date(),
        })
        .where(and(eq(webhooks.id, webhookId), eq(webhooks.secretNext, wh.secretNext)))
        .returning({ id: webhooks.id });
      activeSecrets = [wh.secretNext];
      if (promoted.length > 0) {
        logger.info("Webhook rotation window closed, secret promoted", { webhookId });
      }
    }
  }

  const timestamp = Math.floor(Date.now() / 1000);
  const headers = await buildSignedHeaders(eventId, timestamp, payload, activeSecrets);
  headers["webhook-attempt"] = String(attempt);

  const start = Date.now();
  let statusCode: number | undefined;
  let errorMessage: string | undefined;
  let unresolved = false;

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), DELIVERY_TIMEOUT_MS);

    try {
      // SSRF at DELIVERY time through the single guarded egress primitive.
      // `validateWebhookUrl` runs only at create/update with the literal
      // `isBlockedUrl` (no DNS) — a hostname whose A record points at
      // 169.254.169.254 / RFC1918 passes it; `guardedFetch` re-resolves and
      // blocks HERE, on every delivery (fail closed), and CONNECTS to the
      // validated address while preserving the Host header and TLS SNI —
      // the old re-resolve TOCTOU window is closed, not just re-checked.
      // `maxRedirects: 0` — a signed payload must never be re-sent to a
      // Location target (guardedFetch never auto-follows anyway; 0 turns any
      // 3xx answer into an error instead of a hop).
      const res = await guardedFetch(
        wh.url,
        {
          method: "POST",
          headers,
          body: payload,
          signal: controller.signal,
        },
        { maxRedirects: 0, logger, resolve },
      );
      statusCode = res.status;

      // Drain body to free resources
      await res.text().catch(() => {});
    } finally {
      clearTimeout(timeout);
    }
  } catch (err) {
    if (err instanceof SsrfBlockedError && err.reason === "too-many-redirects") {
      // The endpoint answered with a redirect. Transient-failure semantics —
      // same retry behaviour as the former `redirect: "manual"` 3xx response.
      errorMessage = "Delivery endpoint responded with a redirect (redirects are not followed)";
    } else if (err instanceof SsrfBlockedError && err.reason === "resolution-failed") {
      // Nothing was reached, so nothing was blocked: transient, capped below.
      errorMessage = "Delivery target hostname could not be resolved";
      unresolved = true;
    } else if (err instanceof SsrfBlockedError) {
      // blocked-literal / blocked-resolved — permanent.
      logger.warn("Webhook delivery blocked by SSRF guard", {
        webhookId,
        eventId,
        attempt,
        reason: err.reason,
      });
      await db.insert(webhookDeliveries).values({
        webhookId,
        eventId,
        eventType,
        status: "failed",
        statusCode: null,
        latency: Date.now() - start,
        attempt,
        error: `Delivery target resolves to a blocked address (${err.reason})`,
      });
      throw new PermanentJobError(`Delivery target resolves to a blocked address (${err.reason})`);
    } else if (
      err instanceof DOMException &&
      (err.name === "AbortError" || err.name === "TimeoutError")
    ) {
      errorMessage = "Delivery timeout (15s)";
    } else {
      errorMessage = getErrorMessage(err);
    }
  }

  const latency = Date.now() - start;
  const isSuccess = statusCode !== undefined && statusCode >= 200 && statusCode < 300;
  const isPermanentFailure =
    statusCode !== undefined &&
    statusCode >= 400 &&
    statusCode < 500 &&
    statusCode !== 408 &&
    statusCode !== 429;

  // Record delivery attempt
  await db.insert(webhookDeliveries).values({
    webhookId,
    eventId,
    eventType,
    status: isSuccess ? "success" : "failed",
    statusCode: statusCode ?? null,
    latency,
    attempt,
    error: errorMessage ?? null,
  });

  if (isSuccess) {
    logger.info("Webhook delivered", { webhookId, eventId, statusCode, latency });
    return;
  }

  const failContext = { webhookId, eventId, attempt, statusCode, error: errorMessage, latency };

  if (unresolved && attempt >= MAX_UNRESOLVED_ATTEMPTS) {
    logger.warn("Webhook delivery abandoned, hostname still unresolved", failContext);
    throw new PermanentJobError(errorMessage!);
  }

  // Permanent failure (4xx except 408/429) — do not retry
  if (isPermanentFailure) {
    logger.warn("Webhook delivery permanently failed", failContext);
    throw new PermanentJobError(`Permanent failure: HTTP ${statusCode}`);
  }

  // Transient failure — throw to trigger retry with backoff
  logger.warn("Webhook delivery failed, will retry", failContext);
  throw new Error(errorMessage ?? `HTTP ${statusCode}`);
}

/**
 * Initialize the webhook delivery worker. Called at boot.
 * `resolve` is the tests' DNS seam.
 */
export async function initWebhookWorker(resolve?: HostResolver): Promise<void> {
  const queue = await getDeliveryQueue();

  queue.process((job) => processDelivery(job, resolve), {
    concurrency: 10,
    limiter: { max: 100, duration: 1000 },
    backoffStrategy: (attemptsMade: number) => {
      return RETRY_DELAYS_MS[attemptsMade - 1] ?? RETRY_DELAYS_MS[RETRY_DELAYS_MS.length - 1]!;
    },
  });

  logger.info("Webhook delivery worker started");
}

/**
 * Shutdown the webhook delivery worker. Called during graceful shutdown.
 */
export async function shutdownWebhookWorker(): Promise<void> {
  await deliveryQueue?.shutdown();
  deliveryQueue = null;
}

/** A run status change as the `run.*` delivery's inner object. */
export function runStatusWebhookObject(params: RunStatusChangeParams): Record<string, unknown> {
  return {
    id: params.runId,
    packageId: params.packageId,
    status: params.status,
    ...params.extra,
    ...(params.duration != null ? { duration: params.duration } : {}),
    // Absent on classic runs: receivers treat missing as `false`.
    ...(params.packageEphemeral ? { package: { ephemeral: true } } : {}),
    // The REST item's `integration_package_id`, camelCased (Carve-out 4j).
    ...(params.integrationsUnbound
      ? {
          integrationsUnbound: params.integrationsUnbound.map(({ integrationId, ...rest }) => ({
            integrationPackageId: integrationId,
            ...rest,
          })),
        }
      : {}),
  };
}

/** Fire-and-forget webhook dispatch for a run status change. */
export function dispatchRunWebhook(params: RunStatusChangeParams): void {
  const eventType = `run.${params.status}` as WebhookEventType;
  dispatchWebhookEvents(
    { orgId: params.orgId, spaceId: params.spaceId },
    eventType,
    runStatusWebhookObject(params),
  ).catch((err) => {
    logger.warn("Webhook dispatch failed", {
      runId: params.runId,
      error: getErrorMessage(err),
    });
  });
}

/**
 * Fire-and-forget webhook dispatch for missing-integration kickoff rejections.
 * Called when `validateAgentReadiness` returns integration field errors before
 * a run row is created. The envelope's inner object is tagged `run_attempt`
 * (not `run`) because nothing is persisted — consumers MUST treat the payload
 * as informational, not as a run reference.
 */
export function dispatchRunConnectionMissingWebhook(
  scope: SpaceScope,
  packageId: string,
  actor: { type: "user" | "end_user"; id: string },
  errors: ReadonlyArray<{ field: string; code: string; message: string; title?: string }>,
): void {
  dispatchWebhookEvents(scope, "run.connection_missing", {
    object: "run_attempt",
    packageId,
    actor,
    errors,
  }).catch((err) => {
    logger.warn("run.connection_missing webhook dispatch failed", {
      packageId,
      error: getErrorMessage(err),
    });
  });
}

/** A credential's death as the `credential.needs_reconnection` delivery's inner object. */
export function credentialWebhookObject(
  params: CredentialNeedsReconnectionParams,
): Record<string, unknown> {
  const { orgId: _orgId, ...rest } = params;
  return { object: "credential", ...rest };
}

/** Fire-and-forget; routing and payload: `docs/site/features/webhooks.mdx`. */
export function dispatchCredentialNeedsReconnectionWebhook(
  params: CredentialNeedsReconnectionParams,
): void {
  dispatchWebhookEvents(
    { orgId: params.orgId, spaceId: "spaceId" in params ? params.spaceId : null },
    "credential.needs_reconnection",
    credentialWebhookObject(params),
  ).catch((err) => {
    logger.warn("credential.needs_reconnection webhook dispatch failed", {
      kind: params.kind,
      error: getErrorMessage(err),
    });
  });
}
