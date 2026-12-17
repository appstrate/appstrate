// SPDX-License-Identifier: Apache-2.0

import { RUNNER_PROTOCOL_HEADER, RUNNER_PROTOCOL_VERSION } from "@appstrate/afps-runtime/events";

/**
 * The header a runner sends on `POST /api/runs/remote` and on every sink call of
 * a remote run, as the CLI does (`lib/runner-protocol.ts`).
 */
export const RUNNER_PROTOCOL_HEADERS: Readonly<Record<string, string>> = {
  [RUNNER_PROTOCOL_HEADER]: RUNNER_PROTOCOL_VERSION,
};
