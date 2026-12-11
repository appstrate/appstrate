// SPDX-License-Identifier: Apache-2.0

import { Navigate } from "react-router-dom";
import { useStore } from "zustand";
import { ChatPanelSkeleton, DashboardSkeleton } from "../components/loading-skeletons";
import { NoAccessState } from "../components/route-gate";
import { useHome, useStudioReach } from "../hooks/use-can-reach";
import { useAppConfig } from "../hooks/use-app-config";
import { useOrg } from "../hooks/use-org";
import { usePermissions } from "../hooks/use-permissions";
import { ALL_SPACES, isSpaceId, orgHomePath, readAddress, studioPath } from "../lib/addresses";
import { lastOpenedOrg } from "../lib/onboarding-entry";
import { isSpaceEnterable } from "../lib/space-lists";
import { useSpaces } from "../hooks/use-spaces";
import { scopeMemoryStore } from "../stores/scope-memory-store";
import { DashboardPage } from "./dashboard";

/**
 * `/`: the last organization the reader opened, else their first, opened at its home. `OrgGate`
 * renders this only once the list holds at least one organization.
 */
export function RootRedirect() {
  const { orgs } = useOrg();
  const lastOrgId = useStore(scopeMemoryStore, (s) => s.lastOrgId);
  const org = lastOpenedOrg(orgs, lastOrgId);
  return org ? <Navigate to={orgHomePath(org.slug)} replace /> : null;
}

/** `/o/:org`: sends the reader to the organization's home (`useHome`), or refuses a role with nowhere to go. */
export function OrgHomeRedirect() {
  const home = useHome();
  const { data: spaces, isError } = useSpaces();
  // The Studio's reach from here is judged across the spaces: wait for their listing.
  if (!spaces && !isError) return <HomeSkeleton />;
  if (home.to) {
    // A remembered space the reader can no longer enter opens « Tous les espaces » instead.
    const address = readAddress(home.to);
    const stale =
      address.frame === "studio" &&
      isSpaceId(address.space) &&
      !spaces?.some((space) => space.id === address.space && isSpaceEnterable(space));
    const to = stale ? studioPath({ org: address.org, space: ALL_SPACES }) : home.to;
    return <Navigate to={to} replace />;
  }
  return home.kind === "denied" ? <NoAccessState /> : <HomeSkeleton />;
}

/** What `/o/:org` draws while the reader's home is still undecided: the chat, wherever the instance loads it. */
export function HomeSkeleton() {
  return useAppConfig().features.chat ? <ChatPanelSkeleton /> : <DashboardSkeleton />;
}

/** The Studio's dashboard, refused to a role without the Studio. */
export function DashboardRoute() {
  const { ready } = usePermissions();
  if (useStudioReach()) return <DashboardPage />;
  return ready ? <NoAccessState /> : <DashboardSkeleton />;
}
