// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { Alert, AlertDescription } from "@appstrate/ui/components/alert";
import { Badge } from "@appstrate/ui/components/badge";
import { Button } from "@appstrate/ui/components/button";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { useSettingDraft } from "../../hooks/use-setting-draft";
import { useSettingLevel } from "../../hooks/use-org-package-settings";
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
  defaultToSave,
  keepAvailable,
  pinConnectionEntries,
  pinConnectionsText,
  sameDefault,
  unavailableConnectionIds,
} from "../../lib/connection-set";
import { organizationValueNote, type SettingLevel } from "../../lib/setting-level";
import { ManualSave } from "../settings/manual-save";
import { OrganizationValueNote } from "../settings/organization-value-note";
import { OverridesPill } from "../settings/overrides-pill";
import { SelectOrText } from "../settings/select-or-text";
import { ConnectionCheckboxList, type PinnableConnection } from "./connection-checkbox-list";

type StoredDefault = { connection_ids: string[]; enforce: boolean };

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
  return level === "organization" ? (
    <OrganizationDefault packageId={packageId} canWrite={canWrite} existingOnly={existingOnly} />
  ) : (
    <SpaceDefault packageId={packageId} existingOnly={existingOnly} />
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
  const organization = useOrgIntegrationDefault(packageId, own && !inPersonalSpace);
  const { data: connections, isLoading: connectionsLoading } = useIntegrationConnections(packageId);
  const { data: pins } = useIntegrationPins(packageId);
  const { data: consumingAgents } = useAgentsConsumingIntegration(packageId);
  const write = useSaveIntegrationDefault(packageId, "space");

  const stored: StoredDefault | null = inForce.data ?? null;
  // The organization's default reaching this space: the one in force, or the one its own replaces.
  const organizationValue = !own
    ? stored
    : inPersonalSpace
      ? null
      : orgDefaultOf(organization.data);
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
  const describe = (value: StoredDefault) =>
    describeDefault(t, value, connections ?? [], t("integration.admin.unavailableConnection"));
  const organizationText =
    own &&
    organizationValue &&
    organizationValueNote(t, {
      own: stored,
      inherited: organizationValue,
      inheritedLabel: describe(organizationValue),
      same: sameDefault,
    });
  const note = organizationText ? (
    <OrganizationValueNote
      text={organizationText}
      onReset={() => write.mutate(null)}
      disabled={write.isPending}
    />
  ) : (
    stored &&
    !own && (
      <Badge variant="secondary" data-testid="org-default-inherited">
        {t("integration.admin.pinManagement.inherited")}
      </Badge>
    )
  );

  return (
    <DefaultForm
      level="space"
      canWrite
      stored={stored}
      loading={inForce.isLoading || connectionsLoading || organization.isLoading}
      error={inForce.isError}
      existingOnly={existingOnly}
      connections={connections?.filter((c) => c.shared_here)}
      offersChoice={!organizationValue}
      openPinAgents={openPinAgents}
      note={note}
      pending={write.isPending}
      save={async (value) => {
        await write.mutateAsync(value);
        await inForce.refetch();
      }}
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
      <p className="text-muted-foreground text-sm" data-testid="org-default-unreadable">
        {t("integration.admin.orgPin.noTeamSpace")}
      </p>
    );
  }
  const stored = orgDefaultOf(read.data);
  const connections = read.data?.connections ?? [];
  const overrides = read.data?.overrides ?? [];
  const describe = (value: StoredDefault, missing: string) =>
    describeDefault(t, value, connections, missing);
  return (
    <DefaultForm
      level="organization"
      canWrite={canWrite}
      stored={stored}
      loading={read.isLoading}
      error={read.isError}
      existingOnly={existingOnly}
      connections={read.data?.connections}
      offersChoice
      openPinAgents={[]}
      note={
        overrides.length > 0 && (
          <OverridesPill
            type="integration"
            overrides={overrides}
            organization={{
              value: stored,
              label: stored
                ? describe(stored, t("integration.admin.unavailableConnection"))
                : t("integration.admin.orgPin.none"),
            }}
            // A space's own default may name a connection shared with that space alone.
            format={(value) =>
              describe(value as StoredDefault, t("integration.admin.orgPin.spaceConnection"))
            }
            same={(a, b) => sameDefault(a as StoredDefault, b as StoredDefault | null)}
            reset={reset}
          />
        )
      }
      pending={write.isPending}
      save={async (value) => {
        await write.mutateAsync(value);
        await read.refetch();
      }}
    />
  );
}

/** The organization's default in its read, `null` while it sets none (or the read is not there). */
function orgDefaultOf(
  read: { connection_ids: string[] | null; enforce: boolean } | null | undefined,
): StoredDefault | null {
  return read?.connection_ids
    ? { connection_ids: read.connection_ids, enforce: read.enforce }
    : null;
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
  const mode = t(`integration.admin.orgDefault.connection.${value.enforce ? "forced" : "default"}`);
  return `${names} · ${mode}`;
}

/** The consequence sentences, by level; the setting's own words are the same at both. */
const WORDING = {
  space: {
    unavailable: "integration.admin.orgDefault.unavailableWarning",
    clears: "integration.admin.orgDefault.clearsMemberChoices",
    noConnection: "integration.admin.orgDefault.noPinnableConnections",
  },
  organization: {
    unavailable: "integration.admin.orgDefault.organization.unavailableWarning",
    clears: "integration.admin.orgDefault.organization.clearsMemberChoices",
    noConnection: "integration.admin.orgPin.noPinnableConnections",
  },
} as const;

/** The one editor of a default, at either level: its usage mode beside the connections it names. */
function DefaultForm({
  level,
  canWrite,
  stored,
  loading,
  error,
  existingOnly,
  connections,
  offersChoice,
  openPinAgents,
  note,
  pending,
  save,
}: {
  level: SettingLevel;
  canWrite: boolean;
  /** The default the level holds (or inherits), `null` for none. */
  stored: StoredDefault | null;
  loading: boolean;
  error: boolean;
  /** No authentication method left: shown only while a default is stored, so it can be removed. */
  existingOnly: boolean;
  connections: readonly PinnableConnection[] | undefined;
  /** « Connexion choisie par l’utilisateur »: not in a team space the organization's default reaches. */
  offersChoice: boolean;
  openPinAgents: readonly string[];
  note: ReactNode;
  pending: boolean;
  save: (value: StoredDefault | null) => Promise<void>;
}) {
  const { t } = useTranslation("settings");
  const wording = WORDING[level];
  const shared = connections ?? [];
  const sharedIds = shared.map((c) => c.id);
  const storedIds = stored?.connection_ids ?? [];
  // Stored members no longer shared are named apart: every run falling back on
  // them is refused. Until the list loads, every member would read as unavailable.
  const unavailableIds = connections ? unavailableConnectionIds(storedIds, sharedIds) : [];

  const draft = useSettingDraft(defaultDraft(stored));
  const connectionIds = keepAvailable(draft.value.connection_ids, sharedIds);
  const mode = draft.value.mode;
  const disabled = loading || error || pending || !canWrite;
  const modeLocked = !!stored && connectionIds.length === 0;
  const forcedLocked = openPinAgents.length > 0 && mode !== "forced";
  const edit = (nextIds: string[], nextMode: typeof mode) =>
    draft.set({ connection_ids: nextIds, mode: nextMode });
  const onSave = async () => {
    const sent = draft.value;
    await save(defaultToSave(sent));
    draft.accept(sent);
  };

  if (existingOnly && !loading && !error && !stored) return null;

  return (
    <div className="flex flex-col gap-4" data-testid="integration-default-section">
      {unavailableIds.length > 0 && (
        <Alert
          variant="warning"
          data-testid="org-default-unavailable-warning"
          action={
            canWrite && (
              <Button
                size="sm"
                variant="outline"
                disabled={pending}
                onClick={() => edit(connectionIds, mode)}
                data-testid="org-default-drop-unavailable"
              >
                {t("integration.admin.orgDefault.dropUnavailable", {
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
        // The two columns below: a usage select, and the connections it names.
        <div className="grid items-start gap-6 md:grid-cols-2" aria-hidden>
          {[0, 1].map((i) => (
            <div key={i} className="min-w-0">
              <div className="mb-3 flex h-5 items-center">
                <Skeleton className="h-3.5 w-32" />
              </div>
              <Skeleton className="h-10 w-full" />
            </div>
          ))}
        </div>
      ) : (
        <div className="grid items-start gap-6 md:grid-cols-2">
          <div className="min-w-0">
            <p id="org-default-usage-label" className="mb-3 text-sm font-medium">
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
              aria-labelledby="org-default-usage-label"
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
            {note && <div className="mt-1.5 text-sm">{note}</div>}
            {(mode === "forced" || stored?.enforce === true) && (
              <p
                className="text-muted-foreground mt-1 text-sm"
                data-testid="org-default-clears-choices"
              >
                {t(wording.clears)}
              </p>
            )}
            {shared.length === 0 ? (
              <p className="text-muted-foreground text-xs italic">{t(wording.noConnection)}</p>
            ) : modeLocked ? (
              <p className="text-muted-foreground text-xs" data-testid="org-default-mode-locked">
                {t("integration.admin.orgDefault.pickBeforeMode")}
              </p>
            ) : null}
            {shared.length > 0 && forcedLocked && (
              <p className="text-muted-foreground text-xs" data-testid="org-default-forced-locked">
                {t("integration.admin.orgDefault.forcedNeedsClosedPins", {
                  agents: openPinAgents.join(", "),
                })}
              </p>
            )}
          </div>
          {shared.length > 0 && mode !== "choice" ? (
            <div className="min-w-0">
              <p id="org-default-connections-label" className="mb-3 text-sm font-medium">
                {t(`integration.admin.orgDefault.connection.${mode}`)}
              </p>
              <ConnectionCheckboxList
                idPrefix="org-default-pick"
                aria-labelledby="org-default-connections-label"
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
      {mode !== "choice" && connectionIds.length === 0 && (
        <p className="text-muted-foreground text-xs">
          {t("integration.admin.orgDefault.pickBeforeMode")}
        </p>
      )}
      <ManualSave
        dirty={draft.dirty}
        saveDisabled={loading || error || (mode !== "choice" && connectionIds.length === 0)}
        onSave={onSave}
        onDiscard={draft.reset}
      />
    </div>
  );
}
