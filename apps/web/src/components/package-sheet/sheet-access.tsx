// SPDX-License-Identifier: Apache-2.0

/**
 * A package sheet's « Accès »: who owns the package, which team spaces have access and whether it
 * runs in each, decided for every space at once in one draft and one save (`useAudienceSave`); a
 * refusal stays here, a narrowing asks first. Drawn like the « Définition » editor: its heading,
 * the refusal, the fields, the save bar at the foot of the panel. A reader holding no deed on the
 * access reads it, and a notice says why nothing is offered.
 *
 * « Activer » in a space leads here with that space ticked (`ACTIVATE_PARAM`, read once and
 * dropped from the address); switching an agent on asks about the integrations it declares that
 * the space does not run (`useActivationClosure`).
 */

import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useLocation, useNavigate } from "react-router";
import { toast } from "sonner";
import { Alert, AlertDescription } from "@appstrate/ui/components/alert";
import { PendingButton } from "@/components/app-ui/pending-button";
import { ApiError } from "../../api/errors";
import { libraryRow, useCatalogueLibrary, type LibraryPackageItem } from "../../hooks/use-library";
import { useCatalogueDeeds } from "../../hooks/use-catalogue-deeds";
import { useCreateVersion } from "../../hooks/use-packages";
import { useNarrowingGate } from "../../hooks/use-narrowing-gate";
import { useRowSpaceGrants } from "../../hooks/use-permissions";
import { useReachSpaceTargets } from "../../hooks/use-reach-space-targets";
import { ACTIVATE_PARAM } from "../../hooks/use-scope";
import { useSpaces } from "../../hooks/use-spaces";
import { useHereSpaceId } from "../../hooks/use-spans-spaces";
import { useUnsavedChanges } from "../../hooks/use-unsaved-changes";
import {
  audiencePlan,
  homeOnlyUnticks,
  projectMove,
  type AudienceInput,
} from "../../lib/audience-spaces";
import { mayOffer } from "../../lib/catalogue-gates";
import { errorMessage } from "../../lib/mutation-error";
import { isOwnPersonalSpace } from "../../lib/own-personal-space";
import { mayMoveHome, writableDestinations } from "../../lib/package-home";
import { packageOwner } from "../../lib/package-owner";
import { NO_ACCESS, type ReachAxes } from "../../lib/reach-axes";
import { OrgOfferClosureDialog } from "../org-offer-closure-dialog";
import { AudienceOwner, AudienceSkeleton } from "../package-audience/audience-owner";
import { AudienceReach } from "../package-audience/audience-reach";
import { ownerMembersReachable } from "../package-audience/owner-members";
import { useAudienceSave, type OfferedClosure } from "../package-audience/use-audience-save";
import { useAgentMissingIn } from "../package-activation/use-agent-missing-in";
import { RoleLimitNotice } from "../role-limit-notice";
import { SaveBar } from "../save-bar";
import { SettingsHeading } from "../settings/settings-heading";
import { UnsavedChangesModal } from "../unsaved-changes-modal";
import { useActivationClosure } from "../use-activation-closure";

/** The space « Activer » asked for, read once: the address drops it, so a reload starts clean. */
function useActivationRequest(): [string | null, () => void] {
  const { pathname, search, hash } = useLocation();
  const navigate = useNavigate();
  const [requested, setRequested] = useState(() => new URLSearchParams(search).get(ACTIVATE_PARAM));
  useEffect(() => {
    const params = new URLSearchParams(search);
    if (!params.has(ACTIVATE_PARAM)) return;
    params.delete(ACTIVATE_PARAM);
    // The same path and tab: the draft's guard sees no leave.
    void navigate(
      { pathname, search: params.size > 0 ? `?${params}` : "", hash },
      { replace: true, preventScrollReset: true },
    );
  }, [pathname, search, hash, navigate]);
  return [requested, () => setRequested(null)];
}

export function SheetAccess({ row }: { row: LibraryPackageItem }) {
  const { t } = useTranslation(["settings", "agents", "common"]);
  const readOnly = !useCatalogueDeeds()(row).audience;
  const [activateIn, dropActivation] = useActivationRequest();
  const library = useCatalogueLibrary();
  const listing = useSpaces();
  // Team spaces only: a personal space is never a target.
  const { targets } = useReachSpaceTargets({ teamOnly: true });
  const hereSpaceId = useHereSpaceId();
  const closure = useActivationClosure();
  // Heard as soon as the access is written: a later step's refusal must not lose it.
  const [offered, setOffered] = useState<OfferedClosure | null>(null);
  const loaded = libraryRow(library.data, row.id);
  // A written move stays said when a later step is refused.
  const [moved, setMoved] = useState(false);
  const save = useAudienceSave(row.id, {
    row: loaded,
    // A failed read refuses the save: the rest of it is planned on that row.
    reload: async () => libraryRow((await library.refetch({ throwOnError: true })).data, row.id),
    beforeActivate: (spaceId) =>
      closure.ask({ id: row.id, type: row.type, name: row.name || row.id }, spaceId),
    onMoved: () => setMoved(true),
    onOffered: setOffered,
  });
  const publish = useCreateVersion(row.type, row.id);
  const pending = save.isPending || publish.isPending;
  const disabled = readOnly || pending;
  const homeId = loaded?.home_space_id;
  const homeListed = listing.data?.find((space) => space.id === homeId);
  const personalListed = listing.data?.find(isOwnPersonalSpace);
  const grants = useRowSpaceGrants();
  const movable = !readOnly && !!loaded && mayMoveHome(loaded, grants);
  const destinations = loaded ? writableDestinations(listing.data, loaded.type, homeId) : [];
  // An agent names, under each space it will run in, the integrations still off there.
  const missingIn = useAgentMissingIn(row.id);
  const [choice, setChoice] = useState<ReachAxes | null>(null);
  const [ticks, setTicks] = useState<Record<string, boolean>>(() =>
    activateIn ? { [activateIn]: true } : {},
  );
  const [switches, setSwitches] = useState<Record<string, boolean>>({});
  const [owner, setOwner] = useState<string | undefined>();
  const [needsVersion, setNeedsVersion] = useState(false);
  const [written, setWritten] = useState<OfferedClosure | null>(null);

  const activationSpace = activateIn
    ? listing.data?.find((space) => space.id === activateIn)
    : undefined;
  // Only a team space keeps its row once it no longer owns the package: the row's tick is whether
  // the move leaves the package there. A move changes the owner, not the mode: « Propriétaire
  // uniquement » leaves it unticked, « Espaces choisis » ticked, until the reader says otherwise.
  // The offer to every team space keeps it whatever the tick (`PUT …/home` turns its row into an
  // offer row). A home that holds no row has nothing to keep: an ordinary space of the list.
  const leavingTeam = !!homeListed && !homeListed.personal;
  const ownOnly =
    !!loaded && !loaded.access.all_team_spaces && loaded.access.space_ids.length === 0;
  const leaving = loaded?.placements.find((entry) => entry.space_id === homeId);
  const leftHolds = leavingTeam && !!leaving && leaving.state !== "none";
  const offerKeeps = !!loaded?.access.all_team_spaces || !!choice?.all_team_spaces;
  const move =
    owner && homeId && owner !== homeId
      ? {
          spaceId: owner,
          keep: leavingTeam && (offerKeeps || (ticks[homeId] ?? !ownOnly)),
          leavingTeam,
        }
      : null;
  const ownerListed = listing.data?.find((space) => space.id === (move?.spaceId ?? homeId));
  // Planned on the row as the move leaves it; once written, on the row read again.
  const planOf = (input: Pick<AudienceInput, "choice" | "ticks">, at = loaded) =>
    at &&
    audiencePlan(projectMove(at, move), targets, {
      ...input,
      switches,
      personalSpaceId: personalListed?.id ?? null,
      leftSpaceId: move && leftHolds ? homeId : null,
      // Listed first and marked « ici »: the space « Activer » asked for, else the working one.
      workingSpaceId: activateIn ?? hereSpaceId,
      activation: activateIn
        ? {
            spaceId: activateIn,
            personal: !!activationSpace && isOwnPersonalSpace(activationSpace),
          }
        : undefined,
    });
  const plan = planOf({ choice, ticks });
  const dirty = !readOnly && !!plan && (plan.steps.length > 0 || !!move);

  const draft = useMemo(
    () => ({ choice, ticks, switches, owner }),
    [choice, ticks, switches, owner],
  );

  /** A change to the choice clears the refusal of the publish before it. */
  const edit = () => {
    publish.reset();
    setNeedsVersion(false);
    setMoved(false);
  };

  /** The stored state again: the activation request goes with the draft. */
  const discard = () => {
    edit();
    dropActivation();
    setChoice(null);
    setTicks({});
    setSwitches({});
    setOwner(undefined);
  };
  const { blocker } = useUnsavedChanges(dirty || pending, discard);

  const finish = () => {
    discard();
    setOffered(null);
    setWritten(null);
  };

  const submitPlan = async () => {
    if (!plan) return;
    setNeedsVersion(false);
    try {
      const access = await save.mutateAsync({
        move: move && { spaceId: move.spaceId, keep: move.keep },
        plan: (at) => planOf({ choice, ticks }, at)?.steps ?? [],
      });
      if (move && ownerListed)
        toast.success(t("packages.moveHomeDone", { owner: packageOwner(ownerListed, t) }));
      // A retry after a refused step writes no access: the first attempt's offer still stands.
      const left = access ?? offered;
      if (left) setWritten(left);
      else finish();
    } catch (err) {
      // Outside its home a package runs its latest published version: none yet is a step to offer.
      if (err instanceof ApiError && err.code === "package_has_no_version") setNeedsVersion(true);
      throw err;
    }
  };
  const gate = useNarrowingGate(plan?.stored ?? NO_ACCESS, plan?.teamSpaces ?? [], submitPlan, {
    consequence: t("reach.narrowing.schedules"),
    draft,
  });

  /** Publishes the draft, then replays the save. */
  const publishAndRetry = () =>
    publish.mutate(
      {},
      {
        onSuccess: (created) => {
          toast.success(t("audience.published", { version: created.version }));
          if (plan) void gate.run(plan.reachAfter);
        },
      },
    );

  const error =
    (needsVersion ? null : gate.error) ?? (publish.error ? errorMessage(publish.error) : null);

  return (
    <div className="flex min-h-full flex-col">
      <div className="flex flex-1 flex-col gap-4 p-6">
        <SettingsHeading
          title={t("detail.tabAccess", { ns: "agents" })}
          description={t("audience.description", { context: row.type })}
          className="mb-2"
        />
        {readOnly && <RoleLimitNotice>{t("audience.readOnly")}</RoleLimitNotice>}
        {error && (
          <Alert variant="destructive" data-testid="audience-error">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        {moved && (
          <Alert size="sm" variant="warning" data-testid="audience-moved">
            <AlertDescription>{t("audience.moved")}</AlertDescription>
          </Alert>
        )}
        {!loaded || !plan ? (
          library.isLoading || listing.isLoading ? (
            <AudienceSkeleton />
          ) : (
            <p className="text-muted-foreground text-sm">
              {library.error
                ? errorMessage(library.error)
                : t("error.resourceUnavailable", { ns: "common" })}
            </p>
          )
        ) : (
          <>
            {loaded.source !== "system" && (
              <AudienceOwner
                packageId={row.id}
                type={loaded.type}
                home={homeListed}
                destinations={destinations}
                movable={movable}
                owner={owner}
                // What the save leaves there: the move's keep, or the access unticking it.
                keep={!!plan.rows.find((entry) => entry.previous)?.checked}
                disabled={disabled}
                membersReachable={!move && ownerMembersReachable(homeListed)}
                onOwnerChange={(spaceId) => {
                  edit();
                  setOwner(spaceId === homeId ? undefined : spaceId);
                }}
              />
            )}
            <AudienceReach
              plan={plan}
              type={loaded.type}
              home={ownerListed}
              personalSpace={personalListed}
              disabled={disabled}
              offerEditable={!readOnly && mayOffer(loaded)}
              hint={missingIn}
              onModeChange={(mode) => {
                edit();
                const axes = { ...plan.chosen, all_team_spaces: mode === "all" };
                setChoice(axes);
                if (mode !== "own") return;
                // Judged once the axis is off: what it held through the offer stays until unticked.
                const left = planOf({ choice: axes, ticks });
                if (!left) return;
                setTicks((prev) => ({
                  ...prev,
                  ...Object.fromEntries(
                    homeOnlyUnticks(left.rows).map((spaceId) => [spaceId, false]),
                  ),
                }));
              }}
              onToggle={(spaceId, active) => {
                edit();
                setTicks((prev) => ({ ...prev, [spaceId]: active }));
              }}
              onSwitch={(spaceId, active) => {
                edit();
                setSwitches((prev) => ({ ...prev, [spaceId]: active }));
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
                  {loaded.home_writable && loaded.message?.required && (
                    <p>{t("version.messageRequired", { ns: "agents" })}</p>
                  )}
                </AlertDescription>
              </Alert>
            )}
          </>
        )}
      </div>
      {(dirty || pending) && (
        <SaveBar
          message={t("unsaved.title", { ns: "common" })}
          pending={pending}
          onDiscard={discard}
          onSave={() => {
            if (plan) gate.request(plan.reachAfter);
          }}
          saveTestId="audience-submit"
        />
      )}
      {/* No « save and leave »: a narrowing save asks first, which a leave cannot wait on. */}
      <UnsavedChangesModal blocker={blocker} />
      {gate.confirm}
      {written && (
        <OrgOfferClosureDialog warnings={written.warnings} offer={written.offer} onClose={finish} />
      )}
      {closure.dialog}
    </div>
  );
}
