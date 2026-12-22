// SPDX-License-Identifier: Apache-2.0

/**
 * An integration's Studio page (spec §6.4): what a space does with it, in four tabs — Aperçu,
 * Connexions (the accounts connected here), Utilisation (what its calls add up to) and
 * Configuration (authentication, access, the tools as this space has them). What it IS (definition, files, versions) is its package sheet's. OAuth clients are
 * listed in one table across tiers (the space's own, the organization's, the system's); client and
 * connection mutations retain their ownership gates. The sections live in
 * `components/integration-detail/`.
 */

import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { Link, useParams, useLocation, useNavigate } from "react-router";
import {
  ChartColumn,
  ShieldCheck,
  KeyRound,
  Plug,
  Wrench,
  LayoutGrid,
  SlidersHorizontal,
} from "lucide-react";
import { Button } from "@appstrate/ui/components/button";
import { Alert, AlertDescription, AlertTitle } from "@appstrate/ui/components/alert";
import { Badge } from "@appstrate/ui/components/badge";
import { judgesExtraScopes } from "@appstrate/core/integration";
import { useUrlModal } from "../hooks/use-url-modal";
import { EDIT_OAUTH_CLIENT_PARAM, integrationClientModalRef } from "../lib/integration-clients";
import { useTabWithHash } from "../hooks/use-tab-with-hash";
import { IntegrationOverview } from "../components/package-detail/integration-overview";
import {
  SpacesToolsSection,
  SpaceToolsSection,
} from "../components/integration-tools/space-tools-section";
import { authMethodLabel } from "../lib/integration-presentation";
import { AvailabilityBadge } from "../components/package-detail/availability-card";
import { needsWizardFinish, wizardResumePath } from "../lib/integration-wizard";
import { UnreadableDetail } from "../components/unreadable-detail";
import { isQueryInFlight } from "../lib/query-state";
import { DetailTabs, DetailTabPanel, type DetailTab } from "../components/detail-tabs";
import { SettingsHeading } from "../components/settings/settings-heading";
import type { SectionRailItem } from "../components/settings/section-rail";
import {
  SettingsRailView,
  type SettingsRailGroup,
} from "../components/settings/settings-rail-view";
import { PackageDetailBar } from "../components/package-detail/package-detail-bar";
import { ErrorState } from "../components/page-states";
import { ListTabSkeleton, PackageDetailSkeleton } from "../components/loading-skeletons";
import { SetupGuideSteps } from "../components/package-detail/setup-guide-steps";
import { isOwnedSource } from "../components/package-detail/owned-source";
import { PackageOwnershipNotice } from "../components/package-detail/package-ownership";
import { UnplacedPackagePage } from "../components/package-detail/unplaced-package-page";
import { DefinitionCard } from "../components/package-detail/definition-card";
import { RoleLimitNotice } from "../components/role-limit-notice";
import { NoAccessState } from "../components/route-gate";
import { ConfigAuthBlock } from "../components/integration-detail/config-auth-block";
import { AccessRulesSection } from "../components/integration-detail/access-rules-section";
import { ScopeSetsSection } from "../components/integration-detail/scope-sets-section";
import { ConnectionsTable } from "../components/integration-detail/connections-table";
import { ConnectionRequestInvites } from "../components/integration-detail/connection-request-invites";
import { ConnectionRequestsSection } from "../components/integration-detail/connection-requests-section";
import { DefaultConnectionLine } from "../components/integration-detail/default-connection-section";
import { IntegrationActivateButton } from "../components/integration-detail/integration-activate-button";
import { IntegrationActions } from "../components/integration-detail/integration-actions";
import { IntegrationUsageTab } from "../components/integration-detail/usage-tab";
import { AddConnectionAction } from "../components/integration-connect/add-integration-connection";
import { useIntegrationAddConnection } from "../components/integration-connect/use-integration-add-connection";
import { usePermissions } from "../hooks/use-permissions";
import { manifestServerRead, toolSnapshot } from "../lib/integration-tool-snapshot";
import { resolveIntegrationConfigurationSection } from "../lib/integration-settings-sections";
import { usePackageDetail } from "../hooks/use-packages";
import {
  useIntegrationDetail,
  useIntegrationDetailsIn,
  useSpaceIntegrationDefault,
} from "../hooks/use-integrations";
import { useCanReach } from "../hooks/use-can-reach";
import { useSpacesFor } from "../hooks/use-space-action";
import { useConfiguresPackage } from "../hooks/use-org-package-settings";
import { useSpansSpaces } from "../hooks/use-spans-spaces";
import { usePackageOwnerOf } from "../hooks/use-spaces";
import { useStudioPath, useCurrentSpaceId, useOrgSlug } from "../hooks/use-scope";
import {
  CONFIGURATION_TAB,
  INTEGRATION_CONFIGURATION_SECTIONS,
  integrationConfigurationHref,
  organizationConnectionRulesHref,
  SECTION_PARAM,
  type IntegrationConfigurationSection,
} from "../lib/settings-section-href";
import { isSpaceId } from "@appstrate/core/dashboard-addresses";

const INTEGRATION_TABS = ["overview", "connections", "usage", CONFIGURATION_TAB] as const;

/** The rail row of each section every integration shows. */
const RAIL_ITEMS = {
  authentication: { icon: KeyRound, label: "integration.presentation.authentication" },
  access: { icon: ShieldCheck, label: "integration.admin.access.title" },
} as const satisfies Record<
  (typeof INTEGRATION_CONFIGURATION_SECTIONS)[number],
  { icon: unknown; label: string }
>;

/** What a locked Configuration section asks of the space's role. */
const CONFIGURE_NEEDS = ["integrations:configure"];

/** The heading of each section of the Configuration group. */
const CONFIGURATION_HEADINGS = {
  authentication: {
    title: "integration.presentation.authentication",
    description: "integration.presentation.authenticationDescription",
  },
  access: {
    title: "integration.admin.access.title",
    description: "integration.config.accessDescription",
  },
} as const;

export function IntegrationConfiguration({
  packageId,
  detail,
  canConfigure,
  published,
}: {
  packageId: string;
  /** `useConfiguresPackage`. */
  canConfigure: boolean;
  detail: NonNullable<ReturnType<typeof useIntegrationDetail>["data"]>;
  /** A version is published: the server's tools are read from the latest one. */
  published: boolean;
}) {
  const { t } = useTranslation(["settings", "agents"]);
  const { can } = usePermissions();
  const spanning = useSpansSpaces();
  // In « Tous les espaces » the Configuration is the organization's level: it draws whether or not
  // the integration is on in the hidden space.
  const configurationShown = spanning || detail.active;
  const { value: clientTarget, close: closeClient } = useUrlModal(EDIT_OAUTH_CLIENT_PARAM);
  const hasClientTable =
    configurationShown &&
    detail.auths.some(
      (auth) =>
        auth.type === "oauth2" &&
        !!detail.manifest.auths?.[auth.auth_key] &&
        integrationClientModalRef(auth.auth_key, clientTarget) !== null,
    );
  useEffect(() => {
    if (clientTarget !== null && !hasClientTable) closeClient();
  }, [clientTarget, hasClientTable, closeClient]);

  // Only an integration listing tools shows them here, as this space reads them; the organization
  // decides on them on the package's sheet.
  const snapshot = toolSnapshot(
    detail,
    manifestServerRead(detail.manifest, detail, can("credential-proxy:call-own")),
    published,
  );
  const reviewsTools = !!snapshot;
  const resolve = (requested: string | null): IntegrationConfigurationSection =>
    resolveIntegrationConfigurationSection(requested, { reviewsTools });
  const steps = detail.manifest.setup_guide?.steps ?? [];
  const item = (
    id: IntegrationConfigurationSection,
    icon: SectionRailItem["icon"],
    label: string,
  ): SettingsRailGroup<IntegrationConfigurationSection>["items"][number] => ({
    id,
    icon,
    label,
    // Every section stays in the rail; one the reader does not configure is locked, its panel says
    // why. The tools are read by anyone: what agents may call here, decided elsewhere.
    locked: !canConfigure && id !== "tools",
  });
  const groups = [
    {
      title: t("integration.tabs.configuration"),
      items: [
        ...INTEGRATION_CONFIGURATION_SECTIONS.map((id) =>
          item(id, RAIL_ITEMS[id].icon, t(RAIL_ITEMS[id].label)),
        ),
        ...(reviewsTools
          ? [item("tools", Wrench, t("integrationEditor.tabTools", { ns: "agents" }))]
          : []),
      ],
    },
  ];
  return (
    <SettingsRailView
      param={SECTION_PARAM}
      tab={CONFIGURATION_TAB}
      label={t("integration.tabs.configuration")}
      groups={groups}
      resolve={resolve}
    >
      {({ active }) => (
        <div className="p-6">
          {active === "tools" ? (
            <>
              <SettingsHeading
                title={t("integrationEditor.tabTools", { ns: "agents" })}
                description={t("integrationTools.space.description", { ns: "agents" })}
              />
              {/* « Tous les espaces »: the organization's verdict, and the spaces withdrawing a tool. */}
              {spanning ? (
                <SpacesToolsSection packageId={packageId} catalog={detail.tool_catalog ?? []} />
              ) : (
                <SpaceToolsSection
                  packageId={packageId}
                  catalog={detail.tool_catalog ?? []}
                  canConfigure={canConfigure}
                />
              )}
            </>
          ) : !canConfigure ? (
            <RoleLimitNotice
              refusal={{ refusal: "agents:detail.roleLimit.section", needs: CONFIGURE_NEEDS }}
            />
          ) : !configurationShown ? (
            <ActivationHint />
          ) : (
            <>
              <SettingsHeading
                title={t(CONFIGURATION_HEADINGS[active].title)}
                description={t(CONFIGURATION_HEADINGS[active].description)}
              />
              {active === "authentication" && (
                <div className="flex flex-col gap-4">
                  <SetupGuideSteps steps={steps} />
                  {detail.auths.length === 0 && (
                    <p className="text-sm">{t("integration.auth.none")}</p>
                  )}
                  <div className="flex flex-col gap-8">
                    {detail.auths.map((status) => {
                      const authDecl = detail.manifest.auths?.[status.auth_key];
                      if (!authDecl) return null;
                      return (
                        <section
                          key={status.auth_key}
                          id={`auth-${status.auth_key}`}
                          className="min-w-0"
                        >
                          <div className="mb-4 flex items-center gap-3">
                            <h3 className="text-base font-semibold">
                              {authMethodLabel(
                                status,
                                detail.auths,
                                t(`integration.auth.type.${status.type}`),
                              )}
                            </h3>
                            <Badge variant="secondary">
                              {t(
                                status.required
                                  ? "integration.auth.required"
                                  : "integration.auth.optional",
                              )}
                            </Badge>
                          </div>
                          <ConfigAuthBlock
                            packageId={packageId}
                            status={status}
                            authDecl={authDecl}
                          />
                        </section>
                      );
                    })}
                  </div>
                </div>
              )}
              {active === "access" && (
                <AccessRulesSection
                  packageId={packageId}
                  blocked={detail.block_user_connections}
                  blockedByOrganization={detail.organization.block_user_connections}
                  broader={
                    Object.values(detail.manifest.auths ?? {}).some(judgesExtraScopes)
                      ? {
                          refused: detail.refuse_broader_connections,
                          refusedByOrganization: detail.organization.refuse_broader_connections,
                        }
                      : undefined
                  }
                  existingOnly={detail.auths.length === 0}
                  scopeSets={<ScopeSetsSection packageId={packageId} detail={detail} />}
                />
              )}
            </>
          )}
        </div>
      )}
    </SettingsRailView>
  );
}

// ─────────────────────────────────────────────
// Page
// ─────────────────────────────────────────────

/**
 * Whether the Connexions tab and the header's « Ajouter » act in the working space: in « Tous les
 * espaces », only when the integration is active there (`spaceIds`); with a space selected, always.
 */
function shownFromWorkingSpace(
  spanning: boolean,
  workingSpaceId: string | null,
  spaceIds: readonly string[],
): boolean {
  return !spanning || (!!workingSpaceId && spaceIds.includes(workingSpaceId));
}

/**
 * Shown in place of connections and governance while the integration is not active: it points at
 * the header's « Activer », the page's one place for it, and names no space.
 */
function ActivationHint() {
  const { t } = useTranslation("settings");
  return (
    <div
      className="border-border bg-muted/40 rounded-lg border p-6 text-center"
      data-testid="activation-hint"
    >
      <p className="text-muted-foreground text-sm">{t("integrations.activate.hint")}</p>
    </div>
  );
}

export function IntegrationDetailPage() {
  const { t } = useTranslation(["settings", "common", "agents"]);
  const { scope, name } = useParams<{ scope: string; name: string }>();
  const packageId = scope && name ? `${scope}/${name}` : "";
  // Its content first: it answers from any space reading it, and says whether the working space
  // holds it. Only then this space's view, which a space not holding it can only refuse.
  const {
    data: pkg,
    error: pkgError,
    isLoading: pkgLoading,
  } = usePackageDetail("integration", packageId || undefined);
  const detailQuery = useIntegrationDetail(
    !pkgLoading && pkg?.availability !== null && packageId ? packageId : undefined,
  );
  const { data: detail, error } = detailQuery;
  const spanning = useSpansSpaces();
  const { can } = usePermissions();
  // The package's own detail response is the authority on its home — both the
  // id (withheld unless this caller reaches that space) and the write verdict.
  const homeSpaceId = pkg?.home_space_id;
  const homeWritable = pkg?.home_writable;
  const homeOwner = usePackageOwnerOf()(homeSpaceId) ?? null;
  const spaceIds = pkg?.space_ids ?? [];
  // The working space's verdict, for what acts in it.
  const canConfigure = can("integrations:configure");
  const configures = useConfiguresPackage("integration", spaceIds);
  // In « Tous les espaces », the integration as each space it is active in reads it.
  const across = useIntegrationDetailsIn(packageId || undefined, spanning ? spaceIds : []);
  const workingSpaceId = useCurrentSpaceId();
  const connectionsFromWorkingSpace = shownFromWorkingSpace(spanning, workingSpaceId, spaceIds);
  // Hash-driven like the agent page, so the tab can be LINKED to. Needed
  // because "an administrator must register an OAuth client" is only useful if
  // it can point at the screen where that happens.
  const [tab, setTab] = useTabWithHash(INTEGRATION_TABS, "overview");
  const navigate = useNavigate();
  const location = useLocation();
  const openAuthentication = () =>
    void navigate(integrationConfigurationHref(location.pathname, "authentication"));
  const openConnections = (authKey?: string) => {
    const params = new URLSearchParams(location.search);
    if (authKey) params.set("connectionMethod", authKey);
    else params.delete("connectionMethod");
    void navigate({ search: params.toString(), hash: "connections" });
  };
  const canReach = useCanReach();
  // The wizard creates in one space: the page's under « Tous les espaces ».
  const studio = useStudioPath();
  const orgSlug = useOrgSlug();
  const wizardAddress = studio(
    "integrations/new/mcp",
    isSpaceId(workingSpaceId) ? workingSpaceId : undefined,
  );
  // In « Tous les espaces » the list spans the reader's spaces: some space opening it suffices.
  const canBrowseIntegrations = useSpacesFor({ route: "/o/:org/s/:space/integrations" }).offered;
  // Adding a connection is the working space's act, where the integration is active: one flow for
  // the header's action and the empty list's.
  const addsConnections = connectionsFromWorkingSpace && !!detail?.active;
  const addConnection = useIntegrationAddConnection({
    packageId,
    detail,
    onConfigure: openAuthentication,
    enabled: addsConnections,
  });
  // The level storing the default in force in the working space: the line under the Connexions
  // table names it, and leads where it is set (« Tous les espaces » for the organization's).
  const defaultInForce = useSpaceIntegrationDefault(!spanning && packageId ? packageId : undefined);

  // This space's view gates the page; the package detail brings `source` and follows in place
  // (badges, read-only alert, actions menu).
  if (isQueryInFlight(detailQuery)) return <PackageDetailSkeleton type="integration" />;
  if (error || !detail) {
    // Unread: the package detail has not said yet whether this space holds it.
    if (pkgLoading) return <PackageDetailSkeleton type="integration" />;
    // Not placed here: its content is read from another of the reader's spaces.
    if (pkg?.availability === null)
      return (
        <UnplacedPackagePage
          bar={{
            id: packageId,
            displayName: pkg.name,
            source: pkg.source,
            type: "integration",
            icon: pkg.icon,
            homeOwner,
            homeSpaceId: pkg.home_space_id,
            spaceIds: pkg.space_ids,
          }}
          definition={<DefinitionCard packageId={packageId} description={pkg.description} />}
        />
      );
    // Placed here, its view this space's role's to open: refused as a route is.
    if (!spanning && !can("integrations:read")) return <NoAccessState />;
    // Gone, or read in none of the reader's spaces: one answer for both, and what the member can
    // do about either. In « Tous les espaces » the list names every space.
    return (
      <UnreadableDetail
        kind="integration"
        id={packageId}
        error={error}
        pending={<PackageDetailSkeleton type="integration" />}
        // Its content unread too: no space of the reader's holds it for them.
        hint={pkg ? undefined : t("error.resourceUnavailableHintAcross", { ns: "common" })}
      >
        {canBrowseIntegrations && (
          <Button variant="outline" render={<Link to={studio("integrations")} />}>
            {spanning ? t("integration.notInSpace.backAcross") : t("integration.notInSpace.back")}
          </Button>
        )}
      </UnreadableDetail>
    );
  }

  const active = detail.active;
  const connectionSources = spanning
    ? across.sources
    : active && workingSpaceId
      ? [{ spaceId: workingSpaceId, detail }]
      : [];
  const m = detail.manifest;
  // Only the package detail knows the source.
  const source = pkg?.source;
  const isOwned = isOwnedSource(source);

  const tabs: DetailTab<(typeof INTEGRATION_TABS)[number]>[] = [
    { value: "overview", label: t("agents:detail.tabOverview"), icon: LayoutGrid },
    { value: "connections", label: t("integration.tabs.connections"), icon: Plug },
    { value: "usage", label: t("integration.tabs.usage"), icon: ChartColumn },
    {
      value: CONFIGURATION_TAB,
      label: t("integration.tabs.configuration"),
      icon: SlidersHorizontal,
    },
  ];

  return (
    <DetailTabs value={tab} onChange={setTab}>
      <PackageDetailBar
        detail={{
          id: packageId,
          displayName: detail.display_name,
          source: source ?? "",
          type: "integration",
          icon: detail.icon,
          homeOwner,
          homeSpaceId: homeSpaceId ?? null,
          spaceIds: pkgLoading ? undefined : (pkg?.space_ids ?? []),
        }}
        tabs={tabs}
        status={
          // The working space's switch: in « Tous les espaces » the spaces it is active in say it.
          !spanning && <AvailabilityBadge type="integration" availability={detail.availability} />
        }
        actions={
          <>
            {/* One deed: add a connection where the integration is active, else switch it on. What
                the integration IS (versions, export, deletion) is acted on from its sheet, which
                the Actions menu leads to. */}
            {addsConnections ? (
              <AddConnectionAction flow={addConnection.flow} appearance="header" />
            ) : (
              <IntegrationActivateButton packageId={packageId} activeHere={active} />
            )}
            <IntegrationActions packageId={packageId} />
          </>
        }
      />

      <PackageOwnershipNotice
        type="integration"
        isOwned={isOwned}
        forkedFrom={pkg?.forked_from ?? null}
        draftReadOnly={pkg?.definition === "draft" && !homeWritable}
        pending={pkgLoading}
      />

      {needsWizardFinish({
        manifest: m,
        // Unread, a package is not yet known to be unpublished.
        published: pkgLoading || (pkg?.version_count ?? 0) > 0,
        homeWritable: !!homeWritable,
        canOpenWizard: canReach(wizardAddress),
      }) && (
        <Alert
          variant="info"
          className="mb-4"
          data-testid="integration-wizard-finish"
          action={
            <Button
              variant="outline"
              size="sm"
              render={<Link to={wizardResumePath(wizardAddress, packageId)} />}
            >
              {t("integrationWizard.finish.action", { ns: "agents" })}
            </Button>
          }
        >
          <AlertTitle>{t("integrationWizard.finish.title", { ns: "agents" })}</AlertTitle>
          <AlertDescription>
            {t("integrationWizard.finish.description", { ns: "agents" })}
          </AlertDescription>
        </Alert>
      )}

      {/* One connected-accounts table, with each row retaining its auth context. */}
      <DetailTabPanel value="connections">
        {/* A request waiting for the caller opens the connect dialog the header's « Ajouter » owns. */}
        {addsConnections && <ConnectionRequestInvites packageId={packageId} />}
        {/* The working space's list, or in « Tous les espaces » one list spanning every space the
            integration is active in where the reader reads it; active nowhere, the hint. */}
        {spanning && (pkgLoading || across.isLoading) ? (
          <ListTabSkeleton sectionHeader twoLine />
        ) : across.error ? (
          <ErrorState error={across.error} />
        ) : connectionSources.length === 0 ? (
          <ActivationHint />
        ) : connectionSources.every((source) => source.detail.auths.length === 0) ? (
          <p className="text-muted-foreground text-sm">{t("integration.auth.none")}</p>
        ) : (
          <ConnectionsTable
            packageId={packageId}
            sources={connectionSources}
            spanning={spanning}
            headerAction={<AddConnectionAction flow={addConnection.flow} appearance="section" />}
            emptyAction={<AddConnectionAction flow={addConnection.flow} appearance="empty" />}
          />
        )}
        {/* With one space selected, the account a call naming none uses there; its default and
            exceptions are set in Configuration › Règles de connexion. */}
        {!spanning && active && detail.auths.length > 0 && !defaultInForce.isLoading && (
          <DefaultConnectionLine
            detail={detail}
            defaultLevel={defaultInForce.data?.level ?? null}
            editHref={
              canConfigure ? integrationConfigurationHref(location.pathname, "access") : undefined
            }
            organizationEditHref={
              can("org-integrations:configure") && orgSlug
                ? organizationConnectionRulesHref(orgSlug, packageId)
                : undefined
            }
          />
        )}
        {/* Asking members to connect is the working space's act: not offered across spaces. */}
        {!spanning && active && detail.auths.length > 0 && (
          <ConnectionRequestsSection packageId={packageId} detail={detail} />
        )}
      </DetailTabPanel>

      <DetailTabPanel value="usage">
        {spanning && !pkg && pkgError ? (
          <ErrorState error={pkgError} />
        ) : (
          <IntegrationUsageTab
            packageId={packageId}
            active={active}
            placedIn={pkg?.read_space_ids}
          />
        )}
      </DetailTabPanel>

      <DetailTabPanel value={CONFIGURATION_TAB} framed>
        <IntegrationConfiguration
          packageId={packageId}
          detail={detail}
          canConfigure={configures}
          published={(pkg?.version_count ?? 0) > 0}
        />
      </DetailTabPanel>

      {/* Capabilities, connected accounts and package usage are distinct concepts. */}
      <DetailTabPanel value="overview">
        <IntegrationOverview
          packageId={packageId}
          detail={detail}
          spaceIds={pkgLoading ? undefined : spaceIds}
          dependentIds={pkg?.dependents
            .filter((dependent) => dependent.type === "agent")
            .map((dependent) => dependent.id)}
          onOpenConnections={openConnections}
          onConfigureAuth={configures ? openAuthentication : undefined}
        />
      </DetailTabPanel>
      {addConnection.dialogs}
    </DetailTabs>
  );
}
