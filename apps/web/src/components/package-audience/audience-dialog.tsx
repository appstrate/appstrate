// SPDX-License-Identifier: Apache-2.0

/**
 * « Qui peut utiliser « {{name}} » »: the one place that decides where a package runs: its
 * audience (the organization offer) and, space by space, whether it runs there. Opened from its
 * availability line (« Modifier »), from « Partager… » and `?share=`, and by the first activation
 * an organization owner or admin makes of a package nobody uses yet. The list shows what each
 * space will run once the chosen audience is saved; a tick changes one space through the verb
 * `spaceVerb` picks (activate, place for its members, switch off, take away).
 *
 * Saving confirms the removals first, then writes the audience, then each ticked space, one call
 * at a time. It is not atomic: a refusal stays in the dialog with what succeeded already saved,
 * and saving again sends only what is left, since the list is derived from fresh data. A package
 * with no published version is refused outside its home: publishing replays the save. Narrowing
 * warns before the write; an agent whose integrations reach fewer spaces is followed by « Offrir
 * aussi ».
 */

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { PACKAGE_TYPE_ROUTE_SEGMENT } from "@appstrate/core/package-files";
import { Alert, AlertDescription } from "@appstrate/ui/components/alert";
import { PendingButton } from "@/components/app-ui/pending-button";
import { ApiError } from "../../api/errors";
import { FormModal } from "../form-modal";
import { TextSkeleton } from "../loading-skeletons";
import { OrgOfferClosureDialog } from "../org-offer-closure-dialog";
import { RemoveFromSpaceConfirm, type RemovalTarget } from "../remove-from-space-confirm";
import {
  libraryRow,
  useCatalogueLibrary,
  useSetOrgOffer,
  useSetPackageActive,
  type LibraryResponse,
  type OrgOfferMode,
} from "../../hooks/use-library";
import { useRemovePackageFromSpace, useSharePackage } from "../../hooks/use-package-shares";
import { fetchPackageDetail, useCreateVersion } from "../../hooks/use-packages";
import { useSpaces } from "../../hooks/use-spaces";
import { useSpaceGrant } from "../../hooks/use-permissions";
import { useSpaceSwitcher } from "../../hooks/use-current-space";
import { useHereSpaceId } from "../../hooks/use-overview-mode";
import { useCurrentOrgId } from "../../hooks/use-org";
import { missingIntegrations } from "../../lib/activation-closure";
import { cataloguePlacement, detailSpace } from "../../lib/catalogue-placement";
import { errorMessage } from "../../lib/mutation-error";
import { isOwnPersonalSpace } from "../../lib/own-personal-space";
import { splitPackageRef } from "../../lib/package-paths";
import { packageKeys } from "../../lib/query-keys";
import { spaceLabel } from "../../lib/space-label";
import { isSpaceEnterable } from "../../lib/space-lists";
import {
  audienceSpaceChanges,
  audienceSpaceRows,
  type AudienceSpace,
} from "../../lib/audience-spaces";
import { initialAudience, offerChangeNarrows, type OfferChoice } from "../../lib/org-offer-change";
import type { OfferWarning } from "../../lib/org-offer-closure";
import { AudienceHomeNote } from "./audience-home-note";
import { AudienceOptions } from "./audience-options";
import { AudienceSpaceList } from "./audience-space-list";

/** The URL parameter that opens the dialog (« Partager… »); its value is the package. */
export const SHARE_PARAM = "share";

export interface PackageAudienceDialogProps {
  item: { id: string; name: string };
  /** Set when « Activer » opened it: the working space is ticked, and `onActivated` runs once it runs the package. */
  activation?: { spaceId: string; onActivated?: () => void };
  /**
   * Asked before a ticked space is switched on: `true` when the caller took that activation over
   * (the catalogue asks about an agent's missing integrations first), and the dialog skips it.
   */
  beforeActivate?: (spaceId: string) => Promise<boolean>;
  /** Hands over to the move-home dialog from the co-editing note; the caller owns it so two modals never stack. */
  onMoveHome?: () => void;
  onClose: () => void;
}

export function PackageAudienceDialog({
  item,
  activation,
  beforeActivate,
  onMoveHome,
  onClose,
}: PackageAudienceDialogProps) {
  const { t } = useTranslation(["settings", "common"]);
  const orgId = useCurrentOrgId();
  const library = useCatalogueLibrary();
  const listing = useSpaces();
  const hereSpaceId = useHereSpaceId();
  const { switchSpace } = useSpaceSwitcher();
  const setOffer = useSetOrgOffer({ errorHandledByCaller: true });
  const setActive = useSetPackageActive({ errorHandledByCaller: true });
  const share = useSharePackage();
  const removal = useRemovePackageFromSpace({ errorHandledByCaller: true });
  const loaded = libraryRow(library.data, item.id);
  const publish = useCreateVersion(loaded?.type ?? "agent", item.id);
  const home = useSpaceGrant(loaded?.home_space_id);
  // An agent names, under each space it will run in, the integrations still off there.
  const from = loaded
    ? detailSpace(cataloguePlacement(loaded, hereSpaceId), library.data?.spaces ?? [], hereSpaceId)
    : undefined;
  const { data: agent } = useQuery({
    queryKey: packageKeys.detail(PACKAGE_TYPE_ROUTE_SEGMENT.agent, orgId, from ?? null, item.id),
    queryFn: () => fetchPackageDetail("agent", item.id, undefined, from),
    enabled: !!orgId && !!from && loaded?.type === "agent",
    retry: false,
  });
  const [choice, setChoice] = useState<OfferChoice | null>(null);
  const [overrides, setOverrides] = useState<Record<string, boolean>>(() =>
    activation ? { [activation.spaceId]: true } : {},
  );
  /** The placements left off that the reader marked « Retirer ». */
  const [removals, setRemovals] = useState<ReadonlySet<string>>(() => new Set());
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [needsVersion, setNeedsVersion] = useState(false);
  /** The removal awaiting its confirmation, and the answer the save waits on. */
  const [asking, setAsking] = useState<{
    removal: RemovalTarget;
    answer: (confirmed: boolean) => void;
  } | null>(null);
  const [closure, setClosure] = useState<{ mode: OrgOfferMode; warnings: OfferWarning[] } | null>(
    null,
  );

  if (closure) {
    return (
      <OrgOfferClosureDialog warnings={closure.warnings} mode={closure.mode} onClose={onClose} />
    );
  }

  const name = item.name || item.id;
  /** Everything the dialog shows and a save sends, from one library snapshot. */
  const planOf = (data: LibraryResponse | undefined) => {
    const row = libraryRow(data, item.id);
    const spaces: AudienceSpace[] = (data?.spaces ?? []).map((space) => {
      const listed = listing.data?.find((entry) => entry.id === space.id);
      return {
        id: space.id,
        name: listed ? spaceLabel(listed, t) : space.name,
        personal: !!listed && isOwnPersonalSpace(listed),
        member: !!listed && isSpaceEnterable(listed),
      };
    });
    const current: OfferChoice = row?.org_offer ?? "none";
    const working = activation && spaces.find((space) => space.id === activation.spaceId);
    // The working space takes the package only through an offer: « Les espaces choisis » cannot serve it.
    const offerOnly = !!working?.personal && row?.home_space_id !== working.id;
    const chosen = choice ?? initialAudience(current, activation && { offerOnly });
    const rows = row
      ? audienceSpaceRows(
          row,
          spaces,
          chosen,
          overrides,
          removals,
          activation?.spaceId ?? hereSpaceId,
        )
      : [];
    return { row, current, chosen, offerOnly, rows, changes: audienceSpaceChanges(rows) };
  };
  const { row, current, chosen, offerOnly, rows, changes } = planOf(library.data);
  const audienceChanged = chosen !== current;
  // A package the deployment activates everywhere takes no offer: only its spaces are edited.
  const audienceShown = !(row?.active_by_default && !row.org_offer);
  const loading = library.isLoading || listing.isLoading;

  const confirmRemoval = (target: RemovalTarget) =>
    new Promise<boolean>((resolve) =>
      setAsking({
        removal: target,
        answer: (confirmed) => {
          setAsking(null);
          resolve(confirmed);
        },
      }),
    );

  const submit = async (data: LibraryResponse | undefined) => {
    const plan = planOf(data);
    const pkg = plan.row;
    if (!pkg) return;
    setError(null);
    setNeedsVersion(false);
    const spaceName = (spaceId: string) =>
      plan.rows.find((entry) => entry.id === spaceId)?.name ?? spaceId;
    // A removal takes the space's settings and schedules: each is confirmed before anything is written.
    for (const change of plan.changes) {
      if (change.verb !== "remove") continue;
      const confirmed = await confirmRemoval({
        packageId: pkg.id,
        name,
        target: change.spaceId,
        targetLabel: spaceName(change.spaceId),
      });
      if (!confirmed) return;
    }
    setPending(true);
    const working = plan.rows.find((entry) => entry.id === activation?.spaceId);
    // Already running there (a retry after a partial save): `onActivated` has run.
    let notified = pkg.placements.some(
      (placement) => placement.space_id === working?.id && placement.state === "active",
    );
    const notifyActivated = () => {
      if (notified || !working?.active) return;
      notified = true;
      activation?.onActivated?.();
    };
    try {
      const changed = plan.chosen !== plan.current;
      const warnings = changed
        ? await setOffer.mutateAsync({
            packageId: pkg.id,
            mode: plan.chosen === "none" ? null : plan.chosen,
          })
        : [];
      if (!plan.changes.some((change) => change.spaceId === working?.id)) notifyActivated();
      for (const { spaceId, verb } of plan.changes) {
        if (verb === "activate" && beforeActivate && (await beforeActivate(spaceId))) {
          setOverrides((prev) => {
            const next = { ...prev };
            delete next[spaceId];
            return next;
          });
          continue;
        }
        if (verb === "activate" || verb === "deactivate") {
          await setActive.mutateAsync({ spaceId, packageId: pkg.id, active: verb === "activate" });
        } else if (verb === "share") {
          await share.mutateAsync({
            params: { path: splitPackageRef(pkg.id) },
            body: { spaceId },
          });
        } else {
          await removal.removeAsync({ packageId: pkg.id, target: spaceId });
        }
        if (spaceId === working?.id) notifyActivated();
      }
      if (changed && plan.chosen !== "none" && warnings.length > 0) {
        setClosure({ mode: plan.chosen, warnings });
      } else onClose();
    } catch (err) {
      // Outside its home a package runs its latest published version: none yet is a step to offer.
      if (err instanceof ApiError && err.code === "package_has_no_version") setNeedsVersion(true);
      else setError(err);
    } finally {
      setPending(false);
    }
  };

  /** Publish the draft, then replay the save; the server never publishes on its own (freezing a working copy is the author's call). */
  const publishAndRetry = async () => {
    try {
      const created = await publish.mutateAsync({});
      toast.success(t("audience.published", { version: created.version }));
      const { data } = await library.refetch();
      await submit(data);
    } catch (err) {
      setError(err);
    }
  };

  // The members page edits the CURRENT space, so reaching the home's means standing in it.
  const homeSpaceId = row?.home_space_id;
  const manageMembers =
    homeSpaceId && home && isSpaceEnterable(home) ? () => switchSpace(homeSpaceId) : undefined;
  const declared = agent?.dependencies.integrations ?? [];
  const missingIn = (spaceId: string) => {
    const names = missingIntegrations(
      declared,
      library.data?.packages.integration ?? [],
      spaceId,
      () => true,
    ).map((entry) => entry.name);
    return names.length > 0 ? t("catalogue.sheet.missing", { names: names.join(", ") }) : null;
  };

  return (
    <>
      <FormModal
        onClose={onClose}
        title={t("audience.title", { name })}
        description={t("audience.description")}
        className="sm:max-w-3xl"
        onSubmit={(event) => {
          event.preventDefault();
          void submit(library.data);
        }}
        error={error ? errorMessage(error) : null}
        isPending={pending || publish.isPending}
        submitLabel={activation ? t("audience.activate") : t("btn.save", { ns: "common" })}
        submitDisabled={!row || (!audienceChanged && changes.length === 0)}
        submitTestId="audience-submit"
      >
        {!row ? (
          loading ? (
            <TextSkeleton lines={4} />
          ) : (
            <p className="text-muted-foreground text-sm">
              {t("error.resourceUnavailable", { ns: "common" })}
            </p>
          )
        ) : (
          <>
            {audienceShown && (
              <AudienceOptions
                value={chosen}
                onValueChange={(next) => {
                  setError(null);
                  setChoice(next);
                }}
                disabled={pending || !row.org_offerable}
                unavailable={offerOnly ? { none: t("audience.none.unavailable") } : undefined}
              />
            )}
            {offerChangeNarrows(current, chosen) && (
              <Alert size="sm" variant="warning">
                <AlertDescription>
                  {t(chosen === "none" ? "audience.withdrawWarning" : "audience.narrowWarning", {
                    name,
                  })}
                </AlertDescription>
              </Alert>
            )}
            <AudienceSpaceList
              packageName={name}
              rows={rows}
              hereSpaceId={activation?.spaceId ?? hereSpaceId}
              disabled={pending}
              hint={declared.length > 0 ? missingIn : undefined}
              onToggle={(spaceId, active) => {
                setError(null);
                setOverrides((prev) => ({ ...prev, [spaceId]: active }));
              }}
              onMarkRemoval={(spaceId, marked) => {
                setError(null);
                setRemovals((prev) => {
                  const next = new Set(prev);
                  if (marked) next.add(spaceId);
                  else next.delete(spaceId);
                  return next;
                });
              }}
            />
            {needsVersion && (
              <Alert
                size="sm"
                variant="warning"
                data-testid="audience-needs-version"
                action={
                  row.home_writable && (
                    <PendingButton
                      type="button"
                      size="sm"
                      pending={publish.isPending}
                      disabled={pending}
                      onClick={() => void publishAndRetry()}
                    >
                      {t("audience.publishAndRetry")}
                    </PendingButton>
                  )
                }
              >
                <AlertDescription>
                  <p>{t("audience.needsVersion")}</p>
                  {!row.home_writable && (
                    <p className="text-muted-foreground">{t("audience.needsVersionNoWrite")}</p>
                  )}
                </AlertDescription>
              </Alert>
            )}
            {row.home_shareable && home && (
              <AudienceHomeNote
                personal={home.personal}
                onMoveHome={onMoveHome}
                onManageMembers={manageMembers}
              />
            )}
          </>
        )}
      </FormModal>
      <RemoveFromSpaceConfirm
        removal={asking?.removal ?? null}
        onClose={() => asking?.answer(false)}
        onConfirm={() => asking?.answer(true)}
      />
    </>
  );
}
