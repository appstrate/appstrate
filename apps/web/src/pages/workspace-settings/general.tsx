// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { AppWindow, Plus, X } from "lucide-react";
import { useLatestWrite } from "../../hooks/use-latest-write";
import { usePermissions } from "../../hooks/use-permissions";
import { ConfirmModal } from "../../components/confirm-modal";
import { Button } from "@appstrate/ui/components/button";
import { PendingButton } from "@/components/app-ui/pending-button";
import { Input } from "@appstrate/ui/components/input";
import { useSpace, useSpaces, useUpdateSpace, useDeleteSpace } from "../../hooks/use-spaces";
import { useCurrentSpaceId } from "../../hooks/use-current-space";
import { useOrgPath } from "../../hooks/use-scope";
import { ErrorState, EmptyState } from "../../components/page-states";
import { SettingsSkeleton } from "../../components/loading-skeletons";
import { FormSkeleton } from "../../components/form-skeleton";
import { ManualSave } from "../../components/settings/manual-save";
import { SaveFeedback } from "../../components/settings/save-feedback";
import { fieldWriteState } from "../../lib/field-write-state";
import { useSettingDraft } from "../../hooks/use-setting-draft";
import { RadioGroup, RadioGroupItem } from "@appstrate/ui/components/radio-group";
import { Label } from "@appstrate/ui/components/label";
import { Switch } from "@appstrate/ui/components/switch";
import { SPACE_VISIBILITIES } from "@appstrate/core/permissions";
import { RoleCatalogState } from "../../components/role-catalog-state";
import { SpaceRoleSelect } from "../../components/space-role-select";
import { useSpaceRoleOptions, type SpaceRolePreset } from "../../hooks/use-roles";
import type { components } from "../../api/client";
import { SettingsGroup, SettingRow } from "../../components/settings/setting-row";
import { AppearancePicker } from "../../components/appearance-picker";
import { ApiError } from "../../api/errors";
import { toastError } from "../../lib/mutation-error";
import {
  spaceAppearanceBody,
  spaceSettingsUpdate,
  type SpaceAppearanceChange,
  visibilityChangeNeedsConfirmation,
} from "../../lib/space-update-body";

type SpaceVisibility = components["schemas"]["SpaceObject"]["visibility"];
type SpaceUpdateBody = NonNullable<
  Parameters<ReturnType<typeof useUpdateSpace>["mutate"]>[0]["body"]
>;

export function WorkspaceSettingsGeneralPage() {
  const { t } = useTranslation(["settings", "common"]);
  const spaceId = useCurrentSpaceId();
  const { data: space, isLoading, error } = useSpace(spaceId ?? "");
  // The shell's listing already holds this space: the form waits drawn from it.
  const { data: spaces } = useSpaces();
  const listed = spaces?.find((row) => row.id === spaceId);

  if (!spaceId) return <EmptyState message={t("spaces.noSpaceSelected")} icon={AppWindow} />;
  if (isLoading)
    return listed ? (
      <FormSkeleton>
        <GeneralForm spaceId={spaceId} space={listed} />
      </FormSkeleton>
    ) : (
      <SettingsSkeleton />
    );
  if (error) return <ErrorState error={error} />;
  // Settled with neither a row nor a refusal: the space is not readable from here.
  if (!space) return <ErrorState message={t("error.resourceUnavailable", { ns: "common" })} />;

  return <GeneralForm key={spaceId} spaceId={spaceId} space={space} />;
}

function GeneralForm({
  spaceId,
  space,
}: {
  spaceId: string;
  space: {
    name: string;
    icon: string | null;
    color: string | null;
    isDefault: boolean;
    settings?: { allowedRedirectDomains?: string[] };
    visibility: SpaceVisibility;
    default_role: SpaceRolePreset;
    credential_proxy_open: boolean;
    /** A member's own space: always private, no members but its owner (§3.6). */
    personal: boolean;
  };
}) {
  const { t } = useTranslation(["settings", "common"]);
  const { can } = usePermissions();
  const navigate = useNavigate();
  const orgPath = useOrgPath();
  const updateMutation = useUpdateSpace();
  const deleteMutation = useDeleteSpace();

  // The text fields are one draft with Save; visibility, default role and the credential
  // proxy switch are single choices, written as they are picked.
  const draft = useSettingDraft({
    name: space.name,
    domains: space.settings?.allowedRedirectDomains ?? [],
  });
  const activeDomains = draft.value.domains;
  const [editedVisibility, setEditedVisibility] = useState<SpaceVisibility | null>(null);
  const [editedDefaultRole, setEditedDefaultRole] = useState<SpaceRolePreset | null>(null);
  const activeVisibility = editedVisibility ?? space.visibility;
  const activeDefaultRole = editedDefaultRole ?? space.default_role;
  const [editedProxyOpen, setEditedProxyOpen] = useState<boolean | null>(null);
  const activeProxyOpen = editedProxyOpen ?? space.credential_proxy_open;
  const [pendingClose, setPendingClose] = useState<SpaceVisibility | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);

  // The assignable presets come from the org's role catalogue, which a space
  // admin may read without owning it.
  const {
    roles,
    rolesKnown,
    isLoading: rolesLoading,
    error: rolesError,
    refetch: refetchRoles,
  } = useSpaceRoleOptions(spaceId);
  const presetOptions = (roles ?? [])
    .filter((role) => role.kind === "preset")
    .map((role) => ({ value: role.key, label: t(`roles.preset.${role.key}`) }));

  // A single choice is shown as picked and written at once. The space mutation leaves its
  // refusals to the caller (`useUpdateSpace`): a refused choice shows the stored value
  // again, not the one the server refused.
  const commitChoice = <T,>(
    next: T,
    setEdited: (value: T | null) => void,
    body: SpaceUpdateBody,
    onSuccess?: () => void,
  ) => {
    setEdited(next);
    updateMutation.mutate(
      { params: { path: { id: spaceId } }, body },
      {
        onSuccess,
        onError: (error) => {
          toastError(error);
          setEdited(null);
        },
      },
    );
  };
  const commitVisibility = (next: SpaceVisibility) =>
    commitChoice(next, setEditedVisibility, { visibility: next }, () => setPendingClose(null));
  const chooseVisibility = (next: SpaceVisibility) => {
    if (next === activeVisibility) return;
    if (visibilityChangeNeedsConfirmation(activeVisibility, next)) setPendingClose(next);
    else commitVisibility(next);
  };
  const commitDefaultRole = (next: SpaceRolePreset) =>
    commitChoice(next, setEditedDefaultRole, { default_role: next });
  const commitProxyOpen = (next: boolean) =>
    commitChoice(next, setEditedProxyOpen, { credential_proxy_open: next });
  // The picker fires a write per arrow key: one in flight, the newest value after it.
  const writeAppearance = useLatestWrite();
  const saveAppearance = (change: SpaceAppearanceChange) => {
    writeAppearance(change.field, change.value, () =>
      updateMutation
        .mutateAsync({ params: { path: { id: spaceId } }, body: spaceAppearanceBody(change) })
        .catch((error: unknown) => {
          toastError(error);
          throw error;
        }),
    );
  };
  const setDomains = (next: string[]) => draft.set((previous) => ({ ...previous, domains: next }));
  const save = async () => {
    const sent = draft.value;
    const saved = await updateMutation
      .mutateAsync({
        params: { path: { id: spaceId } },
        body: spaceSettingsUpdate(draft.baseline, sent),
      })
      .catch((error: unknown) => {
        toastError(error);
        throw error;
      });
    draft.accept(sent, {
      name: saved.name,
      domains: saved.settings?.allowedRedirectDomains ?? [],
    });
  };

  return (
    <>
      <fieldset disabled={updateMutation.isPending}>
        <SettingsGroup title={t("workspaceSettings.sectionGeneral")}>
          <SettingRow variant="field" label={t("spaces.nameLabel")}>
            <Input
              value={draft.value.name}
              disabled={updateMutation.isPending}
              aria-label={t("spaces.nameLabel")}
              placeholder={t("spaces.namePlaceholder")}
              onChange={(event) =>
                draft.set((previous) => ({ ...previous, name: event.target.value }))
              }
            />
          </SettingRow>

          {space.personal ? (
            <p className="text-muted-foreground pb-8 text-sm">
              {t("spaces.personal.settingsLocked")}
            </p>
          ) : (
            <>
              {/* A personal space has no appearance of its own: it is drawn as its owner.
                  A single choice, written as it is picked. */}
              <SettingRow
                variant="field"
                label={t("spaces.appearanceLabel")}
                description={t("spaces.appearanceDescription")}
                status={<SaveFeedback {...fieldWriteState(updateMutation, ["icon", "color"])} />}
              >
                <div className="w-full min-w-0">
                  {/* Keyed: no tab carries over to another space. Never disabled by a pending
                      write — each arrow key on the colours is a PATCH, and disabling would drop
                      the focus; the writes are serialised, the last pick wins. */}
                  <AppearancePicker
                    key={spaceId}
                    value={{ icon: space.icon, color: space.color }}
                    allow={["lucide", "emoji"]}
                    seed={spaceId}
                    label={space.name}
                    onChange={(next) => {
                      if (next.icon !== undefined)
                        saveAppearance({ field: "icon", value: next.icon });
                      if (next.color !== undefined)
                        saveAppearance({ field: "color", value: next.color });
                    }}
                  />
                </div>
              </SettingRow>

              <SettingRow
                variant="field"
                label={t("spaces.redirectDomains")}
                description={t("spaces.redirectDomainsHint")}
              >
                <div className="flex w-full flex-col gap-2">
                  {activeDomains.map((domain, index) => (
                    <div key={index} className="flex w-full items-center gap-2">
                      <Input
                        type="text"
                        value={domain}
                        className="min-w-0 flex-1"
                        onChange={(e) =>
                          setDomains(
                            activeDomains.map((d, i) => (i === index ? e.target.value : d)),
                          )
                        }
                        placeholder="example.com"
                        aria-label={t("spaces.domainAriaLabel", { index: index + 1 })}
                      />
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        aria-label={t("spaces.removeDomain")}
                        onClick={() => setDomains(activeDomains.filter((_, i) => i !== index))}
                      >
                        <X />
                      </Button>
                    </div>
                  ))}
                  {/* An empty row is not a domain: Save ignores it until it is filled. */}
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="self-start"
                    onClick={() => setDomains([...activeDomains, ""])}
                  >
                    <Plus className="mr-1.5" />
                    {t("spaces.addDomain")}
                  </Button>
                </div>
              </SettingRow>

              {/* Who reaches this space without an explicit membership row (RBAC
            spec §3.1). Radios rather than a select: the three answers differ
            in consequence, not in degree, and each needs its sentence. */}
              <SettingRow
                variant="field"
                label={t("spaces.visibilityLabel")}
                description={t("spaces.visibilityHint")}
                status={<SaveFeedback {...fieldWriteState(updateMutation, "visibility")} />}
              >
                <div className="flex w-full flex-col gap-3">
                  <RadioGroup
                    value={activeVisibility}
                    onValueChange={(value) => chooseVisibility(value as SpaceVisibility)}
                    disabled={space.isDefault || updateMutation.isPending}
                    aria-label={t("spaces.visibilityLabel")}
                  >
                    {SPACE_VISIBILITIES.map((value) => (
                      <div key={value} className="flex items-start gap-2">
                        <RadioGroupItem
                          value={value}
                          id={`space-visibility-${value}`}
                          className="mt-1 shrink-0"
                        />
                        <Label
                          htmlFor={`space-visibility-${value}`}
                          className="flex min-w-0 flex-col items-start gap-1"
                        >
                          <span>{t(`spaces.visibility.${value}`)}</span>
                          <span className="text-muted-foreground text-sm leading-relaxed font-normal">
                            {t(`spaces.visibilityDesc.${value}`)}
                          </span>
                        </Label>
                      </div>
                    ))}
                  </RadioGroup>
                  <p className="text-muted-foreground text-xs">{t("spaces.adminAccessHint")}</p>
                  {space.isDefault && (
                    <p className="text-muted-foreground text-xs">
                      {t("spaces.visibilityDefaultLocked")}
                    </p>
                  )}
                </div>
              </SettingRow>

              {/* Only an `open` space has implicit members, so only it has a preset
            to give them. */}
              {activeVisibility === "open" && (
                <SettingRow
                  variant="field"
                  label={t("spaces.defaultRoleLabel")}
                  description={t("spaces.defaultRoleHint")}
                  status={<SaveFeedback {...fieldWriteState(updateMutation, "default_role")} />}
                >
                  <div className="flex w-full flex-col gap-2">
                    <SpaceRoleSelect
                      id="space-default-role"
                      className="w-full sm:w-[240px]"
                      value={activeDefaultRole}
                      options={presetOptions}
                      fallbackLabel={t(`roles.preset.${activeDefaultRole}`)}
                      // Without the catalogue (failed or not readable) the stored preset still
                      // shows, read-only; `RoleCatalogState` below says why.
                      disabled={updateMutation.isPending || !rolesKnown}
                      loading={rolesLoading}
                      onValueChange={(value) => commitDefaultRole(value as SpaceRolePreset)}
                    />
                    <p className="text-muted-foreground text-xs">
                      {t(`roles.presetDesc.${activeDefaultRole}`)}
                    </p>
                    <RoleCatalogState
                      pending={null}
                      isLoading={rolesLoading}
                      rolesKnown={rolesKnown}
                      error={rolesError}
                      refetch={() => void refetchRoles()}
                      emptyMessage={
                        presetOptions.length === 0 ? t("spaces.noAssignablePresets") : null
                      }
                    />
                    <p className="text-muted-foreground text-xs">{t("spaces.defaultRoleImpact")}</p>
                  </div>
                </SettingRow>
              )}
            </>
          )}

          {/* Drawn on a personal space too, read-only: the server refuses the switch there
              (`personal_space_immutable`) and it stays open — the space's only member reaches
              only the connections they put in it. */}
          <SettingRow
            variant="toggle"
            label={
              <Label
                htmlFor="space-credential-proxy-open"
                className={space.personal ? undefined : "cursor-pointer"}
              >
                {t("spaces.credentialProxyOpenLabel")}
              </Label>
            }
            description={
              space.personal
                ? t("spaces.personal.credentialProxyAlwaysOpen")
                : t("spaces.credentialProxyOpenHint")
            }
            details={space.personal ? undefined : t("spaces.credentialProxyOpenDetails")}
            status={
              space.personal ? undefined : (
                <SaveFeedback {...fieldWriteState(updateMutation, "credential_proxy_open")} />
              )
            }
          >
            <Switch
              id="space-credential-proxy-open"
              checked={activeProxyOpen}
              disabled={space.personal || updateMutation.isPending}
              onCheckedChange={(checked) => commitProxyOpen(checked === true)}
            />
          </SettingRow>
        </SettingsGroup>
      </fieldset>
      <ManualSave dirty={draft.dirty} onSave={save} onDiscard={draft.reset} />

      {/* The danger zone is a settings group like any other. Its exception is
          the CONTROL — a button that opens a confirm — which is what the row
          pattern says a destructive setting looks like, rather than a red-bordered
          card that reads as a different kind of screen. */}
      {!space.isDefault && !space.personal && can("spaces:delete") && (
        <SettingsGroup title={t("spaces.dangerZone")}>
          <SettingRow
            variant="action"
            label={t("spaces.deleteTitle")}
            description={t("spaces.deleteDesc")}
          >
            <PendingButton
              variant="destructive"
              pending={deleteMutation.isPending}
              onClick={() => setConfirmOpen(true)}
            >
              {t("btn.delete")}
            </PendingButton>
          </SettingRow>
        </SettingsGroup>
      )}

      <ConfirmModal
        open={pendingClose !== null}
        onClose={() => setPendingClose(null)}
        title={t("spaces.closeConfirmTitle")}
        confirmLabel={t("spaces.closeConfirm")}
        description={t("spaces.closeUnsharesConnections")}
        isPending={updateMutation.isPending}
        onConfirm={() => pendingClose && commitVisibility(pendingClose)}
      />

      <ConfirmModal
        open={confirmOpen}
        onClose={() => setConfirmOpen(false)}
        title={t("spaces.deleteDialogTitle")}
        confirmLabel={t("btn.delete", { ns: "common" })}
        description={t("spaces.deleteConfirm", { name: space.name })}
        isPending={deleteMutation.isPending}
        onConfirm={() => {
          deleteMutation.mutate(
            { params: { path: { id: spaceId } } },
            {
              onSuccess: () => {
                setConfirmOpen(false);
                navigate(orgPath("settings/spaces"));
              },
              // A space that homes packages refuses (409 `space_homes_packages`,
              // RBAC spec §6.9) and the detail names them — but not how to act
              // on it, which is one move per package from its own page.
              onError: (error) =>
                toastError(error, {
                  description:
                    error instanceof ApiError && error.code === "space_homes_packages"
                      ? t("spaces.deleteHomesPackagesHint")
                      : undefined,
                }),
            },
          );
        }}
      />
    </>
  );
}
