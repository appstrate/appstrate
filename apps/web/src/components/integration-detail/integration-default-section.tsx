// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { Alert, AlertDescription } from "@appstrate/ui/components/alert";
import { Button } from "@appstrate/ui/components/button";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { useSettingDraft } from "../../hooks/use-setting-draft";
import { useSettingLevel } from "../../hooks/use-org-package-settings";
import { useHereSpaceId } from "../../hooks/use-spans-spaces";
import { usePermissions } from "../../hooks/use-permissions";
import {
  useSpaceIntegrationDefault,
  useIntegrationConnections,
  useIntegrationPins,
  useAgentsConsumingIntegration,
  useSaveIntegrationDefault,
} from "../../hooks/use-integrations";
import {
  useOrgIntegrationDefault,
  useResetOrgDefaultSpaces,
} from "../../hooks/use-org-integrations";
import {
  defaultDraft,
  defaultResetConsequence,
  defaultToSave,
  keepAvailable,
  orgDefaultOf,
  pinConnectionEntries,
  pinConnectionsText,
  restoreDefault,
  sameDefault,
  unavailableConnectionIds,
  type StoredDefault,
} from "../../lib/connection-set";
import { organizationValueNote, type SettingLevel } from "../../lib/setting-level";
import { ManualSave } from "../settings/manual-save";
import { OrganizationValueNote } from "../settings/organization-value-note";
import { ErrorState } from "../page-states";
import { SelectOrText } from "../settings/select-or-text";
import { ConnectionCheckboxList, type PinnableConnection } from "./connection-checkbox-list";
import { InheritedBadge } from "./inherited-badge";
import { IntegrationOverridesPill } from "./integration-overrides-pill";

/**
 * An integration's default connections — the baseline every consuming agent uses unless a pin
 * overrides it, enforced or soft — at the reader's level: the organization's in « Tous les
 * espaces », else the working space's. The set and the mode are saved together.
 */
export function IntegrationDefaultSection({
  packageId,
  existingOnly = false,
}: {
  packageId: string;
  existingOnly?: boolean;
}) {
  const { level, canWrite } = useSettingLevel("integration");
  const spaceId = useHereSpaceId();
  return level === "organization" ? (
    <OrganizationDefault packageId={packageId} canWrite={canWrite} existingOnly={existingOnly} />
  ) : (
    // A draft never changes space: the page stays mounted when the address moves to another.
    <SpaceDefault key={spaceId} packageId={packageId} existingOnly={existingOnly} />
  );
}

/**
 * The working space's default in force. In a team space it may be the organization's (« Hérité »),
 * replaced by the space's own once edited, which then says the organization's with « Rétablir ».
 */
function SpaceDefault({ packageId, existingOnly }: { packageId: string; existingOnly: boolean }) {
  const { t } = useTranslation("settings");
  const { inPersonalSpace } = usePermissions();
  const inForce = useSpaceIntegrationDefault(packageId);
  const own = inForce.data?.level === "space";
  const inherited = inForce.data?.level === "organization";
  const readsOrganization = own && !inPersonalSpace;
  const organization = useOrgIntegrationDefault(packageId, readsOrganization);
  const { data: connections, isLoading: connectionsLoading } = useIntegrationConnections(packageId);
  const { data: pins } = useIntegrationPins(packageId);
  const { data: consumingAgents } = useAgentsConsumingIntegration(packageId);
  const write = useSaveIntegrationDefault(packageId, "space");

  // Without an authentication method left, the space can neither remove nor replace the
  // organization's default it inherits: there is nothing to show.
  if (existingOnly && inherited) return null;

  const stored: StoredDefault | null = inForce.data ?? null;
  // The organization's default reaching this space: the one in force, or the one its own replaces.
  const organizationValue = inherited
    ? stored
    : readsOrganization
      ? orgDefaultOf(organization.data)
      : null;
  // An enforced default accepts no addition: it cannot be set while an admin pin of this
  // integration lets runs add to it (the server answers 409), so those agents are named. The
  // server ignores the pins of agents inactive in the space (`agent_active`), so only active
  // ones count; a name is the consuming agent's, else the package id.
  const openPinAgents = (pins ?? [])
    .filter((p) => p.allow_additional_connections && p.agent_active)
    .map(
      (p) =>
        consumingAgents?.find((a) => a.agent_package_id === p.agent_package_id)?.display_name ??
        p.agent_package_id,
    );
  const organizationText =
    own && organizationValue
      ? organizationValueNote(t, {
          own: stored,
          inherited: organizationValue,
          inheritedLabel: describeDefault(
            t,
            organizationValue,
            connections ?? [],
            t("integration.admin.unavailableConnection"),
          ),
          same: sameDefault,
        })
      : null;
  // The same server transition as the organization's pill resetting this space: asked alike.
  const consequence = stored && defaultResetConsequence(organizationValue, stored);

  return (
    <DefaultForm
      level="space"
      origin={inherited ? "organization" : "space"}
      canWrite
      stored={stored}
      loading={inForce.isLoading || connectionsLoading || organization.isLoading}
      // An unread organization's default is not « none »: no « choice » offered on that guess,
      // whose save would delete the space's own and bring the organization's back.
      error={inForce.error ?? (readsOrganization ? organization.error : null)}
      existingOnly={existingOnly}
      connections={connections?.filter((c) => c.shared_here)}
      offersChoice={!organizationValue}
      openPinAgents={openPinAgents}
      note={inherited && <InheritedBadge testId="integration-default-inherited" />}
      organizationNote={
        organizationText
          ? { text: organizationText, consequence: consequence && t(consequence) }
          : null
      }
      pending={write.isPending}
      save={write.mutateAsync}
    />
  );
}

/** The organization's default; the team spaces setting their own in the overrides pill. */
function OrganizationDefault({
  packageId,
  canWrite,
  existingOnly,
}: {
  packageId: string;
  canWrite: boolean;
  existingOnly: boolean;
}) {
  const { t } = useTranslation("settings");
  const read = useOrgIntegrationDefault(packageId);
  const write = useSaveIntegrationDefault(packageId, "organization");
  const reset = useResetOrgDefaultSpaces(packageId);
  if (read.data === null) {
    return (
      <p className="text-muted-foreground text-sm" data-testid="integration-default-unreadable">
        {t("integration.admin.organization.noTeamSpace")}
      </p>
    );
  }
  const stored = orgDefaultOf(read.data);
  const connections = read.data?.connections ?? [];
  const overrides = read.data?.overrides ?? [];
  return (
    <DefaultForm
      level="organization"
      origin="organization"
      canWrite={canWrite}
      stored={stored}
      loading={read.isLoading}
      error={read.error}
      existingOnly={existingOnly}
      connections={read.data?.connections}
      offersChoice
      openPinAgents={[]}
      note={
        overrides.length > 0 && (
          <IntegrationOverridesPill
            overrides={overrides}
            value={stored}
            // Without the organization's default, a space following it leaves the choice to members.
            none={t("integration.admin.usage.choice")}
            describe={(value, missing) => describeDefault(t, value, connections, missing)}
            same={sameDefault}
            reset={reset}
            consequence={defaultResetConsequence}
          />
        )
      }
      pending={write.isPending}
      save={write.mutateAsync}
    />
  );
}

/** A default as one line: its connections, then whether it is imposed. */
function describeDefault(
  t: TFunction,
  value: StoredDefault,
  connections: readonly PinnableConnection[],
  missing: string,
): string {
  const names = pinConnectionsText(
    pinConnectionEntries(value.connection_ids, connections, missing),
  );
  const mode = t(`integration.admin.default.connection.${value.enforce ? "forced" : "default"}`);
  return `${names} · ${mode}`;
}

/**
 * The consequence sentences, by the level of the value they speak of; the setting's own words are
 * the same at both.
 */
const WORDING = {
  space: {
    unavailable: "integration.admin.default.unavailableWarning",
    clears: "integration.admin.default.clearsMemberChoices",
    noConnection: "integration.admin.default.noPinnableConnections",
  },
  organization: {
    unavailable: "integration.admin.default.organization.unavailableWarning",
    clears: "integration.admin.default.organization.clearsMemberChoices",
    noConnection: "integration.admin.organization.noPinnableConnections",
  },
} as const;

/** The one editor of a default, at either level: its usage mode beside the connections it names. */
function DefaultForm({
  level,
  origin,
  canWrite,
  stored,
  loading,
  error,
  existingOnly,
  connections,
  offersChoice,
  openPinAgents,
  note,
  organizationNote,
  pending,
  save,
}: {
  level: SettingLevel;
  /** Where `stored` lives: a team space shows the organization's while it sets none of its own. */
  origin: SettingLevel;
  canWrite: boolean;
  /** The default the level holds (or inherits), `null` for none. */
  stored: StoredDefault | null;
  loading: boolean;
  /** A read the form depends on failed: it says so, and offers nothing to write. */
  error: unknown;
  /** No authentication method left: shown only while a default is stored, so it can be removed. */
  existingOnly: boolean;
  connections: readonly PinnableConnection[] | undefined;
  /** « Connexion choisie par l’utilisateur »: not in a team space the organization's default reaches. */
  offersChoice: boolean;
  openPinAgents: readonly string[];
  note: ReactNode;
  /**
   * In a space setting its own: the organization's value, with « Rétablir » removing the space's
   * own, asking first when that does more (`consequence`).
   */
  organizationNote?: { text: string; consequence: string | null } | null;
  pending: boolean;
  save: (value: StoredDefault | null) => Promise<unknown>;
}) {
  const { t } = useTranslation("settings");
  const shared = connections ?? [];
  const sharedIds = shared.map((c) => c.id);
  const storedIds = stored?.connection_ids ?? [];
  // Stored members no longer shared are named apart: every run falling back on
  // them is refused. Until the list loads, every member would read as unavailable.
  const unavailableIds = connections ? unavailableConnectionIds(storedIds, sharedIds) : [];

  const draft = useSettingDraft(defaultDraft(stored));
  const connectionIds = keepAvailable(draft.value.connection_ids, sharedIds);
  const mode = draft.value.mode;
  const disabled = loading || pending || !canWrite;
  // A mode change writes the set: with every stored member unavailable, there is none left to write.
  const modeLocked =
    storedIds.length > 0 &&
    unavailableIds.length === storedIds.length &&
    connectionIds.length === 0;
  const forcedLocked = openPinAgents.length > 0 && mode !== "forced";
  const edit = (nextIds: string[], nextMode: typeof mode) =>
    draft.set({ connection_ids: nextIds, mode: nextMode });
  const onSave = async () => {
    const sent = draft.value;
    await save(defaultToSave(sent));
    draft.accept(sent);
  };
  // Untouched, the sentences speak of the value shown; edited, of what saving writes here.
  const wording = WORDING[origin];
  const clears = WORDING[draft.dirty ? level : origin].clears;
  const noteShown = organizationNote ? (
    <OrganizationValueNote
      text={organizationNote.text}
      consequence={organizationNote.consequence}
      // The draft goes with the space's own: saved, it would write it back.
      onReset={(done) =>
        void restoreDefault(save, () => {
          draft.reset();
          done();
        })
      }
      disabled={pending}
    />
  ) : (
    note
  );

  if (error) return <ErrorState error={error} compact />;
  if (existingOnly && !loading && !stored) {
    // Nothing stored here to remove; the spaces' own stay reachable (the organization's pill).
    return noteShown ? (
      <div className="flex flex-col gap-1.5" data-testid="integration-default-section">
        <p className="text-sm font-medium">{t("integration.admin.usage.title")}</p>
        <div className="text-sm">{noteShown}</div>
      </div>
    ) : null;
  }

  return (
    <div className="flex flex-col gap-4" data-testid="integration-default-section">
      {unavailableIds.length > 0 && (
        <Alert
          variant="warning"
          data-testid="integration-default-unavailable-warning"
          action={
            canWrite && (
              <Button
                size="sm"
                variant="outline"
                disabled={pending}
                onClick={() => edit(connectionIds, mode)}
                data-testid="integration-default-drop-unavailable"
              >
                {t("integration.admin.default.dropUnavailable", {
                  count: unavailableIds.length,
                })}
              </Button>
            )
          }
        >
          <AlertDescription>
            {t(wording.unavailable, { count: unavailableIds.length })}
          </AlertDescription>
        </Alert>
      )}
      {loading ? (
        // The two columns below: a usage select with its help and note lines, and the
        // connections it names.
        <div className="grid items-start gap-6 md:grid-cols-2" aria-hidden>
          {[0, 1].map((i) => (
            <div key={i} className="min-w-0">
              <div className="mb-3 flex h-5 items-center">
                <Skeleton className="h-3.5 w-32" />
              </div>
              <Skeleton className="h-10 w-full" />
              {i === 0 && (
                <>
                  <div className="mt-2 flex h-5 items-center">
                    <Skeleton className="h-3.5 w-3/4" />
                  </div>
                  <div className="mt-1.5 flex h-5 items-center">
                    <Skeleton className="h-3.5 w-40" />
                  </div>
                </>
              )}
            </div>
          ))}
        </div>
      ) : (
        <div className="grid items-start gap-6 md:grid-cols-2">
          <div className="min-w-0">
            <p id="integration-default-usage-label" className="mb-3 text-sm font-medium">
              {t("integration.admin.usage.title")}
            </p>
            <SelectOrText
              canWrite={canWrite}
              value={mode}
              disabled={disabled}
              onValueChange={(value) => {
                const next = value as typeof mode;
                edit(next === "choice" ? [] : connectionIds, next);
              }}
              aria-labelledby="integration-default-usage-label"
              options={(["choice", "default", "forced"] as const)
                .filter((value) => value !== "choice" || offersChoice)
                .map((value) => ({
                  value,
                  label: t(`integration.admin.usage.${value}`),
                  disabled:
                    (value !== "choice" &&
                      (shared.length === 0 || (modeLocked && value !== mode))) ||
                    (value === "forced" && forcedLocked),
                }))}
            />
            <p className="text-muted-foreground mt-2 text-sm">
              {t(`integration.admin.usage.${mode}Help`)}
            </p>
            {noteShown && <div className="mt-1.5 text-sm">{noteShown}</div>}
            {(mode === "forced" || stored?.enforce === true) && (
              <p
                className="text-muted-foreground mt-1 text-sm"
                data-testid="integration-default-clears-choices"
              >
                {t(clears)}
              </p>
            )}
            {canWrite &&
              (shared.length === 0 ? (
                <p className="text-muted-foreground text-xs italic">
                  {t(WORDING[level].noConnection)}
                </p>
              ) : modeLocked ? (
                <p
                  className="text-muted-foreground text-xs"
                  data-testid="integration-default-mode-locked"
                >
                  {t("integration.admin.default.pickBeforeMode")}
                </p>
              ) : null)}
            {canWrite && shared.length > 0 && forcedLocked && (
              <p
                className="text-muted-foreground text-xs"
                data-testid="integration-default-forced-locked"
              >
                {t("integration.admin.default.forcedNeedsClosedPins", {
                  agents: openPinAgents.join(", "),
                })}
              </p>
            )}
          </div>
          {shared.length > 0 && mode !== "choice" ? (
            <div className="min-w-0">
              <p id="integration-default-connections-label" className="mb-3 text-sm font-medium">
                {t(`integration.admin.default.connection.${mode}`)}
              </p>
              <ConnectionCheckboxList
                idPrefix="integration-default-pick"
                aria-labelledby="integration-default-connections-label"
                connections={shared}
                value={connectionIds}
                onChange={(next) => edit(next, mode)}
                unavailableIds={unavailableIds}
                disabled={disabled}
              />
            </div>
          ) : null}
        </div>
      )}
      <ManualSave
        dirty={draft.dirty}
        saveDisabled={loading || (mode !== "choice" && connectionIds.length === 0)}
        onSave={onSave}
        onDiscard={draft.reset}
      />
    </div>
  );
}
