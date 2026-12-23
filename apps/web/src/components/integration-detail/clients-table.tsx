// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, KeyRound, Plus } from "lucide-react";
import { acquiresByConnectLogin } from "@appstrate/core/integration";
import { Alert, AlertDescription, AlertTitle } from "@appstrate/ui/components/alert";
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
import { usePermissions, useRowSpaceGrants } from "../../hooks/use-permissions";
import { useUrlModalTarget } from "../../hooks/use-url-modal";
import { useSpansSpaces } from "../../hooks/use-spans-spaces";
import { useCurrentSpaceId } from "../../hooks/use-scope";
import { useInOwnPersonalSpace } from "../../hooks/use-current-space";
import { libraryRow, useCatalogueLibrary } from "../../hooks/use-library";
import { SettingRow, SettingsGroup } from "../settings/setting-row";
import { SaveFeedback } from "../settings/save-feedback";
import { OverridesPill } from "../settings/overrides-pill";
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
  enforcementImpact,
  adoptableSystemClientRefs,
  automaticClient,
  orgDefaultChoices,
  spaceDefaultBody,
  spaceDefaultChoices,
  spaceDefaultValue,
  AUTOMATIC_CLIENT,
  initialClientOrigin,
  oauthClientCreateBody,
  oauthClientFormState,
  oauthClientUpdateBody,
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
  useResetSpaceDefaultClients,
  useSetOrgDefaultClientEnforcement,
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

/** Where a registration serves: its integration's home alone, or every space of the organization. */
type RegisterTarget = "home" | "org";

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

/** Why an edited client whose server changed awaits a save, for which server, and what it needs. */
export function OAuthClientServerNotice({
  existing,
  authDecl,
  publicClient,
}: {
  existing: IntegrationClient | undefined;
  authDecl?: IntegrationManifestAuth;
  publicClient: boolean;
}) {
  const { t } = useTranslation("settings");
  if (!existing?.server_changed) return null;
  const { issuer, token_endpoint: tokenEndpoint } = authDecl ?? {};
  return (
    <Alert
      variant="warning"
      size="sm"
      role="note"
      className="sm:col-span-2"
      data-testid={`oauth-client-server-notice-${existing.client_ref}`}
    >
      <AlertTitle>{t("integration.clients.serverChanged")}</AlertTitle>
      <AlertDescription>
        {t(
          publicClient
            ? "integration.oauthClient.serverChangedPublic"
            : "integration.oauthClient.serverChangedSecret",
        )}
        {issuer && (
          <p className="break-all">{t("integration.oauthClient.newIssuer", { issuer })}</p>
        )}
        {tokenEndpoint && (
          <p className="break-all">
            {t("integration.oauthClient.newTokenHost", { host: new URL(tokenEndpoint).host })}
          </p>
        )}
      </AlertDescription>
    </Alert>
  );
}

/** What the modal does: register a client, or edit one. */
type OAuthClientTarget =
  | {
      mode: "create";
      /** The registration's access; its integration's home alone when absent. */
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
  // An edit is exempt: there an untouched secret field means PRESERVE. Unless the server changed:
  // the stored secret belongs to the previous one, so it is asked for again.
  const serverChanged = existing?.server_changed ?? false;
  const { offered, adopting, secretMissing, submitDisabled } = oauthClientFormState({
    mode,
    adoptableRefs: systemClientRefs,
    origin,
    systemClientRef,
    clientId,
    clientSecret,
    publicClient,
    serverChanged,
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
    if (target.mode === "create") {
      const body = oauthClientCreateBody(
        adopting
          ? { origin: "platform", systemClientRef }
          : { origin: "own", clientId, clientSecret, publicClient, redirectUri },
        access,
      );
      create.mutate({ params: { path: { packageId, authKey } }, body }, { onSuccess: onClose });
    } else {
      const body = oauthClientUpdateBody(target.existing, {
        clientSecret,
        publicClient,
        redirectUri,
      });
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
        mode === "create"
          ? t(
              access
                ? "integration.oauthClient.createFor.org"
                : "integration.oauthClient.createFor.home",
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
          <OAuthClientServerNotice
            existing={existing}
            authDecl={authDecl}
            publicClient={publicClient}
          />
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
              placeholder={existing?.has_client_secret && !serverChanged ? "••••••••" : ""}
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
 * organization. Each row says where the client serves; what may be done to it is the server's verdict (`allowed_actions`): edit, « Gérer l'accès… », delete. Two fields
 * above the table choose the defaults: the working space's (its own pick, or the one the server
 * resolves without) and, with
 * `org-integrations:configure`, the organization's, among the clients reaching every space. A
 * registration serves its integration's home (made from inside it) until its access is widened,
 * or every space of the organization. Auto-provisioned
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
  // A space's own setting is set from inside that space, never from « Tous les espaces ».
  const spanning = useSpansSpaces();
  const { can } = usePermissions();
  const workingSpaceId = useCurrentSpaceId();
  const inPersonal = useInOwnPersonalSpace();
  const grants = useRowSpaceGrants();
  const library = useCatalogueLibrary();
  const integration = libraryRow(library.data, packageId);
  // None for a platform integration, nor for a home the caller does not reach.
  const integrationHome = integration?.home_space_id ?? null;
  // Every integration but the platform's has a home, reached or not; unknown while the library loads.
  const homed = library.isPending ? undefined : integration?.source !== "system";
  const canConfigure = can("integrations:configure");
  const configuresOrg = can("org-integrations:configure");
  // An auto-provisioned auth has no client an admin chooses for the organization.
  const readsOrg = !autoProvisioned && configuresOrg;
  // « Tous les espaces » lists the organization's clients to whoever may read them all.
  const listsOrg = spanning && readsOrg;
  const spaceClients = useIntegrationClients("space", listsOrg ? undefined : packageId, authKey);
  const orgClients = useIntegrationClients("org", readsOrg ? packageId : undefined, authKey);
  // Read from the same query key the page already holds, rather than threading
  // the value down through `ConfigAuthBlock`, which would carry a prop it never
  // reads. React Query dedupes, so this costs no request.
  const { data: detail } = useIntegrationDetail(packageId);
  const platformRedirectUri = detail?.platform_redirect_uri ?? "";
  // None of the caller's teams uses the integration (`state: "none"`): it does not run in their
  // personal space, so there is no default client to choose there.
  const runsNowhereHere = inPersonal && detail?.availability?.state === "none";
  const setSpaceDefault = useSetSpaceDefaultIntegrationClient();
  const setOrgDefault = useSetOrgDefaultIntegrationClient();
  const setEnforcement = useSetOrgDefaultClientEnforcement();
  const resetChoices = useResetSpaceDefaultClients(packageId, authKey);
  const [confirmEnforce, setConfirmEnforce] = useState(false);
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
  // The organization enforces its default: a space chooses none, and no client is registered short
  // of every team space.
  const enforced = (spaceList ?? orgList)?.default_enforced ?? false;
  const impact = orgList && enforcementImpact(orgList);
  const ownChoices = orgList?.overrides ?? [];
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
  const hasAutoClient = rows.some((row) => row.client.auto_provisioned);
  // Classic auths always allow registering more clients; auto-provisioned
  // auths only via the opt-in escape hatch (and only when none is registered yet).
  const canRegister = !autoProvisioned || (showManual && !hasAutoClient);
  const registerTargets: RegisterTarget[] = [
    // Whoever governs the integration registers for its home, from inside it; not while the
    // organization enforces its default, which that client would not replace.
    ...(!spanning &&
    !enforced &&
    integrationHome !== null &&
    integrationHome === workingSpaceId &&
    grants(integrationHome, "integrations:configure")
      ? (["home"] as const)
      : []),
    ...(configuresOrg && !autoProvisioned ? (["org"] as const) : []),
  ];
  // The caller's own personal space is the table's subject only when it lists that space's clients.
  const personalEmpty = inPersonal && !spanning && !autoProvisioned;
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
    homed,
    pendingClientRef,
    onEdit: (row) => editClient.open(integrationClientModalValue(authKey, row.client.client_ref)),
    onManageAccess: (row) => setAccessRow(row),
    onDelete: (row) => setConfirmDelete(row),
  });

  // The header's button and the empty list's are the same action; only the header's carries the
  // test ids and the compact size.
  const registerClient = (inEmpty: boolean) => {
    // Held until the library names the integration's home, so no option pops in.
    if (library.isPending || !canRegister || registerTargets.length === 0) return null;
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
          <DropdownMenuItem onClick={() => setNewTarget("home")}>
            {t("integration.clients.registerHome")}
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
      {loading && !autoProvisioned && (!spanning || readsOrg) && (
        <div data-testid={`oauth-client-defaults-loading-${authKey}`}>
          {!spanning && <SettingsSkeleton rows={1} className="mb-4" />}
          {readsOrg && (
            <div className="mb-4">
              <SkeletonLine className="mb-4 w-32 text-base font-semibold" />
              <SettingsSkeleton rows={1} />
              {/* The enforcement toggle: the switch, its label beside it, the description under. */}
              <div className="mt-8">
                <div className="flex items-center gap-2">
                  <Skeleton className="h-6 w-11 rounded-full" />
                  <SkeletonLine className="w-56 text-sm" />
                </div>
                <SkeletonLine className="mt-1 w-72 max-w-full text-xs leading-relaxed" />
              </div>
            </div>
          )}
        </div>
      )}
      {!loading && !spanning && !autoProvisioned && !runsNowhereHere && spaceChoices.length > 0 && (
        <div className="mb-4" data-testid={`oauth-client-space-default-${authKey}`}>
          <DefaultClientField
            label={t("integration.clients.spaceDefault.label")}
            description={t(
              enforced
                ? "integration.clients.spaceDefault.enforced"
                : "integration.clients.spaceDefault.description",
            )}
            options={spaceOptions}
            // Enforced, the field names the client every connection goes through, not the
            // inheritance that leads to it.
            value={
              enforced && spaceDefault ? spaceDefault.client_ref : spaceDefaultValue(spaceDefault)
            }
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
      {!loading && orgList !== undefined && orgChoices.length > 0 && (
        <SettingsGroup title={t("integration.clients.orgGroup")} className="mb-4">
          <DefaultClientField
            label={t("integration.clients.orgDefault.label")}
            description={t(
              enforced
                ? "integration.clients.orgDefault.descriptionEnforced"
                : "integration.clients.orgDefault.description",
            )}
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
            note={
              ownChoices.length > 0 && (
                <OverridesPill
                  type="integration"
                  overrides={ownChoices}
                  organization={{
                    value: orgList.org_default_ref,
                    label: orgDefaultRow
                      ? clientDisplayName(orgDefaultRow.client)
                      : t("integration.clients.orgDefault.none"),
                  }}
                  format={(ref) => {
                    const chosen = orgList.clients.find((client) => client.client_ref === ref);
                    return chosen ? clientDisplayName(chosen) : ref;
                  }}
                  // Enforced, a space's choice applies nowhere: kept, and still returned from here.
                  summaryKey={enforced ? "levelOverrides.ignoredIn" : undefined}
                  reset={resetChoices}
                />
              )
            }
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
                checked={orgList.default_enforced}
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
      {!spanning && inUse && !inUse.available && (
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
              ) : personalEmpty && !library.isPending ? (
                t(
                  registerTargets.includes("org")
                    ? "integration.clients.emptyPersonalHintAdmin"
                    : canRegister && registerTargets.includes("home")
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
          onClose={() => setAccessRow(null)}
        />
      )}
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
        {impact && (
          <ul className="text-muted-foreground flex list-disc flex-col gap-1 pl-5 text-sm">
            <li>{t("integration.clients.enforce.confirmSpaces", { count: impact.spaces })}</li>
            <li>
              {t("integration.clients.enforce.confirmConnections", { count: impact.connections })}
            </li>
          </ul>
        )}
      </ConfirmModal>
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
