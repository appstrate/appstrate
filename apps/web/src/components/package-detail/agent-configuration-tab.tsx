// SPDX-License-Identifier: Apache-2.0

import { type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { Globe, Plus } from "lucide-react";
import type { AgentDetail } from "@appstrate/shared-types";
import { Button } from "@appstrate/ui/components/button";
import { Checkbox } from "@appstrate/ui/components/checkbox";
import { Label } from "@appstrate/ui/components/label";
import { OptionSelect } from "@/components/app-ui/option-select";
import { useSchemaFormLabels } from "../../hooks/use-schema-form-labels";
import { useUploadClient } from "../../hooks/use-upload";
import {
  useModels,
  useAgentModel,
  useSetAgentModel,
  type OrgModelInfo,
} from "../../hooks/use-models";
import { isModelPinUnavailable } from "../../lib/model-selectability";
import { ModelSelect } from "../model-select";
import {
  useProxies,
  useAgentProxy,
  useSetAgentProxy,
  type OrgProxyInfo,
} from "../../hooks/use-proxies";
import { useCanReach } from "../../hooks/use-can-reach";
import { usePermissions } from "../../hooks/use-permissions";
import { EmptyState } from "../page-states";
import { useSaveInputSettings } from "../../hooks/use-mutations";
import {
  useOrgPackageSettings,
  useRevertToOrganization,
  useUpdateOrgPackageSettings,
  type SpaceRevert,
} from "../../hooks/use-org-package-settings";
import { useAgentSpaceAction } from "../../hooks/use-agent-run-space";
import { useSettingDraft } from "../../hooks/use-setting-draft";
import { ManualSave } from "../settings/manual-save";
import { authorDefaults, getOrderedKeys, type SchemaWrapper } from "@appstrate/core/form";
import { formatInputValue, hasInputFields } from "../../lib/agent-input";
import {
  inputOverrides,
  modelOverrides,
  NO_PROXY,
  orgInputsBody,
  orgModelBody,
  orgProxyBody,
  ownInputsBody,
  proxyOverrides,
  type SpaceOverride,
} from "../../lib/org-package-settings";
import {
  reconcileModelGenerationSettings,
  type ModelGenerationSettings,
} from "@appstrate/core/model-generation";
import { JsonView } from "../json-view";
import { SettingsSkeleton } from "../loading-skeletons";
import { RoleLimitNotice } from "../role-limit-notice";
import { SettingRow, SettingsGroup } from "../settings/setting-row";
import { SaveFeedback } from "../settings/save-feedback";
import { InputFieldRow } from "../settings/input-field-row";
import { ModelGenerationFields } from "../model-generation-fields";
import { OverriddenIn, OverrideItem } from "./organization-overrides";

/**
 * The two levels a section is edited at: a space's own settings, or, in « Tous les espaces », the
 * organization's, which every space inherits and a space replaces only when it chooses to.
 */
type ConfigurationLevel = "organization" | "space";

const INHERIT = "__inherit__";

/** What the organization sets for the agent, as the level's editors read it. */
interface OrganizationAgentSettings {
  modelId: string | null;
  generation: ModelGenerationSettings | null;
  proxyId: string | null;
  values: Record<string, unknown>;
  lockedFields: string[];
  /** The spaces that replace it (only known to a holder of the organization's own read). */
  overrides: SpaceOverride[];
}

/** One space that replaces an organization field, with its own value and the two actions on it. */
function AgentOverrideItem({
  packageId,
  spaceId,
  value,
  revert,
}: {
  packageId: string;
  spaceId: string;
  value: ReactNode;
  revert: SpaceRevert;
}) {
  const entry = useAgentSpaceAction(packageId, "agents:configure", [spaceId]);
  const reverting = useRevertToOrganization(packageId);
  return (
    <OverrideItem
      spaceId={spaceId}
      value={value}
      entry={entry}
      reverting={reverting.isPending}
      onRevert={() => reverting.mutate({ spaceId, revert })}
    />
  );
}

// ─── Input Settings Section ─────────────────────────────────────────

/**
 * The editor layer of input resolution, for one level: the value each
 * parameter takes when the caller does not supply one, and whether the caller
 * may supply one at all.
 *
 * Both halves are FULL replacements on the wire (`PUT .../input-settings` for a space,
 * `PATCH /api/org-packages/.../settings` for the organization, with `{ values, locked_fields }`),
 * which is why the whole section saves at once rather than per field — a partial write would
 * silently clear the rest.
 *
 * Values are validated server-side against `input.schema` with `required`
 * dropped, and the form mirrors that: leaving a required field empty here is
 * legitimate and means "ask it at launch". Locking a required field with
 * nothing behind it is the one refused combination (400
 * `locked_required_field_empty`), surfaced as a toast naming the field.
 *
 * In a space, what the organization sets shows through: a field it locks is disabled and left out
 * of the save, a value it gives is the inherited default under the field.
 */
function InputSettingsSection({
  wrapper,
  initialValues,
  initialLocked,
  isHistorical,
  readOnly = false,
  organization,
  save,
  pending,
  overridesOf,
}: {
  wrapper: SchemaWrapper;
  initialValues: Record<string, unknown>;
  initialLocked: string[];
  isHistorical?: boolean;
  readOnly?: boolean;
  /** In a space: what the organization sets of the fields. */
  organization?: { values: Record<string, unknown>; locked_fields: string[] };
  save: (settings: {
    values: Record<string, unknown>;
    locked_fields: string[];
  }) => Promise<unknown>;
  pending: boolean;
  /** At the organization: under a field, the spaces that replace it. */
  overridesOf?: (fieldKey: string) => ReactNode;
}) {
  const labels = useSchemaFormLabels();
  const upload = useUploadClient();
  const draft = useSettingDraft({ values: initialValues, locked_fields: initialLocked });
  const { values, locked_fields: locked } = draft.value;

  const defaults = authorDefaults(wrapper.schema);
  const keys = getOrderedKeys(wrapper.schema, wrapper.property_order);
  const organizationLocked = organization?.locked_fields ?? [];

  const setFieldValue = (key: string, next: unknown) => {
    draft.set((previous) => {
      const values = { ...previous.values };
      if (next === undefined) delete values[key];
      else values[key] = next;
      return { ...previous, values };
    });
  };
  const toggleLock = (key: string, on: boolean) =>
    draft.set((previous) => ({
      ...previous,
      locked_fields: on
        ? [...previous.locked_fields, key]
        : previous.locked_fields.filter((field) => field !== key),
    }));

  return (
    <div className="flex flex-col gap-3 py-4">
      <div className="flex flex-col gap-4">
        {keys.map((key) => (
          <div key={key}>
            <InputSettingRow
              fieldKey={key}
              wrapper={wrapper}
              value={values[key]}
              authorDefault={defaults[key]}
              locked={locked.includes(key)}
              organizationLocked={organizationLocked.includes(key)}
              organizationValue={organization?.values[key]}
              disabled={isHistorical || readOnly || pending}
              labels={labels}
              upload={upload}
              onValueChange={(next) => setFieldValue(key, next)}
              onLockChange={(on) => toggleLock(key, on)}
            />
            {overridesOf?.(key)}
          </div>
        ))}
      </div>
      {!readOnly && (
        <ManualSave
          dirty={draft.dirty}
          onDiscard={draft.reset}
          onSave={async () => {
            const sent = draft.value;
            await save(sent);
            draft.accept(sent);
          }}
        />
      )}
    </div>
  );
}

function InputSettingRow({
  fieldKey,
  wrapper,
  value,
  authorDefault,
  locked,
  organizationLocked,
  organizationValue,
  disabled,
  labels,
  upload,
  onValueChange,
  onLockChange,
}: {
  fieldKey: string;
  wrapper: SchemaWrapper;
  value: unknown;
  authorDefault: unknown;
  locked: boolean;
  /** The organization locks the field: its value is shown, nothing here can change it. */
  organizationLocked: boolean;
  /** The organization's value, inherited while the space gives none. */
  organizationValue: unknown;
  disabled?: boolean;
  labels: ReturnType<typeof useSchemaFormLabels>;
  upload: ReturnType<typeof useUploadClient>;
  onValueChange: (next: unknown) => void;
  onLockChange: (locked: boolean) => void;
}) {
  const { t } = useTranslation(["agents"]);
  const inheritsOrganization =
    !organizationLocked && value === undefined && organizationValue !== undefined;
  return (
    <InputFieldRow
      fieldKey={fieldKey}
      wrapper={wrapper}
      value={organizationLocked ? organizationValue : value}
      disabled={disabled || organizationLocked}
      labels={labels}
      upload={upload}
      onValueChange={onValueChange}
      hint={
        organizationLocked
          ? t("detail.inputSettings.lockedByOrganization")
          : inheritsOrganization
            ? t("detail.inputSettings.organizationValue", {
                value: formatInputValue(organizationValue),
              })
            : authorDefault !== undefined
              ? t("detail.inputSettings.authorDefault", { value: formatInputValue(authorDefault) })
              : undefined
      }
      control={
        organizationLocked ? undefined : (
          <div className="flex items-center gap-1.5">
            <Checkbox
              id={`lock-${fieldKey}`}
              checked={locked}
              onCheckedChange={(checked) => onLockChange(Boolean(checked))}
              disabled={disabled}
            />
            <Label
              htmlFor={`lock-${fieldKey}`}
              className="text-muted-foreground cursor-pointer text-xs font-normal whitespace-nowrap"
              title={t("detail.inputSettings.lockHint")}
            >
              {t("detail.inputSettings.lock")}
            </Label>
          </div>
        )
      }
    />
  );
}

// ─── Model Section ──────────────────────────────────────────────────

/** What a model pick is made against, whichever level edits it. */
interface ModelEditorProps {
  orgModels: OrgModelInfo[];
  initialModelId: string | null;
  initialGeneration: ModelGenerationSettings;
  /** What applies when no model is picked: the organization's pick (in a space) or the org-wide default. */
  inheritedModel: OrgModelInfo | undefined;
  inheritLabel: string;
  /** In a space: the generation settings the organization sets, shown as the inherited state of the fields. */
  inheritedGeneration?: ModelGenerationSettings | null;
  readOnly: boolean;
  pending: boolean;
  save: (modelId: string | null, generation: ModelGenerationSettings) => Promise<unknown>;
  /** Under the fields: the spaces that replace them (at the organization). */
  footer?: ReactNode;
}

function ModelSection({
  packageId,
  level,
  organization,
  canConfigureOrganization,
}: {
  packageId: string;
  level: ConfigurationLevel;
  organization: OrganizationAgentSettings | null;
  canConfigureOrganization: boolean;
}) {
  const { data: orgModels, isLoading: modelsLoading } = useModels();
  const { data: agentModel, isLoading: agentModelLoading } = useAgentModel(
    level === "space" ? packageId : undefined,
  );
  if (modelsLoading || (level === "space" && agentModelLoading)) {
    return <SettingsSkeleton rows={3} />;
  }
  if (!orgModels || orgModels.length === 0) return null;
  if (level === "organization") {
    return organization ? (
      <OrganizationModelEditor
        packageId={packageId}
        orgModels={orgModels}
        organization={organization}
        readOnly={!canConfigureOrganization}
      />
    ) : null;
  }
  if (!agentModel) return null;
  return <SpaceModelEditor packageId={packageId} orgModels={orgModels} agentModel={agentModel} />;
}

function SpaceModelEditor({
  packageId,
  orgModels,
  agentModel,
}: {
  packageId: string;
  orgModels: OrgModelInfo[];
  agentModel: NonNullable<ReturnType<typeof useAgentModel>["data"]>;
}) {
  const { t } = useTranslation("settings");
  const setAgentModel = useSetAgentModel(packageId);
  // Unfiltered on purpose — see the same call in `run-overrides-panel.tsx`:
  // the inherited default must be named even when it is unusable.
  const orgDefaultModel = orgModels.find((m) => m.is_default);
  const orgPickId = agentModel.organization.modelId;
  const orgPick = orgPickId ? orgModels.find((m) => m.id === orgPickId) : undefined;
  return (
    <ModelEditor
      orgModels={orgModels}
      initialModelId={agentModel.modelId}
      initialGeneration={agentModel.generation ?? {}}
      inheritedModel={orgPick ?? orgDefaultModel}
      inheritLabel={
        orgPickId
          ? t("models.agent.inheritOrg", { name: orgPick?.label ?? orgPickId })
          : orgDefaultModel
            ? t("models.agent.inherit", { name: orgDefaultModel.label })
            : t("models.agent.inheritNoDefault")
      }
      inheritedGeneration={agentModel.organization.generation}
      readOnly={false}
      pending={setAgentModel.isPending}
      save={(modelId, generation) =>
        setAgentModel.mutateAsync({
          modelId,
          generation: Object.keys(generation).length ? generation : null,
        })
      }
    />
  );
}

function OrganizationModelEditor({
  packageId,
  orgModels,
  organization,
  readOnly,
}: {
  packageId: string;
  orgModels: OrgModelInfo[];
  organization: OrganizationAgentSettings;
  readOnly: boolean;
}) {
  const { t } = useTranslation("settings");
  const update = useUpdateOrgPackageSettings(packageId);
  const orgDefaultModel = orgModels.find((m) => m.is_default);
  const overriding = modelOverrides(organization.overrides);
  return (
    <ModelEditor
      orgModels={orgModels}
      initialModelId={organization.modelId}
      initialGeneration={organization.generation ?? {}}
      inheritedModel={orgDefaultModel}
      inheritLabel={
        orgDefaultModel
          ? t("models.agent.inherit", { name: orgDefaultModel.label })
          : t("models.agent.inheritNoDefault")
      }
      readOnly={readOnly}
      pending={update.isPending}
      save={(modelId, generation) => update.mutateAsync(orgModelBody(modelId, generation))}
      footer={
        <OverriddenIn testId="org-overrides-model" count={overriding.length}>
          {overriding.map((o) => (
            <AgentOverrideItem
              key={o.spaceId}
              packageId={packageId}
              spaceId={o.spaceId}
              revert={{ kind: "model" }}
              value={
                o.modelId !== undefined
                  ? (orgModels.find((m) => m.id === o.modelId)?.label ?? o.modelId)
                  : t("packageOrg.ownGeneration")
              }
            />
          ))}
        </OverriddenIn>
      }
    />
  );
}

function ModelEditor({
  orgModels,
  initialModelId,
  initialGeneration,
  inheritedModel,
  inheritLabel,
  inheritedGeneration,
  readOnly,
  pending,
  save,
  footer,
}: ModelEditorProps) {
  const { t } = useTranslation(["settings", "agents"]);
  const draft = useSettingDraft({ modelId: initialModelId, generation: initialGeneration });
  const { modelId, generation } = draft.value;
  const resolvedModel = modelId ? orgModels.find((m) => m.id === modelId) : inheritedModel;
  // The fields show the organization's generation as their inherited state only while the space
  // names neither a model nor generation settings: the server takes both from the layer that names the model.
  const inheritsGeneration =
    modelId === null && Object.keys(generation).length === 0 ? inheritedGeneration : null;
  const inheritOrganization = t("models.agent.generationInheritOrg", { ns: "settings" });

  return (
    <>
      <SettingRow
        label={t("detail.configuration.modelChoice", { ns: "agents" })}
        description={
          <>
            {t("detail.configuration.modelDescription", { ns: "agents" })}
            {isModelPinUnavailable(orgModels, modelId) && (
              <span className="text-warning block" data-testid="agent-model-pin-unavailable">
                {t("input.modelPinUnavailable", { ns: "agents" })}
              </span>
            )}
          </>
        }
      >
        <ModelSelect
          models={orgModels}
          value={modelId}
          inherit={{ label: inheritLabel, modelId: inheritedModel?.id ?? null }}
          onChange={(nextModelId) => {
            const nextModel = nextModelId
              ? orgModels.find((model) => model.id === nextModelId)
              : inheritedModel;
            const nextGeneration = reconcileModelGenerationSettings(
              generation,
              nextModel?.generation,
            );
            draft.set({ modelId: nextModelId, generation: nextGeneration });
          }}
          disabled={pending || readOnly}
        />
      </SettingRow>

      <ModelGenerationFields
        model={resolvedModel}
        value={generation}
        disabled={pending || readOnly}
        inheritLabels={{
          ...(inheritsGeneration?.temperature != null ? { temperature: inheritOrganization } : {}),
          ...(inheritsGeneration?.reasoning_level ? { reasoning: inheritOrganization } : {}),
        }}
        onChange={(nextGeneration) => {
          draft.set({ modelId, generation: nextGeneration });
        }}
      />
      {footer}
      {!readOnly && (
        <ManualSave
          dirty={draft.dirty}
          onDiscard={draft.reset}
          onSave={async () => {
            const sent = draft.value;
            await save(sent.modelId, sent.generation);
            draft.accept(sent);
          }}
        />
      )}
    </>
  );
}

// ─── Proxy Section ──────────────────────────────────────────────────

/** The organization has no proxy to route through: the button opens the proxy creation itself. */
function NoProxyState() {
  const { t } = useTranslation(["agents", "settings"]);
  const canReach = useCanReach();
  const { can } = usePermissions();
  return (
    <EmptyState
      icon={Globe}
      compact
      message={t("detail.configuration.proxyEmpty")}
      hint={t("detail.configuration.proxyEmptyHint")}
    >
      {canReach("/org-settings/proxies") && can("proxies:write") && (
        <Button variant="outline" size="sm" render={<Link to="/org-settings/proxies?newProxy=1" />}>
          <Plus />
          {t("proxies.add", { ns: "settings" })}
        </Button>
      )}
    </EmptyState>
  );
}

function proxyLabelOf(orgProxies: OrgProxyInfo[], proxyId: string, noneLabel: string): string {
  return proxyId === NO_PROXY
    ? noneLabel
    : (orgProxies.find((p) => p.id === proxyId)?.label ?? proxyId);
}

function ProxySection({
  packageId,
  level,
  organization,
  canConfigureOrganization,
}: {
  packageId: string;
  level: ConfigurationLevel;
  organization: OrganizationAgentSettings | null;
  canConfigureOrganization: boolean;
}) {
  const { t } = useTranslation(["agents", "settings"]);
  const { data: orgProxies, isLoading: orgProxiesLoading } = useProxies();
  const { data: agentProxy, isLoading: agentProxyLoading } = useAgentProxy(
    level === "space" ? packageId : undefined,
  );
  const setAgentProxy = useSetAgentProxy(packageId);
  const updateOrganization = useUpdateOrgPackageSettings(packageId);
  if (orgProxiesLoading || (level === "space" && agentProxyLoading)) {
    return <SettingsSkeleton rows={1} />;
  }
  if (!orgProxies) return null;
  if (orgProxies.length === 0) return <NoProxyState />;

  const noneLabel = t("proxies.agent.none", { ns: "settings" });
  const orgDefaultProxy = orgProxies.find((p) => p.is_default && p.enabled);
  const atOrganization = level === "organization";
  if (atOrganization && !organization) return null;
  const orgPickId = atOrganization ? null : (agentProxy?.organization.proxyId ?? null);
  const current = atOrganization ? organization?.proxyId : agentProxy?.proxyId;
  const mutation = atOrganization ? updateOrganization : setAgentProxy;
  const overriding = atOrganization ? proxyOverrides(organization?.overrides ?? []) : [];

  return (
    <>
      <SettingRow
        label={t("detail.configuration.proxyRoute")}
        description={t("detail.configuration.proxyDescription")}
      >
        <OptionSelect
          value={current ?? INHERIT}
          onValueChange={(v) => {
            const next = v === INHERIT ? null : v;
            if (atOrganization) updateOrganization.mutate(orgProxyBody(next));
            else setAgentProxy.mutate(next);
          }}
          disabled={mutation.isPending || (atOrganization && !canConfigureOrganization)}
          leading={[
            {
              value: INHERIT,
              label: orgPickId
                ? t("proxies.agent.inheritOrg", {
                    ns: "settings",
                    name: proxyLabelOf(orgProxies, orgPickId, noneLabel),
                  })
                : orgDefaultProxy
                  ? t("proxies.agent.inherit", { ns: "settings", name: orgDefaultProxy.label })
                  : t("models.default", { ns: "settings" }),
            },
            { value: NO_PROXY, label: noneLabel },
          ]}
          options={orgProxies.map((p) => ({ value: p.id, label: p.label }))}
        />
      </SettingRow>
      <OverriddenIn testId="org-overrides-proxy" count={overriding.length}>
        {overriding.map((o) => (
          <AgentOverrideItem
            key={o.spaceId}
            packageId={packageId}
            spaceId={o.spaceId}
            revert={{ kind: "proxy" }}
            value={proxyLabelOf(orgProxies, o.proxyId ?? "", noneLabel)}
          />
        ))}
      </OverriddenIn>
      <SaveFeedback
        pending={mutation.isPending}
        success={mutation.isSuccess}
        error={mutation.isError}
      />
    </>
  );
}

// ─── Organization level ─────────────────────────────────────────────

/**
 * The section at the ORGANIZATION level, in « Tous les espaces »: the same fields as in a space,
 * under « Toute l’organisation », reading and writing what every space inherits. Without
 * `org-agents:configure` they are read-only, showing what the organization sets as the space
 * reads of the agent carry it.
 */
function OrganizationLevel({
  packageId,
  detail,
  wrapper,
  section,
  isHistorical,
}: {
  packageId: string;
  detail: AgentDetail;
  wrapper: SchemaWrapper | undefined;
  section: "model" | "proxy" | "inputs";
  isHistorical?: boolean;
}) {
  const { t } = useTranslation(["agents", "settings"]);
  const { can } = usePermissions();
  const canConfigure = can("org-agents:configure");
  return (
    <SettingsGroup title={t("integration.clients.orgGroup", { ns: "settings" })}>
      {!canConfigure && (
        <RoleLimitNotice className="mb-4">{t("detail.roleLimit.organization")}</RoleLimitNotice>
      )}
      {canConfigure ? (
        <OrganizationFromOwnRead
          packageId={packageId}
          detail={detail}
          wrapper={wrapper}
          section={section}
          isHistorical={isHistorical}
        />
      ) : (
        <OrganizationFromSpaceReads
          packageId={packageId}
          detail={detail}
          wrapper={wrapper}
          section={section}
          isHistorical={isHistorical}
        />
      )}
    </SettingsGroup>
  );
}

interface OrganizationSectionProps {
  packageId: string;
  detail: AgentDetail;
  wrapper: SchemaWrapper | undefined;
  section: "model" | "proxy" | "inputs";
  isHistorical?: boolean;
}

/** The organization's own read, which only a holder of `org-agents:configure` is answered. */
function OrganizationFromOwnRead(props: OrganizationSectionProps) {
  const { data, isLoading } = useOrgPackageSettings(props.packageId);
  if (isLoading) return <SettingsSkeleton rows={3} />;
  const settings: OrganizationAgentSettings | null = data
    ? {
        modelId: data.modelId,
        generation: data.generation_config,
        proxyId: data.proxyId,
        values: data.values,
        lockedFields: data.locked_fields,
        overrides: data.overrides,
      }
    : null;
  return <OrganizationSection {...props} settings={settings} canConfigure />;
}

/** The organization's values as a space's reads of the agent carry them (the model, proxy and detail the working space reads). */
function OrganizationFromSpaceReads(props: OrganizationSectionProps) {
  const model = useAgentModel(props.packageId);
  const proxy = useAgentProxy(props.packageId);
  if (props.section === "model" && model.isLoading) return <SettingsSkeleton rows={3} />;
  if (props.section === "proxy" && proxy.isLoading) return <SettingsSkeleton rows={1} />;
  const organizationInput = props.detail.input.organization;
  const settings: OrganizationAgentSettings = {
    modelId: model.data?.organization.modelId ?? null,
    generation: model.data?.organization.generation ?? null,
    proxyId: proxy.data?.organization.proxyId ?? null,
    values: organizationInput.values,
    lockedFields: organizationInput.locked_fields,
    overrides: [],
  };
  // A read that did not answer would show the org-wide default as if it were the organization's pick.
  const known =
    props.section === "model" ? !!model.data : props.section === "proxy" ? !!proxy.data : true;
  return <OrganizationSection {...props} settings={known ? settings : null} canConfigure={false} />;
}

function OrganizationSection({
  packageId,
  detail,
  wrapper,
  section,
  isHistorical,
  settings,
  canConfigure,
}: OrganizationSectionProps & {
  settings: OrganizationAgentSettings | null;
  canConfigure: boolean;
}) {
  if (section === "model") {
    return (
      <ModelSection
        packageId={packageId}
        level="organization"
        organization={settings}
        canConfigureOrganization={canConfigure}
      />
    );
  }
  if (section === "proxy") {
    return (
      <ProxySection
        packageId={packageId}
        level="organization"
        organization={settings}
        canConfigureOrganization={canConfigure}
      />
    );
  }
  return (
    <InputsSection
      packageId={packageId}
      detail={detail}
      wrapper={wrapper}
      isHistorical={isHistorical}
      level="organization"
      organization={settings}
      canConfigureOrganization={canConfigure}
    />
  );
}

// ─── Inputs (both levels) ───────────────────────────────────────────

function InputsSection({
  packageId,
  detail,
  wrapper,
  isHistorical,
  level,
  organization,
  canConfigureOrganization,
}: {
  packageId: string;
  detail: AgentDetail;
  wrapper: SchemaWrapper | undefined;
  isHistorical?: boolean;
  level: ConfigurationLevel;
  organization: OrganizationAgentSettings | null;
  canConfigureOrganization: boolean;
}) {
  const { t } = useTranslation(["agents"]);
  const saveOwn = useSaveInputSettings(packageId);
  const updateOrganization = useUpdateOrgPackageSettings(packageId);
  const showInputSettings = hasInputFields(wrapper);

  // A pinned version has no editable defaults: the settings belong to the installation, not to
  // the frozen bundle.
  if (isHistorical) {
    return (
      <div className="flex flex-col gap-4">
        <p className="text-muted-foreground text-sm">
          {t("detail.configuration.historicalDefaultsUnavailable")}
        </p>
        {showInputSettings && wrapper && (
          <div className="rounded-lg border p-4">
            <h3 className="mb-3 text-sm font-medium">{t("detail.bundle.inputSchema")}</h3>
            <JsonView data={wrapper.schema} />
          </div>
        )}
      </div>
    );
  }
  if (!showInputSettings || !wrapper) {
    return <p className="text-muted-foreground text-sm">{t("detail.emptyConfig")}</p>;
  }

  if (level === "organization") {
    if (!organization) return null;
    return (
      <InputSettingsSection
        wrapper={wrapper}
        initialValues={organization.values}
        initialLocked={organization.lockedFields}
        readOnly={!canConfigureOrganization}
        pending={updateOrganization.isPending}
        save={(settings) =>
          updateOrganization.mutateAsync(orgInputsBody(settings.values, settings.locked_fields))
        }
        overridesOf={(fieldKey) => {
          const overriding = inputOverrides(organization.overrides, fieldKey);
          return (
            <OverriddenIn testId={`org-overrides-input-${fieldKey}`} count={overriding.length}>
              {overriding.map(({ override, value }) => (
                <AgentOverrideItem
                  key={override.spaceId}
                  packageId={packageId}
                  spaceId={override.spaceId}
                  revert={{ kind: "input", fieldKey }}
                  value={formatInputValue(value)}
                />
              ))}
            </OverriddenIn>
          );
        }}
      />
    );
  }

  return (
    <InputSettingsSection
      // Not remounted when the saved settings change: the draft keeps unsaved
      // edits across refetches, and a remount would take the focus away mid-typing.
      wrapper={wrapper}
      initialValues={detail.input.own.values}
      initialLocked={detail.input.own.locked_fields}
      organization={detail.input.organization}
      pending={saveOwn.isPending}
      save={(settings) =>
        saveOwn.mutateAsync(ownInputsBody(settings, detail.input.organization.locked_fields))
      }
    />
  );
}

// ─── Main Tab ───────────────────────────────────────────────────────

export function AgentConfigurationTab({
  packageId,
  detail,
  inputWrapperOverride,
  isHistorical,
  section,
  level = "space",
}: {
  packageId: string;
  /** The agent as the page reads it: its input schema and what each level sets of the inputs. */
  detail: AgentDetail;
  /** The pinned version's input wrapper — the schema a historical view edits against. */
  inputWrapperOverride?: SchemaWrapper;
  isHistorical?: boolean;
  /** One section per settings entry: the rail decides which, this renders it. */
  section: "model" | "proxy" | "inputs";
  /** In « Tous les espaces » the model, proxy and inputs are the organization's. */
  level?: ConfigurationLevel;
}) {
  const wrapper = inputWrapperOverride ?? detail.input;

  if (level === "organization") {
    return (
      <OrganizationLevel
        packageId={packageId}
        detail={detail}
        wrapper={wrapper}
        section={section}
        isHistorical={isHistorical}
      />
    );
  }
  if (section === "model") {
    return (
      <ModelSection
        packageId={packageId}
        level="space"
        organization={null}
        canConfigureOrganization={false}
      />
    );
  }
  if (section === "proxy") {
    return (
      <ProxySection
        packageId={packageId}
        level="space"
        organization={null}
        canConfigureOrganization={false}
      />
    );
  }
  return (
    <InputsSection
      packageId={packageId}
      detail={detail}
      wrapper={wrapper}
      isHistorical={isHistorical}
      level="space"
      organization={null}
      canConfigureOrganization={false}
    />
  );
}
