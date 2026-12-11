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
import { useOverviewMode } from "./use-overview-mode";
import { usePackageDetail } from "./use-packages";
import { useSheetPackage } from "./sheet-package-context";
import { useSpaces } from "./use-spaces";

// The page's space (shared by its split buttons) among `spaces`: those admitting the route and,
// on a package's page or sheet, holding the package. The pick is per page, the default `pageSpaceId`'s.
export function usePageSpace() {
  const { t } = useTranslation("common");
  const { on } = useOverviewMode();
  const { data: listed } = useSpaces();
  const { features } = useAppConfig();
  const { pathname } = useLocation();
  const picked = useStore(pageSpaceStore, (s) => (s.pathname === pathname ? s.spaceId : null));
  const route = routeOf(pathname);
  const sheet = useSheetPackage();
  const pkg = sheet ?? packageOfPage(pathname, route);
  // The page's own read: the same key the page holds, so no request of its own.
  const { data: detail } = usePackageDetail(pkg?.type ?? "agent", pkg?.id, { enabled: on });

  const among =
    pkg && detail ? new Set([...detail.space_ids, ...detail.read_space_ids]) : undefined;
  // On a package's page the spaces wait for its detail, so the default does not flip on arrival.
  const spaces =
    on && !(pkg && !detail)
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
  const space = spaces.find((entry) => entry.id === spaceId);
  const unavailable = space
    ? t("pageSpace.unavailable", { space: spaceLabel(space, t) })
    : t("pageSpace.choose");
  return { on, spaces, spaceId, space, unavailable, pick };
}
