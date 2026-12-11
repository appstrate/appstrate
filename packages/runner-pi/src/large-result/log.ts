// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * The process logger the large-result module writes its spill decisions to.
 * Injected rather than imported: the sidecar compiles to a pino-free binary
 * with a logger of its own, the platform logs through pino.
 */

type LogFn = (msg: string, data?: Record<string, unknown>) => void;

export interface LargeResultLogger {
  debug: LogFn;
  info: LogFn;
  warn: LogFn;
}

const silent: LogFn = () => {};
let current: LargeResultLogger = { debug: silent, info: silent, warn: silent };

/** Route this process's spill logs to `target`; called once at boot. */
export function setLargeResultLogger(target: LargeResultLogger): void {
  current = target;
}

export const logger: LargeResultLogger = {
  debug: (msg, data) => current.debug(msg, data),
  info: (msg, data) => current.info(msg, data),
  warn: (msg, data) => current.warn(msg, data),
};
