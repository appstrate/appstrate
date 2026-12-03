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
import { useProxies, useAgentProxy, useSetAgentProxy } from "../../hooks/use-proxies";
import { useCanReach } from "../../hooks/use-can-reach";
import { usePermissions } from "../../hooks/use-permissions";
import { EmptyState, ErrorState } from "../page-states";
import { useSaveInputSettings } from "../../hooks/use-mutations";
import {
  useOrgPackageSettings,
  useUpdateOrgPackageSettings,
} from "../../hooks/use-org-package-settings";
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
  proxyLabelOf,
  proxyOverrides,
  settingSource,
  type SpaceOverride,
} from "../../lib/org-package-settings";
import {
  reconcileModelGenerationSettings,
  type ModelGenerationSettings,
} from "@appstrate/core/model-generation";
import { JsonView } from "../json-view";
import { SettingsSkeleton } from "../loading-skeletons";
import { RoleLimitNotice } from "../role-limit-notice";
import { SettingRow } from "../settings/setting-row";
import { SaveFeedback } from "../settings/save-feedback";
import { InputFieldRow } from "../settings/input-field-row";
import { ModelGenerationFields } from "../model-generation-fields";
import { OverriddenIn, OverrideItem } from "./organization-overrides";
import { SettingSource } from "./setting-source";

const INHERIT = "__inherit__";

/**
 * What the organization sets for the agent, in « Tous les espaces », where every section edits it:
 * its presence alone puts a section at the organization level (`null` is a space's own section).
 */
interface OrganizationAgentSettings {
  modelId: string | null;
  generation: ModelGenerationSettings | null;
  proxyId: string | null;
  values: Record<string, unknown>;
  lockedFields: string[];
  /** The spaces that replace it (only known to a holder of the organization's own read). */
  overrides: SpaceOverride[];
  /** The caller holds `org-agents:configure`; without it the fields are read-only. */
  canConfigure: boolean;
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
 * In a space, each field says where its value comes from (`SettingSource`): the organization's
 * value is inherited while the space gives none. A lock means « not set at launch », and the locks
 * of both levels add up: a field the organization locks shows its checkbox ticked and disabled,
 * while the draft's `locked_fields` stay the space's own.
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
              organization={
                organization && {
                  value: organization.values[key],
                  locked: organization.locked_fields.includes(key),
                }
              }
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
  organization,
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
  /** In a space: the organization's value of the field (inherited while the space gives none) and its lock. */
  organization?: { value: unknown; locked: boolean };
  disabled?: boolean;
  labels: ReturnType<typeof useSchemaFormLabels>;
  upload: ReturnType<typeof useUploadClient>;
  onValueChange: (next: unknown) => void;
  onLockChange: (locked: boolean) => void;
}) {
  const { t } = useTranslation(["agents", "settings"]);
  const organizationLocks = organization?.locked ?? false;
  const source = organization
    ? settingSource(value !== undefined, organization.value !== undefined)
    : null;
  return (
    <InputFieldRow
      fieldKey={fieldKey}
      wrapper={wrapper}
      value={value}
      disabled={disabled}
      labels={labels}
      upload={upload}
      onValueChange={onValueChange}
      hint={
        source ? (
          <SettingSource
            state={source}
            organizationValue={
              organization?.value !== undefined ? formatInputValue(organization.value) : null
            }
            onRevert={() => onValueChange(undefined)}
            disabled={disabled}
            testId={`setting-source-input-${fieldKey}`}
          />
        ) : authorDefault !== undefined ? (
          t("detail.inputSettings.authorDefault", { value: formatInputValue(authorDefault) })
        ) : undefined
      }
      control={
        <div className="flex shrink-0 items-center gap-1.5">
          <Checkbox
            id={`lock-${fieldKey}`}
            checked={locked || organizationLocks}
            onCheckedChange={(checked) => onLockChange(Boolean(checked))}
            disabled={disabled || organizationLocks}
          />
          <Label
            htmlFor={`lock-${fieldKey}`}
            className="text-muted-foreground cursor-pointer text-xs font-normal whitespace-nowrap"
            title={t("detail.inputSettings.lockHint")}
            data-testid={organizationLocks ? `lock-imposed-${fieldKey}` : undefined}
          >
            {organizationLocks
              ? t("detail.inputSettings.lockedByOrganization")
              : t("detail.inputSettings.lock")}
          </Label>
        </div>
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
  /** At the organization, under the model pick: the spaces that replace it. */
  overrides?: ReactNode;
  /**
   * In a space: what the organization sets, as shown (`null` when nothing), named beside the
   * space's own pick. Absent at the organization.
   */
  organizationValue?: string | null;
}

function ModelSection({
  packageId,
  organization,
}: {
  packageId: string;
  organization: OrganizationAgentSettings | null;
}) {
  const { t } = useTranslation("settings");
  const { data: orgModels, isLoading: modelsLoading } = useModels();
  const { data: agentModel, isLoading: agentModelLoading } = useAgentModel(
    organization ? undefined : packageId,
  );
  const setAgentModel = useSetAgentModel(packageId);
  const updateOrganization = useUpdateOrgPackageSettings(packageId);
  if (modelsLoading || agentModelLoading) return <SettingsSkeleton rows={3} />;
  if (!orgModels || orgModels.length === 0) return null;

  // Unfiltered on purpose — see the same call in `run-overrides-panel.tsx`:
  // the inherited default must be named even when it is unusable.
  const orgDefaultModel = orgModels.find((m) => m.is_default);
  const labelOf = (id: string) => orgModels.find((m) => m.id === id)?.label ?? id;
  const inheritDefault = orgDefaultModel
    ? t("models.agent.inherit", { name: orgDefaultModel.label })
    : t("models.agent.inheritNoDefault");

  if (organization) {
    const overriding = modelOverrides(organization.overrides);
    return (
      <ModelEditor
        orgModels={orgModels}
        initialModelId={organization.modelId}
        initialGeneration={organization.generation ?? {}}
        inheritedModel={orgDefaultModel}
        inheritLabel={inheritDefault}
        readOnly={!organization.canConfigure}
        pending={updateOrganization.isPending}
        save={(modelId, generation) =>
          updateOrganization.mutateAsync(orgModelBody(modelId, generation))
        }
        overrides={
          <OverriddenIn testId="org-overrides-model" count={overriding.length}>
            {overriding.map((o) => (
              <OverrideItem
                key={o.spaceId}
                packageId={packageId}
                spaceId={o.spaceId}
                revert={{ kind: "model" }}
                value={o.modelId !== undefined ? labelOf(o.modelId) : t("packageOrg.ownGeneration")}
              />
            ))}
          </OverriddenIn>
        }
      />
    );
  }

  if (!agentModel) return null;
  const orgPickId = agentModel.organization.modelId;
  return (
    <ModelEditor
      orgModels={orgModels}
      initialModelId={agentModel.modelId}
      initialGeneration={agentModel.generation ?? {}}
      inheritedModel={orgModels.find((m) => m.id === orgPickId) ?? orgDefaultModel}
      inheritLabel={
        orgPickId ? t("packageOrg.inheritOrg", { name: labelOf(orgPickId) }) : inheritDefault
      }
      inheritedGeneration={agentModel.organization.generation}
      organizationValue={
        orgPickId
          ? labelOf(orgPickId)
          : agentModel.organization.generation
            ? t("packageOrg.ownGeneration")
            : null
      }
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
  overrides,
  organizationValue,
}: ModelEditorProps) {
  const { t } = useTranslation(["settings", "agents"]);
  const draft = useSettingDraft({ modelId: initialModelId, generation: initialGeneration });
  const { modelId, generation } = draft.value;
  const resolvedModel = modelId ? orgModels.find((m) => m.id === modelId) : inheritedModel;
  const ownsPick = modelId !== null || Object.keys(generation).length > 0;
  // The fields show the organization's generation as their inherited state only while the space
  // names neither a model nor generation settings: the server takes both from the layer that names the model.
  const inheritsGeneration = ownsPick ? null : inheritedGeneration;
  const inheritOrganization = t("models.agent.generationInheritOrg", { ns: "settings" });
  // In a space, only the space's own pick earns a line (for the model and its generation settings
  // alike): the inherit option already names what is inherited.
  const status =
    organizationValue === undefined ? (
      overrides
    ) : ownsPick ? (
      <SettingSource
        state="own"
        organizationValue={organizationValue}
        onRevert={() => draft.set({ modelId: null, generation: {} })}
        disabled={pending || readOnly}
        testId="setting-source-model"
      />
    ) : null;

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
        status={status}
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

function ProxySection({
  packageId,
  organization,
}: {
  packageId: string;
  organization: OrganizationAgentSettings | null;
}) {
  const { t } = useTranslation(["agents", "settings"]);
  const { data: orgProxies, isLoading: orgProxiesLoading } = useProxies();
  const { data: agentProxy, isLoading: agentProxyLoading } = useAgentProxy(
    organization ? undefined : packageId,
  );
  const setAgentProxy = useSetAgentProxy(packageId);
  const updateOrganization = useUpdateOrgPackageSettings(packageId);
  if (orgProxiesLoading || agentProxyLoading) return <SettingsSkeleton rows={1} />;
  if (!orgProxies) return null;
  if (orgProxies.length === 0) return <NoProxyState />;

  const labelOf = (id: string) =>
    proxyLabelOf(orgProxies, id, t("proxies.agent.none", { ns: "settings" }));
  const orgDefaultProxy = orgProxies.find((p) => p.is_default && p.enabled);
  const orgPickId = agentProxy?.organization.proxyId ?? null;
  const current = organization ? organization.proxyId : agentProxy?.proxyId;
  const mutation = organization ? updateOrganization : setAgentProxy;
  const overriding = proxyOverrides(organization?.overrides ?? []);

  return (
    <SettingRow
      label={t("detail.configuration.proxyRoute")}
      description={t("detail.configuration.proxyDescription")}
      status={
        <div className="flex flex-col gap-1">
          {!organization && current != null && (
            <SettingSource
              state="own"
              organizationValue={orgPickId ? labelOf(orgPickId) : null}
              onRevert={() => setAgentProxy.mutate(null)}
              disabled={mutation.isPending}
              testId="setting-source-proxy"
            />
          )}
          <OverriddenIn testId="org-overrides-proxy" count={overriding.length}>
            {overriding.map((o) => (
              <OverrideItem
                key={o.spaceId}
                packageId={packageId}
                spaceId={o.spaceId}
                revert={{ kind: "proxy" }}
                value={labelOf(o.proxyId)}
              />
            ))}
          </OverriddenIn>
          <SaveFeedback
            pending={mutation.isPending}
            success={mutation.isSuccess}
            error={mutation.isError}
          />
        </div>
      }
    >
      <OptionSelect
        value={current ?? INHERIT}
        onValueChange={(v) => {
          const next = v === INHERIT ? null : v;
          if (organization) updateOrganization.mutate(orgProxyBody(next));
          else setAgentProxy.mutate(next);
        }}
        disabled={mutation.isPending || organization?.canConfigure === false}
        leading={[
          {
            value: INHERIT,
            label: orgPickId
              ? t("packageOrg.inheritOrg", { ns: "settings", name: labelOf(orgPickId) })
              : orgDefaultProxy
                ? t("proxies.agent.inherit", { ns: "settings", name: orgDefaultProxy.label })
                : t("models.default", { ns: "settings" }),
          },
          { value: NO_PROXY, label: labelOf(NO_PROXY) },
        ]}
        options={orgProxies.map((p) => ({ value: p.id, label: p.label }))}
      />
    </SettingRow>
  );
}

// ─── Organization level ─────────────────────────────────────────────

interface SectionProps {
  packageId: string;
  detail: AgentDetail;
  wrapper: SchemaWrapper | undefined;
  section: "model" | "proxy" | "inputs";
  isHistorical?: boolean;
}

/** The organization's own read, which only a holder of `org-agents:configure` is answered. */
function OrganizationFromOwnRead(props: SectionProps) {
  const { data, error } = useOrgPackageSettings(props.packageId);
  if (error) return <ErrorState error={error} />;
  if (!data) return <SettingsSkeleton rows={3} />;
  return (
    <ConfigurationSection
      {...props}
      organization={{
        modelId: data.modelId,
        generation: data.generation_config,
        proxyId: data.proxyId,
        values: data.values,
        lockedFields: data.locked_fields,
        overrides: data.overrides,
        canConfigure: true,
      }}
    />
  );
}

/** The organization's values as the working space's reads of the agent carry them, read-only. */
function OrganizationFromSpaceReads(props: SectionProps) {
  const model = useAgentModel(props.section === "model" ? props.packageId : undefined);
  const proxy = useAgentProxy(props.section === "proxy" ? props.packageId : undefined);
  const read = props.section === "model" ? model : props.section === "proxy" ? proxy : null;
  if (read?.error) return <ErrorState error={read.error} />;
  // Unanswered (or closed to the caller), the section shows nothing rather than the org-wide
  // default as if it were the organization's pick.
  if (read && !read.data) {
    return read.isLoading ? <SettingsSkeleton rows={props.section === "model" ? 3 : 1} /> : null;
  }
  const input = props.detail.input.organization;
  return (
    <ConfigurationSection
      {...props}
      organization={{
        modelId: model.data?.organization.modelId ?? null,
        generation: model.data?.organization.generation ?? null,
        proxyId: proxy.data?.organization.proxyId ?? null,
        values: input.values,
        lockedFields: input.locked_fields,
        overrides: [],
        canConfigure: false,
      }}
    />
  );
}

/** The one switch over the sections; `organization` is what the organization sets, null in a space. */
function ConfigurationSection({
  organization,
  ...props
}: SectionProps & { organization: OrganizationAgentSettings | null }) {
  if (props.section === "model") {
    return <ModelSection packageId={props.packageId} organization={organization} />;
  }
  if (props.section === "proxy") {
    return <ProxySection packageId={props.packageId} organization={organization} />;
  }
  return <InputsSection {...props} organization={organization} />;
}

// ─── Inputs (both levels) ───────────────────────────────────────────

function InputsSection({
  packageId,
  detail,
  wrapper,
  isHistorical,
  organization,
}: SectionProps & { organization: OrganizationAgentSettings | null }) {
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

  if (organization) {
    return (
      <InputSettingsSection
        wrapper={wrapper}
        initialValues={organization.values}
        initialLocked={organization.lockedFields}
        readOnly={!organization.canConfigure}
        pending={updateOrganization.isPending}
        save={(settings) =>
          updateOrganization.mutateAsync(orgInputsBody(settings.values, settings.locked_fields))
        }
        overridesOf={(fieldKey) => {
          const overriding = inputOverrides(organization.overrides, fieldKey);
          return (
            overriding.length > 0 && (
              <div className="mt-2">
                <OverriddenIn testId={`org-overrides-input-${fieldKey}`} count={overriding.length}>
                  {overriding.map(({ override, value }) => (
                    <OverrideItem
                      key={override.spaceId}
                      packageId={packageId}
                      spaceId={override.spaceId}
                      revert={{ kind: "input", fieldKey }}
                      value={formatInputValue(value)}
                    />
                  ))}
                </OverriddenIn>
              </div>
            )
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
      save={saveOwn.mutateAsync}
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
  atOrganization = false,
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
  atOrganization?: boolean;
}) {
  const { t } = useTranslation("settings");
  const { can } = usePermissions();
  const props = {
    packageId,
    detail,
    wrapper: inputWrapperOverride ?? detail.input,
    section,
    isHistorical,
  };
  if (!atOrganization) return <ConfigurationSection {...props} organization={null} />;
  // Without `org-agents:configure` the fields are read-only, showing what the organization sets
  // as the working space's reads of the agent carry it.
  return can("org-agents:configure") ? (
    <OrganizationFromOwnRead {...props} />
  ) : (
    <>
      <RoleLimitNotice className="mb-4">{t("packageOrg.roleLimit")}</RoleLimitNotice>
      <OrganizationFromSpaceReads {...props} />
    </>
  );
}
