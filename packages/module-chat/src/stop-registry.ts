// SPDX-License-Identifier: Apache-2.0

/**
 * Explicit-stop registry: maps an in-flight turn id to the AbortController that
 * cancels its generation. Disconnect ≠ stop — a client disconnect must NOT abort
 * generation (that was the data-loss bug), so only an explicit stop request
 * (`POST /api/orgs/:orgId/chat/sessions/:id/stop`) reaches here.
 *
 * In-process only. Multi-instance stop (broadcasting an abort to whichever node
 * owns the producer) would ride the platform's existing cancel Pub/Sub — a
 * follow-up; today a stop is a best-effort, same-node operation.
 */

const controllers = new Map<string, AbortController>();

export function registerStopController(turnId: string, controller: AbortController): void {
  controllers.set(turnId, controller);
}

export function unregisterStopController(turnId: string): void {
  controllers.delete(turnId);
}

/** Abort the generation for a turn id. Returns false if no turn in flight matched. */
export function stopTurn(turnId: string): boolean {
  const controller = controllers.get(turnId);
  if (!controller) return false;
  controller.abort();
  controllers.delete(turnId);
  return true;
}
