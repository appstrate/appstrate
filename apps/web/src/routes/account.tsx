// SPDX-License-Identifier: Apache-2.0

/**
 * The Account table, `/account/…`: what concerns the person only. It mounts the Account shell once,
 * as its layout. Access: `./access/account.ts`.
 */

import { Suspense, type ReactNode } from "react";
import { lazyPage } from "../lib/lazy-chunk";
import type { RoutePath } from "../lib/route-access";
import { ACCOUNT_ROUTES } from "./access/account";
import { layoutRoute, pageRoute, SHELL_ROUTE_ID } from "./page-route";
import { Route } from "react-router-dom";
import { NotFoundPage } from "../components/route-gate";
import {
  AccountShellSkeleton,
  ConnectionsPageSkeleton,
  SettingsSkeleton,
  SettingsTableSkeleton,
} from "../components/loading-skeletons";

const AccountShell = lazyPage(() => import("../shells/account-shell"), "AccountShell");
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
  <Suspense fallback={<AccountShellSkeleton />}>
    <AccountShell />
  </Suspense>,
  <AccountShellSkeleton />,
  <Suspense fallback={<SettingsSkeleton />}>
    <SettingsIndexRedirect scope="account" />
  </Suspense>,
  <>
    {(Object.keys(PAGES) as AccountPath[]).map((path: RoutePath & AccountPath) =>
      pageRoute(path, PAGES[path].page, PAGES[path].skeleton),
    )}
    {/* An address of the account that does not exist: said inside the shell. */}
    <Route path="/account/*" element={<NotFoundPage />} />
  </>,
  SHELL_ROUTE_ID.account,
);
