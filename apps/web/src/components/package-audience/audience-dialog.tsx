// SPDX-License-Identifier: Apache-2.0

// « Accès à « {{name}} »»: the owner, the personal spaces the offer reaches and the team spaces.
// A save writes its steps in order (`audiencePlan`), not atomically: a refusal stays here.

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Alert, AlertDescription } from "@appstrate/ui/components/alert";
import { PendingButton } from "@/components/app-ui/pending-button";
import { ApiError } from "../../api/errors";
import { FormModal } from "../form-modal";
import { TextSkeleton } from "../loading-skeletons";
import { OrgOfferClosureDialog } from "../org-offer-closure-dialog";
import { MoveHomeSpaceDialog } from "../package-detail/move-home-space-dialog";
import { RemovalConfirm } from "../remove-from-space-confirm";
import { libraryRow, useCatalogueLibrary, type OrgOffer } from "../../hooks/use-library";
import { packageDetailQueryOptions, useCreateVersion } from "../../hooks/use-packages";
import { useSpaces } from "../../hooks/use-spaces";
import { useSpaceSwitcher } from "../../hooks/use-current-space";
import { useHereSpaceId } from "../../hooks/use-overview-mode";
import { useCurrentOrgId } from "../../hooks/use-org";
import { missingIntegrations } from "../../lib/activation-closure";
import { cataloguePlacement, detailSpace } from "../../lib/catalogue-placement";
import { errorMessage } from "../../lib/mutation-error";
import { isOwnPersonalSpace } from "../../lib/own-personal-space";
import { grantsRoute } from "../../lib/route-access";
import { isSpaceEnterable } from "../../lib/space-lists";
import { audiencePlan, type AudienceSpace } from "../../lib/audience-spaces";
import type { OfferWarning } from "../../lib/org-offer-closure";
import { AudienceOwner } from "./audience-owner";
import { AudiencePersonalSpaces } from "./audience-personal-spaces";
import { AudienceSpaceList } from "./audience-space-list";
import { useAudienceSave } from "./use-audience-save";
import { spaceLabel } from "../../lib/space-label";

/** The URL parameter that opens the dialog; its value is the package. */
export const ACCESS_PARAM = "access";

export interface PackageAudienceDialogProps {
  item: { id: string; name: string };
  /**
   * Set when « Activer » opened it: the working space is ticked, and `onActivated` runs once a save
   * leaves it running the package.
   */
  activation?: { spaceId: string; onActivated?: () => void };
  /**
   * Asked before a ticked space is switched on: `true` when the caller took that activation over
   * (the catalogue asks about an agent's missing integrations first), and the dialog skips it.
   */
  beforeActivate?: (spaceId: string) => Promise<boolean>;
  onClose: () => void;
}

/** The first refusal to show, as its sentence. */
const errorOf = (...errors: unknown[]) => {
  const error = errors.find(Boolean);
  return error ? errorMessage(error) : null;
};

export function PackageAudienceDialog({
  item,
  activation,
  beforeActivate,
  onClose,
}: PackageAudienceDialogProps) {
  const { t } = useTranslation(["settings", "common"]);
  const orgId = useCurrentOrgId();
  const library = useCatalogueLibrary();
  const listing = useSpaces();
  const hereSpaceId = useHereSpaceId();
  // Listed first and marked « ici »: the space an activation opened the dialog for, else the
  // working one.
  const workingSpaceId = activation?.spaceId ?? hereSpaceId;
  const { switchSpace } = useSpaceSwitcher();
  const save = useAudienceSave(item.id, beforeActivate);
  const pending = save.isPending;
  const loaded = libraryRow(library.data, item.id);
  const publish = useCreateVersion(loaded?.type ?? "agent", item.id);
  const homeListed = listing.data?.find((space) => space.id === loaded?.home_space_id);
  const homeNamed = library.data?.spaces.find((space) => space.id === loaded?.home_space_id);
  // An agent names, under each space it will run in, the integrations still off there.
  const from = loaded
    ? detailSpace(cataloguePlacement(loaded, hereSpaceId), library.data?.spaces ?? [], hereSpaceId)
    : undefined;
  const { data: agent } = useQuery({
    ...packageDetailQueryOptions("agent", { orgId, spaceId: from ?? null }, item.id),
    enabled: !!orgId && !!from && loaded?.type === "agent",
    retry: false,
  });
  const [choice, setChoice] = useState<OrgOffer | null>(null);
  const [ticks, setTicks] = useState<Record<string, boolean>>(() =>
    activation ? { [activation.spaceId]: true } : {},
  );
  /** The placements the reader marked « Retirer », once confirmed. */
  const [removals, setRemovals] = useState<ReadonlySet<string>>(() => new Set());
  /**
   * The space whose « Retirer » awaits its confirmation, kept while the confirmation fades out.
   */
  const [confirming, setConfirming] = useState<string | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [needsVersion, setNeedsVersion] = useState(false);
  const [closure, setClosure] = useState<{ offer: OrgOffer; warnings: OfferWarning[] } | null>(
    null,
  );
  const [moving, setMoving] = useState(false);

  if (moving && loaded) {
    return (
      <MoveHomeSpaceDialog
        onClose={onClose}
        packageId={item.id}
        type={loaded.type}
        homeSpaceId={loaded.home_space_id}
      />
    );
  }

  if (closure) {
    return (
      <OrgOfferClosureDialog warnings={closure.warnings} offer={closure.offer} onClose={onClose} />
    );
  }

  const name = item.name || item.id;
  const listed = new Map((listing.data ?? []).map((entry) => [entry.id, entry]));
  // Every space but the reader's own personal one: an orphaned one an administrator is shown stays.
  const teamSpaces: AudienceSpace[] = (library.data?.spaces ?? []).flatMap<AudienceSpace>(
    (space) => {
      const entry = listed.get(space.id);
      if (!entry) return [{ id: space.id, name: space.name, member: false }];
      // Listed, it carries what its tile and label read.
      return isOwnPersonalSpace(entry) ? [] : [{ ...entry, member: isSpaceEnterable(entry) }];
    },
  );
  const workingEntry = activation && listed.get(activation.spaceId);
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
  const context = loaded?.type;
  const confirmingRow = plan?.rows.find((entry) => entry.id === confirming);
  const confirmingLabel = confirmingRow ? spaceLabel(confirmingRow, t) : "";
  const loading = library.isLoading || listing.isLoading;

  const submit = () => {
    if (!plan) return;
    setNeedsVersion(false);
    save.mutate(plan.steps, {
      onSuccess: (offered) => {
        if (plan.activates) activation?.onActivated?.();
        if (offered) setClosure(offered);
        else onClose();
      },
      // Outside its home a package runs its latest published version: none yet is a step to offer.
      onError: (err) => {
        if (err instanceof ApiError && err.code === "package_has_no_version") setNeedsVersion(true);
      },
    });
  };

  /** Publishes the draft, then replays the save. */
  const publishAndRetry = () =>
    publish.mutate(
      {},
      {
        onSuccess: (created) => {
          toast.success(t("audience.published", { version: created.version }));
          submit();
        },
      },
    );

  /** A change to the choice clears the refusal of the save before it. */
  const edit = () => {
    save.reset();
    publish.reset();
  };

  // The members page edits the current space: reaching the home's means standing in it.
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
        description={t("audience.description", { context })}
        className="sm:max-w-3xl"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
        error={errorOf(needsVersion ? null : save.error, publish.error)}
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
              {library.error
                ? errorMessage(library.error)
                : t("error.resourceUnavailable", { ns: "common" })}
            </p>
          )
        ) : (
          <>
            {ownerSpace && (
              <AudienceOwner
                space={ownerSpace}
                onMoveHome={loaded.home_writable ? () => setMoving(true) : undefined}
                onManageMembers={manageMembers}
              />
            )}
            {plan.offerShown && (
              <AudiencePersonalSpaces
                value={plan.chosen.personal_spaces}
                onValueChange={(next) => {
                  edit();
                  setChoice({ ...plan.chosen, personal_spaces: next });
                }}
                disabled={pending || !loaded.org_offerable}
                type={loaded.type}
                noneRefusal={
                  plan.offerOnly ? t("audience.personal.activationNeedsOffer") : undefined
                }
              />
            )}
            {plan.warnings.personal && (
              <Alert size="sm" variant="warning">
                <AlertDescription>
                  {t("audience.personal.narrowWarning", { name, context })}
                </AlertDescription>
              </Alert>
            )}
            <section className="flex flex-col gap-2">
              <h3 className="text-sm font-medium">{t("audience.teams.title")}</h3>
              <AudienceSpaceList
                plan={plan}
                type={loaded.type}
                disabled={pending}
                hint={declared.length > 0 ? missingIn : undefined}
                onToggle={(spaceId, active) => {
                  edit();
                  setTicks((prev) => ({ ...prev, [spaceId]: active }));
                }}
                onMarkRemoval={(spaceId, marked) => {
                  edit();
                  if (marked) {
                    setConfirming(spaceId);
                    setConfirmOpen(true);
                  } else setRemovals((prev) => new Set([...prev].filter((id) => id !== spaceId)));
                }}
                onAllChange={
                  plan.offerShown && loaded.org_offerable
                    ? (all) => {
                        edit();
                        setChoice({ ...plan.chosen, all_team_spaces: all });
                      }
                    : undefined
                }
              />
            </section>
            {plan.warnings.teams && (
              <Alert size="sm" variant="warning">
                <AlertDescription>
                  {t("audience.teams.narrowWarning", { name, context })}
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
                      onClick={publishAndRetry}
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
      <RemovalConfirm
        open={confirmOpen}
        name={name}
        space={confirmingLabel}
        onClose={() => setConfirmOpen(false)}
        onConfirm={() => {
          if (confirming) setRemovals((prev) => new Set(prev).add(confirming));
          setConfirmOpen(false);
        }}
      />
    </>
  );
}
