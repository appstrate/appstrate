// SPDX-License-Identifier: Apache-2.0

/** The Account frame's route table: what concerns the person only. Access: `./access/account.ts`. */

import { Suspense, type ReactNode } from "react";
import { lazyPage } from "../lib/lazy-chunk";
import type { RoutePath } from "../lib/route-access";
import { ACCOUNT_ROUTES } from "./access/account";
import { layoutRoute, pageRoute } from "./page-route";
import {
  AccountFrameSkeleton,
  ConnectionsPageSkeleton,
  SettingsSkeleton,
  SettingsTableSkeleton,
} from "../components/loading-skeletons";

const AccountFrame = lazyPage(() => import("../frames/account-frame"), "AccountFrame");
const SettingsIndexRedirect = lazyPage(
  () => import("../pages/settings/layout"),
  "SettingsIndexRedirect",
);
const AccountGeneralPage = lazyPage(() => import("../pages/account/general"), "AccountGeneralPage");
const AccountAppearancePage = lazyPage(
  () => import("../pages/account/appearance"),
  "AccountAppearancePage",
);
const AccountSecurityPage = lazyPage(
  () => import("../pages/account/security"),
  "AccountSecurityPage",
);
const AccountConnectionsPage = lazyPage(
  () => import("../pages/account/connections"),
  "AccountConnectionsPage",
);
const AccountDevicesPage = lazyPage(() => import("../pages/account/devices"), "AccountDevicesPage");

type AccountPath = Exclude<keyof typeof ACCOUNT_ROUTES, "/account">;

const PAGES: Record<AccountPath, { page: ReactNode; skeleton: ReactNode }> = {
  "/account/general": { page: <AccountGeneralPage />, skeleton: <SettingsSkeleton /> },
  "/account/appearance": { page: <AccountAppearancePage />, skeleton: <SettingsSkeleton /> },
  "/account/security": { page: <AccountSecurityPage />, skeleton: <SettingsSkeleton /> },
  "/account/connections": {
    page: <AccountConnectionsPage />,
    skeleton: <ConnectionsPageSkeleton />,
  },
  "/account/devices": {
    page: <AccountDevicesPage />,
    skeleton: <SettingsTableSkeleton intro="hint" groups={2} />,
  },
};

export const accountRoutes = layoutRoute(
  "/account",
  <Suspense fallback={<AccountFrameSkeleton />}>
    <AccountFrame />
  </Suspense>,
  <AccountFrameSkeleton />,
  <Suspense fallback={<SettingsSkeleton />}>
    <SettingsIndexRedirect scope="account" />
  </Suspense>,
  (Object.keys(PAGES) as AccountPath[]).map((path: RoutePath & AccountPath) =>
    pageRoute(path, PAGES[path].page, PAGES[path].skeleton),
  ),
);
