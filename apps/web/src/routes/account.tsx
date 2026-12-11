// SPDX-License-Identifier: Apache-2.0

/** The Account frame's route table: what concerns the person only. Access: `./access/account.ts`. */

import { Suspense, type ReactNode } from "react";
import { lazyPage } from "../lib/lazy-chunk";
import type { RoutePath } from "../lib/route-access";
import { ACCOUNT_ROUTES } from "./access/account";
import { layoutRoute, pageRoute } from "./page-route";
import {
  AccountFrameSkeleton,
  SettingsSkeleton,
  SettingsTableSkeleton,
} from "../components/loading-skeletons";

const AccountFrame = lazyPage(() => import("../frames/account-frame"), "AccountFrame");
const SettingsIndexRedirect = lazyPage(
  () => import("../pages/settings/layout"),
  "SettingsIndexRedirect",
);
const PreferencesGeneralPage = lazyPage(
  () => import("../pages/preferences/general"),
  "PreferencesGeneralPage",
);
const PreferencesAppearancePage = lazyPage(
  () => import("../pages/preferences/appearance"),
  "PreferencesAppearancePage",
);
const PreferencesSecurityPage = lazyPage(
  () => import("../pages/preferences/security"),
  "PreferencesSecurityPage",
);
const PreferencesConnectionsPage = lazyPage(
  () => import("../pages/preferences/connections"),
  "PreferencesConnectionsPage",
);
const PreferencesDevicesPage = lazyPage(
  () => import("../pages/preferences/devices"),
  "PreferencesDevicesPage",
);

type AccountPath = Exclude<keyof typeof ACCOUNT_ROUTES, "/account">;

const PAGES: Record<AccountPath, { page: ReactNode; skeleton: ReactNode }> = {
  "/account/general": { page: <PreferencesGeneralPage />, skeleton: <SettingsSkeleton /> },
  "/account/appearance": { page: <PreferencesAppearancePage />, skeleton: <SettingsSkeleton /> },
  "/account/security": { page: <PreferencesSecurityPage />, skeleton: <SettingsSkeleton /> },
  "/account/connections": {
    page: <PreferencesConnectionsPage />,
    skeleton: <SettingsSkeleton />,
  },
  "/account/devices": {
    page: <PreferencesDevicesPage />,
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
