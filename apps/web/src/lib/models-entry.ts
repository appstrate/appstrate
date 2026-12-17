// SPDX-License-Identifier: Apache-2.0

import type { OrgRest } from "./addresses";

/** The organization's settings, else the reader's own keys, else `null` (the page says it). */
export function modelsEntry(
  orgPath: (rest: OrgRest) => string,
  canReach: (target: string) => boolean,
): string | null {
  const settings = orgPath("settings/models");
  if (canReach(settings)) return settings;
  const mine = orgPath("me/models");
  return canReach(mine) ? mine : null;
}
