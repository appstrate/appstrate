// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, KeyRound, Plus } from "lucide-react";
import { acquiresByConnectLogin } from "@appstrate/core/integration";
import { Button } from "@appstrate/ui/components/button";
import { Input } from "@appstrate/ui/components/input";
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
import { useCurrentSpaceId, useInOwnPersonalSpace } from "../../hooks/use-current-space";
import { usePackageOwnerOf, useSpaces } from "../../hooks/use-spaces";
import { SettingsGroup } from "../settings/setting-row";
import { DefaultClientField, type DefaultClientOption } from "./default-client-field";
import { ClientAccessDialog } from "./client-access-dialog";
import { useIntegrationClientColumns } from "./integration-columns";
import {
  EDIT_OAUTH_CLIENT_PARAM,
  integrationClientModalRef,
  integrationClientModalValue,
  clientDisplayName,
  clientRows,
  defaultClient,
  adoptableSystemClientRefs,
  automaticClient,
  orgDefaultChoices,
  spaceDefaultBody,
  spaceDefaultChoices,
  spaceDefaultValue,
  AUTOMATIC_CLIENT,
  initialClientOrigin,
  lockedOrgDefaultRef,
  oauthClientCreateBody,
  oauthClientFormState,
  WHOLE_ORGANIZATION_ACCESS,
  type ClientOrigin,
  type ClientRow,
  type DefaultClientChoice,
} from "../../lib/integration-clients";
import type { ReachAccess } from "../../lib/reach-axes";
import {
  useIntegrationDetail,
  useIntegrationClients,
  useSetSpaceDefaultIntegrationClient,
  useSetOrgDefaultIntegrationClient,
  useCreateIntegrationOAuthClient,
  useUpdateIntegrationOAuthClient,
  useDeleteIntegrationOAuthClient,
  type IntegrationClient,
  type IntegrationAuthStatus,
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
  { mode: "create"; target: RegisterTarget } | { mode: "edit"; client: IntegrationClient } | null;

/** Where a registration lives: the working space alone, or the whole organization (homed in its default space). */
type RegisterTarget = "space" | "org";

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

/** What the modal does: register a client in a home space, or edit one that has its own. */
type OAuthClientTarget =
  | {
      mode: "create";
      /** The space the registration lives in (sent as `X-Space-Id`). */
      homeSpaceId: string;
      /** The registration's access; its home alone when absent. */
      access?: ReachAccess;
    }
  | { mode: "edit"; existing: IntegrationClient };

function OAuthClientModal({
  target,
  packageId,
  authKey,
  authDecl,
  platformRedirectUri,
  systemClientRefs,
  onClose,
}: {
  target: OAuthClientTarget;
  packageId: string;
  authKey: string;
  authDecl?: IntegrationManifestAuth;
  platformRedirectUri: string;
  /** The platform clients this registration may still adopt. */
  systemClientRefs: readonly string[];
  onClose: () => void;
}) {
  const { t } = useTranslation("settings");
  const { mode } = target;
  const existing = target.mode === "edit" ? target.existing : undefined;
  const access = target.mode === "create" ? target.access : undefined;
  const owner = usePackageOwnerOf()(target.mode === "create" ? target.homeSpaceId : null);
  const create = useCreateIntegrationOAuthClient();
  const update = useUpdateIntegrationOAuthClient();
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
    if (target.mode === "create") {
      const body = oauthClientCreateBody(
        adopting
          ? { origin: "platform", systemClientRef }
          : { origin: "own", clientId, clientSecret, publicClient, redirectUri },
        access,
      );
      create.mutate(
        { params: { path: { packageId, authKey } }, homeSpaceId: target.homeSpaceId, body },
        { onSuccess: onClose },
      );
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
        { params: { path: { packageId, clientId: target.existing.client_ref } }, body },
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
      description={
        mode === "create" && owner
          ? t(
              access
                ? "integration.oauthClient.createFor.org"
                : "integration.oauthClient.createFor.space",
              {
                owner,
              },
            )
          : undefined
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
 * The options of a field: its leading entry (« inherit »), then each client, then the stored
 * default when it may no longer be chosen (an adopted platform client gone), kept so the field
 * names it rather than its id.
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
            label: `${clientDisplayName(current.client)} · ${t("integration.clients.unavailable")}`,
            disabled: true,
          },
        ]
      : [];
  return [
    ...(leading ? [leading] : []),
    ...choices.map((choice) => ({ value: choice.clientRef, label: choice.name })),
    ...stale,
  ];
}

/**
 * The admin hub for an auth's OAuth clients, in ONE table. In a space it lists the clients
 * reaching that space; in « Tous les espaces », for an org integrations admin, every client of the
 * organization. Each row names the space the client lives in and where it serves; what may be done
 * to it is the server's verdict (`allowed_actions`): edit, « Gérer l'accès… », delete. Two fields
 * above the table choose the defaults: the working space's (its own pick, or the one the server
 * resolves without) and, with
 * `org-integrations:configure`, the organization's, among the clients reaching every space. A
 * registration lives in the working space and serves it alone until its access is widened, or, for
 * the whole organization, lives in the default space and serves every space. Auto-provisioned
 * (remote MCP DCR/CIMD) auths keep ONE machine client, shown read-only with a delete action that
 * re-triggers registration; an opt-in manual path covers the rare server needing a pre-registered
 * public client. Secrets are never returned by the endpoint.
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
  const workingSpaceId = useCurrentSpaceId();
  const inPersonal = useInOwnPersonalSpace();
  const { data: spaces } = useSpaces();
  const defaultSpaceId = spaces?.find((space) => space.isDefault)?.id ?? null;
  const canConfigure = can("integrations:configure");
  const configuresOrg = can("org-integrations:configure");
  // An auto-provisioned auth has no client an admin chooses for the organization.
  const readsOrg = !autoProvisioned && configuresOrg;
  // « Tous les espaces » lists the organization's clients to whoever may read them all.
  const listsOrg = overview && readsOrg;
  const spaceClients = useIntegrationClients("space", listsOrg ? undefined : packageId, authKey);
  const orgClients = useIntegrationClients("org", readsOrg ? packageId : undefined, authKey);
  // Read from the same query key the page already holds, rather than threading
  // the value down through `ConfigAuthBlock`, which would carry a prop it never
  // reads. React Query dedupes, so this costs no request.
  const { data: detail } = useIntegrationDetail(packageId);
  const platformRedirectUri = detail?.platform_redirect_uri ?? "";
  // Nothing offers the integration to the caller's personal space (`state: "none"`): it cannot run
  // there, so the server refuses to record a default client (409 `personal_space_takes_offers_only`).
  const runsNowhereHere = inPersonal && detail?.availability?.state === "none";
  const setSpaceDefault = useSetSpaceDefaultIntegrationClient();
  const setOrgDefault = useSetOrgDefaultIntegrationClient();
  const deleteClient = useDeleteIntegrationOAuthClient();
  const [newTarget, setNewTarget] = useState<RegisterTarget | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<ClientRow | null>(null);
  const [accessRow, setAccessRow] = useState<ClientRow | null>(null);
  // Auto-provisioned auths hide the manual register button by default — their
  // token endpoint only accepts a DCR/CIMD-acquired client, so a hand-entered
  // one usually points at the wrong server and disables auto-registration. Keep
  // an opt-in escape hatch for the rare server needing a pre-registered client.
  const [showManual, setShowManual] = useState(false);

  const spaceList = listsOrg ? undefined : spaceClients.data;
  const orgList = readsOrg ? orgClients.data : undefined;
  // In a space, the clients reaching it, each enriched by the org list when it is read.
  const rows = clientRows(spaceList, orgList).filter((row) => listsOrg || row.reachesHere);
  const spaceDefault = spaceList?.default ?? null;
  const loading = (!listsOrg && spaceClients.isLoading) || (readsOrg && orgClients.isLoading);
  const inUse = defaultClient(spaceList);
  const spaceChoices = spaceDefaultChoices(rows);
  const orgChoices = orgDefaultChoices(rows);
  const automatic = automaticClient(spaceList);
  const spaceOptions = useDefaultClientOptions(
    spaceChoices,
    rows.find((row) => row.spaceChoice),
    {
      value: AUTOMATIC_CLIENT,
      label: t("integration.clients.inheritFrom", {
        // With nothing resolved, whoever may choose picks at connect; a member's connect is refused.
        client: automatic
          ? clientDisplayName(automatic)
          : t(
              canConfigure
                ? "integration.clients.inheritChoose"
                : "integration.clients.inheritNone",
            ),
      }),
    },
  );
  const orgDefaultRow = rows.find((row) => row.orgDefault);
  const orgOptions = useDefaultClientOptions(orgChoices, orgDefaultRow);
  const lockedOrgRef = lockedOrgDefaultRef(rows);
  const hasAutoClient = rows.some((row) => row.client.auto_provisioned);
  // Classic auths always allow registering more clients; auto-provisioned
  // auths only via the opt-in escape hatch (and only when none is registered yet).
  const canRegister = !autoProvisioned || (showManual && !hasAutoClient);
  const registerTargets: RegisterTarget[] = [
    ...(canConfigure && workingSpaceId && !listsOrg ? (["space"] as const) : []),
    ...(configuresOrg && defaultSpaceId && !autoProvisioned ? (["org"] as const) : []),
  ];
  // The caller's own personal space is the table's subject only when it lists that space's clients.
  const personalEmpty = inPersonal && !overview && !autoProvisioned;
  const homeOf = (target: RegisterTarget) =>
    (target === "org" ? defaultSpaceId : workingSpaceId) ?? "";
  // A parameter typed in the URL opens only what the table itself would offer.
  const editClient = useUrlModalTarget(
    EDIT_OAUTH_CLIENT_PARAM,
    !loading ? rows.filter((row) => row.client.allowed_actions.includes("edit")) : undefined,
    (row) => integrationClientModalValue(authKey, row.client.client_ref),
    { ownsValue: (value) => integrationClientModalRef(authKey, value) !== null },
  );
  const editedRow = editClient.target;
  const modal: ModalState = editedRow
    ? { mode: "edit", client: editedRow.client }
    : canRegister && newTarget && registerTargets.includes(newTarget)
      ? { mode: "create", target: newTarget }
      : null;
  const closeModal = editedRow ? editClient.close : () => setNewTarget(null);
  const pendingClientRef = deleteClient.isPending
    ? (deleteClient.variables?.params.path.clientId ?? null)
    : null;
  const columns = useIntegrationClientColumns({
    pendingClientRef,
    deleteLockReason: ({ client }) =>
      client.client_ref === lockedOrgRef
        ? t("integration.clients.orgDefault.deleteLocked")
        : undefined,
    onEdit: (row) => editClient.open(integrationClientModalValue(authKey, row.client.client_ref)),
    onManageAccess: (row) => setAccessRow(row),
    onDelete: (row) => setConfirmDelete(row),
  });

  // The header's button and the empty list's are the same action; only the header's carries the
  // test ids and the compact size.
  const registerClient = (inEmpty: boolean) => {
    if (!canRegister || registerTargets.length === 0) return null;
    const single = registerTargets.length === 1 ? registerTargets[0] : null;
    const trigger = (
      <Button
        type="button"
        size="sm"
        variant="outline"
        className={inEmpty ? undefined : "h-7 text-xs"}
        data-testid={inEmpty ? undefined : `oauth-client-register-${authKey}`}
        onClick={single ? () => setNewTarget(single) : undefined}
      >
        <Plus />
        {t("integration.clients.register")}
        {!single && <ChevronDown />}
      </Button>
    );
    // Two places to register at: chosen before the form, so one form serves both.
    if (single) return trigger;
    return (
      <DropdownMenu>
        <DropdownMenuTrigger render={trigger} />
        <DropdownMenuContent align="end">
          <DropdownMenuItem onClick={() => setNewTarget("space")}>
            {spaceWording(
              "integration.clients.registerSpace",
              "integration.clients.registerSpaceIn",
            )}
          </DropdownMenuItem>
          <DropdownMenuItem
            onClick={() => setNewTarget("org")}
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
      {loading && !autoProvisioned && (!overview || readsOrg) && (
        <div data-testid={`oauth-client-defaults-loading-${authKey}`}>
          {!overview && <SettingsSkeleton rows={1} className="mb-4" />}
          {readsOrg && (
            <div className="mb-4">
              <SkeletonLine className="mb-4 w-32 text-base font-semibold" />
              <SettingsSkeleton rows={1} />
            </div>
          )}
        </div>
      )}
      {!loading && !overview && !autoProvisioned && !runsNowhereHere && spaceChoices.length > 0 && (
        <div className="mb-4" data-testid={`oauth-client-space-default-${authKey}`}>
          <DefaultClientField
            label={t("integration.clients.spaceDefault.label")}
            description={t("integration.clients.spaceDefault.description")}
            options={spaceOptions}
            value={spaceDefaultValue(spaceDefault)}
            canWrite={canConfigure}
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
      {!loading && orgList !== undefined && orgChoices.length > 0 && (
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
        failure={listsOrg ? orgClients.error : spaceClients.error}
        // On an auto-provisioned auth the reason the list is empty IS the state, so
        // it is the empty state's hint rather than a second sentence above a
        // table saying the same thing in other words.
        empty={
          <EmptyState
            message={t(
              personalEmpty ? "integration.clients.emptyPersonal" : "integration.clients.empty",
            )}
            hint={
              autoProvisioned ? (
                <span data-testid={`oauth-client-auto-hint-${authKey}`}>
                  {t("integration.oauthClient.autoProvisionedHint")}
                </span>
              ) : personalEmpty ? (
                t(
                  registerTargets.includes("org")
                    ? "integration.clients.emptyPersonalHintAdmin"
                    : canRegister && registerTargets.length > 0
                      ? "integration.clients.emptyPersonalHintRegister"
                      : "integration.clients.emptyPersonalHintAsk",
                )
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
          key={modal.mode === "edit" ? modal.client.client_ref : `create-${modal.target}`}
          target={
            modal.mode === "create"
              ? {
                  mode: "create",
                  homeSpaceId: homeOf(modal.target),
                  access: modal.target === "org" ? WHOLE_ORGANIZATION_ACCESS : undefined,
                }
              : { mode: "edit", existing: modal.client }
          }
          packageId={packageId}
          authKey={authKey}
          authDecl={authDecl}
          platformRedirectUri={platformRedirectUri}
          systemClientRefs={adoptableSystemClientRefs(
            systemClients.map((option) => option.system_client_ref),
            [...(orgList?.clients ?? []), ...(spaceList?.clients ?? [])],
            modal.mode === "create" ? homeOf(modal.target) : null,
          )}
          onClose={closeModal}
        />
      )}
      {accessRow && (
        <ClientAccessDialog
          key={accessRow.client.client_ref}
          packageId={packageId}
          client={accessRow.client}
          orgDefault={accessRow.orgDefault}
          orgDefaultLocked={accessRow.client.client_ref === lockedOrgRef}
          onClose={() => setAccessRow(null)}
        />
      )}
      <ConfirmModal
        open={confirmDelete !== null}
        onClose={() => setConfirmDelete(null)}
        title={t("integration.oauthClient.delete.title")}
        confirmLabel={t("btn.delete", { ns: "common" })}
        description={
          confirmDelete
            ? t("integration.oauthClient.delete.confirm", {
                count: confirmDelete.client.connection_count,
              })
            : ""
        }
        isPending={deleteClient.isPending}
        onConfirm={() => {
          if (!confirmDelete) return;
          deleteClient.mutate(
            { params: { path: { packageId, clientId: confirmDelete.client.client_ref } } },
            { onSuccess: () => setConfirmDelete(null) },
          );
        }}
      />
    </div>
  );
}
