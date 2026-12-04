// SPDX-License-Identifier: Apache-2.0

/**
 * Lucide icons as standalone SVG files, from the embedded Iconify JSON of the set
 * (`@iconify-json/lucide`, ISC): what the platform serves at `/icons/lucide/<name>.svg`, so no
 * client has to ask a third-party host for one.
 */

import lucide from "@iconify-json/lucide/icons.json";

interface IconData {
  body: string;
  width?: number;
  height?: number;
}

const ICONS: Readonly<Record<string, IconData>> = lucide.icons;
const ALIASES: Readonly<Record<string, { parent: string }>> = lucide.aliases;

const svgs = new Map<string, string>();

/** The SVG file of a Lucide icon (or alias) by name; `undefined` for a name the set lacks. */
export function lucideIconSvg(name: string): string | undefined {
  const cached = svgs.get(name);
  if (cached !== undefined) return cached;
  const icon = Object.hasOwn(ICONS, name)
    ? ICONS[name]
    : Object.hasOwn(ALIASES, name)
      ? ICONS[ALIASES[name]!.parent]
      : undefined;
  if (!icon) return undefined;
  const width = icon.width ?? lucide.width;
  const height = icon.height ?? lucide.height;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${icon.body}</svg>`;
  svgs.set(name, svg);
  return svg;
}
