// SPDX-License-Identifier: Apache-2.0

/**
 * Creating a schedule, as a modal: the agent, a name, when it fires, what the agent is told and
 * its inputs, with what may decide whether it can be created folded away (who it runs as,
 * the version, the model, the connections). Mounted by whoever offers it, while open.
 */

import { PendingButton } from "@/components/app-ui/pending-button";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router";
import { isBlankMessage } from "@appstrate/core/agent-message";
import type { ScheduleWireDto } from "@appstrate/shared-types";
import { Button } from "@appstrate/ui/components/button";
import { Field, FieldDescription, FieldGroup } from "@appstrate/ui/components/field";
import { FormItem } from "@/components/app-ui/form-item";
import { Input } from "@appstrate/ui/components/input";
import { Label } from "@appstrate/ui/components/label";
import { OptionSelect } from "@/components/app-ui/option-select";
import { Modal } from "./modal";
import { ActorSelect } from "./actor-select";
import { AdvancedSection } from "./advanced-section";
import { AgentInputForm } from "./agent-input-form";
import { FrequencyComposer } from "./frequency-composer";
import { AgentVersionField } from "./package-version-select";
import { RunOverridesPanel } from "./run-overrides-panel";
import { ScheduleActorConnectionChoice } from "./schedule-actor-connection-choice";
import { ScheduleConnectionAnswer } from "./schedule-connection-answer";
import { ScheduleMessageControl } from "./schedule-message-control";
import { ErrorState } from "./page-states";
import { SettingsSkeleton } from "./loading-skeletons";
import { NoAccessState } from "./route-gate";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { isQueryInFlight } from "../lib/query-state";
import { useActorName } from "../hooks/use-actor-name";
import { useAuth } from "../hooks/use-auth";
import { useAgents, usePackageDetail } from "../hooks/use-packages";
import { useAgentConnectionReadiness } from "../hooks/use-integrations";
import { useCreateSchedule, useScheduleFormDeps } from "../hooks/use-schedules";
import {
  changedInputValues,
  hasInputFields,
  initialInputValues,
  withoutEmptied,
} from "../lib/agent-input";
import {
  type SubmittedPicks,
  picksAfterActorChange,
  refusalForActor,
  scheduleConnectionChoices,
  withConnectionPickAs,
} from "../lib/connection-choice";
import type { ConnectionSet } from "../lib/connection-set";
import {
  type ActorValue,
  type RunOverridesValue,
  sameActor,
  scheduleCreatePayload,
} from "../lib/schedule-payload";
import { scheduleVersionOptions, VERSION_INHERIT } from "../lib/schedule-options";
import { scheduleRest } from "../lib/addresses";
import { VERSION_PUBLISHED } from "../lib/version-selector";
import { useStudioPath } from "../hooks/use-scope";

/** A new schedule's first rhythm: every day at 9, in UTC. */
const DEFAULT_CRON = "0 9 * * *";
const DEFAULT_TIMEZONE = "UTC";

/** `initialAgentId` is the agent to preselect, none for the first of the list. */
export function NewScheduleModal({
  initialAgentId,
  onClose,
}: {
  initialAgentId?: string;
  onClose: () => void;
}) {
  const { t } = useTranslation(["agents"]);
  const navigate = useNavigate();
  const studio = useStudioPath();
  return (
    <Modal
      inSpace
      onClose={onClose}
      title={t("schedule.titleNew")}
      className="max-h-[90svh] overflow-y-auto sm:max-w-xl"
    >
      <NewScheduleForm
        initialAgentId={initialAgentId}
        onCancel={onClose}
        onCreated={(schedule) => navigate(studio(scheduleRest(schedule.id)))}
      />
    </Modal>
  );
}

/** The form itself. */
function NewScheduleForm({
  initialAgentId,
  onCreated,
  onCancel,
}: {
  initialAgentId?: string;
  onCreated: (schedule: ScheduleWireDto) => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation(["agents"]);
  const agentsQuery = useAgents();
  const { data: agents } = agentsQuery;
  const agentsPending = isQueryInFlight(agentsQuery);
  const [picked, setPicked] = useState<string | undefined>(initialAgentId);
  // Held over the form, which starts again with each agent: the text stays.
  const [message, setMessage] = useState("");
  const agentId = picked ?? agents?.[0]?.id;
  if (!agentId && agentsQuery.isError) return <ErrorState error={agentsQuery.error} />;

  return (
    <div className="flex flex-col gap-5">
      <FormItem id="new-schedule-agent" label={t("schedule.agent")}>
        {agentsPending ? (
          <Skeleton className="h-10 w-full" />
        ) : (
          <OptionSelect
            value={agentId ?? ""}
            onValueChange={setPicked}
            options={(agents ?? []).map((agent) => ({
              value: agent.id,
              label: agent.display_name ?? agent.id,
            }))}
          />
        )}
      </FormItem>
      {agentsPending ? (
        <SettingsSkeleton />
      ) : agentId ? (
        // A new agent, a new form: its inputs and connections are another agent's.
        <ScheduleFields
          key={agentId}
          agentId={agentId}
          agentName={agents?.find(({ id }) => id === agentId)?.display_name ?? agentId}
          message={message}
          onMessageChange={setMessage}
          onCreated={onCreated}
          onCancel={onCancel}
        />
      ) : (
        agents && <p className="text-muted-foreground text-sm">{t("schedule.noAgent")}</p>
      )}
    </div>
  );
}

interface ScheduleFieldsProps {
  agentId: string;
  agentName: string;
  message: string;
  onMessageChange: (next: string) => void;
  onCreated: (schedule: ScheduleWireDto) => void;
  onCancel: () => void;
}

function ScheduleFields(props: ScheduleFieldsProps) {
  // The form seeds its inputs once: it waits for the agent detail, or a field
  // locked since would be seeded and refused (400 `locked_input_field`).
  const { deps, error, denied } = useScheduleFormDeps(props.agentId);
  if (error) return <ErrorState error={error} />;
  if (denied) return <NoAccessState />;
  if (!deps) return <SettingsSkeleton />;
  return <ScheduleFieldsReady deps={deps} {...props} />;
}

export function ScheduleFieldsReady({
  deps,
  agentId,
  agentName,
  message,
  onMessageChange,
  onCreated,
  onCancel,
}: ScheduleFieldsProps & {
  deps: NonNullable<ReturnType<typeof useScheduleFormDeps>["deps"]>;
}) {
  const { t } = useTranslation(["agents", "common"]);
  const { user } = useAuth();
  const create = useCreateSchedule(agentId);
  const wrapper = deps.inputWrapper;
  const [name, setName] = useState("");
  const [cron, setCron] = useState<string | null>(DEFAULT_CRON);
  const [timezone, setTimezone] = useState(DEFAULT_TIMEZONE);
  // Seeded from the agent's resolved values; only what differs is sent, so a
  // later change of the agent's own value still reaches every fire.
  const [values, setValues] = useState<Record<string, unknown>>(() =>
    initialInputValues(wrapper, wrapper, undefined),
  );
  // Who a fire runs as (`undefined`: the creator) and the overrides stored for it. One state:
  // the connection picks belong to the actor, so a write to either reads the other as it stands.
  const [{ actor, overrides }, setRun] = useState<{
    actor: ActorValue | undefined;
    overrides: RunOverridesValue;
  }>({ actor: undefined, overrides: {} });
  // `undefined`: inherit, the latest published version at every fire.
  const [versionOverride, setVersionOverride] = useState<string | undefined>();
  const [optionsOpen, setOptionsOpen] = useState(false);

  const creator: ActorValue | undefined = user ? { userId: user.id } : undefined;
  const runsAs = actor ?? creator;
  const runsAsViewer = !!user && sameActor(runsAs, { userId: user.id });
  const actorName = useActorName(runsAs);
  const firedVersion = versionOverride ?? VERSION_PUBLISHED;
  const fired = usePackageDetail("agent", agentId, { version: firedVersion });
  // Its `required` flags tell which integrations may run with "Aucune connexion".
  const firedIntegrations = fired.data?.dependencies.integrations;
  // An agent never published: as the draft the form is read from declares it.
  const takes = fired.data ? fired.data.message : deps.message;
  const written = !isBlankMessage({ text: message });
  const picks = overrides.connection_overrides ?? {};
  // The connections shared in the space, which a schedule run as another member may name.
  const readiness = useAgentConnectionReadiness(runsAsViewer ? undefined : agentId, firedVersion);

  // A scheduled fire cannot ask which connection to use: a refusal over it is answered here, in
  // the same write. It speaks for the identity it was sent for, stale once the actor moves.
  const [submitted, setSubmitted] = useState<SubmittedPicks | null>(null);
  const refused = refusalForActor(scheduleConnectionChoices(create.error), submitted, runsAs);

  const changeActor = (next: ActorValue | undefined) =>
    setRun((prev) => {
      const { connection_overrides: prevPicks, ...rest } = prev.overrides;
      const kept = picksAfterActorChange({
        picks: prevPicks,
        runsAs: prev.actor ?? creator,
        nextRunsAs: next ?? creator,
        stored: null,
      });
      return { actor: next, overrides: kept ? { ...rest, connection_overrides: kept } : rest };
    });
  const setConnectionPick = (integrationId: string, connectionIds: ConnectionSet) =>
    setRun((prev) => ({
      ...prev,
      overrides: withConnectionPickAs(prev.overrides, {
        pickedAs: runsAs,
        runsAs: prev.actor ?? creator,
        integrationId,
        connectionIds,
      }),
    }));

  const submit = () => {
    if (!cron) return;
    setSubmitted({ runsAs, picks });
    create.mutate(
      scheduleCreatePayload({
        overrides,
        declared: firedIntegrations?.map((i) => i.id),
        name,
        cron_expression: cron,
        timezone,
        message,
        input: changedInputValues(wrapper, wrapper, values),
        versionOverride,
        actor,
      }),
      { onSuccess: onCreated },
    );
  };

  if (deps.hasFileInputs) {
    return <p className="text-muted-foreground text-sm">{t("schedule.fileInputBlocked")}</p>;
  }

  return (
    <form
      className="flex flex-col gap-5"
      onBlur={() => setValues((held) => initialInputValues(wrapper, wrapper, withoutEmptied(held)))}
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <FieldGroup className="gap-5">
        <FormItem id="new-schedule-name" label={t("schedule.name")}>
          <Input
            value={name}
            placeholder={t("schedule.namePlaceholder")}
            onChange={(e) => setName(e.target.value)}
          />
        </FormItem>
      </FieldGroup>
      <FrequencyComposer
        cron={DEFAULT_CRON}
        timezone={timezone}
        onChange={setCron}
        onTimezoneChange={setTimezone}
      />
      {(takes || written) && (
        <ScheduleMessageControl
          takes={takes}
          agentName={agentName}
          text={message}
          onChange={onMessageChange}
        />
      )}
      {hasInputFields(wrapper) && (
        <Field>
          <Label>{t("schedule.inputTitle")}</Label>
          <AgentInputForm
            wrapper={wrapper}
            settings={wrapper}
            value={values}
            onChange={setValues}
          />
        </Field>
      )}
      {/* Open while a refusal speaks for this actor: answering it may mean changing them. */}
      <AdvancedSection
        title={t("schedule.optionsTitle")}
        open={optionsOpen || refused.length > 0}
        onOpenChange={setOptionsOpen}
        contentClassName="flex flex-col gap-4"
      >
        <Field>
          <Label>{t("schedule.actorTitle")}</Label>
          <ActorSelect
            value={actor}
            onChange={changeActor}
            placeholder={t("schedule.actorDefaultSelf")}
          />
          <FieldDescription>{t("schedule.actorHint")}</FieldDescription>
        </Field>
        <AgentVersionField
          packageId={agentId}
          label={t("run.overrides.versionLabel")}
          value={versionOverride ?? VERSION_INHERIT}
          onChange={(next) => setVersionOverride(next === VERSION_INHERIT ? undefined : next)}
          leadingOptions={scheduleVersionOptions(t, { draftOffered: deps.homeWritable })}
        />
        <RunOverridesPanel
          packageId={agentId}
          persistedModelId={deps.persistedModelId}
          persistedGenerationConfig={deps.persistedGenerationConfig}
          {...(runsAsViewer && firedIntegrations ? { agentIntegrations: firedIntegrations } : {})}
          value={overrides}
          onChange={(next) => setRun((prev) => ({ ...prev, overrides: next }))}
          onConnectionPick={setConnectionPick}
          version={firedVersion}
          scheduled
        />
        {/* Fires running as someone else: the panel's pickers would judge the viewer's
            connections. A refusal is answered below the options. */}
        {!runsAsViewer &&
          refused.length === 0 &&
          ((firedIntegrations?.length ?? 0) > 0 || Object.keys(picks).length > 0) && (
            <ScheduleActorConnectionChoice
              choices={[]}
              shared={
                readiness.data && runsAs
                  ? { entries: readiness.data.integrations, actor: runsAs }
                  : undefined
              }
              integrations={firedIntegrations ?? []}
              value={picks}
              onChange={setConnectionPick}
            />
          )}
      </AdvancedSection>
      {refused.length > 0 && (
        <ScheduleConnectionAnswer
          choices={refused}
          submitted={submitted?.picks ?? {}}
          value={picks}
          integrations={firedIntegrations ?? []}
          actorName={actorName}
          onChange={setConnectionPick}
        />
      )}
      <p className="text-muted-foreground text-xs">{t("schedule.newHint")}</p>
      {/* Held at the bottom of the scrolling dialog: on a laptop the form is
          taller than the window, and Créer should not wait below the fold. */}
      <div className="bg-background border-border sticky -bottom-6 z-10 -mx-6 -mb-6 flex justify-end gap-2 border-t px-6 py-4">
        <Button type="button" variant="outline" onClick={onCancel} disabled={create.isPending}>
          {t("btn.cancel")}
        </Button>
        <PendingButton
          type="submit"
          pending={create.isPending}
          // Until the version is read, whether it takes the text is not known.
          disabled={!cron || fired.isLoading || (takes ? takes.required && !written : written)}
        >
          {t("btn.create")}
        </PendingButton>
      </div>
    </form>
  );
}
