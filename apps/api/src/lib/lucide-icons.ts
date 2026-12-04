// SPDX-License-Identifier: Apache-2.0

/**
 * Lucide icon shapes from the embedded Iconify JSON of the set (`@iconify-json/lucide`, ISC), so
 * no client has to ask a third-party host for one.
 */

import lucide from "@iconify-json/lucide/icons.json";

interface IconData {
  body: string;
}

const ICONS: Readonly<Record<string, IconData>> = lucide.icons;
const ALIASES: Readonly<Record<string, { parent: string }>> = lucide.aliases;

/**
 * The SVG body (the shapes inside a 24x24 `<svg>`) of a Lucide icon or alias; `undefined` for a
 * name the set lacks.
 */
export function lucideIconBody(name: string): string | undefined {
  if (Object.hasOwn(ICONS, name)) return ICONS[name]!.body;
  return Object.hasOwn(ALIASES, name) ? ICONS[ALIASES[name]!.parent]?.body : undefined;
}
