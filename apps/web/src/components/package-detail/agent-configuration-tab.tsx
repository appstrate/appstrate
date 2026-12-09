// SPDX-License-Identifier: Apache-2.0

import { Fragment, type ComponentProps, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { Globe } from "lucide-react";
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
import { ModelGenerationFields } from "../model-generation-fields";
import {
  useOrgPackageSettings,
  useSettingLevel,
  useUpdateOrgPackageSettings,
} from "../../hooks/use-org-package-settings";
import { overridesNote } from "../settings/overrides-note";
import { OrganizationValueNote } from "../settings/organization-value-note";
import {
  inheritedName,
  inheritedValue,
  inheritsGeneration,
  initialModelDraft,
  inheritOptionLabel,
  organizationValueNote,
  spaceModelBody,
  orgModelBody,
  type SettingLevel,
  type SpaceOverride,
} from "../../lib/setting-level";

// ─── Read-only value ────────────────────────────────────────────────

/** A select the reader may not write, read as the label of its chosen option, still named by its label. */
function SelectOrText({
  canWrite,
  ...select
}: ComponentProps<typeof OptionSelect> & { canWrite: boolean }) {
  if (canWrite) return <OptionSelect {...select} />;
  const chosen = [...(select.leading ?? []), ...select.options].find(
    (option) => option.value === select.value,
  );
  return (
    <p id={select.id} aria-labelledby={select["aria-labelledby"]} className="text-sm">
      {chosen?.label ?? select.value}
    </p>
  );
}

// ─── Input Settings Section ─────────────────────────────────────────

/**
 * The editor layer of input resolution, at one level: the value each parameter takes when the
 * caller does not supply one and, in a space, whether the caller may supply one at all. A space's
 * field left empty takes the organization's value, shown as its placeholder (`inherited`); the
 * organization's level holds values only, the locks being each space's.
 *
 * A space's halves are FULL replacements on the wire (`PUT .../input-settings` with
 * `{ values, locked_fields }`), and the organization's `values` replace its stored ones, which is
 * why the whole section saves at once rather than per field — a partial write would silently
 * clear the rest.
 *
 * Values are validated server-side against `input.schema` with `required`
 * dropped, and the form mirrors that: leaving a required field empty here is
 * legitimate and means "ask it at launch". Locking a required field with
 * nothing behind it is the one refused combination (400
 * `locked_required_field_empty`), surfaced as a toast naming the field.
 *
 * Save sends the values and locks together after explicit confirmation.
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
  overriding: Record<string, SpaceOverride[]>;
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
            note={
              level === "organization"
                ? overridesNote({
                    packageId,
                    type: "agent",
                    target: { setting: "value", field: key },
                    overrides: overriding[key] ?? [],
                    // A space leaving the field empty gets the organization's value, else the author's.
                    organization: namedInput(t, initialValues[key] ?? defaults[key]),
                    format: formatInputValue,
                    same: sameInputValue,
                  })
                : spaceNote(
                    organizationValueNote(t, {
                      own: values[key],
                      inherited: inherited[key],
                      inheritedLabel: formatInputValue(inherited[key]),
                      same: sameInputValue,
                    }),
                    canWrite ? () => setFieldValue(key, undefined) : undefined,
                    pending,
                  )
            }
            locked={level === "space" ? locked.includes(key) : undefined}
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
            if (level === "space") await saveSpace.mutateAsync(sent);
            else await saveOrg.save({ values: sent.values });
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
  /** Where the field stands against the other level: the overrides pill, or the organization's value. */
  note: ReactNode;
  /** Absent at the organization's level, where nothing is locked. */
  locked: boolean | undefined;
  /** False for a required field nothing fills: it cannot be locked yet (a locked one can still be unlocked). */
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

/** An input value with its name, « aucun défaut » when nothing holds one. */
function namedInput(t: TFunction, value: unknown) {
  return {
    value,
    label: inheritedName(t, value === undefined ? null : formatInputValue(value)),
  };
}

/** A space's note against the organization (`organizationValueNote`) with « Rétablir »; null without one. */
function spaceNote(text: string | null, onReset: (() => void) | undefined, disabled: boolean) {
  return text && <OrganizationValueNote text={text} onReset={onReset} disabled={disabled} />;
}

// ─── Model Section ──────────────────────────────────────────────────

function ModelSection({ packageId }: { packageId: string }) {
  const { level, canWrite } = useSettingLevel("org-agents:configure");
  const atOrg = level === "organization";
  const { data: orgModels, isLoading: modelsLoading } = useModels();
  const space = useAgentModel(atOrg ? undefined : packageId);
  const organization = useOrgPackageSettings(packageId, atOrg);
  if (modelsLoading || space.isLoading || organization.isLoading) {
    return <SettingsSkeleton rows={3} />;
  }
  if (organization.error) return <ErrorState error={organization.error} compact />;
  const stored = atOrg
    ? organization.data && {
        modelId: organization.data.modelId,
        generation: organization.data.generation_config,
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
      overriding={atOrg ? (organization.data?.overrides.model ?? []) : []}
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
  const inheritedLabel = inheritedId && (inheritedModel?.label ?? inheritedId);
  const inheritLabel = inheritOptionLabel(t, level, inheritedLabel);
  const resolvedModel = modelId ? modelOf(modelId) : inheritedModel;
  const inherits = inheritsGeneration(level, modelId, organizationModelId);
  const modelName = (id: string) => modelOf(id)?.label ?? id;
  const pick = (nextModelId: string | null) => {
    const nextModel = nextModelId ? modelOf(nextModelId) : inheritedModel;
    const nextGeneration = inheritsGeneration(level, nextModelId, organizationModelId)
      ? {}
      : reconcileModelGenerationSettings(generation, nextModel?.generation);
    draft.set({ modelId: nextModelId, generation: nextGeneration });
  };
  // What a space following the organization runs: its stored model, else the default.
  const organizationModel = initialModelId ?? inheritedId;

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
        note={
          level === "organization"
            ? overridesNote({
                packageId,
                type: "agent",
                target: { setting: "model" },
                overrides: overriding,
                organization: {
                  value: organizationModel,
                  label: inheritedName(t, organizationModel && modelName(organizationModel)),
                },
                format: (value) => modelName(String(value)),
              })
            : spaceNote(
                organizationValueNote(t, { own: modelId, inherited: inheritedId, inheritedLabel }),
                canWrite ? () => pick(null) : undefined,
                pending,
              )
        }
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
            <p aria-labelledby={labelId} className="text-sm">
              {modelId ? modelName(modelId) : inheritLabel}
            </p>
          )
        }
      </SettingRow>

      <ModelGenerationFields
        model={resolvedModel}
        // Inheriting, the space's own stays empty (the save sends none) and the organization's shows.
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

const INHERIT = "__inherit__";

function ProxySection({ packageId }: { packageId: string }) {
  const { t } = useTranslation(["agents", "settings"]);
  const { level, canWrite } = useSettingLevel("org-agents:configure");
  const atOrg = level === "organization";
  const { data: orgProxies, isLoading: orgProxiesLoading } = useProxies();
  const space = useAgentProxy(atOrg ? undefined : packageId);
  const organization = useOrgPackageSettings(packageId, atOrg);
  const setAgentProxy = useSetAgentProxy(packageId);
  const setOrgProxy = useUpdateOrgPackageSettings(packageId, "agent");
  if (orgProxiesLoading || space.isLoading || organization.isLoading) {
    return <SettingsSkeleton rows={1} />;
  }
  if (organization.error) return <ErrorState error={organization.error} compact />;
  if (!orgProxies) return null;
  if (orgProxies.length === 0) return <NoProxyState />;
  const stored = atOrg ? organization.data : space.data;
  if (!stored) return null;

  const proxyName = (id: string) =>
    id === "none"
      ? t("proxies.agent.none", { ns: "settings" })
      : (orgProxies.find((p) => p.id === id)?.label ?? id);
  const inherited = inheritedValue(
    level,
    space.data?.organization.proxyId ?? null,
    orgProxies.find((p) => p.is_default && p.enabled)?.id ?? null,
  );
  const mutation = atOrg ? setOrgProxy : setAgentProxy;
  const inheritedLabel = inherited && proxyName(inherited);
  // What a space following the organization routes through: its stored proxy, else the default.
  const organizationProxy = atOrg ? (stored.proxyId ?? inherited) : null;

  return (
    <>
      <SettingRow
        label={t("detail.configuration.proxyRoute")}
        description={t("detail.configuration.proxyDescription")}
        note={
          atOrg
            ? overridesNote({
                packageId,
                type: "agent",
                target: { setting: "proxy" },
                overrides: organization.data?.overrides.proxy ?? [],
                organization: {
                  value: organizationProxy,
                  label: inheritedName(t, organizationProxy && proxyName(organizationProxy)),
                },
                format: (value) => proxyName(String(value)),
              })
            : spaceNote(
                organizationValueNote(t, { own: stored.proxyId, inherited, inheritedLabel }),
                canWrite ? () => setAgentProxy.mutate(null) : undefined,
                mutation.isPending,
              )
        }
      >
        {(labelId) => (
          <SelectOrText
            canWrite={canWrite}
            aria-labelledby={labelId}
            value={stored.proxyId ?? INHERIT}
            onValueChange={(v) => {
              const proxyId = v === INHERIT ? null : v;
              if (atOrg) setOrgProxy.set({ proxyId });
              else setAgentProxy.mutate(proxyId);
            }}
            disabled={mutation.isPending}
            leading={[
              {
                value: INHERIT,
                label: inheritOptionLabel(t, level, inheritedLabel),
              },
              { value: "none", label: t("proxies.agent.none", { ns: "settings" }) },
            ]}
            options={orgProxies.map((p) => ({ value: p.id, label: p.label }))}
          />
        )}
      </SettingRow>
      <SaveFeedback
        pending={mutation.isPending}
        success={mutation.isSuccess}
        error={mutation.isError}
      />
    </>
  );
}

// ─── Run Size Section ───────────────────────────────────────────────

/** The size runs get for `size` stored: itself, or the largest the instance ceiling allows. */
function heldUnderCeiling(
  sizes: readonly { size: RunSize; allowed: boolean }[],
  size: RunSize,
): RunSize {
  if (sizes.find((s) => s.size === size)?.allowed) return size;
  return [...sizes].reverse().find((s) => s.allowed)?.size ?? size;
}

function RunSizeSection({ packageId }: { packageId: string }) {
  const { t, i18n } = useTranslation(["agents"]);
  const { level, canWrite } = useSettingLevel("org-agents:configure");
  const atOrg = level === "organization";
  // The sizes the instance offers, read in the working space at either level.
  const { data: agentRunSize, isLoading } = useAgentRunSize(packageId);
  const organization = useOrgPackageSettings(packageId, atOrg);
  const setAgentRunSize = useSetAgentRunSize(packageId);
  const setOrgRunSize = useUpdateOrgPackageSettings(packageId, "agent");
  if (isLoading || organization.isLoading) return <SettingsSkeleton rows={1} />;
  if (organization.error) return <ErrorState error={organization.error} compact />;
  if (!agentRunSize || (atOrg && !organization.data)) return null;

  const sizeLabel = (size: RunSize) => {
    const entry = agentRunSize.sizes.find((s) => s.size === size);
    return entry
      ? t("detail.configuration.runSizeOption", {
          size: size.toUpperCase(),
          memory: formatMemoryMb(entry.memory_mb, i18n.language),
          cpu: entry.cpu,
        })
      : size.toUpperCase();
  };
  const stored = atOrg ? (organization.data?.run_size ?? null) : agentRunSize.run_size;
  const effective = atOrg
    ? stored && heldUnderCeiling(agentRunSize.sizes, stored)
    : agentRunSize.effective_size;
  // A stored size the instance ceiling lowers. With nothing stored, the inherit option already
  // names the size runs really get.
  const ceilinged = stored !== null && stored !== effective;
  // With nothing stored in the space, runs get the effective size: the inherited one, ceiling applied.
  const inherited =
    !atOrg && stored === null
      ? agentRunSize.effective_size
      : inheritedValue(level, agentRunSize.organization.run_size, agentRunSize.default_size);
  const mutation = atOrg ? setOrgRunSize : setAgentRunSize;
  const inheritedLabel = inherited && sizeLabel(inherited);
  // What a space following the organization gets: its stored size, else the default.
  const organizationSize = atOrg ? (stored ?? inherited) : null;

  return (
    <SettingRow
      label={t("detail.configuration.runSize")}
      description={
        <>
          {t(
            atOrg
              ? "detail.configuration.runSizeDescriptionOrganization"
              : "detail.configuration.runSizeDescription",
          )}
          {!agentRunSize.applied && (
            <span className="block" data-testid="agent-run-size-not-applied">
              {t("detail.configuration.runSizeNotApplied")}
            </span>
          )}
          {agentRunSize.applied && ceilinged && effective && (
            <span className="text-warning block" data-testid="agent-run-size-ceiling">
              {t("detail.configuration.runSizeCeiling", { size: effective.toUpperCase() })}
            </span>
          )}
        </>
      }
      note={
        atOrg
          ? overridesNote({
              packageId,
              type: "agent",
              target: { setting: "run_size" },
              overrides: organization.data?.overrides.run_size ?? [],
              organization: {
                value: organizationSize,
                label: inheritedName(t, organizationSize && sizeLabel(organizationSize)),
              },
              format: (value) => sizeLabel(value as RunSize),
            })
          : spaceNote(
              organizationValueNote(t, { own: stored, inherited, inheritedLabel }),
              canWrite ? () => setAgentRunSize.mutate(null) : undefined,
              mutation.isPending,
            )
      }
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
          onValueChange={(v) => {
            const size = v === INHERIT ? null : (v as RunSize);
            if (atOrg) setOrgRunSize.set({ run_size: size });
            else setAgentRunSize.mutate(size);
          }}
          disabled={mutation.isPending}
          leading={[
            {
              value: INHERIT,
              label: inheritOptionLabel(t, level, inheritedLabel),
            },
          ]}
          options={agentRunSize.sizes.map((s) => ({
            value: s.size,
            label: sizeLabel(s.size),
            disabled: !s.allowed && s.size !== stored,
          }))}
        />
      )}
    </SettingRow>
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
  const { level, canWrite } = useSettingLevel("org-agents:configure");
  // Edited at the organization's level; in a space, the detail carries them as placeholders.
  const organization = useOrgPackageSettings(
    packageId,
    level === "organization" && section === "inputs" && !isHistorical,
  );

  const wrapper = inputWrapperOverride ?? detail?.input;
  const showInputSettings = hasInputFields(wrapper);

  if (section === "model") return <ModelSection packageId={packageId} />;
  if (section === "proxy") return <ProxySection packageId={packageId} />;
  if (section === "size") return <RunSizeSection packageId={packageId} />;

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
  if (level === "organization") {
    if (organization.isLoading) return <SettingsSkeleton rows={3} />;
    if (organization.error) return <ErrorState error={organization.error} compact />;
    if (!organization.data) return null;
  }

  return (
    <InputSettingsSection
      // Not remounted when the saved settings change: the draft keeps unsaved edits across
      // refetches, and a remount would take the focus away mid-typing. A draft never changes level.
      key={level}
      packageId={packageId}
      level={level}
      canWrite={canWrite}
      wrapper={wrapper}
      initialValues={
        level === "organization" ? (organization.data?.values ?? {}) : detail.input.values
      }
      initialLocked={level === "organization" ? [] : detail.input.locked_fields}
      inherited={level === "organization" ? {} : detail.input.organization.values}
      overriding={level === "organization" ? (organization.data?.overrides.values ?? {}) : {}}
      isHistorical={isHistorical}
    />
  );
}
