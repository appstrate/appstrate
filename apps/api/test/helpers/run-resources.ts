// SPDX-License-Identifier: Apache-2.0

import {
  DEFAULT_RUN_SIZE,
  resolveAgentResources,
  type ResolvedAgentResources,
} from "../../src/services/run-limits.ts";

export function defaultTestAgentResources(): ResolvedAgentResources {
  return resolveAgentResources(null, { max_run_size: DEFAULT_RUN_SIZE });
}
