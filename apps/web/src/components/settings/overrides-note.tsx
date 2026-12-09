// SPDX-License-Identifier: Apache-2.0

import type { ComponentProps } from "react";
import { OverridesPill } from "./overrides-pill";

/**
 * A setting's note at the organization's level: the overrides pill, null when no space overrides,
 * so the slot draws no empty line and no separator.
 */
export function overridesNote(props: ComponentProps<typeof OverridesPill>) {
  return props.overrides.length > 0 ? <OverridesPill {...props} /> : null;
}
