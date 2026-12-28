// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { EnrichedRun } from "@appstrate/shared-types";
import { $api } from "../api/client";
import { ReadSpaceProvider } from "../hooks/read-space";
import type { MessageRun } from "../hooks/use-run-conversation";
import { useAllSpaces, useCurrentOrgId } from "../hooks/use-scope";
import { runConversationKeys, runKeys } from "../lib/query-keys";
import { isQueryInFlight } from "../lib/query-state";
import { ResourceErrorState } from "./page-states";

/** A single-space resource a page of « Tous les espaces » opens, and the org route finding it. */
type SpacedResource = "run" | "schedule" | "notification";

const ORG_PATH = {
  run: "/api/orgs/{orgId}/runs/{id}",
  schedule: "/api/orgs/{orgId}/schedules/{id}",
  notification: "/api/orgs/{orgId}/notifications/{id}",
} as const;

/**
 * A run's, a schedule's or a notification's page reads in the resource's OWN space (spec §5.1):
 * in a space, the address's; under « Tous les espaces », the one the organization's route finds
 * holding it, named to everything below (`ReadSpaceProvider`) once it has answered. A resource no
 * reached space holds is said unavailable, naming no space.
 */
export function ResourceReadSpace({
  kind,
  id,
  pending,
  children,
}: {
  kind: SpacedResource;
  id: string;
  /** The page's own skeleton, while the organization finds the resource. */
  pending: ReactNode;
  children: ReactNode;
}) {
  if (!useAllSpaces()) return <>{children}</>;
  return (
    <AcrossSpaces kind={kind} id={id} pending={pending}>
      {children}
    </AcrossSpaces>
  );
}

function knownRuns(qc: QueryClient, orgId: string | null): Pick<EnrichedRun, "id" | "spaceId">[] {
  const read = qc.getQueriesData<EnrichedRun>({ queryKey: runKeys.inOrg(orgId) });
  const listed = qc.getQueriesData<MessageRun[]>({ queryKey: runConversationKeys.inOrg(orgId) });
  return [...read, ...listed].flatMap(([, runs]) => runs ?? []);
}

function AcrossSpaces({
  kind,
  id,
  pending,
  children,
}: {
  kind: SpacedResource;
  id: string;
  pending: ReactNode;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const orgId = useCurrentOrgId();
  const qc = useQueryClient();
  // A run read already, just launched, or listed in an exchange tells its space: nothing to look for.
  const known = kind === "run" ? knownRuns(qc, orgId).find((run) => run.id === id)?.spaceId : null;
  const query = $api.useQuery(
    "get",
    ORG_PATH[kind],
    { params: { path: { orgId: orgId ?? "", id } } },
    { enabled: !!orgId && !!id && !known },
  );
  const spaceId = known ?? query.data?.spaceId;
  if (spaceId) return <ReadSpaceProvider spaceId={spaceId}>{children}</ReadSpaceProvider>;
  if (isQueryInFlight(query)) return <>{pending}</>;
  // Not found, refused, or not askable (no organization): said, never waited for.
  return <ResourceErrorState error={query.error} hint={t("error.resourceUnavailableHintAcross")} />;
}
