// SPDX-License-Identifier: Apache-2.0

/**
 * A detail page whose resource the space it reads in cannot read. In one space it says so
 * (`ResourceErrorState`). Spanning spaces nothing is said about « cet espace »: a run's, a
 * schedule's or a notification's page already reads in the space holding it (`ResourceReadSpace`),
 * so a refusal means no reached space reads it; a package's page looks the package up once across
 * the reader's spaces and rereads it in the next space holding it (`nextReadSpace`), the address
 * unchanged, saying it is unavailable only when none reads it.
 */

import { useEffect, type ReactNode } from "react";
import { useLocation } from "react-router-dom";
import { useStore } from "zustand";
import { useTranslation } from "react-i18next";
import { packagePermission } from "@appstrate/core/permissions";
import { $api, ApiError } from "../api/client";
import { splitPackageRef } from "../lib/package-paths";
import { useOrgScope } from "../hooks/use-org-scope";
import { useCurrentSpaceId } from "../hooks/use-scope";
import { useSpansSpaces } from "../hooks/use-spans-spaces";
import { useSpaces } from "../hooks/use-spaces";
import { useRowSpaceGrants } from "../hooks/use-permissions";
import { nextReadSpace } from "../lib/across-spaces";
import { isSpaceEnterable } from "../lib/space-lists";
import { readSpaceStore } from "../stores/read-space-store";
import { ResourceErrorState } from "./page-states";

/** Whether a detail read failed for want of the resource here (403, 404, or a 404 read as `null`). */
function isUnreadableHere(error: unknown): boolean {
  return !error || (error instanceof ApiError && (error.status === 403 || error.status === 404));
}

type PackageKind = "agent" | "skill" | "integration";

interface CommonProps {
  id: string;
  error: unknown;
  /** A version needs full content access; agents:run grants only the live summary. */
  version?: boolean;
  /** The hint in one space (the page's own wording); in it, the hint naming no space. */
  hint?: ReactNode;
  children?: ReactNode;
}

/** A package's page, which may look for another space reading it. */
interface PackageDetailProps extends CommonProps {
  kind: PackageKind;
  /** Drawn while the page looks for another space reading the package: its own skeleton. */
  pending: ReactNode;
}

/** A run's, a schedule's or a notification's page, read in the one space holding it. */
interface RowDetailProps extends CommonProps {
  kind: "schedule" | "run" | "notification";
}

type UnreadableDetailProps = PackageDetailProps | RowDetailProps;

const isPackageDetail = (props: UnreadableDetailProps): props is PackageDetailProps =>
  props.kind === "agent" || props.kind === "skill" || props.kind === "integration";

export function UnreadableDetail(props: UnreadableDetailProps) {
  const spanning = useSpansSpaces();
  if (!spanning || !isUnreadableHere(props.error)) {
    return (
      <ResourceErrorState error={props.error} hint={props.hint}>
        {props.children}
      </ResourceErrorState>
    );
  }
  if (isPackageDetail(props)) return <PackageElsewhere {...props} />;
  return <UnavailableAcross {...props} />;
}

/** Spanning spaces, unavailable in every space the reader reaches: no space is named. */
function UnavailableAcross({ error, children }: CommonProps) {
  const { t } = useTranslation();
  return (
    <ResourceErrorState error={error} hint={t("error.resourceUnavailableHintAcross")}>
      {children}
    </ResourceErrorState>
  );
}

/** The home lookup shares the detail's sight and placement rules, including inactive homes. */
function PackageElsewhere(props: PackageDetailProps) {
  const scope = useOrgScope();
  const grants = useRowSpaceGrants();
  const { pathname } = useLocation();
  const currentSpaceId = useCurrentSpaceId();
  const picked = useStore(readSpaceStore, (s) => (s.pathname === pathname ? s.spaceId : null));
  const { data: spaces, isLoading: spacesLoading } = useSpaces();
  const { data, isError, isLoading } = $api.useQuery(
    "get",
    "/api/packages/{scope}/{name}/home",
    {
      params: { path: splitPackageRef(props.id), header: scope.header },
    },
    { enabled: scope.enabled },
  );
  const spaceIds =
    !isError && data?.type === props.kind
      ? data.read_space_ids.filter(
          (id) => !props.version || grants(id, packagePermission(data.type, "read")),
        )
      : [];
  // `isLoading` throughout: a look-up that cannot run (its scope unresolved) is not waited for.
  const loading = isLoading || spacesLoading;
  const enterable = (spaceId: string) =>
    !!spaces?.some((space) => space.id === spaceId && isSpaceEnterable(space));
  const next = loading ? null : nextReadSpace(spaceIds, currentSpaceId, enterable, picked);
  useEffect(() => {
    if (next) readSpaceStore.getState().fallBackTo(pathname, next);
  }, [next, pathname]);
  if (loading || next) return <>{props.pending}</>;
  return <UnavailableAcross {...props} />;
}
