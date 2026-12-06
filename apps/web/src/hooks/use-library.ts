// SPDX-License-Identifier: Apache-2.0

import { toast } from "sonner";
import { useTranslation } from "react-i18next";
import { integrationIdOfField } from "../lib/connection-choice";
import { useSpaces } from "./use-spaces";
import { useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { parseScopedName } from "@appstrate/core/naming";
import { $api, client, type paths } from "../api/client";
import { useCurrentSpaceId } from "./use-current-space";
import { agentsKeys, invalidatePaths, packageKeys } from "../lib/query-keys";
import { invalidateIntegrationQueries } from "./use-integrations";
import { useOrgOnlyScope } from "./use-org-scope";
import { splitPackageRef } from "../lib/package-paths";
import {
  activationGate,
  mayOpenAudience,
  mayRemoveFromSpace,
  type ActivationGate,
} from "../lib/catalogue-gates";

/**
 * `GET /api/library`: every package and where it is PLACED. The space form
 * (`/api/spaces/{id}/library`) is the same shape narrowed to one space.
 */
export type LibraryResponse =
  paths["/api/library"]["get"]["responses"][200]["content"]["application/json"];

export type LibraryPackageItem = LibraryResponse["packages"]["agent"][number];

export type LibrarySpace = LibraryResponse["spaces"][number];

/**
 * Where one package sits in one space: how it got there (`via`) and whether it runs (`state`);
 * `"none"` is no row here (the deployment default is off).
 */
export type LibraryPlacement = LibraryPackageItem["placements"][number];

/**
 * `GET /api/library`, graded by the server (an admin's whole map, else the union of the caller's
 * spaces); `enabled: false` reads nothing.
 */
export function useCatalogueLibrary({ enabled = true }: { enabled?: boolean } = {}) {
  const scope = useOrgOnlyScope();
  return $api.useQuery(
    "get",
    "/api/library",
    { params: { header: scope.header } },
    { enabled: scope.enabled && enabled },
  );
}

/** The working space's library; `enabled: false` reads only the cache. */
function useSpaceLibrary(options: { enabled?: boolean } = {}) {
  const scope = useOrgOnlyScope();
  const spaceId = useCurrentSpaceId();
  return $api.useQuery(
    "get",
    "/api/spaces/{id}/library",
    { params: { path: { id: spaceId ?? "" }, header: scope.header } },
    {
      enabled: scope.enabled && !!spaceId && (options.enabled ?? true),
      staleTime: 0,
      refetchOnWindowFocus: true,
    },
  );
}

/** The placement of `pkg` in `spaceId`, or `undefined` when it sits elsewhere. */
function placementIn(
  pkg: Pick<LibraryPackageItem, "placements">,
  spaceId: string | null | undefined,
): LibraryPlacement | undefined {
  if (!spaceId) return undefined;
  return pkg.placements.find((placement) => placement.space_id === spaceId);
}

/**
 * Folds one activation into a cached snapshot. Deactivating keeps the placement (`DELETE` flips
 * `enabled`), so state walks `active ⇄ inactive`, never back to `none`. Activating where the
 * package is not placed shares and activates in one transaction, hence `via: "shared"`.
 */
function applyActivation(
  prev: LibraryResponse | undefined,
  packageId: string,
  spaceId: string,
  active: boolean,
): LibraryResponse | undefined {
  if (!prev) return prev;
  const mapGroup = (pkgs: LibraryPackageItem[]) =>
    pkgs.map((pkg) => {
      if (pkg.id !== packageId) return pkg;
      const known = pkg.placements.some((placement) => placement.space_id === spaceId);
      return {
        ...pkg,
        placements: known
          ? pkg.placements.map((placement) =>
              placement.space_id === spaceId
                ? { ...placement, state: active ? ("active" as const) : ("inactive" as const) }
                : placement,
            )
          : [
              ...pkg.placements,
              {
                space_id: spaceId,
                via: "shared" as const,
                state: active ? ("active" as const) : ("inactive" as const),
                shared_by: null,
              },
            ],
      };
    });
  return {
    ...prev,
    packages: {
      agent: mapGroup(prev.packages.agent),
      skill: mapGroup(prev.packages.skill),
      integration: mapGroup(prev.packages.integration),
    },
  };
}

/** A placement change affects both libraries and the readable spaces used by direct links. */
export function invalidateLibraries(qc: QueryClient) {
  return invalidatePaths(qc, [
    "/api/library",
    "/api/spaces/{id}/library",
    "/api/packages/{scope}/{name}/home",
  ]);
}

/** Activation changes affect the library and every space's package/agent cache. */
export function invalidatePackageActivation(qc: QueryClient): Promise<unknown> {
  return Promise.all([
    invalidateLibraries(qc),
    qc.invalidateQueries({ queryKey: packageKeys.all }),
    qc.invalidateQueries({ queryKey: agentsKeys.all }),
    invalidateIntegrationQueries(qc),
  ]);
}

export function useInvalidatePackageActivation() {
  const qc = useQueryClient();
  return () => void invalidatePackageActivation(qc);
}

/**
 * Activate / deactivate a package in one space, for every package family (`POST
 * /api/spaces/{id}/packages`,
 * `DELETE .../{scope}/{name}`). `active: true` upserts (places, sharing from home when allowed) and
 * switches on; `false` switches off and keeps the row and its settings. `chained` leaves the
 * refresh
 * and the failure to a caller chaining several writes.
 */
export function useSetPackageActive({ chained }: { chained?: true } = {}) {
  const { t } = useTranslation("settings");
  const qc = useQueryClient();
  const invalidate = useInvalidatePackageActivation();
  const scope = useOrgOnlyScope();
  const currentSpaceId = useCurrentSpaceId();
  // Both libraries render the row: both are patched.
  const libraryKey = $api.queryOptions("get", "/api/library", {
    params: { header: scope.header },
  }).queryKey;
  const spaceLibraryKey = $api.queryOptions("get", "/api/spaces/{id}/library", {
    params: { path: { id: currentSpaceId ?? "" }, header: scope.header },
  }).queryKey;

  return useMutation({
    mutationFn: async ({
      spaceId,
      packageId,
      active,
    }: {
      spaceId: string;
      packageId: string;
      active: boolean;
    }) => {
      if (!active) {
        // Two path params, so the typed client never percent-encodes the scope/name `/`.
        const parsed = parseScopedName(packageId);
        if (!parsed) throw new Error(`Invalid packageId: ${packageId}`);
        await client.DELETE("/api/spaces/{id}/packages/{scope}/{name}", {
          params: {
            path: { id: spaceId, scope: `@${parsed.scope}`, name: parsed.name },
          },
        });
        return;
      }
      const { data } = await client.POST("/api/spaces/{id}/packages", {
        params: { path: { id: spaceId } },
        body: { packageId },
      });
      return data?.warnings;
    },
    onSuccess: (warnings, { packageId }) => {
      for (const warning of warnings ?? []) {
        toast.warning(
          t(warning.required ? "catalogue.inactiveRequired" : "catalogue.inactiveOptional", {
            agent: packageId,
            integration: integrationIdOfField(warning.field),
          }),
        );
      }
    },
    onMutate: async ({ spaceId, packageId, active }) => {
      // The space library holds the working space only.
      const keys: ReadonlyArray<readonly unknown[]> = [
        libraryKey,
        ...(spaceId === currentSpaceId ? [spaceLibraryKey] : []),
      ];
      const prev: Array<[readonly unknown[], LibraryResponse | undefined]> = [];
      for (const key of keys) {
        await qc.cancelQueries({ queryKey: key });
        prev.push([key, qc.getQueryData<LibraryResponse>(key)]);
        qc.setQueryData<LibraryResponse>(key, (old) =>
          applyActivation(old, packageId, spaceId, active),
        );
      }
      return { prev };
    },
    onError: (_err, _vars, ctx) => {
      for (const [key, snapshot] of ctx?.prev ?? []) {
        if (snapshot) qc.setQueryData(key, snapshot);
      }
    },
    onSettled: chained ? undefined : invalidate,
    meta: chained ? { errorHandledByCaller: true } : undefined,
  });
}

/** `packageId`'s row in a library snapshot, of any type. */
export function libraryRow(
  library: Pick<LibraryResponse, "packages"> | undefined,
  packageId: string,
): LibraryPackageItem | undefined {
  return library
    ? Object.values(library.packages)
        .flat()
        .find((pkg) => pkg.id === packageId)
    : undefined;
}

/**
 * What `/api/library` says to the reader across spaces: `audience`, « Gérer l'accès… » is theirs
 * (`mayOpenAudience`); `activatable`, somewhere it does not run they may switch it on.
 */
export function usePackageAcrossSpaces(packageId: string, { enabled = true } = {}) {
  const { data } = useCatalogueLibrary({ enabled });
  const row = enabled ? libraryRow(data, packageId) : undefined;
  return {
    audience: !!row && mayOpenAudience(row),
    activatable:
      !!row &&
      row.activation.some(
        ({ spaceId }) =>
          placementIn(row, spaceId)?.state !== "active" &&
          activationGate(row, spaceId, true).allowed,
      ),
  };
}

/**
 * The working space's deeds on one package, from its library: `audience`, `deactivatable` (runs
 * here and may be switched off) and `removable` (a share the reader may take out). `setActive`
 * performs a switch.
 */
export function usePackagePlacement(packageId: string, { enabled = true } = {}) {
  const setActive = useSetPackageActive();
  const here = useCurrentSpaceId();
  const { data } = useSpaceLibrary({ enabled });
  const row = enabled ? libraryRow(data, packageId) : undefined;
  return {
    audience: !!row && mayOpenAudience(row),
    deactivatable:
      !!row &&
      !!here &&
      placementIn(row, here)?.state === "active" &&
      activationGate(row, here, false).allowed,
    removable: !!row && mayRemoveFromSpace(row, here),
    setActive: (spaceId: string, active: boolean, options?: { onSuccess?: () => void }) =>
      setActive.mutate({ spaceId, packageId, active }, options),
    pending: setActive.isPending,
  };
}

/**
 * The working space's « Activer »: whether its library row lets the reader switch it on, and the
 * act.
 */
export function usePackageActivation(
  packageId: string,
  { enabled = true }: { enabled?: boolean } = {},
) {
  const setActive = useSetPackageActive();
  const spaceId = useCurrentSpaceId();
  const { data: library, isLoading: libraryLoading } = useSpaceLibrary({ enabled });
  const spaceRow = libraryRow(library, packageId);
  const { data: spaces } = useSpaces();
  const personal = !!spaces?.find((space) => space.id === spaceId)?.personal;
  // A team space lacking the package answers from the org-wide verdicts; a personal space's
  // absence is the refusal. The org-wide row is read only while the audience may be asked.
  const activeHere = (spaceRow && placementIn(spaceRow, spaceId))?.state === "active";
  const audienceOpen = !spaceRow || offerUnset(spaceRow);
  const { data: orgLibrary, isLoading: orgLoading } = useCatalogueLibrary({
    enabled: enabled && !!library && !activeHere && audienceOpen,
  });
  const orgRow = libraryRow(orgLibrary, packageId);
  const row = spaceRow ?? (personal ? undefined : orgRow);
  const gate: ActivationGate | null =
    spaceId && row
      ? activationGate(row, spaceId, true)
      : personal && library && !spaceRow
        ? { allowed: false, refusal: "notOffered" }
        : null;
  const subject = orgRow ?? spaceRow;
  const audience =
    subject && gate && audienceAsked(subject, gate, orgRow)
      ? { id: subject.id, name: subject.name }
      : null;
  return {
    /** Off here, and the reader may switch it on. */
    mayActivate: !activeHere && !!gate?.allowed,
    /** The package « Accès » asks about first (`audienceAsked`), else `null`. */
    audience,
    /** Why the server refuses; `null` when allowed or no verdict names a reason. */
    refusal: gate?.refusal ?? null,
    /** The libraries that decide `mayActivate` are still loading: a refusal is not known yet. */
    loading: libraryLoading || orgLoading,
    activate: (options?: { onSuccess?: () => void }) => {
      if (spaceId) setActive.mutate({ spaceId, packageId, active: true }, options);
    },
    pending: setActive.isPending,
  };
}

/**
 * The reader may offer the package and nothing sets its audience yet: no offer, no deployment
 * default.
 */
const offerUnset = (
  pkg: Pick<LibraryPackageItem, "org_offer" | "org_offerable" | "active_by_default">,
) => pkg.org_offerable && pkg.org_offer === null && !pkg.active_by_default;

/**
 * Whether activating `pkg` asks its audience first: the reader may offer it, no offer stands, and
 * the working space cannot take it alone or no space runs it yet.
 */
export function audienceAsked(
  pkg: Pick<LibraryPackageItem, "org_offer" | "org_offerable" | "active_by_default">,
  gate: ActivationGate,
  orgRow: Pick<LibraryPackageItem, "placements"> | undefined,
): boolean {
  if (!offerUnset(pkg)) return false;
  if (gate.refusal === "notOffered") return true;
  return (
    gate.allowed && !!orgRow && !orgRow.placements.some((placement) => placement.state === "active")
  );
}

/** Which spaces an offer reaches where they hold no row of their own, on two axes. */
export type OrgOffer = NonNullable<LibraryPackageItem["org_offer"]>;

/**
 * Offers `packageId` to the organization (`PUT …/org-offer`) and answers its `warnings[]`, or
 * withdraws the offer when `offer` is `null` (`DELETE`, see `offerToWrite`).
 */
export async function setOrgOffer(packageId: string, offer: OrgOffer | null) {
  const params = { params: { path: splitPackageRef(packageId) } };
  if (!offer) {
    await client.DELETE("/api/packages/{scope}/{name}/org-offer", params);
    return [];
  }
  const { data } = await client.PUT("/api/packages/{scope}/{name}/org-offer", {
    ...params,
    body: { personal_spaces: offer.personal_spaces, all_team_spaces: offer.all_team_spaces },
  });
  return data?.warnings ?? [];
}

/**
 * Offers each package of `requests` in turn (one `PUT …/org-offer` each), then refreshes every
 * package cache.
 */
export function useOfferOrgClosure() {
  const invalidate = useInvalidatePackageActivation();
  return useMutation({
    mutationFn: async (requests: { packageId: string; offer: OrgOffer }[]) => {
      for (const { packageId, offer } of requests) await setOrgOffer(packageId, offer);
    },
    onSettled: invalidate,
  });
}
