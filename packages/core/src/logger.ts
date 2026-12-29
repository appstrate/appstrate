// Copyright 2025-2026 Appstrate
// SPDX-License-Identifier: Apache-2.0

import pino, { type LoggerOptions } from "pino";
import { AsyncLocalStorage } from "node:async_hooks";
import { FAILED_QUERY, formatErrorChain, formatErrorStack } from "./errors.ts";

/** A log function that accepts a message and optional structured data. */
export type LogFn = (msg: string, data?: Record<string, unknown>) => void;

/** Structured logger with four standard severity levels. */
export interface Logger {
  debug: LogFn;
  info: LogFn;
  warn: LogFn;
  error: LogFn;
}

/**
 * Per-request trace context — when set via {@link runWithTraceContext},
 * `createLogger` mixes `trace_id` / `span_id` / `trace_flags` into every
 * subsequent log line on this async chain. Matches the OpenTelemetry
 * semantic conventions for log correlation, so a downstream collector
 * can join logs ↔ traces without reading the body shape.
 */
export interface TraceContext {
  /** Hex-encoded 32-char W3C trace-id. */
  traceId: string;
  /** Hex-encoded 16-char W3C span-id. */
  spanId?: string;
  /** Hex-encoded 2-char W3C trace-flags. */
  traceFlags?: string;
}

const traceStorage = new AsyncLocalStorage<TraceContext>();

/**
 * Run `fn` with the supplied trace context bound on the current async
 * chain. Logger calls inside `fn` (synchronous or awaited) will pick up
 * the context via the pino mixin.
 */
export function runWithTraceContext<T>(ctx: TraceContext, fn: () => T): T {
  return traceStorage.run(ctx, fn);
}

/** `\nparams: ` as a JSON string holds it. */
const QUERY_PARAMETERS = "\\nparams: ";

/**
 * A JSON log line without the parameters of the failed queries it quotes: they are the values a
 * write carried, a person's text among them. Whatever the field, and however its caller rendered
 * the error, the string is cut where Drizzle's message lists them. What follows goes too, since
 * nothing marks where a value ends: a caller that wants the cause and the frames of a failed query
 * logs `formatErrorChain` and `formatErrorStack` (`./errors.ts`).
 */
function withoutQueryParameters(line: string): string {
  let kept = "";
  let from = 0;
  for (;;) {
    const query = line.indexOf(FAILED_QUERY, from);
    if (query === -1) return kept + line.slice(from);
    const end = closingQuote(line, query);
    const parameters = line.indexOf(QUERY_PARAMETERS, query);
    kept +=
      parameters === -1 || parameters > end
        ? line.slice(from, end)
        : // JSON quoted in a string escapes its own backslashes: half of one must not stay.
          line.slice(from, parameters).replace(/\\+$/, "");
    from = end;
  }
}

/** The index of the quote that closes the JSON string `at` is in. */
function closingQuote(line: string, at: number): number {
  for (let i = at; i < line.length; i++) {
    if (line[i] === "\\") i++;
    else if (line[i] === '"') return i;
  }
  return line.length;
}

/**
 * An error a failed query caused, as its message and stack: logged as an object, its properties and
 * those of the driver's error under it list the parameters again. Any other value as it is.
 */
function loggedValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(loggedValue);
  if (!(value instanceof Error)) return value;
  const message = formatErrorChain(value);
  return message.includes(FAILED_QUERY)
    ? { type: value.constructor.name, message, stack: formatErrorStack(value) }
    : value;
}

/**
 * Create a Pino-based structured JSON logger. No line holds the parameters of a failed query.
 * @param level - Pino log level (e.g. "debug", "info", "warn", "error")
 * @param destination - Where the lines go. Default: stdout.
 * @returns A Logger instance with debug/info/warn/error methods
 */
export function createLogger(level: string, destination?: { write(line: string): void }): Logger {
  const options: LoggerOptions = {
    level,
    hooks: { streamWrite: withoutQueryParameters },
    formatters: {
      log: (data) =>
        Object.fromEntries(Object.entries(data).map(([key, value]) => [key, loggedValue(value)])),
    },
    // pino's own would take what `loggedValue` made for an error, and relabel it.
    serializers: { err: (err) => (err instanceof Error ? pino.stdSerializers.err(err) : err) },
    // OpenTelemetry log correlation: emit `trace_id`, `span_id`,
    // `trace_flags` on every line that's emitted inside a
    // `runWithTraceContext` scope. The mixin runs once per log call;
    // outside any trace scope the store is undefined and we emit
    // nothing, so structured-only consumers see no extra fields.
    mixin() {
      const ctx = traceStorage.getStore();
      if (!ctx) return {};
      const out: Record<string, string> = { trace_id: ctx.traceId };
      if (ctx.spanId) out.span_id = ctx.spanId;
      if (ctx.traceFlags) out.trace_flags = ctx.traceFlags;
      return out;
    },
  };
  const pinoLogger = pino(options, destination);

  function wrap(lvl: "debug" | "info" | "warn" | "error"): LogFn {
    return (msg, data) => {
      if (data) pinoLogger[lvl](data, msg);
      else pinoLogger[lvl](msg);
    };
  }

  return {
    debug: wrap("debug"),
    info: wrap("info"),
    warn: wrap("warn"),
    error: wrap("error"),
  };
}
