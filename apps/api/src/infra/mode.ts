// SPDX-License-Identifier: Apache-2.0

import { getEnv } from "@appstrate/env";

/** Returns true when a Redis URL is configured. */
export function hasRedis(): boolean {
  return !!getEnv().REDIS_URL;
}
