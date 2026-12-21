// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Puzzle } from "lucide-react";
import { Badge } from "@appstrate/ui/components/badge";
import { InfoTip } from "@appstrate/ui/components/info-tip";
import type { ApiAccess } from "@appstrate/core/api-access";
import { API_ACCESS_LABEL_KEYS, apiAccessLevel } from "../../lib/api-access";
import { cn } from "@appstrate/ui/cn";
import {
  useAgentConnectionReadiness,
  useIntegrationsById,
  useIntegrationReadinessEntry,
  useAgentsConsumingIntegration,
  type AgentIntegrationEntry,
  type IntegrationCandidate,
  type IntegrationSummaryWire,
} from "../../hooks/use-integrations";
import { usePermissions } from "../../hooks/use-permissions";
import type { ConsumingAgentSummary } from "@appstrate/shared-types";
import { bindsConnection } from "./binds-connection";
import { ActivateIntegrationButton } from "../activate-integration-button";
import { errorMessage } from "../../lib/mutation-error";
import type { ConnectionSet } from "../../lib/connection-set";
import { ItemList } from "../item-list";
import { ErrorState } from "../page-states";
import { Waiting } from "../loading-skeletons";
import { TableRowActions } from "../table-row-actions";
import { useOrgPinEditor, useSpacePinEditor } from "../integration-detail/use-pin-editor";
import { InheritedBadge } from "../integration-detail/inherited-badge";
import { isInherited, pinRowActions } from "./pin-row-actions";
import {
  OrganizationPinNote,
  OrganizationPinSkeleton,
  OrganizationPinSummary,
} from "./organization-pin";
import { usePackageList } from "../../hooks/use-packages";
import { IntegrationConnectionPicker } from "../integration-connect/integration-connection-picker";
import {
  connectionStatus,
  describeResolution,
  requiredNoneLabel,
  unboundLabel,
  UNBOUND_LABEL_KEYS,
} from "../integration-connect/integration-run-readiness";
import { AMBER_TEXT } from "../integration-connect/connection-picker-states";
import { Skeleton } from "@appstrate/ui/components/skeleton";

interface AgentIntegrationsBlockProps {
  /** The agent's declared integrations. */
  entries: AgentIntegrationEntry[];
  /** Shown when none of them binds a connection (none declared, or all declare no auths). */
  empty: ReactNode;
  /** The agent whose resolution each row reads and whose member pin its picker writes. */
  agentPackageId: string;
  /** The rows for a schedule: "Compte utilisé" picks the connections frozen on it (`connection_overrides`) instead of the member's pin, and the readiness column and the admin's menu go. */
  scheduleOverrides?: ScheduleOverrides;
  /**
   * The rows of « Tous les espaces »: each shows the organization's pin of the agent instead of a
   * space's readiness and picker, its actions only where the reader may write it (`canWrite`).
   */
  organization?: OrganizationRows;
}

interface OrganizationRows {
  canWrite: boolean;
  agentName: string;
}

interface ScheduleOverrides {
  /** The stored picks: a missing integration inherits, an empty set binds none (under an imposed set: adds none). */
  value: Readonly<Record<string, string[]>>;
  onChange: (integrationId: string, connectionIds: ConnectionSet) => void;
  version?: string;
  scheduleId?: string;
}

/** An integration's own detail read, as one row needs it. */
interface DetailState {
  detail: IntegrationSummaryWire | undefined;
  isLoading: boolean;
  error: unknown;
  notPlaced: boolean;
}

/** One declared integration and its own detail read. */
interface IntegrationRow {
  entry: AgentIntegrationEntry;
  state: DetailState;
}

const displayNameOf = ({ entry, state }: IntegrationRow) =>
  state.detail?.manifest.display_name ?? entry.id;

/**
 * One self-contained block per declared integration, stacked, so a phone keeps every part without
 * scrolling: name, id and access on the left, status and the admin's « … » on the right (the pin
 * of the integration for this agent at the level read, edited in the same dialogs as the
 * integration page's pins table), and the connections cell under them at full width. In a space,
 * the working space's readiness and picker; in « Tous les espaces », the organization's pin.
 */
export function AgentIntegrationsBlock(props: AgentIntegrationsBlockProps) {
  return props.organization ? (
    <OrganizationIntegrationRows {...props} organization={props.organization} />
  ) : (
    <SpaceIntegrationRows {...props} />
  );
}

/**
 * Connection status for every declared integration, driven by the server's
 * `IntegrationAgentResolution` from the bulk `connection-readiness` query (the same verdict as the
 * launch badge and the run-kickoff 409). The picker shows for every integration, even inert ones;
 * whether one BLOCKS the run is the server's `run_blocking` flag. The filtered catalogue returns
 * activity and manifests for the exact dependency IDs. The admin's « … » needs
 * `integrations:configure`, and the integration active in the space.
 */
function SpaceIntegrationRows({
  entries,
  agentPackageId,
  scheduleOverrides,
  empty,
}: AgentIntegrationsBlockProps) {
  const { t } = useTranslation(["agents", "settings"]);
  const { can } = usePermissions();
  const details = useIntegrationsById(entries.map((entry) => entry.id));
  const { data: readiness } = useAgentConnectionReadiness(
    scheduleOverrides ? agentPackageId : undefined,
    scheduleOverrides?.version,
    scheduleOverrides?.scheduleId,
  );
  // A pin binds the agent, whatever a schedule overrides: its rows offer none.
  const canPin = !scheduleOverrides && can("integrations:configure");

  const byId = new Map(details.data?.map((row) => [row.id, row]));
  const rows: IntegrationRow[] = entries
    .map((entry) => {
      const detail = byId.get(entry.id);
      return {
        entry,
        state: {
          detail,
          isLoading: details.isLoading || (!detail && details.isPlaceholderData),
          error: details.error,
          notPlaced: !detail && !!details.data && !details.isPlaceholderData && !details.error,
        },
      };
    })
    // AFPS §7.2: an integration declaring no auths binds no connection, so it has no row here.
    // On a schedule, judge the integration version it fires. The live manifest may have different auths.
    .filter(({ entry, state }) =>
      bindsConnection(
        state.detail,
        scheduleOverrides &&
          readiness?.integrations.find((item) => item.integration_package_id === entry.id),
      ),
    );
  if (rows.length === 0) return empty;

  return (
    <section aria-label={t("detail.connectionsTable.label")}>
      <ItemList
        items={rows}
        itemKey={(row) => row.entry.id}
        renderItem={(row) => {
          const card = (pin?: PinParts) => (
            <IntegrationCard
              packageId={row.entry.id}
              identity={
                <IntegrationIdentity
                  packageId={row.entry.id}
                  displayName={displayNameOf(row)}
                  required={row.entry.required === true}
                  apiAccess={row.entry.api_access}
                  state={row.state}
                />
              }
              actions={
                <>
                  {!scheduleOverrides && (
                    <IntegrationStatusCell
                      packageId={row.entry.id}
                      // Optimistic while the detail loads so the status does not flash inactive.
                      spaceActive={
                        row.state.detail ? row.state.detail.active : !row.state.notPlaced
                      }
                      agentPackageId={agentPackageId}
                    />
                  )}
                  {pin?.actions}
                </>
              }
              note={pin?.note}
              label={t("detail.connectionsTable.account")}
            >
              <IntegrationConnectionCell
                entry={row.entry}
                state={row.state}
                agentPackageId={agentPackageId}
                scheduleOverrides={scheduleOverrides}
              />
            </IntegrationCard>
          );
          // A pin binds an integration placed in the space: none to write for an inactive one.
          return canPin && row.state.detail?.active === true ? (
            <IntegrationPinParts
              integrationId={row.entry.id}
              integrationName={displayNameOf(row)}
              agentPackageId={agentPackageId}
              render={card}
            />
          ) : (
            card()
          );
        }}
      />
    </section>
  );
}

/**
 * The rows of « Tous les espaces », read from the organization's integration index, never from the
 * working space: an integration declaring no auths (`authenticated: false`, AFPS §7.2) has none,
 * one the index does not list keeps its row under its id.
 */
function OrganizationIntegrationRows({
  entries,
  agentPackageId,
  organization,
  empty,
}: AgentIntegrationsBlockProps & { organization: OrganizationRows }) {
  const { t } = useTranslation("agents");
  const index = usePackageList("integration", true);
  if (index.isLoading) {
    return entries.length === 0 ? (
      empty
    ) : (
      <section aria-label={t("detail.connectionsTable.label")}>
        <Waiting>
          <ItemList
            items={entries}
            itemKey={(entry) => entry.id}
            renderItem={(entry) => (
              <IntegrationCard
                packageId={entry.id}
                identity={
                  <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                    <Skeleton className="h-4 w-40" />
                    <Skeleton className="h-3 w-56 max-w-full" />
                  </div>
                }
                actions={organization.canWrite && ACTIONS_SKELETON}
                label={t("detail.connectionsTable.organizationConnections")}
              >
                <OrganizationPinSkeleton />
              </IntegrationCard>
            )}
          />
        </Waiting>
      </section>
    );
  }
  if (index.error) return <ErrorState error={index.error} compact />;
  const byId = new Map(index.data?.map((item) => [item.id, item]));
  const rows = entries.flatMap((entry) => {
    const item = byId.get(entry.id);
    return item?.authenticated === false ? [] : [{ entry, name: item?.name ?? entry.id }];
  });
  if (rows.length === 0) return empty;
  const agent = { agent_package_id: agentPackageId, display_name: organization.agentName };

  return (
    <section aria-label={t("detail.connectionsTable.label")}>
      <ItemList
        items={rows}
        itemKey={(row) => row.entry.id}
        renderItem={(row) => (
          <IntegrationCard
            packageId={row.entry.id}
            identity={
              <IntegrationIdentity
                packageId={row.entry.id}
                displayName={row.name}
                required={row.entry.required === true}
                apiAccess={row.entry.api_access}
              />
            }
            actions={
              organization.canWrite && (
                <OrganizationPinActions
                  integrationId={row.entry.id}
                  integrationName={row.name}
                  agent={agent}
                />
              )
            }
            label={t("detail.connectionsTable.organizationConnections")}
          >
            <OrganizationPinSummary integrationId={row.entry.id} agentPackageId={agentPackageId} />
          </IntegrationCard>
        )}
      />
    </section>
  );
}

/** The row's « … » while what it offers is read: the menu trigger's size. */
const ACTIONS_SKELETON = <Skeleton className="size-7 rounded-md" />;

/**
 * One integration's block: its identity and actions, a `note` under them (the organization's pin
 * a space's own replaces), then its connections under `label`.
 */
function IntegrationCard({
  packageId,
  identity,
  actions,
  note,
  label,
  children,
}: {
  packageId: string;
  identity: ReactNode;
  actions: ReactNode;
  note?: ReactNode;
  label: string;
  children: ReactNode;
}) {
  return (
    <div className="bg-card rounded-lg border p-3" data-testid={`integration-row-${packageId}`}>
      <div className="flex items-start gap-2">
        {identity}
        <div className="flex shrink-0 items-center gap-1">{actions}</div>
      </div>
      {note && <div className="text-muted-foreground mt-1.5 min-w-0 text-xs">{note}</div>}
      <div className="mt-3 min-w-0">
        <p className="text-muted-foreground mb-1 text-xs">{label}</p>
        {children}
      </div>
    </div>
  );
}

/** What the space's admin pin adds to a row: the « … » (and its dialogs), and the note under it. */
interface PinParts {
  actions: ReactNode;
  note: ReactNode;
}

/**
 * The space's admin pin of one integration for this agent, in the row's « … », through the
 * integration page's own form and confirmation, marked when inherited from the organization; a
 * space's own says the organization's under the row. Nothing until the pins and the agents
 * using the integration are read.
 */
function IntegrationPinParts({
  integrationId,
  integrationName,
  agentPackageId,
  render,
}: {
  integrationId: string;
  integrationName: string;
  agentPackageId: string;
  render: (pin: PinParts) => ReactNode;
}) {
  const { t } = useTranslation("agents");
  const editor = useSpacePinEditor(integrationId);
  if (!editor.pins || !editor.consumingAgents) return render({ actions: null, note: null });
  const pin = editor.pins.find((p) => p.agent_package_id === agentPackageId);
  return render({
    actions: (
      <>
        {pin && isInherited(pin, editor.level) && (
          <InheritedBadge testId={`pin-inherited-${integrationId}`} />
        )}
        <TableRowActions
          menuLabel={t("detail.connectionsTable.rowActions", { integration: integrationName })}
          isPending={pin ? editor.isDeleting(pin) : false}
          actions={pinRowActions({
            t,
            testKey: integrationId,
            agentPackageId,
            pin,
            agentActive: editor.consumingAgents.some((a) => a.agent_package_id === agentPackageId),
            editor,
          })}
        />
        {editor.dialogs}
      </>
    ),
    note: pin?.organization && <OrganizationPinNote editor={editor} pin={pin} />,
  });
}

/**
 * The organization's pin of one integration for this agent, in the row's « … »: the menu's place
 * while it is read, nothing when unreadable.
 */
function OrganizationPinActions({
  integrationId,
  integrationName,
  agent,
}: {
  integrationId: string;
  integrationName: string;
  agent: ConsumingAgentSummary;
}) {
  const { t } = useTranslation("agents");
  const editor = useOrgPinEditor(integrationId, agent);
  if (editor.read === undefined) return editor.loading ? ACTIONS_SKELETON : null;
  if (!editor.read) return null;
  return (
    <>
      <TableRowActions
        menuLabel={t("detail.connectionsTable.rowActions", { integration: integrationName })}
        isPending={editor.pin ? editor.isDeleting(editor.pin) : false}
        actions={pinRowActions({
          t,
          testKey: integrationId,
          agentPackageId: agent.agent_package_id,
          pin: editor.pin,
          editor,
        })}
      />
      {editor.dialogs}
    </>
  );
}

interface IntegrationConnectionCellProps {
  /** The agent's dependency; its `required` flag decides whether an inactive one refuses the run. */
  entry: AgentIntegrationEntry;
  state: DetailState;
  agentPackageId: string;
  scheduleOverrides?: ScheduleOverrides;
}

/** The connection cell of one declared integration: its picker, or why there is none here. */
function IntegrationConnectionCell({
  entry,
  state,
  agentPackageId,
  scheduleOverrides,
}: IntegrationConnectionCellProps) {
  const { detail, isLoading, error } = state;
  const packageId = entry.id;
  const required = entry.required === true;

  if (!detail) {
    // A placeholder only while a fetch is in flight: a disabled read (no `integrations:read`) never settles.
    // The picker's own wait (`LoadingPicker`), so the cell keeps one shape.
    if (isLoading) return <Skeleton className="h-7 w-32 rounded-md" />;
    if (state.notPlaced) return <InactiveIntegration packageId={packageId} required={required} />;
    // Any other failure is named; a disabled read has none to name.
    return error ? (
      <span className={cn(AMBER_TEXT, "text-xs break-words")}>{errorMessage(error)}</span>
    ) : (
      <span className="text-muted-foreground text-sm">—</span>
    );
  }

  // Not active here: a disabled, explanatory control rather than a picker the run gate would reject.
  if (!detail.active) return <InactiveIntegration packageId={packageId} required={required} />;

  if (scheduleOverrides) {
    return (
      <IntegrationConnectionPicker
        integration={entry}
        agentPackageId={agentPackageId}
        persistence={{
          mode: "override",
          value: scheduleOverrides.value[packageId] ?? null,
          onChange: (ids) => scheduleOverrides.onChange(packageId, ids),
        }}
        version={scheduleOverrides.version}
        scheduleId={scheduleOverrides.scheduleId}
      />
    );
  }

  return <ManagedIntegration entry={entry} agentPackageId={agentPackageId} />;
}

/** Split from the parent so its reads run only once the loading / not-active guards have passed. */
function ManagedIntegration({
  entry: integration,
  agentPackageId,
}: {
  entry: AgentIntegrationEntry;
  agentPackageId: string;
}) {
  const { t } = useTranslation(["agents", "settings"]);
  const packageId = integration.id;
  const { data: entry } = useIntegrationReadinessEntry(packageId, agentPackageId);
  const resolution = entry?.resolution;
  const { data: consumingAgents } = useAgentsConsumingIntegration(packageId);

  // The verdict can know it is off when the detail did not; an `inactive` verdict is a warning,
  // so the run starts without it.
  if (resolution?.warning?.code === "integration_not_active") {
    return <InactiveIntegration packageId={packageId} required={false} />;
  }
  // AFPS §7.2: an integration declaring no auths binds no connection, there is nothing to pick.
  if (entry?.connection_required === false) {
    return (
      <span className="text-muted-foreground text-sm" data-testid="integration-no-connection">
        {t("integration.auth.none", { ns: "settings" })}
      </span>
    );
  }

  // Reuse hint, only when resolved: a blocking state is the picker's warning, not a reassuring line.
  const resolvedConnections =
    resolution?.resolved_connection_ids
      .map((id) => resolution.candidates.find((c) => c.id === id))
      .filter((c): c is IntegrationCandidate => !!c) ?? [];
  const reuseInfo =
    resolution && describeResolution(resolution).resolved
      ? buildReuseInfo(resolvedConnections, consumingAgents?.length ?? 0, t)
      : null;
  // A stored none on a required integration refuses the run; on an optional one it is a warning.
  const requiredNone = resolution ? requiredNoneLabel(resolution) : null;
  const note = requiredNone ?? unboundLabel(resolution?.warning ?? null) ?? reuseInfo;

  return (
    <div className="min-w-0">
      <IntegrationConnectionPicker integration={integration} agentPackageId={agentPackageId} />
      {note && (
        <p
          className={cn(
            requiredNone ? AMBER_TEXT : "text-muted-foreground",
            "mt-1 text-xs break-words",
          )}
        >
          {note}
        </p>
      )}
    </div>
  );
}

/** Switched off in this space: the reason and the activation button. Only a required one blocks. */
function InactiveIntegration({ packageId, required }: { packageId: string; required: boolean }) {
  const { t } = useTranslation(["agents"]);
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
      <span
        className={cn(required ? "text-destructive" : "text-muted-foreground", "min-w-0 text-xs")}
        data-testid={`integration-inactive-${packageId}`}
      >
        {t(required ? "detail.integrationInactive" : UNBOUND_LABEL_KEYS.integration_not_active)}
      </span>
      <ActivateIntegrationButton packageId={packageId} />
    </span>
  );
}

function buildReuseInfo(
  connections: IntegrationCandidate[],
  agentCount: number,
  t: (key: string, values: { account: string; count: number }) => string,
): string {
  const account = connections.map((c) => c.label).join(" · ");
  if (agentCount <= 1) {
    return t("detail.integrationReuseSingle", { account, count: connections.length });
  }
  return t("detail.integrationReuseShared", { account, count: agentCount });
}

function IntegrationIdentity({
  packageId,
  displayName,
  required,
  apiAccess,
  state,
}: {
  packageId: string;
  displayName: string;
  required: boolean;
  apiAccess: ApiAccess | undefined;
  /** Absent across spaces: the access methods are read from the working space. */
  state?: DetailState;
}) {
  const { t } = useTranslation("agents");
  return (
    <div className="min-w-0 flex-1">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        {/* One item, so the badges wrap below the name rather than squeeze it. */}
        <span className="flex max-w-full min-w-0 items-center gap-1.5">
          <Puzzle className="text-muted-foreground size-4 shrink-0" />
          <span className="min-w-0 truncate text-sm font-medium" title={displayName}>
            {displayName}
          </span>
        </span>
        {required && (
          <Badge
            variant="secondary"
            className="shrink-0 text-[0.6rem]"
            data-testid={`integration-required-${packageId}`}
          >
            {t("detail.integrationRequiredBadge")}
          </Badge>
        )}
        {apiAccess && <ApiAccessBadge packageId={packageId} access={apiAccess} />}
      </div>
      <div className="text-muted-foreground mt-0.5 flex min-w-0 flex-wrap items-center gap-x-1 text-xs">
        <span className="min-w-0 truncate font-mono" title={packageId}>
          {packageId}
        </span>
        {state && (
          <>
            <span aria-hidden>·</span>
            <IntegrationAccessCell state={state} />
          </>
        )}
      </div>
    </div>
  );
}

function ApiAccessBadge({ packageId, access }: { packageId: string; access: ApiAccess }) {
  const { t } = useTranslation("agents");
  const level = apiAccessLevel(access);
  return (
    <span className="flex shrink-0 items-center">
      <Badge
        variant={level === "unreadable" ? "destructive" : "outline"}
        className="text-[0.6rem]"
        data-testid={`integration-api-access-${packageId}`}
      >
        {t(API_ACCESS_LABEL_KEYS[level])}
      </Badge>
      <InfoTip>
        <ApiAccessDetails access={access} />
      </InfoTip>
    </span>
  );
}

/** What the badge's tip says: the methods and URLs the agent is left with. */
export function ApiAccessDetails({ access }: { access: ApiAccess }) {
  const { t } = useTranslation("agents");
  if (apiAccessLevel(access) === "unreadable") return t("detail.apiAccessUnreadableHint");
  return (
    <span className="flex flex-col gap-1 break-words">
      <span>
        {t("detail.apiAccessMethods", {
          methods: access.methods?.join(", ") ?? t("detail.apiAccessAllMethods"),
        })}
      </span>
      <span>
        {t("detail.apiAccessUris", {
          uris: access.uris?.join(", ") ?? t("detail.apiAccessAllUris"),
        })}
      </span>
    </span>
  );
}

function IntegrationAccessCell({ state }: { state: DetailState }) {
  const { t } = useTranslation(["agents", "settings"]);
  const { detail, isLoading } = state;
  if (isLoading) return <Skeleton className="h-4 w-16" />;
  if (!detail) return <span className="text-muted-foreground text-xs">—</span>;
  const types = Array.from(
    new Set(Object.values(detail.manifest.auths ?? {}).map((auth) => auth.type)),
  );
  if (types.length === 0) {
    return (
      <span className="text-muted-foreground text-xs">{t("detail.connectionsTable.none")}</span>
    );
  }
  return (
    <span className="text-muted-foreground text-xs">
      {types.map((type) => t(`settings:integration.auth.type.${type}`)).join(", ")}
    </span>
  );
}

/**
 * Ready, to configure (the run is refused), or unbound (the run starts without it,
 * the picker's note says why).
 */
function IntegrationStatusCell({
  packageId,
  spaceActive,
  agentPackageId,
}: {
  packageId: string;
  spaceActive: boolean;
  agentPackageId: string;
}) {
  const { t } = useTranslation("agents");
  const { data: entry, isLoading } = useIntegrationReadinessEntry(packageId, agentPackageId);
  if (!spaceActive) {
    return <Badge variant="pending">{t("detail.connectionsTable.inactive")}</Badge>;
  }
  if (isLoading) {
    return <Badge variant="pending">{t("detail.connectionsTable.checking")}</Badge>;
  }
  // Settled without a verdict (a failed read, or none for this integration): no status to give,
  // and "checking" would never end.
  if (!entry) return <span className="text-muted-foreground text-xs">—</span>;
  const status = connectionStatus(entry);
  if (status === "ready") {
    return <Badge variant="success">{t("detail.connectionsTable.ready")}</Badge>;
  }
  return status === "required" ? (
    <Badge variant="warning">{t("detail.connectionsTable.required")}</Badge>
  ) : (
    <Badge variant="secondary">{t("detail.connectionsTable.unbound")}</Badge>
  );
}
