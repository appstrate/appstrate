// SPDX-License-Identifier: Apache-2.0

import type { MouseEvent } from "react";
import { useNavigate } from "react-router";
import { isModifiedPress } from "@appstrate/ui/row-click";

/**
 * The `onClick` of a page's root: a plain press on one of the application's own addresses follows
 * it without a reload. For the links of the packages that know no router, wherever a portal puts them.
 */
export function useInAppLinks() {
  const navigate = useNavigate();
  return (event: MouseEvent) => {
    const link = (event.target as Element).closest("a");
    const href = link?.getAttribute("href");
    if (!link || !href?.startsWith("/o/")) return;
    if (event.defaultPrevented || isModifiedPress(event)) return;
    if (link.hasAttribute("target") || link.hasAttribute("download")) return;
    event.preventDefault();
    void navigate(href);
  };
}
