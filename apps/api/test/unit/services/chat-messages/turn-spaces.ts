// SPDX-License-Identifier: Apache-2.0

import type { TurnSpaces } from "../../../../src/services/chat-messages/turn-spaces.ts";

/** A turn over `spaces` that records nothing, places no file in a space and has no run to continue, its message in flight. */
export function inertTurnSpaces(
  spaces: TurnSpaces["spaces"] = [{ id: "spc_1", name: "One", role: "admin", permissions: [] }],
): TurnSpaces {
  return {
    spaces,
    touch: async () => {},
    fileSpace: async () => undefined,
    lastRuns: async () => [],
    asked: async () => undefined,
    requireInFlight: async () => {},
  };
}
