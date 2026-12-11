// SPDX-License-Identifier: Apache-2.0

// « Accès à « {{name}} »»: who owns the package, which team spaces have access, and whether it runs
// in each. One save (`useAudienceSave`); a refusal stays here, a narrowing asks first.

import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Alert, AlertDescription } from "@appstrate/ui/components/alert";
import { PendingButton } from "@/components/app-ui/pending-button";
import { ApiError } from "../../api/errors";
import { FormModal } from "../form-modal";
import { OrgOfferClosureDialog } from "../org-offer-closure-dialog";
import { libraryRow, useCatalogueLibrary } from "../../hooks/use-library";
import { useCreateVersion } from "../../hooks/use-packages";
import { useSpaces } from "../../hooks/use-spaces";
import { useReachSpaceTargets } from "../../hooks/use-reach-space-targets";
import { useSpaceSwitcher } from "../../hooks/use-current-space";
import { useHereSpaceId } from "../../hooks/use-overview-mode";
import { useNarrowingGate } from "../../hooks/use-narrowing-gate";
import { mayOffer } from "../../lib/catalogue-gates";
import { mayMoveHome, writableDestinations } from "../../lib/package-home";
import { packageOwner } from "../../lib/package-owner";
import { useRowSpaceGrants } from "../../hooks/use-permissions";
import { errorMessage } from "../../lib/mutation-error";
import { isOwnPersonalSpace } from "../../lib/own-personal-space";
import { grantsRoute } from "../../lib/route-access";
import { isSpaceEnterable } from "../../lib/space-lists";
import {
  audiencePlan,
  homeOnlyUnticks,
  projectMove,
  type AudienceInput,
} from "../../lib/audience-spaces";
import { NO_ACCESS, type ReachAxes } from "../../lib/reach-axes";
import { AudienceReach } from "./audience-reach";
import { AudienceOwner, AudienceSkeleton } from "./audience-owner";
import { useAudienceSave, type OfferedClosure } from "./use-audience-save";
import { useAgentMissingIn } from "../package-activation/use-agent-missing-in";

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

export function PackageAudienceDialog({
  item,
  activation,
  beforeActivate,
  onClose,
}: PackageAudienceDialogProps) {
  const { t } = useTranslation(["settings", "common"]);
  const library = useCatalogueLibrary();
  const listing = useSpaces();
  // Team spaces only: a personal space is never a target.
  const { targets } = useReachSpaceTargets({ teamOnly: true });
  const hereSpaceId = useHereSpaceId();
  // Listed first and marked « ici »: the space an activation opened the dialog for, else the
  // working one.
  const workingSpaceId = activation?.spaceId ?? hereSpaceId;
  const { switchSpace } = useSpaceSwitcher();
  // Heard as soon as the access is written: a later step's refusal must not lose it.
  const [offered, setOffered] = useState<OfferedClosure | null>(null);
  const loaded = libraryRow(library.data, item.id);
  // A written move stays said when a later step is refused.
  const [moved, setMoved] = useState(false);
  const save = useAudienceSave(item.id, {
    row: loaded,
    // A failed read refuses the save: the rest of it is planned on that row.
    reload: async () => libraryRow((await library.refetch({ throwOnError: true })).data, item.id),
    beforeActivate,
    onMoved: () => setMoved(true),
    onOffered: setOffered,
  });
  const pending = save.isPending;
  const publish = useCreateVersion(loaded?.type ?? "agent", item.id);
  const homeId = loaded?.home_space_id;
  const homeListed = listing.data?.find((space) => space.id === homeId);
  const personalListed = listing.data?.find(isOwnPersonalSpace);
  const grants = useRowSpaceGrants();
  const movable = !!loaded && mayMoveHome(loaded, grants);
  const destinations = loaded ? writableDestinations(listing.data, loaded.type, homeId) : [];
  // An agent names, under each space it will run in, the integrations still off there.
  const missingIn = useAgentMissingIn(item.id);
  const [choice, setChoice] = useState<ReachAxes | null>(null);
  const [ticks, setTicks] = useState<Record<string, boolean>>(() =>
    activation ? { [activation.spaceId]: true } : {},
  );
  const [switches, setSwitches] = useState<Record<string, boolean>>({});
  const [owner, setOwner] = useState<string | undefined>();
  const [needsVersion, setNeedsVersion] = useState(false);
  const [closure, setClosure] = useState<OfferedClosure | null>(null);

  const listed = new Map((listing.data ?? []).map((entry) => [entry.id, entry]));
  const workingEntry = activation && listed.get(activation.spaceId);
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
  const planOf = (input: Pick<AudienceInput, "choice" | "ticks">, row = loaded) =>
    row &&
    audiencePlan(projectMove(row, move), targets, {
      ...input,
      switches,
      personalSpaceId: personalListed?.id ?? null,
      leftSpaceId: move && leftHolds ? homeId : null,
      workingSpaceId,
      activation: activation && {
        spaceId: activation.spaceId,
        personal: !!workingEntry && isOwnPersonalSpace(workingEntry),
      },
    });
  const plan = planOf({ choice, ticks });

  const draft = useMemo(
    () => ({ choice, ticks, switches, owner }),
    [choice, ticks, switches, owner],
  );
  const submit = async () => {
    if (!plan) return;
    setNeedsVersion(false);
    try {
      const written = await save.mutateAsync({
        move: move && { spaceId: move.spaceId, keep: move.keep },
        plan: (row) => planOf({ choice, ticks }, row)?.steps ?? [],
      });
      if (move && ownerListed)
        toast.success(t("packages.moveHomeDone", { owner: packageOwner(ownerListed, t) }));
      if (plan.activates) activation?.onActivated?.();
      // A retry after a refused step writes no access: the first attempt's offer still stands.
      const left = written ?? offered;
      if (left) setClosure(left);
      else onClose();
    } catch (err) {
      // Outside its home a package runs its latest published version: none yet is a step to offer.
      if (err instanceof ApiError && err.code === "package_has_no_version") setNeedsVersion(true);
      throw err;
    }
  };
  const gate = useNarrowingGate(plan?.stored ?? NO_ACCESS, plan?.teamSpaces ?? [], submit, {
    consequence: t("reach.narrowing.schedules"),
    draft,
  });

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
          if (plan) void gate.run(plan.reachAfter);
        },
      },
    );

  /** A change to the choice clears the refusal of the publish before it. */
  const edit = () => {
    publish.reset();
    setNeedsVersion(false);
    setMoved(false);
  };

  // The members page edits the current space: reaching the owner's means standing in it.
  const manageMembers =
    homeId &&
    homeListed &&
    isSpaceEnterable(homeListed) &&
    grantsRoute(
      "/workspace-settings/members",
      (permission) => homeListed.permissions.includes(permission),
      homeListed.shows_studio,
    )
      ? () => switchSpace(homeId)
      : undefined;

  return (
    <>
      <FormModal
        onClose={onClose}
        title={t("audience.title", { name })}
        description={t("audience.description", { context })}
        onSubmit={(event) => {
          event.preventDefault();
          if (plan) gate.request(plan.reachAfter);
        }}
        error={
          (needsVersion ? null : gate.error) ?? (publish.error ? errorMessage(publish.error) : null)
        }
        className="sm:max-w-3xl"
        isPending={pending || publish.isPending}
        submitLabel={activation ? t("audience.activate") : t("btn.save", { ns: "common" })}
        submitDisabled={!plan || (plan.steps.length === 0 && !move)}
        submitTestId="audience-submit"
      >
        {!loaded || !plan ? (
          loading ? (
            <AudienceSkeleton />
          ) : (
            <p className="text-muted-foreground text-sm">
              {library.error
                ? errorMessage(library.error)
                : t("error.resourceUnavailable", { ns: "common" })}
            </p>
          )
        ) : (
          <div className="flex flex-col gap-5">
            {moved && (
              <Alert size="sm" variant="warning" data-testid="audience-moved">
                <AlertDescription>{t("audience.moved")}</AlertDescription>
              </Alert>
            )}
            {loaded.source !== "system" && (
              <AudienceOwner
                packageId={item.id}
                type={loaded.type}
                home={homeListed}
                destinations={destinations}
                movable={movable}
                owner={owner}
                // What the save leaves there: the move's keep, or the access unticking it.
                keep={!!plan.rows.find((row) => row.previous)?.checked}
                disabled={pending}
                onManageMembers={move ? undefined : manageMembers}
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
              disabled={pending}
              offerEditable={mayOffer(loaded)}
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
                </AlertDescription>
              </Alert>
            )}
          </div>
        )}
      </FormModal>
      {gate.confirm}
    </>
  );
}
