// SPDX-License-Identifier: Apache-2.0

/**
 * « Accès à « {{name}} » »: who edits the package (its owner, which « Changer… » moves), then who
 * uses it: the personal spaces the organization offer reaches, and the team spaces, every one
 * through the offer or the ticked ones. Opened from the availability line, « Gérer l'accès… »
 * (`?share=`), every placement deed of « Tous les espaces » (a catalogue card's « Gérer l'accès… », an
 * integration's « Activer dans… »), and the first activation an organization owner or admin makes
 * of a package nobody uses yet; open to a sharer, to a reader who may move the home, and to a
 * reader holding placement deeds only (`mayOpenAudience`), whose rows they may not change stay
 * locked. A save writes its steps in order (`audiencePlan`); it is not atomic: a refusal stays in
 * the dialog, and saving again plans from the refreshed library.
 */

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { PACKAGE_TYPE_ROUTE_SEGMENT } from "@appstrate/core/package-files";
import { Alert, AlertDescription } from "@appstrate/ui/components/alert";
import { PendingButton } from "@/components/app-ui/pending-button";
import { ApiError } from "../../api/errors";
import { ConfirmModal } from "../confirm-modal";
import { FormModal } from "../form-modal";
import { TextSkeleton } from "../loading-skeletons";
import { OrgOfferClosureDialog } from "../org-offer-closure-dialog";
import { libraryRow, useCatalogueLibrary, type OrgOffer } from "../../hooks/use-library";
import { fetchPackageDetail, useCreateVersion } from "../../hooks/use-packages";
import { useSpaces } from "../../hooks/use-spaces";
import { useSpaceSwitcher } from "../../hooks/use-current-space";
import { useHereSpaceId } from "../../hooks/use-overview-mode";
import { useCurrentOrgId } from "../../hooks/use-org";
import { missingIntegrations } from "../../lib/activation-closure";
import { cataloguePlacement, detailSpace } from "../../lib/catalogue-placement";
import { errorMessage } from "../../lib/mutation-error";
import { isOwnPersonalSpace } from "../../lib/own-personal-space";
import { packageKeys } from "../../lib/query-keys";
import { grantsRoute } from "../../lib/route-access";
import { isSpaceEnterable } from "../../lib/space-lists";
import { audiencePlan, narrowingWarnings, type AudienceSpace } from "../../lib/audience-spaces";
import type { OfferWarning } from "../../lib/org-offer-closure";
import { AudienceOwner } from "./audience-owner";
import { AudiencePersonalSpaces } from "./audience-personal-spaces";
import { AudienceSpaceList } from "./audience-space-list";
import { useAudienceSave } from "./use-audience-save";
import { spaceLabel } from "../../lib/space-label";

/** The URL parameter that opens the dialog; its value is the package. */
export const SHARE_PARAM = "share";

export interface PackageAudienceDialogProps {
  item: { id: string; name: string };
  /** Set when « Activer » opened it: the working space is ticked, and `onActivated` runs once a save leaves it running the package. */
  activation?: { spaceId: string; onActivated?: () => void };
  /**
   * Asked before a ticked space is switched on: `true` when the caller took that activation over
   * (the catalogue asks about an agent's missing integrations first), and the dialog skips it.
   */
  beforeActivate?: (spaceId: string) => Promise<boolean>;
  /** Hands over to the move-home dialog (« Changer… »); the caller passes it only to a reader who may move the home, and owns that dialog so two modals never stack. */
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
  // Listed first and marked « ici »: the space an activation opened the dialog for, else the working one.
  const workingSpaceId = activation?.spaceId ?? hereSpaceId;
  const { switchSpace } = useSpaceSwitcher();
  const save = useAudienceSave(item.id, beforeActivate);
  const loaded = libraryRow(library.data, item.id);
  const publish = useCreateVersion(loaded?.type ?? "agent", item.id);
  const homeListed = listing.data?.find((space) => space.id === loaded?.home_space_id);
  const homeNamed = library.data?.spaces.find((space) => space.id === loaded?.home_space_id);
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
  const [choice, setChoice] = useState<OrgOffer | null>(null);
  const [ticks, setTicks] = useState<Record<string, boolean>>(() =>
    activation ? { [activation.spaceId]: true } : {},
  );
  /** The placements the reader marked « Retirer », once confirmed. */
  const [removals, setRemovals] = useState<ReadonlySet<string>>(() => new Set());
  /** The space whose « Retirer » awaits its confirmation, kept while the confirmation fades out. */
  const [confirming, setConfirming] = useState<string | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [needsVersion, setNeedsVersion] = useState(false);
  const [closure, setClosure] = useState<{ offer: OrgOffer; warnings: OfferWarning[] } | null>(
    null,
  );

  if (closure) {
    return (
      <OrgOfferClosureDialog warnings={closure.warnings} offer={closure.offer} onClose={onClose} />
    );
  }

  const name = item.name || item.id;
  const listed = (id: string) => listing.data?.find((entry) => entry.id === id);
  const teamSpaces: AudienceSpace[] = (library.data?.spaces ?? []).flatMap((space) => {
    const entry = listed(space.id);
    if (entry && isOwnPersonalSpace(entry)) return [];
    // Listed, it carries what its tile and label read; unresolved, its name alone.
    return [
      entry
        ? {
            id: space.id,
            name: entry.name,
            icon: entry.icon,
            color: entry.color,
            personal: entry.personal,
            orphaned_at: entry.orphaned_at ?? null,
            member: isSpaceEnterable(entry),
          }
        : { id: space.id, name: space.name, icon: null, color: null, member: false },
    ];
  });
  const workingEntry = activation && listed(activation.spaceId);
  const plan =
    loaded &&
    audiencePlan(loaded, teamSpaces, {
      choice,
      ticks,
      removals,
      workingSpaceId,
      activation: activation && {
        spaceId: activation.spaceId,
        personal: !!workingEntry && isOwnPersonalSpace(workingEntry),
      },
    });
  const feminine = loaded?.type === "integration";
  const confirmingRow = plan?.rows.find((entry) => entry.id === confirming);
  const confirmingLabel = confirmingRow ? spaceLabel(confirmingRow, t) : "";
  const warns =
    plan && loaded ? narrowingWarnings(plan.current, plan.chosen, plan.rows, loaded) : null;
  const switchedOff = plan?.rows.filter((entry) => entry.after === "off").length ?? 0;
  const loading = library.isLoading || listing.isLoading;

  const submit = async () => {
    if (!plan) return;
    setError(null);
    setNeedsVersion(false);
    setPending(true);
    try {
      const { offered, takenOver } = await save(plan.steps);
      if (takenOver.length > 0) {
        setTicks((prev) =>
          Object.fromEntries(Object.entries(prev).filter(([id]) => !takenOver.includes(id))),
        );
      }
      if (plan.activates) activation?.onActivated?.();
      if (offered) setClosure(offered);
      else onClose();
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
      await submit();
    } catch (err) {
      setError(err);
    }
  };

  // The members page edits the CURRENT space, so reaching the home's means standing in it, with
  // that page's grant there.
  const homeSpaceId = loaded?.home_space_id;
  const manageMembers =
    homeSpaceId &&
    homeListed &&
    isSpaceEnterable(homeListed) &&
    grantsRoute(
      "/workspace-settings/members",
      (permission) => homeListed.permissions.includes(permission),
      homeListed.shows_studio,
    )
      ? () => switchSpace(homeSpaceId)
      : undefined;
  const ownerSpace = homeListed ?? homeNamed;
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
        description={t(feminine ? "audience.description_integration" : "audience.description")}
        className="sm:max-w-3xl"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
        error={error ? errorMessage(error) : null}
        isPending={pending || publish.isPending}
        submitLabel={activation ? t("audience.activate") : t("btn.save", { ns: "common" })}
        submitDisabled={!plan || plan.steps.length === 0}
        submitTestId="audience-submit"
      >
        {!loaded || !plan ? (
          loading ? (
            <TextSkeleton lines={6} />
          ) : (
            <p className="text-muted-foreground text-sm">
              {t("error.resourceUnavailable", { ns: "common" })}
            </p>
          )
        ) : (
          <>
            {ownerSpace && (
              <AudienceOwner
                space={ownerSpace}
                onMoveHome={onMoveHome}
                onManageMembers={manageMembers}
              />
            )}
            {plan.offerShown && (
              <AudiencePersonalSpaces
                value={plan.chosen.personal_spaces}
                onValueChange={(next) => {
                  setError(null);
                  setChoice({ ...plan.chosen, personal_spaces: next });
                }}
                disabled={pending || !loaded.org_offerable}
                feminine={feminine}
                unavailable={
                  plan.offerOnly
                    ? { choice: "none", reason: t("audience.personal.activationNeedsOffer") }
                    : undefined
                }
              />
            )}
            {warns?.personal && (
              <Alert size="sm" variant="warning">
                <AlertDescription>
                  {t(
                    feminine
                      ? "audience.personal.narrowWarning_integration"
                      : "audience.personal.narrowWarning",
                    { name },
                  )}
                </AlertDescription>
              </Alert>
            )}
            <section className="flex flex-col gap-2">
              <h3 className="text-sm font-medium">{t("audience.teams.title")}</h3>
              <AudienceSpaceList
                rows={plan.rows}
                hereSpaceId={workingSpaceId}
                disabled={pending}
                hint={declared.length > 0 ? missingIn : undefined}
                feminine={feminine}
                onToggle={(spaceId, active) => {
                  setError(null);
                  setTicks((prev) => ({ ...prev, [spaceId]: active }));
                }}
                onMarkRemoval={(spaceId, marked) => {
                  setError(null);
                  if (marked) {
                    setConfirming(spaceId);
                    setConfirmOpen(true);
                  } else setRemovals((prev) => new Set([...prev].filter((id) => id !== spaceId)));
                }}
                all={plan.allTeams}
                onAllChange={
                  plan.offerShown && loaded.org_offerable
                    ? (all) => {
                        setError(null);
                        setChoice({ ...plan.chosen, all_team_spaces: all });
                      }
                    : undefined
                }
                allSummary={[
                  t(
                    feminine
                      ? "audience.teams.allSummary_integration"
                      : "audience.teams.allSummary",
                  ),
                  switchedOff > 0 &&
                    t(
                      feminine
                        ? "audience.teams.switchedOff_integration"
                        : "audience.teams.switchedOff",
                      { count: switchedOff },
                    ),
                ]
                  .filter(Boolean)
                  .join(" ")}
              />
            </section>
            {warns?.teams && (
              <Alert size="sm" variant="warning">
                <AlertDescription>
                  {t(
                    feminine
                      ? "audience.teams.narrowWarning_integration"
                      : "audience.teams.narrowWarning",
                    { name },
                  )}
                </AlertDescription>
              </Alert>
            )}
            {needsVersion && (
              <Alert
                size="sm"
                variant="warning"
                data-testid="audience-needs-version"
                action={
                  loaded.home_writable && (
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
                  {!loaded.home_writable && (
                    <p className="text-muted-foreground">{t("audience.needsVersionNoWrite")}</p>
                  )}
                </AlertDescription>
              </Alert>
            )}
          </>
        )}
      </FormModal>
      {/* A removal takes the space's settings and schedules: confirmed before it is marked. */}
      <ConfirmModal
        open={confirmOpen}
        onClose={() => setConfirmOpen(false)}
        title={t("catalogue.revokeTitle", { space: confirmingLabel })}
        description={t("catalogue.revokeConfirm", { name, space: confirmingLabel })}
        confirmLabel={t("catalogue.revokeAction")}
        onConfirm={() => {
          if (confirming) setRemovals((prev) => new Set(prev).add(confirming));
          setConfirmOpen(false);
        }}
      />
    </>
  );
}
