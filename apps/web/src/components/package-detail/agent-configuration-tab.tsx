// SPDX-License-Identifier: Apache-2.0

import { Fragment, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Globe } from "lucide-react";
import { Checkbox } from "@appstrate/ui/components/checkbox";
import { Label } from "@appstrate/ui/components/label";
import type { SelectOption } from "@/components/app-ui/option-select";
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
import { useAgentRunSize, useSetAgentRunSize, type RunSize } from "../../hooks/use-run-size";
import { formatMemoryMb } from "../../lib/format-memory";
import { useCanReach } from "../../hooks/use-can-reach";
import { usePermissions } from "../../hooks/use-permissions";
import { EmptyState, EmptyStateAction } from "../page-states";
import { usePackageDetail } from "../../hooks/use-packages";
import { useSaveInputSettings } from "../../hooks/use-mutations";
import { useSettingDraft } from "../../hooks/use-setting-draft";
import { ManualSave } from "../settings/manual-save";
import { authorDefaults, getOrderedKeys, type SchemaWrapper } from "@appstrate/core/form";
import {
  formatInputValue,
  hasInputFields,
  inputValuesPatch,
  sameInputValue,
  toggleInputLock,
} from "../../lib/agent-input";
import {
  reconcileModelGenerationSettings,
  type ModelGenerationSettings,
} from "@appstrate/core/model-generation";
import { JsonView } from "../json-view";
import { SettingsSkeleton } from "../loading-skeletons";
import { ErrorState } from "../page-states";
import { SettingRow } from "../settings/setting-row";
import { SaveFeedback } from "../settings/save-feedback";
import { InputFieldRow } from "../settings/input-field-row";
import { ReadOnlyValue, SelectOrText } from "../settings/select-or-text";
import { levelNote } from "../settings/organization-value-note";
import { ModelGenerationFields } from "../model-generation-fields";
import {
  useOrgPackageSettings,
  useSettingLevel,
  useUpdateOrgPackageSettings,
} from "../../hooks/use-org-package-settings";
import {
  inheritedValue,
  inheritsGeneration,
  initialModelDraft,
  inheritOptionLabel,
  overridingModelName,
  spaceModelBody,
  orgModelBody,
  type SettingLevel,
  type SpaceOverride,
  type ValueOverride,
} from "../../lib/setting-level";

type OrgSettings = NonNullable<ReturnType<typeof useOrgPackageSettings>["data"]>;

/** What every section is given by the tab: its level, and the organization's settings there. */
interface LevelProps {
  packageId: string;
  level: SettingLevel;
  canWrite: boolean;
  /** Read at the organization's level only. */
  organization: OrgSettings | undefined;
}

// ─── Input Settings Section ─────────────────────────────────────────

/**
 * The editor layer of input resolution, at one level: the value each parameter takes when the
 * caller does not supply one and, in a space, whether the caller may supply one at all. A space's
 * field left empty takes the organization's value, shown as its placeholder (`inherited`); the
 * organization's level holds values only, the locks being each space's.
 *
 * A space's halves are FULL replacements on the wire (`PUT .../input-settings` with
 * `{ values, locked_fields }`), so the whole section saves at once; the organization's values go
 * as a merge patch (`inputValuesPatch`).
 *
 * Values are validated server-side against `input.schema` with `required`
 * dropped, and the form mirrors that: leaving a required field empty here is
 * legitimate and means "ask it at launch". Locking a required field with
 * nothing behind it is the one refused combination (400
 * `locked_required_field_empty`), surfaced as a toast naming the field.
 */
function InputSettingsSection({
  packageId,
  level,
  canWrite,
  wrapper,
  initialValues,
  initialLocked,
  inherited,
  overriding,
  isHistorical,
}: {
  packageId: string;
  level: SettingLevel;
  canWrite: boolean;
  wrapper: SchemaWrapper;
  initialValues: Record<string, unknown>;
  initialLocked: string[];
  /** The organization's values, which a space's empty field takes. */
  inherited: Record<string, unknown>;
  /** At the organization's level, per field, the spaces setting their own value. */
  overriding: Record<string, ValueOverride[]>;
  isHistorical?: boolean;
}) {
  const { t } = useTranslation(["agents"]);
  const saveSpace = useSaveInputSettings(packageId);
  const saveOrg = useUpdateOrgPackageSettings(packageId, "agent");
  const pending = saveSpace.isPending || saveOrg.isPending;
  const labels = useSchemaFormLabels();
  const upload = useUploadClient();
  const draft = useSettingDraft({ values: initialValues, locked_fields: initialLocked });
  const { values, locked_fields: locked } = draft.value;
  const atOrg = level === "organization";

  const defaults = authorDefaults(wrapper.schema);
  const keys = getOrderedKeys(wrapper.schema, wrapper.property_order);
  const required = new Set(wrapper.schema.required ?? []);

  const setFieldValue = (key: string, next: unknown) => {
    draft.set((previous) => {
      const values = { ...previous.values };
      if (next === undefined) delete values[key];
      else values[key] = next;
      return { ...previous, values };
    });
  };
  const toggleLock = (key: string, on: boolean) =>
    draft.set((previous) =>
      toggleInputLock(previous, key, on, { saved: initialValues, inherited }),
    );

  return (
    <div className="flex flex-col gap-3 py-4">
      <div className="flex flex-col gap-4">
        {keys.map((key) => (
          <InputSettingRow
            key={key}
            fieldKey={key}
            wrapper={wrapper}
            value={values[key]}
            authorDefault={defaults[key]}
            inherited={inherited[key]}
            note={levelNote(t, level, {
              packageId,
              type: "agent",
              target: { setting: "value", field: key },
              overrides: overriding[key] ?? [],
              value: atOrg ? initialValues[key] : values[key],
              inherited: atOrg ? defaults[key] : inherited[key],
              format: formatInputValue,
              same: sameInputValue,
              // A lock keeps the space's own value: the field is unlocked before it is reset.
              onReset:
                canWrite && !locked.includes(key) ? () => setFieldValue(key, undefined) : undefined,
              pending,
            })}
            locked={atOrg ? undefined : locked.includes(key)}
            // A required field locks with a value only (400 `locked_required_field_empty`).
            lockable={
              !required.has(key) ||
              values[key] !== undefined ||
              inherited[key] !== undefined ||
              defaults[key] !== undefined
            }
            disabled={isHistorical || !canWrite || pending}
            labels={labels}
            upload={upload}
            onValueChange={(next) => setFieldValue(key, next)}
            onLockChange={(on) => toggleLock(key, on)}
          />
        ))}
      </div>
      {canWrite && (
        <ManualSave
          dirty={draft.dirty}
          onDiscard={draft.reset}
          onSave={async () => {
            const sent = draft.value;
            if (atOrg) {
              await saveOrg.save({ values: inputValuesPatch(draft.baseline.values, sent.values) });
            } else await saveSpace.mutateAsync(sent);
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
  inherited,
  note,
  locked,
  lockable,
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
  inherited: unknown;
  /** Where the field stands against the other level (`levelNote`). */
  note: ReactNode;
  /** Absent at the organization's level, where nothing is locked. */
  locked: boolean | undefined;
  /** False for a required field nothing fills: it cannot be locked yet (but can be unlocked). */
  lockable: boolean;
  disabled?: boolean;
  labels: ReturnType<typeof useSchemaFormLabels>;
  upload: ReturnType<typeof useUploadClient>;
  onValueChange: (next: unknown) => void;
  onLockChange: (locked: boolean) => void;
}) {
  const { t } = useTranslation(["agents"]);
  const lockBlocked = !locked && !lockable;
  const lockHintId = `lock-hint-${fieldKey}`;
  return (
    <InputFieldRow
      fieldKey={fieldKey}
      wrapper={wrapper}
      value={value}
      placeholder={inherited === undefined ? undefined : formatInputValue(inherited)}
      disabled={disabled}
      labels={labels}
      upload={upload}
      onValueChange={onValueChange}
      // One line down the cascade: the other level, then the author's default.
      hint={[
        note,
        authorDefault !== undefined &&
          t("detail.inputSettings.authorDefault", { value: formatInputValue(authorDefault) }),
      ]
        .filter(Boolean)
        .map((part, index) => (
          <Fragment key={index}>
            {index > 0 && " · "}
            {part}
          </Fragment>
        ))}
      control={
        locked !== undefined && (
          <div className="flex items-center gap-1.5">
            <Checkbox
              id={`lock-${fieldKey}`}
              checked={locked}
              onCheckedChange={(checked) => onLockChange(Boolean(checked))}
              disabled={disabled || lockBlocked}
              aria-describedby={lockBlocked ? lockHintId : undefined}
            />
            <Label
              htmlFor={`lock-${fieldKey}`}
              className="text-muted-foreground cursor-pointer text-xs font-normal whitespace-nowrap"
              title={t(
                lockBlocked
                  ? "detail.inputSettings.lockNeedsValue"
                  : "detail.inputSettings.lockHint",
              )}
            >
              {t("detail.inputSettings.lock")}
            </Label>
            {lockBlocked && (
              <span id={lockHintId} className="sr-only">
                {t("detail.inputSettings.lockNeedsValue")}
              </span>
            )}
          </div>
        )
      }
    />
  );
}

// ─── Model Section ──────────────────────────────────────────────────

function ModelSection({ packageId, level, canWrite, organization }: LevelProps) {
  const atOrg = level === "organization";
  const { data: orgModels, isLoading: modelsLoading } = useModels();
  const space = useAgentModel(atOrg ? undefined : packageId);
  if (modelsLoading || space.isLoading) return <SettingsSkeleton rows={3} />;
  const stored = atOrg
    ? organization && {
        modelId: organization.modelId,
        generation: organization.generation_config,
        organization: { modelId: null, generation: null },
      }
    : space.data;
  if (!orgModels || orgModels.length === 0 || !stored) return null;

  return (
    <ModelSectionEditor
      // A draft never changes level.
      key={level}
      packageId={packageId}
      level={level}
      canWrite={canWrite}
      orgModels={orgModels}
      initialModelId={stored.modelId}
      initialGeneration={stored.generation ?? {}}
      organizationModelId={stored.organization.modelId}
      organizationGeneration={stored.organization.generation ?? {}}
      overriding={organization?.overrides.model ?? []}
    />
  );
}

function ModelSectionEditor({
  packageId,
  level,
  canWrite,
  orgModels,
  initialModelId,
  initialGeneration,
  organizationModelId,
  organizationGeneration,
  overriding,
}: {
  packageId: string;
  level: SettingLevel;
  canWrite: boolean;
  orgModels: OrgModelInfo[];
  initialModelId: string | null;
  initialGeneration: ModelGenerationSettings;
  /** In a space, the organization's choice for this agent. */
  organizationModelId: string | null;
  /** In a space, the organization's generation settings, shown while the space inherits them. */
  organizationGeneration: ModelGenerationSettings;
  /** At the organization's level, the spaces naming their own model. */
  overriding: SpaceOverride[];
}) {
  const { t } = useTranslation(["settings", "agents"]);
  const setAgentModel = useSetAgentModel(packageId);
  const setOrgModel = useUpdateOrgPackageSettings(packageId, "agent");
  const pending = setAgentModel.isPending || setOrgModel.isPending;
  const draft = useSettingDraft(
    initialModelDraft(
      level,
      { modelId: initialModelId, generation: initialGeneration },
      organizationModelId,
    ),
  );
  const { modelId, generation } = draft.value;

  // Unfiltered on purpose — see the same call in `run-overrides-panel.tsx`:
  // the inherited model must be named even when it is unusable.
  const modelOf = (id: string | null) => orgModels.find((m) => m.id === id);
  const inheritedId = inheritedValue(
    level,
    organizationModelId,
    orgModels.find((m) => m.is_default)?.id ?? null,
  );
  const inheritedModel = modelOf(inheritedId);
  const modelName = (id: string) => modelOf(id)?.label ?? id;
  const inheritLabel = inheritOptionLabel(t, level, inheritedId && modelName(inheritedId));
  const resolvedModel = modelId ? modelOf(modelId) : inheritedModel;
  const inherits = inheritsGeneration(level, modelId, organizationModelId);
  const pick = (nextModelId: string | null) => {
    const nextModel = nextModelId ? modelOf(nextModelId) : inheritedModel;
    const nextGeneration = inheritsGeneration(level, nextModelId, organizationModelId)
      ? {}
      : reconcileModelGenerationSettings(generation, nextModel?.generation);
    draft.set({ modelId: nextModelId, generation: nextGeneration });
  };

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
        note={levelNote(t, level, {
          packageId,
          type: "agent",
          target: { setting: "model" },
          overrides: overriding,
          value: level === "organization" ? initialModelId : modelId,
          inherited: inheritedId,
          format: (value) => overridingModelName(t, value, modelName),
          onReset: canWrite ? () => pick(null) : undefined,
          pending,
        })}
      >
        {(labelId) =>
          canWrite ? (
            <ModelSelect
              models={orgModels}
              value={modelId}
              inherit={{ label: inheritLabel, modelId: inheritedId }}
              onChange={pick}
              disabled={pending}
            />
          ) : (
            <ReadOnlyValue labelledBy={labelId}>
              {modelId ? modelName(modelId) : inheritLabel}
            </ReadOnlyValue>
          )
        }
      </SettingRow>

      <ModelGenerationFields
        model={resolvedModel}
        // Inheriting, the space's own stays empty (the save sends none); the organization's shows.
        value={inherits ? organizationGeneration : generation}
        disabled={!canWrite || pending || inherits}
        onChange={(nextGeneration) => {
          draft.set({ modelId, generation: nextGeneration });
        }}
      />
      {canWrite && (
        <ManualSave
          dirty={draft.dirty}
          onDiscard={draft.reset}
          onSave={async () => {
            const sent = draft.value;
            if (level === "organization") await setOrgModel.save(orgModelBody(sent));
            else {
              await setAgentModel.mutateAsync(spaceModelBody(sent, organizationModelId));
            }
            draft.accept(sent);
          }}
        />
      )}
    </>
  );
}

// ─── Proxy & Run Size: applied at once ──────────────────────────────

const INHERIT = "__inherit__";
const NO_OPTIONS: SelectOption[] = [];

/**
 * A setting applied as soon as it is picked (the proxy, the run size): its select, whose first
 * option inherits, the note against the other level, and the write's feedback.
 */
function AppliedSettingRow<V extends string>({
  packageId,
  level,
  canWrite,
  setting,
  label,
  description,
  overrides,
  stored,
  inherited,
  name,
  leading = NO_OPTIONS,
  options,
  space,
  orgBody,
}: Omit<LevelProps, "organization"> & {
  setting: "proxy" | "run_size";
  label: string;
  description: ReactNode;
  overrides: readonly SpaceOverride[];
  stored: V | null;
  /** What `null` takes: the default at the organization's level, the organization's in a space. */
  inherited: V | null;
  name: (value: V) => string;
  /** Options after the inherit one, before `options`. */
  leading?: SelectOption[];
  options: SelectOption[];
  /** The space's write. */
  space: {
    mutate: (value: V | null) => void;
    isPending: boolean;
    isSuccess: boolean;
    isError: boolean;
  };
  orgBody: (
    value: V | null,
  ) => Parameters<ReturnType<typeof useUpdateOrgPackageSettings>["set"]>[0];
}) {
  const { t } = useTranslation(["agents"]);
  const setOrg = useUpdateOrgPackageSettings(packageId, "agent");
  const atOrg = level === "organization";
  const mutation = atOrg ? setOrg : space;
  const write = (value: V | null) => (atOrg ? setOrg.set(orgBody(value)) : space.mutate(value));
  return (
    <SettingRow
      label={label}
      description={description}
      note={levelNote(t, level, {
        packageId,
        type: "agent",
        target: { setting },
        overrides,
        value: stored,
        inherited,
        format: (value) => name(value as V),
        onReset: canWrite ? () => write(null) : undefined,
        pending: mutation.isPending,
      })}
      status={
        <SaveFeedback
          pending={mutation.isPending}
          success={mutation.isSuccess}
          error={mutation.isError}
        />
      }
    >
      {(labelId) => (
        <SelectOrText
          canWrite={canWrite}
          aria-labelledby={labelId}
          value={stored ?? INHERIT}
          onValueChange={(v) => write(v === INHERIT ? null : (v as V))}
          disabled={mutation.isPending}
          leading={[
            { value: INHERIT, label: inheritOptionLabel(t, level, inherited && name(inherited)) },
            ...leading,
          ]}
          options={options}
        />
      )}
    </SettingRow>
  );
}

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
      <EmptyStateAction
        action={{
          label: t("proxies.add", { ns: "settings" }),
          to: "/org-settings/proxies?newProxy=1",
          hidden: !canReach("/org-settings/proxies") || !can("proxies:write"),
        }}
      />
    </EmptyState>
  );
}

function ProxySection(props: LevelProps) {
  const { packageId, level, organization } = props;
  const { t } = useTranslation(["agents", "settings"]);
  const atOrg = level === "organization";
  const { data: orgProxies, isLoading: orgProxiesLoading } = useProxies();
  const space = useAgentProxy(atOrg ? undefined : packageId);
  const setAgentProxy = useSetAgentProxy(packageId);
  if (orgProxiesLoading || space.isLoading) return <SettingsSkeleton rows={1} />;
  if (!orgProxies) return null;
  if (orgProxies.length === 0) return <NoProxyState />;
  const stored = atOrg ? organization : space.data;
  if (!stored) return null;

  const none = t("proxies.agent.none", { ns: "settings" });
  return (
    <AppliedSettingRow
      {...props}
      setting="proxy"
      label={t("detail.configuration.proxyRoute")}
      description={t("detail.configuration.proxyDescription")}
      overrides={organization?.overrides.proxy ?? []}
      stored={stored.proxyId}
      inherited={inheritedValue(
        level,
        space.data?.organization.proxyId ?? null,
        orgProxies.find((p) => p.is_default && p.enabled)?.id ?? null,
      )}
      name={(id) => (id === "none" ? none : (orgProxies.find((p) => p.id === id)?.label ?? id))}
      leading={[{ value: "none", label: none }]}
      options={orgProxies.map((p) => ({ value: p.id, label: p.label }))}
      space={setAgentProxy}
      orgBody={(proxyId) => ({ proxyId })}
    />
  );
}

/** The size runs get for `size` stored: itself, or the largest the instance ceiling allows. */
function heldUnderCeiling(
  sizes: readonly { size: RunSize; allowed: boolean }[],
  size: RunSize,
): RunSize {
  if (sizes.find((s) => s.size === size)?.allowed) return size;
  return [...sizes].reverse().find((s) => s.allowed)?.size ?? size;
}

function RunSizeSection(props: LevelProps) {
  const { packageId, level, organization } = props;
  const { t, i18n } = useTranslation(["agents"]);
  const atOrg = level === "organization";
  // The sizes the instance offers, read in the working space at either level.
  const { data: runSize, isLoading, error } = useAgentRunSize(packageId);
  const setAgentRunSize = useSetAgentRunSize(packageId);
  if (isLoading) return <SettingsSkeleton rows={1} />;
  if (error) return <ErrorState error={error} compact />;
  if (!runSize || (atOrg && !organization)) return null;

  const sizeLabel = (size: RunSize) => {
    const entry = runSize.sizes.find((s) => s.size === size);
    return entry
      ? t("detail.configuration.runSizeOption", {
          size: size.toUpperCase(),
          memory: formatMemoryMb(entry.memory_mb, i18n.language),
          cpu: entry.cpu,
        })
      : size.toUpperCase();
  };
  const stored = atOrg ? (organization?.run_size ?? null) : runSize.run_size;
  const effective = atOrg
    ? stored && heldUnderCeiling(runSize.sizes, stored)
    : runSize.effective_size;
  // A stored size the instance ceiling lowers; the inherit option names the size runs get.
  const ceilinged = stored !== null && stored !== effective;
  const fallback = inheritedValue(level, runSize.organization.run_size, runSize.default_size);

  return (
    <AppliedSettingRow
      {...props}
      setting="run_size"
      label={t("detail.configuration.runSize")}
      description={
        <>
          {t(
            atOrg
              ? "detail.configuration.runSizeDescriptionOrganization"
              : "detail.configuration.runSizeDescription",
          )}
          {!runSize.applied && (
            <span className="block" data-testid="agent-run-size-not-applied">
              {t("detail.configuration.runSizeNotApplied")}
            </span>
          )}
          {runSize.applied && ceilinged && effective && (
            <span className="text-warning block" data-testid="agent-run-size-ceiling">
              {t("detail.configuration.runSizeCeiling", { size: effective.toUpperCase() })}
            </span>
          )}
        </>
      }
      overrides={organization?.overrides.run_size ?? []}
      stored={stored}
      inherited={fallback && heldUnderCeiling(runSize.sizes, fallback)}
      name={sizeLabel}
      options={runSize.sizes.map((s) => ({
        value: s.size,
        label: sizeLabel(s.size),
        disabled: !s.allowed && s.size !== stored,
      }))}
      space={setAgentRunSize}
      orgBody={(size) => ({ run_size: size })}
    />
  );
}

// ─── Main Tab ───────────────────────────────────────────────────────

export function AgentConfigurationTab({
  packageId,
  inputWrapperOverride,
  isHistorical,
  section,
}: {
  packageId: string;
  /** The pinned version's input wrapper — the schema a historical view edits against. */
  inputWrapperOverride?: SchemaWrapper;
  isHistorical?: boolean;
  /** One section per settings entry: the rail decides which, this renders it. */
  section: "model" | "proxy" | "size" | "inputs";
}) {
  const { t } = useTranslation(["agents"]);
  const { data: detail } = usePackageDetail("agent", packageId);
  const { level, canWrite } = useSettingLevel("agent");
  const atOrg = level === "organization";
  const wrapper = inputWrapperOverride ?? detail?.input;
  const showInputSettings = hasInputFields(wrapper);
  // In a space, the detail and the space's reads carry the organization's values; at its level,
  // the organization's read, for a section that edits it.
  const readsOrganization = atOrg && (section !== "inputs" || (!isHistorical && showInputSettings));
  const organization = useOrgPackageSettings(packageId, readsOrganization);

  if (readsOrganization && organization.isLoading) {
    return <SettingsSkeleton rows={section === "model" || section === "inputs" ? 3 : 1} />;
  }
  if (readsOrganization && organization.error) {
    return <ErrorState error={organization.error} compact />;
  }
  const orgSettings = readsOrganization ? organization.data : undefined;
  const levelProps = { packageId, level, canWrite, organization: orgSettings };
  if (section === "model") return <ModelSection {...levelProps} />;
  if (section === "proxy") return <ProxySection {...levelProps} />;
  if (section === "size") return <RunSizeSection {...levelProps} />;

  // section === "inputs" — a pinned version has no editable defaults: the
  // settings belong to the installation, not to the frozen bundle.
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

  if (!detail) return null;
  if (!showInputSettings || !wrapper) {
    return <p className="text-muted-foreground text-sm">{t("detail.emptyConfig")}</p>;
  }
  if (atOrg && !orgSettings) return null;

  return (
    <InputSettingsSection
      // Not remounted when the saved settings change: the draft keeps unsaved edits across
      // refetches, and a remount would take the focus away mid-typing. A draft never changes level.
      key={level}
      packageId={packageId}
      level={level}
      canWrite={canWrite}
      wrapper={wrapper}
      initialValues={orgSettings?.values ?? detail.input.values}
      initialLocked={atOrg ? [] : detail.input.locked_fields}
      inherited={atOrg ? {} : detail.input.organization.values}
      overriding={orgSettings?.overrides.values ?? {}}
      isHistorical={isHistorical}
    />
  );
}
