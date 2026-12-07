// SPDX-License-Identifier: Apache-2.0

import type { SpaceListed } from "../components/space-name";

/** A team space listed (drawn with its tile) or known by name alone. */
export type TeamSpace = SpaceListed | { id: string; name: string };

/** The space as the reader's listing draws it, rather than by name alone. */
export const isListedSpace = <S extends { name: string }>(
  space: S,
): space is Extract<S, SpaceListed> => "personal" in space;
