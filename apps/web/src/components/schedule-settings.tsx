// SPDX-License-Identifier: Apache-2.0

/**
 * A schedule's Paramètres tab: the agent settings' rail, with one explicit Save. The sections
 * edit one draft, and Save sends it as a single `PATCH /api/schedules/{id}` carrying the changed
 * keys only (absent keys are left as stored).
 *
 * The server re-checks an armed schedule's connections on every write, so a save may be refused
 * over them (`409 missing_integration_connection`): the toast says so and leads to Connexions,
 * where the refusal's candidates are the choice for another actor's connections.
 */

import { useState } from "react";
import { Link, useNavigate } from "react-router";
import { ArrowRight, Lock, Pause, Play, Trash2, Unplug } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { AgentMessageDeclaration } from "@appstrate/core/agent-message";
import type { ScheduleWireDto } from "@appstrate/shared-types";
import { ApiError } from "../api/errors";
import { Button } from "@appstrate/ui/components/button";
import { Input } from "@appstrate/ui/components/input";
import { PageActionsMenu } from "./page-actions-menu";
import { toastScheduleConnectionChoice } from "../lib/mutation-error";
import { SettingsHeading } from "./settings/settings-heading";
import { SettingsRailView } from "./settings/settings-rail-view";
import { SettingRow } from "./settings/setting-row";
import { RoleLimitNotice } from "./role-limit-notice";
import { ActorSelect } from "./actor-select";
import { PackageVersionSelect } from "./package-version-select";
import { RunOverridesPanel } from "./run-overrides-panel";
import { PackageIcon } from "./package-icon";
import { AgentIntegrationsBlock } from "./package-detail/agent-integrations-block";
import { InputFieldRow } from "./settings/input-field-row";
import { ScheduleActorConnectionChoice } from "./schedule-actor-connection-choice";
import { ScheduleConnectionAnswer } from "./schedule-connection-answer";
import { ScheduleMessageControl } from "./schedule-message-control";
import { useAgentConnectionReadiness } from "../hooks/use-integrations";
import { useActorName } from "../hooks/use-actor-name";
import { useStudioPath } from "../hooks/use-scope";
import { scheduleRest, packageRest } from "../lib/addresses";
import { ManualSave } from "./settings/manual-save";
import { EmptyState, ErrorState } from "./page-states";
import { SettingsSkeleton } from "./loading-skeletons";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { isQueryInFlight } from "../lib/query-state";
import { FrequencyComposer } from "./frequency-composer";
import { NoAccessState } from "./route-gate";
import { useAuth } from "../hooks/use-auth";
import { usePermissions } from "../hooks/use-permissions";
import { scheduleMenuActions } from "../lib/schedule-governance";
import { useCanWriteSchedule } from "../hooks/use-can-write-schedule";
import { useAgents, usePackageDetail } from "../hooks/use-packages";
import { useScheduleFormDeps, useUpdateSchedule } from "../hooks/use-schedules";
import {
  changedInputValues,
  formatInputValue,
  hasInputFields,
  initialInputValues,
} from "../lib/agent-input";
import { authorDefaults, getOrderedKeys } from "@appstrate/core/form";
import { useSchemaFormLabels } from "../hooks/use-schema-form-labels";
import { useUploadClient } from "../hooks/use-upload";
import { type ConnectionChoice, scheduleConnectionChoices } from "../lib/connection-choice";
import { withConnectionOverride } from "../lib/connection-set";
import {
  type ActorValue,
  type RunOverridesValue,
  type ScheduleDraft,
  sameActor,
  scheduleUpdatePayload,
} from "../lib/schedule-payload";
import { VERSION_PUBLISHED } from "../lib/version-selector";
import {
  SCHEDULE_SETTINGS_SECTIONS as SECTIONS,
  type ScheduleSettingsSection,
  scheduleSettingsHref,
  scheduleVersionOptions,
  VERSION_INHERIT,
} from "../lib/schedule-options";

const SECTION_IDS: readonly string[] = SECTIONS.map((section) => section.id);

/** What changing a schedule asks of the role. */
const SCHEDULES_WRITE = ["schedules:write"];

type Schedule = ScheduleWireDto & { etag?: string | null };
type Deps = NonNullable<ReturnType<typeof useScheduleFormDeps>["deps"]>;

/** Who the schedule runs as, as stored. */
function storedActor(schedule: Schedule): ActorValue {
  return { userId: schedule.userId ?? undefined, endUserId: schedule.endUserId ?? undefined };
}

/** The version a fire runs: inherit is the latest published one, never the draft. */
function firedVersion(versionOverride: string | null | undefined): string {
  return versionOverride ?? VERSION_PUBLISHED;
}

function useIsViewer(actor: ActorValue): boolean {
  const { user } = useAuth();
  return !!user && sameActor(actor, { userId: user.id });
}

/**
 * What the fires run at `version`: the integrations it declares, with their `required` flag, and the
 * message it takes (`null` for none, `undefined` for a version that could not be read).
 */
function useFiredFacts(packageId: string, version: string) {
  const detail = usePackageDetail("agent", packageId, { version });
  return {
    integrations: detail.data?.dependencies.integrations,
    message: detail.data?.message,
    agentName: detail.data?.display_name ?? packageId,
    ready: !detail.isLoading,
  };
}

/**
 * The detail page's deeds: enable/disable as its primary button, delete in the menu. The write
 * is held here rather than by a menu item, which would unmount with the menu and leave its
 * refusal unsaid.
 */
export function ScheduleActionsMenu({
  schedule,
  onDelete,
  deletePending,
}: {
  schedule: Schedule;
  onDelete: () => void;
  deletePending: boolean;
}) {
  const { t } = useTranslation(["agents"]);
  const { can } = usePermissions();
  const toggle = useUpdateSchedule();
  const governs = useCanWriteSchedule(schedule);
  const offered = scheduleMenuActions({
    write: can("schedules:write"),
    delete: can("schedules:delete"),
    governs,
  });
  // A write names no connection it does not mean to, but waits on what the fires run.
  const { ready } = useFiredFacts(schedule.packageId, firedVersion(schedule.version_override));
  if (!offered.toggle && !offered.delete) return null;
  return (
    <PageActionsMenu
      primary={{
        id: "toggle",
        label: schedule.enabled ? t("schedule.disable") : t("schedule.enable"),
        icon: schedule.enabled ? Pause : Play,
        onSelect: () =>
          schedule.etag &&
          toggle.mutate(
            {
              id: schedule.id,
              etag: schedule.etag,
              spaceId: schedule.spaceId,
              enabled: !schedule.enabled,
            },
            { onError: (err) => toastScheduleConnectionChoice(err) },
          ),
        disabled: !schedule.etag || toggle.isPending || !ready,
        hidden: !offered.toggle,
      }}
      actions={[
        {
          id: "delete",
          label: t("common:btn.delete"),
          icon: Trash2,
          onSelect: onDelete,
          disabled: deletePending,
          destructive: true,
          hidden: !offered.delete,
        },
      ]}
    />
  );
}

export function ScheduleSettings({ schedule }: { schedule: Schedule }) {
  const { t } = useTranslation(["agents", "common"]);
  const { can } = usePermissions();
  const governs = useCanWriteSchedule(schedule);
  const mayWrite = can("schedules:write") && governs;

  return (
    <SettingsRailView
      param="scheduleSettings"
      // One draft spans every section: switching sections never leaves it.
      definitionSections={SECTION_IDS}
      tab="settings"
      label={t("common:nav.settings")}
      groups={[
        {
          title: t("detail.settings.configurationGroup"),
          items: SECTIONS.map((section) => ({
            id: section.id,
            icon: section.icon,
            label: t(section.labelKey),
            locked: !mayWrite,
          })),
        },
      ]}
      resolve={(requested) => SECTIONS.find((s) => s.id === requested)?.id ?? SECTIONS[0].id}
    >
      {({ active }) => (
        <ScheduleSettingsPanel schedule={schedule} section={active} mayWrite={mayWrite} />
      )}
    </SettingsRailView>
  );
}

/** What a save was refused over connections: for whom, the choices, and the picks it was judged with. */
interface Refusal {
  actor: ActorValue;
  choices: ConnectionChoice[];
  submitted: Record<string, string[]>;
}

/** What every section reads and edits: the schedule, and the draft over it. */
interface SectionProps {
  schedule: Schedule;
  draft: ScheduleDraft;
  edit: (next: ScheduleDraft) => void;
  /** The version the fires will run once the draft is saved. */
  version: string | null;
}

function ScheduleSettingsPanel({
  schedule: latest,
  section,
  mayWrite,
}: {
  schedule: Schedule;
  section: ScheduleSettingsSection;
  mayWrite: boolean;
}) {
  const { t } = useTranslation(["agents", "common"]);
  const { can } = usePermissions();
  const navigate = useNavigate();
  const studio = useStudioPath();
  const active = SECTIONS.find((s) => s.id === section) ?? SECTIONS[0];
  const update = useUpdateSchedule();
  const [editor, setEditor] = useState<{ base: Schedule | null; draft: ScheduleDraft }>({
    base: null,
    draft: {},
  });
  const { draft } = editor;
  const schedule = editor.base ?? latest;
  const [conflict, setConflict] = useState(false);
  // What the last save was refused over, for the actor it was judged for.
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const stored = storedActor(schedule);
  const version =
    draft.versionOverride !== undefined ? draft.versionOverride : schedule.version_override;
  const facts = useFiredFacts(schedule.packageId, firedVersion(version));
  // Read alongside the facts, not once the section mounts: the agent-bound sections wait for it
  // under the same skeleton.
  const formDeps = useScheduleFormDeps(schedule.packageId);
  const agentBound =
    active.id !== "general" && active.id !== "recurrence" && active.id !== "identity";
  const formDepsSettled = !agentBound || !!formDeps.deps || !!formDeps.error || formDeps.denied;

  // An edit back to what is stored is no edit; a new actor drops the picks made for the old one.
  const edit = (next: ScheduleDraft) =>
    setEditor((prev) => {
      const merged = { ...prev.draft, ...next };
      if (next.name !== undefined && next.name === (schedule.name ?? "")) delete merged.name;
      if (next.cron !== undefined && next.cron === schedule.cron_expression) delete merged.cron;
      if (next.timezone !== undefined && next.timezone === schedule.timezone)
        delete merged.timezone;
      if (
        next.versionOverride !== undefined &&
        next.versionOverride === (schedule.version_override ?? null)
      ) {
        delete merged.versionOverride;
      }
      if (next.message !== undefined && next.message === (schedule.message?.text ?? ""))
        delete merged.message;
      if (next.actor !== undefined) {
        delete merged.picks;
        if (sameActor(next.actor, stored)) delete merged.actor;
      }
      return { draft: merged, base: Object.keys(merged).length > 0 ? (prev.base ?? latest) : null };
    });

  const inputWrapper = formDeps.deps?.inputWrapper;
  const body = scheduleUpdatePayload({
    stored: {
      actor: stored,
      versionOverride: schedule.version_override ?? null,
      picks: schedule.connection_overrides ?? null,
    },
    draft: {
      ...draft,
      input:
        draft.input && inputWrapper
          ? changedInputValues(inputWrapper, inputWrapper, draft.input)
          : undefined,
    },
    declared: facts.integrations?.map((i) => i.id),
  });
  const dirty = Object.keys(body).length > 0;
  const takes = facts.message === undefined ? formDeps.deps?.message : facts.message;
  const message = draft.message ?? schedule.message?.text ?? "";
  // As the server judges it: with a save that changes the message, the parameters or the version.
  const waits =
    ("message" in body || "input" in body || "version_override" in body) &&
    (message.trim()
      ? takes === null && t("schedule.messageNotTaken")
      : takes?.required && t("common:apiError.message_required"));
  const discard = () => {
    setEditor({ base: null, draft: {} });
    setConflict(false);
    setRefusal(null);
  };
  // A refusal rethrows so "save and leave" does not leave over an unsaved draft.
  const save = async () => {
    try {
      if (!schedule.etag || conflict) return;
      await update.mutateAsync({
        id: schedule.id,
        etag: schedule.etag,
        spaceId: schedule.spaceId,
        ...body,
      });
    } catch (err) {
      if (err instanceof ApiError && err.status === 412) setConflict(true);
      const choices = scheduleConnectionChoices(err);
      if (choices.length > 0) {
        setRefusal({
          actor: draft.actor ?? stored,
          choices,
          submitted: body.connection_overrides ?? schedule.connection_overrides ?? {},
        });
      }
      if (err instanceof Error) {
        toastScheduleConnectionChoice(err, {
          label: t("schedule.settings.chooseConnections"),
          onClick: () =>
            navigate(scheduleSettingsHref(studio(scheduleRest(schedule.id)), "connections")),
        });
      }
      throw err;
    }
    discard();
  };

  return (
    <section className="min-w-0 p-6">
      <SettingsHeading title={t(active.labelKey)} description={t(active.descriptionKey)} />
      {/* Same tabs and sections for every role: what a role does not allow
          is said where the controls would be. */}
      {!mayWrite ? (
        can("schedules:write") ? (
          <RoleLimitNotice>{t("schedule.memberGoverned")}</RoleLimitNotice>
        ) : (
          <RoleLimitNotice
            refusal={{ refusal: "agents:schedule.settings.roleLimit", needs: SCHEDULES_WRITE }}
          />
        )
      ) : facts.ready && formDepsSettled ? (
        <>
          <SectionBody
            section={active.id}
            schedule={schedule}
            draft={draft}
            edit={edit}
            version={version ?? null}
            formDeps={formDeps}
            facts={facts}
            message={message}
            takes={takes ?? null}
            refusal={refusal}
          />
          {/* Its own section says it on the field. */}
          {waits && active.id !== "inputs" && (
            <div role="alert" className="flex items-center gap-2 text-sm">
              <span>{waits}</span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() =>
                  navigate(scheduleSettingsHref(studio(scheduleRest(schedule.id)), "inputs"))
                }
              >
                {t("schedule.settings.openMessage")}
              </Button>
            </div>
          )}
          {conflict && (
            <div role="alert" className="flex items-center gap-2 text-sm">
              <span>{t("common:apiError.precondition_failed")}</span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={!latest.etag || latest.etag === schedule.etag}
                onClick={() => {
                  setEditor((prev) => ({ ...prev, base: latest }));
                  setConflict(false);
                }}
              >
                {t("schedule.reviewChanges")}
              </Button>
            </div>
          )}
          <ManualSave
            dirty={dirty}
            saveDisabled={!schedule.etag || conflict || !!waits}
            onSave={save}
            onDiscard={discard}
          />
        </>
      ) : (
        <SettingsSkeleton />
      )}
    </section>
  );
}

interface BodyProps extends SectionProps {
  formDeps: ReturnType<typeof useScheduleFormDeps>;
  facts: ReturnType<typeof useFiredFacts>;
  /** The text of its message, as edited. */
  message: string;
  /** The message the fires' version takes. */
  takes: AgentMessageDeclaration | null;
  refusal: Refusal | null;
}

function SectionBody({ section, ...props }: BodyProps & { section: ScheduleSettingsSection }) {
  if (section === "general") return <GeneralSection {...props} />;
  if (section === "recurrence") return <RecurrenceSection {...props} />;
  if (section === "identity") return <IdentitySection {...props} />;
  return <AgentBoundSection section={section} {...props} />;
}

// ─── Général ─────────────────────────────────────────────

function GeneralSection({ schedule, draft, edit }: SectionProps) {
  const studio = useStudioPath();
  const { t } = useTranslation(["agents"]);
  const agentsQuery = useAgents();
  const agent = agentsQuery.data?.find((a) => a.id === schedule.packageId);
  const agentPending = isQueryInFlight(agentsQuery);
  return (
    <>
      <SettingRow label={t("schedule.name")}>
        <Input
          value={draft.name ?? schedule.name ?? ""}
          placeholder={t("schedule.namePlaceholder")}
          aria-label={t("schedule.name")}
          onChange={(e) => edit({ name: e.target.value })}
        />
      </SettingRow>
      <SettingRow label={t("schedule.agent")} description={t("schedule.settings.agentHint")}>
        {/* The agent's identity, as its own Général previews it. */}
        <Link
          to={studio(packageRest("agent", schedule.packageId))}
          className="border-border bg-muted/40 hover:bg-muted flex w-full items-center gap-3 rounded-lg border p-3 transition-colors"
        >
          {agentPending ? (
            <>
              <Skeleton className="size-11 shrink-0 rounded-xl" />
              <span className="min-w-0 flex-1">
                <Skeleton className="h-4 w-32" />
                <Skeleton className="mt-1.5 h-3 w-48 max-w-full" />
              </span>
            </>
          ) : (
            <>
              <PackageIcon
                type="agent"
                id={schedule.packageId}
                name={agent?.display_name}
                icon={agent?.icon}
                color={agent?.color}
                className="size-11 rounded-xl"
              />
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium">
                  {agent?.display_name || schedule.packageId}
                </span>
                {agent?.description && (
                  <span className="text-muted-foreground block truncate text-xs">
                    {agent.description}
                  </span>
                )}
              </span>
            </>
          )}
          <ArrowRight className="text-muted-foreground size-4 shrink-0" aria-hidden />
        </Link>
      </SettingRow>
    </>
  );
}

// ─── Récurrence ──────────────────────────────────────────

function RecurrenceSection({ schedule, draft, edit }: SectionProps) {
  // A rhythm is composed field by field (a number typed, a day ticked): the composer reports it
  // once it is complete.
  return (
    <FrequencyComposer
      cron={draft.cron ?? schedule.cron_expression}
      timezone={draft.timezone ?? schedule.timezone}
      onChange={(next) => next && edit({ cron: next })}
      onTimezoneChange={(timezone) => edit({ timezone })}
    />
  );
}

// ─── Identité ────────────────────────────────────────────

function IdentitySection({ schedule, draft, edit }: SectionProps) {
  const { t } = useTranslation(["agents"]);
  const stored = storedActor(schedule);
  return (
    <SettingRow label={t("schedule.actorTitle")} description={t("schedule.actorHint")}>
      <ActorSelect
        value={draft.actor ?? stored}
        onChange={(next) => edit({ actor: next ?? stored })}
      />
    </SettingRow>
  );
}

// ─── Sections that read the agent ────────────────────────

function AgentBoundSection({
  section,
  ...props
}: BodyProps & { section: "inputs" | "execution" | "connections" }) {
  const { error, denied, deps } = props.formDeps;
  if (error) return <ErrorState error={error} />;
  if (denied) return <NoAccessState />;
  if (!deps) return <SettingsSkeleton />;
  // Keyed on the schedule: each section seeds its local state once.
  if (section === "inputs") return <InputsSection key={props.schedule.id} deps={deps} {...props} />;
  if (section === "execution")
    return <ExecutionSection key={props.schedule.id} deps={deps} {...props} />;
  return <ConnectionsSection {...props} />;
}

// ─── Entrées ─────────────────────────────────────────────

function InputsSection({
  schedule,
  draft,
  edit,
  deps,
  facts,
  message,
  takes,
}: BodyProps & { deps: Deps }) {
  const { t } = useTranslation(["agents"]);
  const labels = useSchemaFormLabels();
  const upload = useUploadClient();
  const wrapper = deps.inputWrapper;
  // The schedule's frozen values over the agent's resolved ones, minus every locked field; only
  // what differs from the agent is sent back, so a later change of the agent's stored value
  // still reaches every fire.
  const values = draft.input ?? initialInputValues(wrapper, wrapper, schedule.input ?? undefined);

  if (deps.hasFileInputs) {
    return <p className="text-muted-foreground text-sm">{t("schedule.fileInputBlocked")}</p>;
  }
  const messageShown = takes !== null || message.trim() !== "";
  if (!messageShown && !hasInputFields(wrapper)) {
    return <p className="text-muted-foreground text-sm">{t("detail.emptyConfig")}</p>;
  }
  const defaults = authorDefaults(wrapper.schema);
  return (
    <div className="flex flex-col gap-4">
      {messageShown && (
        <ScheduleMessageControl
          takes={takes}
          agentName={facts.agentName}
          text={message}
          onChange={(next) => edit({ message: next })}
        />
      )}
      {getOrderedKeys(wrapper.schema, wrapper.property_order).map((key) => {
        // A field the agent locks is the agent's value at every fire.
        const locked = wrapper.locked_fields.includes(key);
        const agentValue = wrapper.values[key] ?? defaults[key];
        return (
          <InputFieldRow
            key={key}
            fieldKey={key}
            wrapper={wrapper}
            value={locked ? agentValue : values[key]}
            disabled={locked}
            labels={labels}
            upload={upload}
            onValueChange={(next) => {
              const out = { ...values };
              if (next === undefined) delete out[key];
              else out[key] = next;
              edit({ input: out });
            }}
            hint={
              locked ? (
                <>
                  <Lock className="size-3.5" aria-hidden />
                  {t("schedule.settings.lockedByAgent")}
                </>
              ) : agentValue !== undefined &&
                JSON.stringify(values[key]) !== JSON.stringify(agentValue) ? (
                // Said only when this schedule replaces the agent's value.
                t("schedule.settings.agentValue", { value: formatInputValue(agentValue) })
              ) : undefined
            }
          />
        );
      })}
    </div>
  );
}

// ─── Exécution ───────────────────────────────────────────

function storedOverrides(schedule: Schedule): RunOverridesValue {
  return {
    ...(schedule.model_id_override ? { model_id_override: schedule.model_id_override } : {}),
    ...(schedule.generation_config_override
      ? { generation_config_override: schedule.generation_config_override }
      : {}),
  };
}

function ExecutionSection({ schedule, draft, edit, version, deps }: BodyProps & { deps: Deps }) {
  const { t } = useTranslation(["agents"]);
  const storedVersion = schedule.version_override ?? VERSION_INHERIT;
  const shown = version ?? VERSION_INHERIT;

  return (
    <>
      <SettingRow
        label={t("run.overrides.versionLabel")}
        description={t("schedule.settings.versionHint")}
      >
        <PackageVersionSelect
          type="agent"
          packageId={schedule.packageId}
          value={shown}
          // Only a real change is sent: naming the working copy is an author's
          // act the route judges (403 `draft_not_writable`), and echoing the
          // stored value back would claim it for whoever touched the select.
          onChange={(next) =>
            next !== shown && edit({ versionOverride: next === VERSION_INHERIT ? null : next })
          }
          leadingOptions={scheduleVersionOptions(t, {
            draftOffered: deps.homeWritable || shown === "draft" || storedVersion === "draft",
          })}
        />
      </SettingRow>
      <RunOverridesPanel
        layout="settings"
        scheduled
        packageId={schedule.packageId}
        persistedModelId={deps.persistedModelId}
        persistedGenerationConfig={deps.persistedGenerationConfig}
        value={draft.overrides ?? storedOverrides(schedule)}
        onChange={(next) => edit({ overrides: next })}
        version={firedVersion(version)}
      />
    </>
  );
}

// ─── Connexions ──────────────────────────────────────────

function ConnectionsSection({ schedule, draft, edit, version, facts, refusal }: BodyProps) {
  const { t } = useTranslation(["agents"]);
  const actor = draft.actor ?? storedActor(schedule);
  const integrations = facts.integrations;
  // After an actor move the stored picks name the previous identity's connections.
  const picks = draft.picks ?? (draft.actor ? {} : (schedule.connection_overrides ?? {}));
  const actorIsViewer = useIsViewer(actor);
  const scheduleId = schedule.dependency_overrides ? schedule.id : undefined;
  const readiness = useAgentConnectionReadiness(
    actorIsViewer || integrations?.length === 0 ? undefined : schedule.packageId,
    firedVersion(version),
    scheduleId,
  );
  const actorName = useActorName(actor);

  const pick = (
    integrationId: string,
    connectionIds: Parameters<typeof withConnectionOverride>[2],
  ) =>
    edit({
      picks:
        withConnectionOverride({ connection_overrides: picks }, integrationId, connectionIds)
          .connection_overrides ?? {},
    });

  if (!integrations) return <SettingsSkeleton rows={2} />;
  // A refusal is answered where the picks are: why each integration was refused, and the choice.
  if (refusal && sameActor(refusal.actor, actor)) {
    return (
      <ScheduleConnectionAnswer
        choices={refusal.choices}
        submitted={refusal.submitted}
        value={picks}
        integrations={integrations}
        actorName={actorName}
        onChange={pick}
      />
    );
  }
  const empty = (
    <EmptyState
      message={t("detail.emptyConnections")}
      hint={t("schedule.settings.noIntegrations")}
      icon={Unplug}
      compact
    />
  );
  if (integrations.length === 0) return empty;
  if (!actorIsViewer && isQueryInFlight(readiness)) return <SettingsSkeleton rows={2} />;
  if (!actorIsViewer && readiness.isError) return <ErrorState error={readiness.error} compact />;
  return actorIsViewer ? (
    <AgentIntegrationsBlock
      entries={integrations}
      agentPackageId={schedule.packageId}
      scheduleOverrides={{
        value: picks,
        onChange: pick,
        version: firedVersion(version),
        scheduleId,
      }}
      empty={empty}
    />
  ) : (
    <ScheduleActorConnectionChoice
      choices={[]}
      shared={readiness.data ? { entries: readiness.data.integrations, actor } : undefined}
      integrations={integrations}
      value={picks}
      onChange={pick}
    />
  );
}
