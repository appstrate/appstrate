// SPDX-License-Identifier: Apache-2.0

// « Accès à « {{name}} »»: the owner, the personal spaces the offer reaches and the team spaces.
// A save writes its steps in order (`audiencePlan`): the access in one `PUT …/access`, then one
// space at a time; a refusal stays here. A save that narrows the reach asks first.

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
import { libraryRow, useCatalogueLibrary } from "../../hooks/use-library";
import { packageDetailQueryOptions, useCreateVersion } from "../../hooks/use-packages";
import { useSpaces } from "../../hooks/use-spaces";
import { useReachSpaceTargets } from "../../hooks/use-reach-space-targets";
import { useSpaceSwitcher } from "../../hooks/use-current-space";
import { useHereSpaceId } from "../../hooks/use-overview-mode";
import { useCurrentOrgId } from "../../hooks/use-org";
import { useNarrowingGate } from "../../hooks/use-narrowing-gate";
import { missingIntegrations } from "../../lib/activation-closure";
import { cataloguePlacement, detailSpace } from "../../lib/catalogue-placement";
import { errorMessage } from "../../lib/mutation-error";
import { isOwnPersonalSpace } from "../../lib/own-personal-space";
import { grantsRoute } from "../../lib/route-access";
import { isSpaceEnterable } from "../../lib/space-lists";
import { audiencePlan } from "../../lib/audience-spaces";
import { NO_ACCESS, type ReachAxes } from "../../lib/reach-axes";
import { AudienceOwner } from "./audience-owner";
import { AudienceReach } from "./audience-reach";
import { useAudienceSave, type OfferedClosure } from "./use-audience-save";

/** The URL parameter that opens the dialog; its value is the package. */
export const ACCESS_PARAM = "access";

interface PackageAudienceDialogProps {
  item: { id: string; name: string };
  /**
   * Set when « Activer » opened it: the working space is ticked, and `onActivated` runs once a save
   * leaves it running the package.
   */
  activation?: { spaceId: string; onActivated?: () => void };
  /**
   * Asked before a standing placement is switched on: `true` when the caller took that activation
   * over (the catalogue asks about an agent's missing integrations first), and the dialog skips it.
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
  // Team spaces only: the personal axis covers personal spaces as a whole, orphaned ones included.
  const { targets } = useReachSpaceTargets({ teamOnly: true });
  const hereSpaceId = useHereSpaceId();
  // Listed first and marked « ici »: the space an activation opened the dialog for, else the
  // working one.
  const workingSpaceId = activation?.spaceId ?? hereSpaceId;
  const { switchSpace } = useSpaceSwitcher();
  // Heard as soon as the access is written: a later step's refusal must not lose it.
  const [offered, setOffered] = useState<OfferedClosure | null>(null);
  const save = useAudienceSave(item.id, { beforeActivate, onOffered: setOffered });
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
  const [choice, setChoice] = useState<ReachAxes | null>(null);
  const [ticks, setTicks] = useState<Record<string, boolean>>(() =>
    activation ? { [activation.spaceId]: true } : {},
  );
  /** The placements the reader marked « Retirer »; the save asks before applying them. */
  const [removals, setRemovals] = useState<ReadonlySet<string>>(() => new Set());
  const [needsVersion, setNeedsVersion] = useState(false);
  const [closure, setClosure] = useState<OfferedClosure | null>(null);
  const [moving, setMoving] = useState(false);

  const listed = new Map((listing.data ?? []).map((entry) => [entry.id, entry]));
  const workingEntry = activation && listed.get(activation.spaceId);
  const plan =
    loaded &&
    audiencePlan(loaded, targets, {
      choice,
      ticks,
      removals,
      workingSpaceId,
      activation: activation && {
        spaceId: activation.spaceId,
        personal: !!workingEntry && isOwnPersonalSpace(workingEntry),
      },
    });

  const submit = () => {
    if (!plan) return;
    setNeedsVersion(false);
    save.mutate(plan.steps, {
      onSuccess: (written) => {
        if (plan.activates) activation?.onActivated?.();
        // A retry after a refused step writes no access: the first attempt's offer still stands.
        const left = written ?? offered;
        if (left) setClosure(left);
        else onClose();
      },
      // Outside its home a package runs its latest published version: none yet is a step to offer.
      onError: (err) => {
        if (err instanceof ApiError && err.code === "package_has_no_version") setNeedsVersion(true);
      },
    });
  };
  const gate = useNarrowingGate(plan?.stored ?? NO_ACCESS, plan?.teamSpaces ?? [], submit, {
    consequence: t("reach.narrowing.schedules"),
    pending,
  });

  // Swaps in place: the draft above lives in this component, so « Annuler » returns to it intact.
  if (moving && loaded) {
    return (
      <MoveHomeSpaceDialog
        onClose={() => setMoving(false)}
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
  const context = loaded?.type;
  const loading = library.isLoading || listing.isLoading;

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
    setNeedsVersion(false);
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
          if (plan) gate.request(plan.reachAfter);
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
                type={loaded.type}
                onMoveHome={loaded.home_writable ? () => setMoving(true) : undefined}
                disabled={pending}
                onManageMembers={manageMembers}
              />
            )}
            <AudienceReach
              plan={plan}
              type={loaded.type}
              disabled={pending}
              offerEditable={loaded.org_offerable}
              hint={declared.length > 0 ? missingIn : undefined}
              onPersonalChange={(next) => {
                edit();
                setChoice({ ...plan.chosen, all_personal_spaces: next });
              }}
              onAllChange={(all) => {
                edit();
                setChoice({ ...plan.chosen, all_team_spaces: all });
              }}
              onToggle={(spaceId, active) => {
                edit();
                setTicks((prev) => ({ ...prev, [spaceId]: active }));
              }}
              onMarkRemoval={(spaceId, marked) => {
                edit();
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
      {gate.confirm}
    </>
  );
}
