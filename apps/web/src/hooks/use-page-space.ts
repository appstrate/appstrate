// SPDX-License-Identifier: Apache-2.0

import { useCallback } from "react";
import { useLocation } from "react-router-dom";
import { useStore } from "zustand";
import { pageSpaceId, packageOfPage } from "../lib/page-space";
import { routeVerdict } from "../lib/route-access";
import { routeOf } from "../lib/route-match";
import { spacesWhere } from "../lib/space-lists";
import { pageSpaceStore } from "../stores/page-space-store";
import { useAppConfig } from "./use-app-config";
import { useOverviewMode } from "./use-overview-mode";
import { usePackageDetail } from "./use-packages";
import { useSpaces } from "./use-spaces";

/**
 * The space the current page acts in, in « Tous les espaces » (`on`): one for the whole page,
 * shared by its split buttons. `space` is the reader's pick, else the default (their personal space
 * on a list; a package's home on its page, else the personal one), `undefined` when neither is
 * among the `spaces` the page may be acted in: those admitting its route and, on a package's page,
 * holding the package. Not kept from one page to another.
 */
export function usePageSpace() {
  const { on } = useOverviewMode();
  const { data: listed } = useSpaces();
  const { features } = useAppConfig();
  const { pathname } = useLocation();
  const picked = useStore(pageSpaceStore, (s) => (s.pathname === pathname ? s.spaceId : null));
  const route = routeOf(pathname);
  const pkg = packageOfPage(pathname, route);
  // The page's own read: the same key the page holds, so no request of its own.
  const { data: detail } = usePackageDetail(pkg?.type ?? "agent", pkg?.id, { enabled: on });

  const among =
    pkg && detail ? new Set([...detail.space_ids, ...detail.read_space_ids]) : undefined;
  const spaces = on
    ? spacesWhere(
        listed,
        (can, space) =>
          (!among || among.has(space.id)) &&
          (!route ||
            routeVerdict(route, can, space.shows_studio, features, space.personal) === "granted"),
      )
    : [];
  const spaceId = pageSpaceId(spaces, picked, detail?.home_space_id);
  const pick = useCallback(
    (id: string) => pageSpaceStore.getState().pick(pathname, id),
    [pathname],
  );
  return { on, spaces, spaceId, space: spaces.find((space) => space.id === spaceId), pick };
}

export type PageSpace = ReturnType<typeof usePageSpace>;
