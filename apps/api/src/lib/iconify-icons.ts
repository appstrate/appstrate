// SPDX-License-Identifier: Apache-2.0

/**
 * The Iconify icon sets the platform holds (`@iconify-json/*`, all CC0, ISC or Apache-2.0), so
 * neither a browser of the platform nor an MCP client asks a third-party host for an icon. Each set
 * is loaded on first use: together they weigh about 18 MB of JSON, and an instance whose
 * manifests name one set never parses the others.
 */

type IconSet = (typeof import("@iconify-json/lucide"))["icons"];

const ICON_SETS: Readonly<Record<string, () => Promise<{ icons: IconSet }>>> = {
  lucide: () => import("@iconify-json/lucide"),
  logos: () => import("@iconify-json/logos"),
  "simple-icons": () => import("@iconify-json/simple-icons"),
  mdi: () => import("@iconify-json/mdi"),
  cib: () => import("@iconify-json/cib"),
};

/** One icon, ready to draw: its SVG body and the box of its `viewBox`. */
export interface IconShape {
  body: string;
  left: number;
  top: number;
  width: number;
  height: number;
}

/** Deepest alias chain followed; the sets nest none past one level. */
const MAX_ALIAS_DEPTH = 4;

/** The set of `prefix`, `undefined` when the platform holds none under it. */
export async function iconSet(prefix: string): Promise<IconSet | undefined> {
  const load = Object.hasOwn(ICON_SETS, prefix) ? ICON_SETS[prefix] : undefined;
  return load ? (await load()).icons : undefined;
}

/**
 * Icon `name` of `set`, an alias read as the icon it names. `undefined` for a name the set lacks,
 * and for an alias that transforms its parent (flip, rotation, other box): drawn untransformed it
 * would be wrong, and none of the sets holds one.
 */
export function iconShape(set: IconSet, name: string): IconShape | undefined {
  let current = name;
  for (let depth = 0; depth <= MAX_ALIAS_DEPTH; depth++) {
    if (Object.hasOwn(set.icons, current)) {
      const icon = set.icons[current]!;
      if (icon.rotate || icon.hFlip || icon.vFlip) return undefined;
      return {
        body: icon.body,
        left: icon.left ?? set.left ?? 0,
        top: icon.top ?? set.top ?? 0,
        width: icon.width ?? set.width ?? 16,
        height: icon.height ?? set.height ?? 16,
      };
    }
    const alias =
      set.aliases && Object.hasOwn(set.aliases, current) ? set.aliases[current] : undefined;
    if (!alias || Object.keys(alias).length !== 1) return undefined;
    current = alias.parent;
  }
  return undefined;
}

/** The icon an Iconify id (`<prefix>:<name>`) names, `undefined` when no held set has it. */
export async function iconifyIcon(id: string): Promise<IconShape | undefined> {
  const separator = id.indexOf(":");
  if (separator < 0) return undefined;
  const set = await iconSet(id.slice(0, separator));
  return set && iconShape(set, id.slice(separator + 1));
}
