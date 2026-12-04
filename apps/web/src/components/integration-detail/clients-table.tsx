// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, KeyRound, Plus } from "lucide-react";
import { acquiresByConnectLogin } from "@appstrate/core/integration";
import { Button } from "@appstrate/ui/components/button";
import { Input } from "@appstrate/ui/components/input";
import { Label } from "@appstrate/ui/components/label";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { Switch } from "@appstrate/ui/components/switch";
import { CheckboxField } from "../app-ui/checkbox-field";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@appstrate/ui/components/dropdown-menu";
import { FormItem } from "../app-ui/form-item";
import { CopyBlock } from "../copy-block";
import { ClientOriginOptions } from "./client-origin-options";
import { CallbackUrlHint } from "../package-detail/callback-url-hint";
import { ConfirmModal } from "../confirm-modal";
import { FormModal } from "../form-modal";
import { errorMessage } from "../../lib/mutation-error";
import { DataTable } from "../data-table";
import { EmptyState } from "../page-states";
import { SettingsSkeleton } from "../loading-skeletons";
import { SkeletonLine } from "../skeleton-line";
import { usePermissions } from "../../hooks/use-permissions";
import { useUrlModalTarget } from "../../hooks/use-url-modal";
import { useOverviewMode, useWorkingSpaceWording } from "../../hooks/use-overview-mode";
import { SettingRow, SettingsGroup } from "../settings/setting-row";
import { SaveFeedback } from "../settings/save-feedback";
import { DefaultClientField, type DefaultClientOption } from "./default-client-field";
import { clientDeeds, useIntegrationClientColumns } from "./integration-columns";
import {
  EDIT_OAUTH_CLIENT_PARAM,
  integrationClientModalRef,
  integrationClientModalValue,
  clientChoiceLabel,
  clientDisplayName,
  defaultClient,
  inheritRefused,
  mergeClientTiers,
  adoptableSystemClientRefs,
  inheritedOrgDefaultName,
  orgDefaultChoices,
  spaceDefaultBody,
  spaceDefaultChoices,
  spaceDefaultValue,
  INHERIT_ORG_DEFAULT,
  initialClientOrigin,
  lockedOrgDefaultRef,
  lockedSpaceChoiceRef,
  oauthClientCreateBody,
  oauthClientFormState,
  type ClientOrigin,
  type ClientRow,
  type DefaultClientChoice,
} from "../../lib/integration-clients";
import {
  useIntegrationDetail,
  useIntegrationClients,
  useSetSpaceDefaultIntegrationClient,
  useSetOrgDefaultIntegrationClient,
  useSetOrgDefaultClientEnforcement,
  useCreateIntegrationOAuthClient,
  useUpdateIntegrationOAuthClient,
  useDeleteIntegrationOAuthClient,
  usePromoteIntegrationOAuthClient,
  type IntegrationClient,
  type IntegrationAuthStatus,
  type IntegrationClientTier,
  type IntegrationManifestAuth,
} from "../../hooks/use-integrations";

// ─────────────────────────────────────────────
// OAuth client (admin) — create / edit modal
// ─────────────────────────────────────────────

/**
 * Register a new custom OAuth client (`mode: "create"`) or edit an existing
 * one in place (`mode: "edit"`, preloaded from its descriptor). The parent
 * mounts this only while open, keyed by mode+clientRef, so field state resets
 * cleanly between invocations. The client secret is write-only — never echoed
 * back, shown as a placeholder when one is already set.
 */
type ModalState =
  | { mode: "create"; tier: IntegrationClientTier }
  | { mode: "edit"; tier: IntegrationClientTier; client: IntegrationClient }
  | null;

/**
 * The client's redirect URI override and the exact redirect_uri connect sends — none for a
 * `connect.login` auth, whose first token comes from a token request, not a redirect.
 */
export function OAuthClientRedirectFields({
  authKey,
  authDecl,
  redirectUri,
  onRedirectUriChange,
  platformRedirectUri,
}: {
  authKey: string;
  authDecl?: IntegrationManifestAuth;
  redirectUri: string;
  onRedirectUriChange: (value: string) => void;
  platformRedirectUri: string;
}) {
  const { t } = useTranslation("settings");
  if (authDecl && acquiresByConnectLogin(authDecl)) return null;
  // What connect will send for THIS client. Named once: the copy block and the
  // publisher hint below must agree, and they diverge the moment the same
  // expression is spelled out twice.
  const effectiveRedirectUri = redirectUri.trim() || platformRedirectUri;
  return (
    <>
      <FormItem
        id={`redir-${authKey}`}
        label={t("integration.oauthClient.redirectUri")}
        className="sm:col-span-2"
      >
        <Input
          type="url"
          value={redirectUri}
          onChange={(e) => onRedirectUriChange(e.target.value)}
        />
      </FormItem>
      {/* The redirect_uri connect will send for THIS client: the override typed above when it
          is set, else the platform callback. Providers compare it byte-for-byte and reject a
          mismatch with an opaque error, so the admin is shown the exact string to register
          rather than left to reconstruct it from the browser's origin (which is NOT
          authoritative — `APP_URL` is). */}
      <div className="flex flex-col gap-1 sm:col-span-2">
        <p className="text-muted-foreground text-[0.7rem]">
          {t("integration.oauthClient.platformRedirectUri")}
        </p>
        <CopyBlock
          value={effectiveRedirectUri}
          dense
          testId={`platform-redirect-uri-modal-${authKey}`}
        />
        {/* AFPS §7.10: `auths.<key>.callback_url_hint`, its `{{callback_url}}` placeholder
            resolved against the SAME value shown above. */}
        {authDecl?.callback_url_hint && (
          <CallbackUrlHint
            hint={authDecl.callback_url_hint}
            callbackUrl={effectiveRedirectUri}
            authKey={authKey}
          />
        )}
      </div>
    </>
  );
}

function OAuthClientModal({
  tier,
  packageId,
  authKey,
  authDecl,
  mode,
  existing,
  platformRedirectUri,
  systemClientRefs,
  onClose,
}: {
  tier: IntegrationClientTier;
  packageId: string;
  authKey: string;
  authDecl?: IntegrationManifestAuth;
  mode: "create" | "edit";
  existing?: IntegrationClient;
  platformRedirectUri: string;
  /** The platform clients this registration may still adopt. */
  systemClientRefs: readonly string[];
  onClose: () => void;
}) {
  const { t } = useTranslation("settings");
  const create = useCreateIntegrationOAuthClient(tier);
  const update = useUpdateIntegrationOAuthClient(tier);
  const mutation = mode === "create" ? create : update;
  const pending = mutation.isPending;
  // Offered, the platform's client is the default: an administrator adopts it unless they bring
  // their own. Only a registration chooses; an edit always shows an own client.
  const [origin, setOrigin] = useState<ClientOrigin>(initialClientOrigin(mode, systemClientRefs));
  const [systemClientRef, setSystemClientRef] = useState(systemClientRefs[0] ?? "");
  const [clientId, setClientId] = useState(existing?.client_id ?? "");
  const [clientSecret, setClientSecret] = useState("");
  const [redirectUri, setRedirectUri] = useState(existing?.redirect_uri ?? "");
  // The admin's own declaration, read back from the row — NOT re-derived from
  // the absence of a secret. The old `!has_client_secret` guess could not tell
  // "declared public" from "secret not entered yet", so reopening a client
  // saved without one came back checked with the secret field disabled, and a
  // secret typed after that was never sent.
  const [publicClient, setPublicClient] = useState(
    existing ? existing.token_endpoint_auth_method === "none" : false,
  );
  // Registration with no secret and no public declaration is refused by the
  // API (400). Catching it here keeps the refusal on the field it belongs to
  // rather than in a toast, and — more importantly — stops the form from
  // sending an inferred `""`, which used to register a PUBLIC client from an
  // admin who never declared one and then showed the box ticked on reopen.
  // An edit is exempt: there an untouched secret field means PRESERVE.
  const { offered, adopting, secretMissing, submitDisabled } = oauthClientFormState({
    mode,
    adoptableRefs: systemClientRefs,
    origin,
    systemClientRef,
    clientId,
    clientSecret,
    publicClient,
  });
  // "Reward early, punish late" (same rule as `useAppForm`'s `showError`): the
  // message appears once the admin has touched the field or tried to submit,
  // never on a form they have not filled in yet.
  const [secretTouched, setSecretTouched] = useState(false);
  const [attempted, setAttempted] = useState(false);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    setAttempted(true);
    if (secretMissing) return;
    // Declared, not inferred: the server records `none` instead of guessing
    // from a blank secret. And on an edit an untouched secret field is OMITTED
    // rather than sent as `""` — sending it would clear the stored credential
    // and flip a confidential client public, for an edit that only meant to
    // change the redirect URI.
    const method = publicClient ? { token_endpoint_auth_method: "none" as const } : {};
    if (mode === "create") {
      const body = oauthClientCreateBody(
        adopting
          ? { origin: "platform", systemClientRef }
          : { origin: "own", clientId, clientSecret, publicClient, redirectUri },
      );
      create.mutate({ params: { path: { packageId, authKey } }, body }, { onSuccess: onClose });
    } else {
      // PATCH: `client_id` is immutable and never sent; a cleared redirect URI
      // is `null`; an untouched secret field is OMITTED rather than sent as `""`.
      const body = {
        ...method,
        redirect_uri: redirectUri || null,
        ...(publicClient
          ? { client_secret: "" }
          : clientSecret
            ? { client_secret: clientSecret }
            : {}),
      };
      update.mutate(
        { params: { path: { packageId, clientId: existing!.client_ref } }, body },
        { onSuccess: onClose },
      );
    }
  };

  return (
    <FormModal
      onClose={onClose}
      title={
        mode === "create"
          ? t("integration.oauthClient.modalCreateTitle")
          : t("integration.oauthClient.btnEdit")
      }
      onSubmit={submit}
      isPending={pending}
      error={mutation.error ? errorMessage(mutation.error) : null}
      submitLabel={
        mode === "create"
          ? t("integration.oauthClient.btnRegister")
          : t("integration.oauthClient.btnEdit")
      }
      submitDisabled={submitDisabled}
      submitTestId={`oauth-client-save-${authKey}`}
      formProps={{ className: "grid gap-3 sm:grid-cols-2" }}
    >
      {offered && (
        <ClientOriginOptions
          authKey={authKey}
          value={origin}
          onValueChange={setOrigin}
          systemClientRefs={systemClientRefs}
          systemClientRef={systemClientRef}
          onSystemClientRefChange={setSystemClientRef}
          disabled={pending}
        />
      )}
      {!adopting && (
        <>
          <FormItem id={`cid-${authKey}`} label={t("oauthClients.clientIdColumn")}>
            <Input
              value={clientId}
              onChange={(e) => setClientId(e.target.value)}
              disabled={mode === "edit"}
              data-testid={`oauth-clientid-${authKey}`}
            />
          </FormItem>
          <FormItem
            id={`csecret-${authKey}`}
            label={t("integration.oauthClient.clientSecret")}
            error={
              secretMissing && (secretTouched || attempted) ? (
                <span data-testid={`oauth-clientsecret-error-${authKey}`}>
                  {t("integration.oauthClient.clientSecretRequired")}
                </span>
              ) : undefined
            }
          >
            <Input
              type="password"
              value={clientSecret}
              onChange={(e) => setClientSecret(e.target.value)}
              onBlur={() => setSecretTouched(true)}
              disabled={publicClient}
              placeholder={existing?.has_client_secret ? "••••••••" : ""}
              data-testid={`oauth-clientsecret-${authKey}`}
            />
          </FormItem>
          <OAuthClientRedirectFields
            authKey={authKey}
            authDecl={authDecl}
            redirectUri={redirectUri}
            onRedirectUriChange={setRedirectUri}
            platformRedirectUri={platformRedirectUri}
          />
          <CheckboxField
            id={`public-client-${authKey}`}
            className="sm:col-span-2"
            label={t("integration.oauthClient.publicClient")}
            checked={publicClient}
            onCheckedChange={(c) => setPublicClient(Boolean(c))}
          />
        </>
      )}
    </FormModal>
  );
}

// ─────────────────────────────────────────────
// OAuth clients — CRUD hub
// ─────────────────────────────────────────────

/**
 * The options of a field: its leading entry (« inherit »), then each client as « name · level »,
 * then the stored default when it may no longer be chosen (an adopted platform client gone), kept
 * so the field names it rather than its id.
 */
function useDefaultClientOptions(
  choices: readonly DefaultClientChoice[],
  current: ClientRow | undefined,
  leading?: DefaultClientOption,
): DefaultClientOption[] {
  const { t } = useTranslation("settings");
  const stale =
    current && !choices.some((choice) => choice.clientRef === current.client.client_ref)
      ? [
          {
            value: current.client.client_ref,
            label: `${clientChoiceLabel({ name: clientDisplayName(current.client), level: current.level }, t)} · ${t("integration.clients.unavailable")}`,
            disabled: true,
          },
        ]
      : [];
  return [
    ...(leading ? [leading] : []),
    ...choices.map((choice) => ({ value: choice.clientRef, label: clientChoiceLabel(choice, t) })),
    ...stale,
  ];
}

/**
 * The admin hub for an auth's OAuth clients, in ONE table: the space's own clients and the
 * organization's (usable by every space), an adopted platform client among them, each once, with
 * the spaces each is the default of. Two fields above the table choose the defaults: the working
 * space's (its own pick, or the organization's) and, with `org-integrations:configure`, the
 * organization's. An admin registers as many clients as needed, at the space's level or at the
 * organization's; edits or deletes each. Auto-provisioned (remote MCP
 * DCR/CIMD) auths have no organization level and keep ONE machine client, shown read-only with a
 * delete action that re-triggers registration; an opt-in manual path covers the rare server needing
 * a pre-registered public client. Secrets are never returned by the endpoint.
 */
export function ClientsTable({
  packageId,
  authKey,
  authDecl,
  autoProvisioned,
  systemClients,
}: {
  packageId: string;
  authKey: string;
  authDecl?: IntegrationManifestAuth;
  autoProvisioned: boolean;
  systemClients: IntegrationAuthStatus["system_clients"];
}) {
  const { t } = useTranslation("settings");
  const spaceWording = useWorkingSpaceWording("settings");
  // A space's own setting is set from inside that space, never from « Tous les espaces ».
  const { on: overview } = useOverviewMode();
  const { can } = usePermissions();
  const canConfigure = can("integrations:configure");
  // An auto-provisioned auth has no org list to manage (no client an admin registers or chooses
  // there); its org-tier machine client, listed with the space's clients, stays the org admin's to
  // delete.
  const canManageOrg = !autoProvisioned && can("org-integrations:configure");
  const canDeleteOrgMachineClients = can("org-integrations:configure");
  const spaceClients = useIntegrationClients("space", packageId, authKey);
  const orgClients = useIntegrationClients("org", canManageOrg ? packageId : undefined, authKey);
  // Read from the same query key the page already holds, rather than threading
  // the value down through `ConfigAuthBlock`, which would carry a prop it never
  // reads. React Query dedupes, so this costs no request.
  const { data: detail } = useIntegrationDetail(packageId);
  const platformRedirectUri = detail?.platform_redirect_uri ?? "";
  const setSpaceDefault = useSetSpaceDefaultIntegrationClient();
  const setOrgDefault = useSetOrgDefaultIntegrationClient();
  const setEnforcement = useSetOrgDefaultClientEnforcement();
  const [confirmEnforce, setConfirmEnforce] = useState(false);
  const deleteSpaceClient = useDeleteIntegrationOAuthClient("space");
  const deleteOrgClient = useDeleteIntegrationOAuthClient("org");
  const promote = usePromoteIntegrationOAuthClient();
  const [newTier, setNewTier] = useState<IntegrationClientTier | null>(null);
  // Several tables can share a page (one per auth): each answers only the parameter
  // scoped to its own `authKey` (`?editOauthClient=<authKey>:<client_ref>`).
  const [confirmDelete, setConfirmDelete] = useState<ClientRow | null>(null);
  const [confirmPromote, setConfirmPromote] = useState<ClientRow | null>(null);
  // Auto-provisioned auths hide the manual register button by default — their
  // token endpoint only accepts a DCR/CIMD-acquired client, so a hand-entered
  // one usually points at the wrong server and disables auto-registration. Keep
  // an opt-in escape hatch for the rare server needing a pre-registered client.
  const [showManual, setShowManual] = useState(false);

  const spaceDefault = spaceClients.data?.default ?? null;
  // The organization enforces its default: a space registers no client and chooses no default.
  const enforced = spaceClients.data?.default_enforced ?? false;
  const offDefault = orgClients.data?.off_default;
  const rows = mergeClientTiers(
    spaceClients.data?.clients ?? [],
    canManageOrg ? orgClients.data?.clients : undefined,
    {
      default: spaceDefault,
      org_default_ref: spaceClients.data?.org_default_ref ?? null,
    },
  );
  const loading = spaceClients.isLoading || (canManageOrg && orgClients.isLoading);
  const inUse = defaultClient(spaceClients.data);
  const orgListRead = canManageOrg && orgClients.data !== undefined;
  const spaceChoices = spaceDefaultChoices(rows);
  const orgChoices = orgDefaultChoices(rows);
  const orgDefaultName = inheritedOrgDefaultName(rows);
  const spaceOptions = useDefaultClientOptions(
    spaceChoices,
    rows.find((row) => row.spaceChoice),
    // With no org default, the server refuses « inherit » once the space has a client of its own.
    inheritRefused(rows)
      ? {
          value: INHERIT_ORG_DEFAULT,
          label: t("integration.clients.inheritRefused"),
          disabled: true,
        }
      : {
          value: INHERIT_ORG_DEFAULT,
          label: t("integration.clients.inheritFrom", {
            client: orgDefaultName ?? t("integration.clients.inheritNone"),
          }),
        },
  );
  const orgDefaultRow = rows.find((row) => row.orgDefault && row.inOrgList);
  const orgOptions = useDefaultClientOptions(orgChoices, orgDefaultRow);
  const lockedOrgRef = lockedOrgDefaultRef(rows);
  const lockedSpaceRef = lockedSpaceChoiceRef(rows);
  const hasAutoClient = rows.some((row) => row.client.auto_provisioned);
  // Classic auths always allow registering more clients; auto-provisioned
  // auths only via the opt-in escape hatch (and only when none is registered yet).
  const registrable = !autoProvisioned || (showManual && !hasAutoClient);
  // A space registers none while the organization enforces its default.
  const canRegisterInSpace = registrable && !enforced;
  const canRegisterInOrg = registrable && canManageOrg;
  const canRegister = canRegisterInSpace || canRegisterInOrg;
  const tierOf = (row: ClientRow): IntegrationClientTier => (row.level === "org" ? "org" : "space");
  // A parameter typed in the URL opens only what the table itself would offer.
  const editClient = useUrlModalTarget(
    EDIT_OAUTH_CLIENT_PARAM,
    spaceClients.data && (!canManageOrg || orgClients.data)
      ? rows.filter((row) => clientDeeds(row, canManageOrg).editable)
      : undefined,
    (row) => integrationClientModalValue(authKey, row.client.client_ref),
    { ownsValue: (value) => integrationClientModalRef(authKey, value) !== null },
  );
  const editedRow = editClient.target;
  const modal: ModalState = editedRow
    ? { mode: "edit", tier: tierOf(editedRow), client: editedRow.client }
    : (newTier === "space" && canRegisterInSpace) || (newTier === "org" && canRegisterInOrg)
      ? { mode: "create", tier: newTier }
      : null;
  const closeModal = editedRow ? editClient.close : () => setNewTier(null);
  const pendingRemoval = [deleteSpaceClient, deleteOrgClient, promote].find(
    (mutation) => mutation.isPending,
  );
  const pendingClientRef = pendingRemoval?.variables?.params.path.clientId ?? null;
  const columns = useIntegrationClientColumns({
    canManageOrg,
    canDeleteOrgMachineClients,
    pendingClientRef,
    deleteLockReason: ({ client }) =>
      client.client_ref === lockedOrgRef
        ? t("integration.clients.orgDefault.deleteLocked")
        : client.client_ref === lockedSpaceRef
          ? spaceWording(
              "integration.clients.spaceDefault.deleteLocked",
              "integration.clients.spaceDefault.deleteLockedIn",
            )
          : undefined,
    onEdit: (row) => editClient.open(integrationClientModalValue(authKey, row.client.client_ref)),
    onPromote: (row) => setConfirmPromote(row),
    onDelete: (row) => setConfirmDelete(row),
  });
  const deleteMutation =
    confirmDelete && tierOf(confirmDelete) === "org" ? deleteOrgClient : deleteSpaceClient;

  // The header's button and the empty list's are the same action; only the header's carries the
  // test ids and the compact size.
  const registerClient = (inEmpty: boolean) => {
    if (!canRegister) return null;
    // One level only: the space's without the organization right, the organization's while it
    // enforces its default.
    const oneTier: IntegrationClientTier | null = !canRegisterInOrg
      ? "space"
      : canRegisterInSpace
        ? null
        : "org";
    const trigger = (
      <Button
        type="button"
        size="sm"
        variant="outline"
        className={inEmpty ? undefined : "h-7 text-xs"}
        data-testid={inEmpty ? undefined : `oauth-client-register-${authKey}`}
        onClick={oneTier ? () => setNewTier(oneTier) : undefined}
      >
        <Plus />
        {t("integration.clients.register")}
        {!oneTier && <ChevronDown />}
      </Button>
    );
    // Two levels to register at: the level is chosen before the form,
    // so one form serves both.
    if (oneTier) return trigger;
    return (
      <DropdownMenu>
        <DropdownMenuTrigger render={trigger} />
        <DropdownMenuContent align="end">
          <DropdownMenuItem onClick={() => setNewTier("space")}>
            {spaceWording(
              "integration.clients.registerSpace",
              "integration.clients.registerSpaceIn",
            )}
          </DropdownMenuItem>
          <DropdownMenuItem
            onClick={() => setNewTier("org")}
            data-testid={inEmpty ? undefined : `org-oauth-client-register-${authKey}`}
          >
            {t("integration.clients.registerOrg")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    );
  };

  return (
    <div className="mb-3" data-testid={`oauth-clients-list-${authKey}`}>
      <div className="mb-2 flex items-center justify-between gap-2">
        <h4 className="text-sm font-medium">{t("integration.clients.title")}</h4>
        {registerClient(false)}
      </div>

      {/* The two defaults, above the table they are chosen from; each field waits in its place. */}
      {loading && !autoProvisioned && (!overview || canManageOrg) && (
        <div data-testid={`oauth-client-defaults-loading-${authKey}`}>
          {!overview && <SettingsSkeleton rows={1} className="mb-4" />}
          {canManageOrg && (
            <div className="mb-4">
              <SkeletonLine className="mb-4 w-32 text-base font-semibold" />
              <SettingsSkeleton rows={1} />
              {/* The enforcement switch: label over description, the switch beside them. */}
              <div className="mt-8 flex items-center justify-between gap-4">
                <div className="min-w-0 flex-1">
                  <SkeletonLine className="w-56 text-sm" />
                  <SkeletonLine className="mt-1 w-72 max-w-full text-xs leading-relaxed" />
                </div>
                <Skeleton className="h-6 w-11 rounded-full" />
              </div>
            </div>
          )}
        </div>
      )}
      {!loading && !overview && !autoProvisioned && spaceChoices.length > 0 && (
        <div className="mb-4" data-testid={`oauth-client-space-default-${authKey}`}>
          <DefaultClientField
            label={t("integration.clients.spaceDefault.label")}
            description={t(
              enforced
                ? "integration.clients.spaceDefault.enforced"
                : "integration.clients.spaceDefault.description",
            )}
            options={spaceOptions}
            value={spaceDefaultValue(spaceDefault)}
            canWrite={canConfigure && !enforced}
            mutation={setSpaceDefault}
            onSelect={(value) =>
              setSpaceDefault.mutate({
                params: { path: { packageId, authKey } },
                body: spaceDefaultBody(value),
              })
            }
            testId={`space-default-client-${authKey}`}
          />
        </div>
      )}
      {!loading && orgListRead && orgChoices.length > 0 && (
        <SettingsGroup title={t("integration.clients.orgGroup")} className="mb-4">
          <DefaultClientField
            label={t("integration.clients.orgDefault.label")}
            description={t("integration.clients.orgDefault.description")}
            options={orgOptions}
            value={orgDefaultRow?.client.client_ref ?? null}
            placeholder={t("integration.clients.orgDefault.none")}
            canWrite
            mutation={setOrgDefault}
            onSelect={(value) =>
              setOrgDefault.mutate({
                params: { path: { packageId, authKey } },
                body: { client_ref: value },
              })
            }
            testId={`org-default-client-${authKey}`}
          />
          {orgDefaultRow && (
            <SettingRow
              variant="toggle"
              label={
                <Label htmlFor={`enforce-org-client-${authKey}`} className="cursor-pointer">
                  {t("integration.clients.enforce.label")}
                </Label>
              }
              description={t("integration.clients.enforce.description")}
              status={
                <SaveFeedback
                  pending={setEnforcement.isPending}
                  success={setEnforcement.isSuccess}
                  error={setEnforcement.isError}
                />
              }
            >
              <Switch
                id={`enforce-org-client-${authKey}`}
                data-testid={`enforce-org-client-${authKey}`}
                checked={orgClients.data?.default_enforced === true}
                disabled={setEnforcement.isPending}
                onCheckedChange={(checked) => {
                  // Enforcing overrides what spaces chose: said, with the counts, before it applies.
                  if (checked) return setConfirmEnforce(true);
                  setEnforcement.mutate({
                    params: { path: { packageId, authKey } },
                    body: { enforced: false },
                  });
                }}
              />
            </SettingRow>
          )}
        </SettingsGroup>
      )}
      {/* The space's default mints nothing: said beside its field, so only where the field is. */}
      {!overview && inUse && !inUse.available && (
        <p
          className="text-destructive mb-3 text-sm"
          data-testid={`oauth-client-in-use-unavailable-${authKey}`}
        >
          {t("integration.clients.inUseUnavailable", { client: clientDisplayName(inUse) })}
        </p>
      )}

      <DataTable
        tableId="integration-clients"
        label={t("integration.clients.title")}
        columns={columns}
        rows={rows}
        rowKey={(row) => row.client.client_ref}
        isLoading={loading}
        failure={spaceClients.error}
        // On an auto-provisioned auth the reason the list is empty IS the state, so
        // it is the empty state's hint rather than a second sentence above a
        // table saying the same thing in other words.
        empty={
          <EmptyState
            message={t("integration.clients.empty")}
            hint={
              autoProvisioned ? (
                <span data-testid={`oauth-client-auto-hint-${authKey}`}>
                  {t("integration.oauthClient.autoProvisionedHint")}
                </span>
              ) : undefined
            }
            icon={KeyRound}
            compact
          >
            {registerClient(true)}
          </EmptyState>
        }
      />

      {!loading && autoProvisioned && !showManual && !hasAutoClient && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => setShowManual(true)}
          data-testid={`oauth-client-manual-toggle-${authKey}`}
        >
          {t("integration.oauthClient.registerManually")}
        </Button>
      )}

      {modal && (
        <OAuthClientModal
          key={modal.mode === "edit" ? modal.client.client_ref : `create-${modal.tier}`}
          tier={modal.tier}
          packageId={packageId}
          authKey={authKey}
          authDecl={authDecl}
          mode={modal.mode}
          existing={modal.mode === "edit" ? modal.client : undefined}
          platformRedirectUri={platformRedirectUri}
          systemClientRefs={adoptableSystemClientRefs(
            systemClients.map((option) => option.system_client_ref),
            rows.map((row) => row.client),
            modal.tier,
          )}
          onClose={closeModal}
        />
      )}
      <ConfirmModal
        open={confirmDelete !== null}
        onClose={() => setConfirmDelete(null)}
        title={t("integration.oauthClient.delete.title")}
        confirmLabel={t("btn.delete", { ns: "common" })}
        description={
          confirmDelete
            ? t(
                tierOf(confirmDelete) === "org"
                  ? "integration.oauthClient.delete.confirmOrg"
                  : "integration.oauthClient.delete.confirm",
                { count: confirmDelete.connectionCount },
              )
            : ""
        }
        isPending={deleteMutation.isPending}
        onConfirm={() => {
          if (!confirmDelete) return;
          deleteMutation.mutate(
            { params: { path: { packageId, clientId: confirmDelete.client.client_ref } } },
            { onSuccess: () => setConfirmDelete(null) },
          );
        }}
      />
      <ConfirmModal
        open={confirmEnforce}
        onClose={() => setConfirmEnforce(false)}
        title={t("integration.clients.enforce.confirmTitle")}
        description={t("integration.clients.enforce.confirmDescription")}
        confirmLabel={t("integration.clients.enforce.confirm")}
        variant="default"
        isPending={setEnforcement.isPending}
        onConfirm={() =>
          setEnforcement.mutate(
            { params: { path: { packageId, authKey } }, body: { enforced: true } },
            { onSuccess: () => setConfirmEnforce(false) },
          )
        }
      >
        {offDefault && (
          <ul className="text-muted-foreground flex list-disc flex-col gap-1 pl-5 text-sm">
            <li>
              {t("integration.clients.enforce.confirmSpaces", { count: offDefault.space_count })}
            </li>
            <li>
              {t("integration.clients.enforce.confirmConnections", {
                count: offDefault.connection_count,
              })}
            </li>
          </ul>
        )}
      </ConfirmModal>
      <ConfirmModal
        open={confirmPromote !== null}
        onClose={() => setConfirmPromote(null)}
        title={t("integration.clients.promote.action")}
        description={t("integration.clients.promote.confirm")}
        confirmLabel={t("integration.clients.promote.action")}
        variant="default"
        isPending={promote.isPending}
        onConfirm={() => {
          if (!confirmPromote) return;
          promote.mutate(
            { params: { path: { packageId, clientId: confirmPromote.client.client_ref } } },
            { onSuccess: () => setConfirmPromote(null) },
          );
        }}
      />
    </div>
  );
}
