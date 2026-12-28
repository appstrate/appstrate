// SPDX-License-Identifier: Apache-2.0

/**
 * The model connections whose provider reported an exhausted quota, each until the time it serves
 * again. Kept in the platform cache only: an entry lost to a concurrent write or a restart is
 * learned again from one failed call. A cache failure reads as "nothing set aside" and never
 * reaches the caller. Nothing announces that a time has come: a model resolved before it is
 * served by the next connection until it leaves the resolved-model cache (30 s).
 */

import { z } from "zod";
import { getErrorMessage } from "@appstrate/core/errors";
import { readExhaustedQuota, type ExhaustedQuota } from "@appstrate/core/model-quota";
import { getCache } from "../../infra/index.ts";
import { logger } from "../../lib/logger.ts";
import { clearResolvedModelCache } from "../resolved-model-cache.ts";
import { readErrorReply } from "./error-reply.ts";

export interface ModelConnectionRef {
  orgId: string;
  credentialId: string;
}

/** One call to a provider, as its connection's quota is concerned. */
export interface ConnectionCall extends ModelConnectionRef {
  /** The provider's own id of the model. */
  modelId: string;
  /** Whether the connection still holds the credential that was sent. */
  isCurrent(): Promise<boolean>;
}

/** Epoch milliseconds, up to the last one a `Date` holds. */
const timeSchema = z.number().max(8.64e15);
/** All of them in the future when read; `models` is keyed by real model id. */
const quotaSetAsideSchema = z.object({
  connection: timeSchema.optional(),
  models: z.record(z.string(), timeSchema),
});
export type QuotaSetAside = z.infer<typeof quotaSetAsideSchema>;

const cacheKey = ({ orgId, credentialId }: ModelConnectionRef) =>
  `quota-set-aside:${orgId}:${credentialId}`;

/** What is set aside on a connection now. */
export async function readQuotaSetAside(ref: ModelConnectionRef): Promise<QuotaSetAside> {
  return (await orWarn(ref, () => load(ref))) ?? { models: {} };
}

export function isSetAside(setAside: QuotaSetAside, realModelId: string): boolean {
  return setAside.connection !== undefined || Object.hasOwn(setAside.models, realModelId);
}

/**
 * Whether a provider refused a call for an exhausted quota. It is recorded before the caller sees
 * the refusal, so that its next call or launch is served by another connection. The reply is left
 * whole.
 */
export async function observeRefusal(call: ConnectionCall, response: Response): Promise<boolean> {
  // An exhausted quota told under another status is told in prose alone (Anthropic's 400 for the
  // spend limit an organization sets itself), which is not read.
  if (response.status !== 402 && response.status !== 429) return false;
  const quota = readExhaustedQuota({
    status: response.status,
    headers: response.headers,
    body: await readErrorReply(response),
  });
  if (!quota) return false;
  await recordRefusal(call, quota);
  return true;
}

/**
 * How a 2xx reply ended: with the `error` it carries, which may name an exhausted quota, or with
 * none, which lifts the set-aside (not awaited).
 */
export async function observeReplyEnd(call: ConnectionCall, error: unknown): Promise<void> {
  if (error === null) {
    void liftQuotaSetAside(call, call.modelId);
    return;
  }
  // The status the provider gives the same error when it refuses the call outright.
  const quota = readExhaustedQuota({ status: 429, headers: new Headers(), body: { error } });
  if (quota) await recordRefusal(call, quota);
}

/** A credential replaced since the call was sent says nothing of the one that serves now. */
async function recordRefusal(call: ConnectionCall, quota: ExhaustedQuota): Promise<void> {
  const current = await orWarn(call, () => call.isCurrent());
  if (current) await recordQuotaSetAside(call, call.modelId, quota);
  // Another process may have replaced it: a model resolved here before still holds the old one.
  else if (current === false) clearResolvedModelCache();
}

/** Set a connection aside, for the model that was called or for all of them. */
export async function recordQuotaSetAside(
  ref: ModelConnectionRef,
  realModelId: string,
  { until, scope }: ExhaustedQuota,
): Promise<void> {
  await orWarn(ref, async () => {
    const current = await load(ref);
    const known =
      scope === "connection" ? current.connection !== undefined : isSetAside(current, realModelId);
    await store(
      ref,
      scope === "connection"
        ? { ...current, connection: until }
        : { ...current, models: { ...current.models, [realModelId]: until } },
    );
    // Even when known: this process may have resolved the model before the set-aside, and missed
    // the broadcast of the process that recorded it.
    clearResolvedModelCache();
    if (known) return;
    logger.warn("model connection set aside: quota exhausted", {
      credentialId: ref.credentialId,
      scope,
      until: new Date(until).toISOString(),
    });
  });
}

/** A call to this model succeeded: the connection serves again, its other models are unproven. */
export async function liftQuotaSetAside(
  ref: ModelConnectionRef,
  realModelId: string,
): Promise<void> {
  await orWarn(ref, async () => {
    const current = await load(ref);
    if (!isSetAside(current, realModelId)) return;
    const { [realModelId]: _served, ...models } = current.models;
    await store(ref, { models });
    clearResolvedModelCache();
  });
}

/** Forget everything about a connection: its credential changed, resumed or is gone. */
export async function clearQuotaSetAside(ref: ModelConnectionRef): Promise<void> {
  await orWarn(ref, async () => {
    if (latest(await load(ref)) === undefined) return;
    await store(ref, { models: {} });
    clearResolvedModelCache();
  });
}

async function load(ref: ModelConnectionRef): Promise<QuotaSetAside> {
  const { connection, models } = parse(await (await getCache()).get(cacheKey(ref)));
  const now = Date.now();
  return {
    ...(connection !== undefined && connection > now ? { connection } : {}),
    models: Object.fromEntries(Object.entries(models).filter(([, until]) => until > now)),
  };
}

function parse(raw: string | null): QuotaSetAside {
  try {
    return quotaSetAsideSchema.parse(JSON.parse(raw ?? ""));
  } catch {
    return { models: {} };
  }
}

async function store(ref: ModelConnectionRef, setAside: QuotaSetAside): Promise<void> {
  const cache = await getCache();
  const until = latest(setAside);
  // A TTL of 0 would never expire.
  const ttlSeconds = until === undefined ? 0 : Math.ceil((until - Date.now()) / 1000);
  if (ttlSeconds <= 0) return cache.del(cacheKey(ref));
  await cache.set(cacheKey(ref), JSON.stringify(setAside), { ttlSeconds });
}

function latest({ connection, models }: QuotaSetAside): number | undefined {
  const times = Object.values(models);
  if (connection !== undefined) times.push(connection);
  return times.length > 0 ? Math.max(...times) : undefined;
}

async function orWarn<T>(ref: ModelConnectionRef, act: () => Promise<T>): Promise<T | undefined> {
  try {
    return await act();
  } catch (err) {
    logger.warn("quota set-aside unavailable", {
      credentialId: ref.credentialId,
      error: getErrorMessage(err),
    });
    return undefined;
  }
}
