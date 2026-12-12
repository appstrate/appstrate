// SPDX-License-Identifier: Apache-2.0

import type { OrgRest } from "./addresses";

/**
 * Where a reader configures the organization's models: the organization's settings when they
 * reach them, else their own keys (Moi ici), else nowhere (`null`: the page says it in a sentence).
 */
export function modelsEntry(
  orgPath: (rest: OrgRest) => string,
  canReach: (target: string) => boolean,
): string | null {
  const settings = orgPath("settings/models");
  if (canReach(settings)) return settings;
  const mine = orgPath("me/models");
  return canReach(mine) ? mine : null;
}
