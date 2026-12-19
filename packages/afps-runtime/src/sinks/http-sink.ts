// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

import { randomUUID } from "node:crypto";
import { computeBackoffDelayMs, isRetryableHttpStatus } from "@appstrate/afps-shared/backoff";
import type { EventSink } from "../interfaces/event-sink.ts";
import type { RunEvent } from "@afps-spec/types";
import type { TerminalRunResult } from "../types/run-result.ts";
import { buildCloudEventEnvelope } from "../events/cloudevents.ts";
import { sign } from "../events/signing.ts";
import { RUNNER_PROTOCOL_HEADER, RUNNER_PROTOCOL_VERSION } from "../events/runner-protocol.ts";
import {
  formatTraceparent,
  nextTraceContext,
  parseTraceparent,
  type TraceContext,
} from "../transport/trace-context.ts";

/**
 * How a sink delivers one event: the attempts (initial + 3 retries) and the backoff between
 * them. Shared with the platform's in-process sink, so a hosted loop's event is retried exactly
 * as a remote runner's is.
 */
export const SINK_EVENT_MAX_ATTEMPTS = 4;
export const SINK_EVENT_BACKOFF = { baseMs: 500, capMs: 30_000, jitterRatio: 0.25 } as const;

export interface HttpSinkOptions {
  /**
   * Target URL. Receives one POST per event plus one POST per
   * `finalize` (to `<url>/finalize` by default — override via
   * `finalizeUrl`).
   */
  url: string;
  /** Override for the finalize POST target. Defaults to `${url}/finalize`. */
  finalizeUrl?: string;
  /**
   * Run secret (raw UTF-8 bytes). The only place a secret crosses the
   * API boundary is the constructor — never persisted, never logged.
   */
  runSecret: string;
  /**
   * Override the event-id generator (default: `crypto.randomUUID()`).
   * Useful for deterministic tests and for environments that prefer
   * time-sortable identifiers (UUIDv7 / ULID).
   */
  generateId?: () => string;
  /**
   * Override the current-time source (Unix ms). Default:
   * `Date.now()`. Useful for deterministic tests.
   */
  now?: () => number;
  /** Max HTTP attempts per event. Default: 4 (initial + 3 retries). */
  maxAttempts?: number;
  /** Initial retry delay in ms. Default: 500. Doubled per attempt. */
  initialBackoffMs?: number;
  /** Cap on retry delay (ms). Default: 30_000. */
  maxBackoffMs?: number;
  /** Low-level HTTP client. Defaults to the global `fetch`. */
  fetch?: typeof fetch;
  /**
   * W3C Trace Context parent (header value). When provided, the sink
   * inherits the trace-id + flags so the run becomes a child span of an
   * existing distributed trace (e.g. the platform request that spawned
   * the run). When absent, the sink generates a fresh trace-id at
   * construction time and treats every event/finalize as a child span
   * of that root.
   *
   * Each outbound HTTP call gets a freshly generated span-id — never
   * reused across requests, per the W3C spec.
   */
  traceparent?: string;
}

/**
 * Stream {@link RunEvent}s to a URL using CloudEvents 1.0 + Standard
 * Webhooks.
 *
 * Each event is POSTed with these headers:
 *
 * ```
 * webhook-id: <uuid>
 * webhook-timestamp: <unix-sec>
 * webhook-signature: v1,<hmac-sha256-base64>
 * Content-Type: application/cloudevents+json
 * Appstrate-Runner-Protocol: <RUNNER_PROTOCOL_VERSION>
 * ```
 *
 * Transient failures (network error, 5xx, 429) are retried with
 * exponential backoff + jitter. Non-transient 4xx errors propagate.
 */
export class HttpSink implements EventSink {
  private readonly url: string;
  private readonly finalizeUrl: string;
  private readonly runSecret: string;
  private readonly generateId: () => string;
  private readonly now: () => number;
  private readonly maxAttempts: number;
  private readonly initialBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly traceParent: TraceContext | null;
  // Sequence numbers start at 1. The ingestion endpoint accepts an event
  // only when `envelope.sequence === run.lastEventSequence + 1`, and
  // `lastEventSequence` defaults to 0 on run creation — so the first
  // emitted event must be 1 or it is dropped as a replay.
  private sequence = 1;
  private readonly aborter = new AbortController();

  constructor(opts: HttpSinkOptions) {
    this.url = opts.url;
    this.finalizeUrl = opts.finalizeUrl ?? appendUrlPath(opts.url, "finalize");
    this.runSecret = opts.runSecret;
    this.generateId = opts.generateId ?? randomUUID;
    this.now = opts.now ?? Date.now;
    this.maxAttempts = opts.maxAttempts ?? SINK_EVENT_MAX_ATTEMPTS;
    this.initialBackoffMs = opts.initialBackoffMs ?? SINK_EVENT_BACKOFF.baseMs;
    this.maxBackoffMs = opts.maxBackoffMs ?? SINK_EVENT_BACKOFF.capMs;
    this.fetchImpl = opts.fetch ?? fetch;
    // Inherit the parent trace if a valid traceparent was supplied,
    // otherwise root a fresh trace. nextTraceContext only generates a
    // root context when `parent` is null/undefined; we capture the root
    // here so every subsequent send shares the trace-id.
    const parent = parseTraceparent(opts.traceparent);
    this.traceParent = parent ?? nextTraceContext();
  }

  /** Rejects pending and later `handle` / `finalize` calls with `reason`; nothing keeps running. */
  abort(reason?: unknown): void {
    this.aborter.abort(reason);
  }

  async handle(event: RunEvent): Promise<void> {
    const id = this.generateId();
    const nowMs = this.now();
    const seq = this.sequence++;
    const cloudEvent = buildCloudEventEnvelope({
      event,
      sequence: seq,
      id,
      nowMs,
    });
    const body = JSON.stringify(cloudEvent);
    await this.sendSigned(this.url, id, nowMs, body);
  }

  async finalize(result: TerminalRunResult): Promise<void> {
    const id = this.generateId();
    const nowMs = this.now();
    const body = JSON.stringify(result);
    await this.sendSigned(this.finalizeUrl, id, nowMs, body);
  }

  private async sendSigned(url: string, id: string, nowMs: number, body: string): Promise<void> {
    const timestampSec = Math.floor(nowMs / 1000);
    const headers = sign({
      msgId: id,
      timestampSec,
      body,
      secret: this.runSecret,
    });
    // Fresh span-id per outbound call. Trace-id + flags inherited from
    // the constructor-time root so every event/finalize is a child span
    // of the same trace.
    const traceparent = formatTraceparent(nextTraceContext(this.traceParent));

    let attempt = 0;
    let lastError: unknown = undefined;

    while (attempt < this.maxAttempts) {
      attempt += 1;
      try {
        const res = await this.fetchImpl(url, {
          method: "POST",
          redirect: "manual",
          headers: {
            ...headers,
            "Content-Type": "application/cloudevents+json",
            [RUNNER_PROTOCOL_HEADER]: RUNNER_PROTOCOL_VERSION,
            traceparent,
          },
          body,
          signal: this.aborter.signal,
        });

        if (res.ok) return;

        if (!isRetryableHttpStatus(res.status)) {
          // Capture a peek of the response body. Platform errors are
          // RFC 9457 `application/problem+json` envelopes whose `code` /
          // `detail` fields are the only machine-readable explanation
          // for the failure (e.g. `run_sink_closed`, `run_sink_expired`,
          // `invalid_signature`). Discarding them turns a one-line
          // diagnosis into a debug session.
          const detail = await peekErrorDetail(res);
          throw new NonRetryableHttpError(res.status, res.statusText, detail);
        }

        lastError = new Error(`HttpSink: retryable ${res.status} ${res.statusText}`);
      } catch (err) {
        if (err instanceof NonRetryableHttpError) throw err;
        this.aborter.signal.throwIfAborted();
        lastError = err;
      }

      if (attempt < this.maxAttempts) {
        await this.sleep(this.backoff(attempt));
      }
    }

    throw lastError ?? new Error("HttpSink: request failed without a captured error");
  }

  private backoff(attempt: number): number {
    return computeBackoffDelayMs(attempt, {
      baseMs: this.initialBackoffMs,
      capMs: this.maxBackoffMs,
      jitterRatio: SINK_EVENT_BACKOFF.jitterRatio,
    });
  }

  private sleep(ms: number): Promise<void> {
    const signal = this.aborter.signal;
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason);
      const onAbort = (): void => {
        clearTimeout(timer);
        reject(signal.reason);
      };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }
}

/**
 * The run endpoint `endpoint` beside the run's event sink, authenticated by the
 * same run-secret signature: `…/api/runs/{id}/events` → `…/api/runs/{id}/{endpoint}`.
 */
export function sinkSiblingUrl(sinkUrl: string, endpoint: string): string {
  const url = new URL(sinkUrl);
  if (!url.pathname.endsWith("/events")) throw new Error("sink URL does not end in /events");
  url.pathname = url.pathname.slice(0, -"events".length) + endpoint;
  return url.href;
}

/** Append a single path segment while preserving the collection's query parameters. */
export function appendUrlPath(base: string, segment: string): string {
  const url = new URL(base);
  url.pathname = url.pathname.replace(/\/$/, "") + "/" + encodeURIComponent(segment);
  return url.href;
}

/** Older platforms send only the events URL; their images and independent CLI derive the service links. */
export function runServiceUrl(
  sink: string,
  endpoint: "mcp" | "heartbeat",
  explicit?: string,
): string {
  const link =
    explicit ??
    (endpoint === "heartbeat" ? appendUrlPath(sink, "heartbeat") : sinkSiblingUrl(sink, endpoint));
  return sameOriginRunUrl(sink, link, endpoint);
}

/** Signing requests with delegated run credentials requires an HTTP endpoint on the trusted origin. */
export function sameOriginRunUrl(origin: string, link: string, endpoint: string): string {
  const url = URL.parse(link);
  if (
    !url ||
    !["https:", "http:"].includes(url.protocol) ||
    url.origin !== URL.parse(origin)?.origin ||
    url.username ||
    url.password ||
    url.hash
  )
    throw new Error(`Invalid ${endpoint} service URL for this run origin`);
  return url.href;
}

class NonRetryableHttpError extends Error {
  constructor(
    readonly status: number,
    readonly statusText: string,
    readonly detail?: string,
  ) {
    const suffix = detail ? ` — ${detail}` : "";
    super(`HttpSink: non-retryable ${status} ${statusText}${suffix}`);
    this.name = "NonRetryableHttpError";
  }
}

/**
 * Best-effort body extraction from a non-OK response. Returns a short
 * `code: <code>, detail: <detail>` string for RFC 9457 problem+json
 * envelopes (the platform's standard error shape), a plain truncated
 * preview otherwise, or `undefined` if the body can't be read.
 *
 * Bounded to ~512 bytes to keep error messages scannable in CI logs and
 * to avoid copying multi-MB error pages from misconfigured proxies.
 */
async function peekErrorDetail(res: Response): Promise<string | undefined> {
  try {
    const text = await res.text();
    if (!text) return undefined;
    const trimmed = text.length > 512 ? text.slice(0, 512) + "…" : text;
    const ct = res.headers.get("content-type") ?? "";
    if (ct.includes("json")) {
      try {
        const parsed = JSON.parse(text) as Record<string, unknown>;
        const code = typeof parsed.code === "string" ? parsed.code : undefined;
        const detail = typeof parsed.detail === "string" ? parsed.detail : undefined;
        if (code && detail) return `code: ${code}, detail: ${detail}`;
        if (code) return `code: ${code}`;
        if (detail) return detail;
      } catch {
        /* fall through to raw preview */
      }
    }
    return trimmed;
  } catch {
    return undefined;
  }
}
