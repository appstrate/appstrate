// SPDX-License-Identifier: Apache-2.0

import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { useLocation } from "react-router-dom";
import { useStore } from "zustand";
import { pageSpaceId, packageOfPage } from "../lib/page-space";
import { spaceLabel } from "../lib/space-label";
import { routeVerdict } from "../lib/route-access";
import { routeOf } from "../lib/route-match";
import { spacesWhere } from "../lib/space-lists";
import { pageSpaceStore } from "../stores/page-space-store";
import { useAppConfig } from "./use-app-config";
import { useSpansSpaces } from "./use-spans-spaces";
import { usePackageDetail } from "./use-packages";
import { useSheetPackage } from "./sheet-package-context";
import { useReadSpace } from "./read-space-context";
import { useSpaces } from "./use-spaces";

/**
 * The space the page's split buttons act in, among `spaces`: those admitting the route and, on a
 * package's page or sheet, holding the package. The page's pick (`pageSpaceStore`), else on a
 * package's page the space it reads in (`useReadSpace`: `usePackageReadSpace`, which takes the
 * same pick first), else the reader's personal space. So a page acts where it reads whenever the
 * reader may act there: every space eligible here holds the package (`space_ids`,
 * `read_space_ids`: placed, or a system package's reachable spaces), hence is one the read can
 * pick.
 */
export function usePageSpace() {
  const { t } = useTranslation("common");
  const spanning = useSpansSpaces();
  const readSpace = useReadSpace();
  const { data: listed } = useSpaces();
  const { features } = useAppConfig();
  const { pathname } = useLocation();
  const picked = useStore(pageSpaceStore, (s) => (s.pathname === pathname ? s.spaceId : null));
  const route = routeOf(pathname);
  const sheet = useSheetPackage();
  const pkg = sheet ?? packageOfPage(pathname, route);
  // The page's own read: the same key the page holds, so no request of its own.
  const { data: detail } = usePackageDetail(pkg?.type ?? "agent", pkg?.id, { enabled: spanning });

  const among =
    pkg && detail ? new Set([...detail.space_ids, ...detail.read_space_ids]) : undefined;
  // On a package's page the spaces wait for its detail, so the default does not flip on arrival.
  const spaces =
    spanning && !(pkg && !detail)
      ? spacesWhere(
          listed,
          (can, space) =>
            (!among || among.has(space.id)) &&
            (!route ||
              routeVerdict(route, can, space.shows_studio, features, space.personal) === "granted"),
        )
      : [];
  const spaceId = pageSpaceId(spaces, picked, pkg ? readSpace : null);
  const pick = useCallback(
    (id: string) => pageSpaceStore.getState().pick(pathname, id),
    [pathname],
  );
  const space = spaces.find((entry) => entry.id === spaceId);
  const unavailable = space
    ? t("pageSpace.unavailable", { space: spaceLabel(space, t) })
    : t("pageSpace.choose");
  return { spanning, spaces, spaceId, space, unavailable, pick };
}
