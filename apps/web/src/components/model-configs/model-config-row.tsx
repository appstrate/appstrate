// SPDX-License-Identifier: Apache-2.0

/**
 * One configuration of Settings › Models, as a collapsible row: collapsed to its state and the
 * repair it needs, open on its connections and models. A connection's deeds follow its
 * `allowed_actions`, the configuration's the caller's permissions (`can`).
 */

import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  ArrowLeftRight,
  ChevronDown,
  ListChecks,
  Pencil,
  Server,
  Trash2,
  Users,
} from "lucide-react";
import type { TestResult } from "@appstrate/shared-types";
import { Alert, AlertDescription } from "@appstrate/ui/components/alert";
import { Badge } from "@appstrate/ui/components/badge";
import { Button } from "@appstrate/ui/components/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@appstrate/ui/components/collapsible";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@appstrate/ui/components/item";
import { cn } from "@appstrate/ui/cn";
import { useNowTick } from "@appstrate/ui/use-now-tick";
import { useConnectionTest } from "../../hooks/use-connection-test";
import {
  useTestModelProviderCredential,
  type ModelProviderCredentialInfo,
  type ProviderRegistryEntry,
} from "../../hooks/use-model-provider-credentials";
import type { OrgModelInfo } from "../../hooks/use-models";
import { formatDay, formatTime } from "../../lib/format-date";
import {
  configState,
  connectionSummary,
  onlySubscriptions,
  pendingQuota,
  repairableConnections,
  servingPlaces,
  type ConfigState,
  type ModelConfigInfo,
} from "../../lib/model-configs";
import { PROVIDER_ICONS } from "../icons";
import { RenameModal } from "../rename-modal";
import { RowName } from "../row-name";
import { TableRowActions } from "../table-row-actions";
import { TestResultSpan } from "../test-result-span";
import { connectionActions, reconnectOptions, type ConnectionDeeds } from "./connection-actions";
import { ConnectButton, ReconnectMenu } from "./connect-menu";
import { ModelChips } from "./model-chips";
import { MODEL_ROW_ACTIONS, MODEL_ROW_ITEM, MODEL_ROW_MENUS } from "./row-layout";

/** What the caller may do to a configuration (the connections answer for themselves). */
export interface ConfigPermissions {
  /** `models:write`: rename, endpoint, who provides the connection, the models. */
  writeModels: boolean;
  /** `models:delete`: delete the configuration. */
  deleteModels: boolean;
}

const STATE_BADGE: Record<
  ConfigState,
  { variant: "success" | "pending" | "warning" | "secondary"; key: string }
> = {
  active: { variant: "success", key: "modelConfigs.state.active" },
  connect: { variant: "pending", key: "modelConfigs.state.connect" },
  reconnect: { variant: "warning", key: "modelConfigs.state.reconnect" },
  suspended: { variant: "secondary", key: "modelConfigs.state.suspended" },
};

export function ConfigStateBadge({ state }: { state: ConfigState }) {
  const { t } = useTranslation("settings");
  const { variant, key } = STATE_BADGE[state];
  return <Badge variant={variant}>{t(key)}</Badge>;
}

/** Until when a connection's quota is exhausted, from `pendingQuota`: nothing to do but wait. */
export function QuotaBadge({ until, scope }: NonNullable<ReturnType<typeof pendingQuota>>) {
  const { t } = useTranslation("settings");
  return (
    <Badge variant="secondary">
      {t(
        scope === "connection"
          ? "modelConfigs.state.quotaExhausted"
          : "modelConfigs.state.quotaExhaustedForModel",
        { day: formatDay(until, "short", null), time: formatTime(until) },
      )}
    </Badge>
  );
}

/** The logo of a configuration (its registry entry's), a server glyph for a gateway without one. */
export function ConfigLogo({ provider }: { provider: ProviderRegistryEntry | undefined }) {
  // A direct dict access: `react-hooks/static-components` flags a component taken from a call.
  const Icon = (provider && PROVIDER_ICONS[provider.iconUrl]) ?? Server;
  return (
    <ItemMedia>
      <Icon />
    </ItemMedia>
  );
}

export function ModelConfigRow({
  config,
  provider,
  models,
  connections,
  orgConnectionCount,
  can,
  open,
  onOpenChange,
  onConnect,
  onChooseModels,
  onOpenModel,
  onRename,
  onEditEndpoint,
  onDelete,
  onChangeProvidedBy,
  connectionDeeds,
}: {
  config: ModelConfigInfo;
  provider: ProviderRegistryEntry | undefined;
  /** The configuration's models, switched-off ones included. */
  models: readonly OrgModelInfo[];
  /** Its connections the caller can read. */
  connections: { org: ModelProviderCredentialInfo[]; personal: ModelProviderCredentialInfo[] };
  /** How many organization connections it has, `null` when the caller cannot read them. */
  orgConnectionCount: number | null;
  can: ConfigPermissions;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Open the connect step; absent when the caller has no way to connect it. */
  onConnect?: () => void;
  onChooseModels: () => void;
  onOpenModel: (model: OrgModelInfo) => void;
  onRename: (label: string) => Promise<void>;
  onEditEndpoint: () => void;
  onDelete: () => void;
  onChangeProvidedBy: () => void;
  connectionDeeds: ConnectionDeeds;
}) {
  const { t } = useTranslation(["settings", "common"]);
  const [renameOpen, setRenameOpen] = useState(false);
  const byMembers = config.provided_by === "members";
  const state = configState(config, connections.personal);
  const enabled = models.filter((m) => m.enabled || m.is_default);
  // Dead connections are repaired in place: a new one would leave them dead.
  const repairable = repairableConnections(byMembers ? connections.personal : connections.org);
  // A suspended connection is resumed from its own line, never replaced by a new one.
  const repair =
    state === "active" || state === "suspended" ? null : state === "reconnect" &&
      repairable.length > 0 ? (
      <ReconnectMenu options={reconnectOptions(repairable, connectionDeeds.onReplace)} />
    ) : (
      onConnect && <ConnectButton variant="default" label={config.label} onConnect={onConnect} />
    );

  const sideSummary = connectionSummary(config, orgConnectionCount);
  const summary = [
    t("modelConfigs.summary.models", { count: enabled.length }),
    ...(sideSummary ? [t(sideSummary.key, { count: sideSummary.count })] : []),
  ].join(" · ");

  return (
    <Collapsible
      open={open}
      onOpenChange={onOpenChange}
      className="@container/row rounded-md border"
      data-row
      data-config-id={config.id}
    >
      <Item size="sm" className={MODEL_ROW_ITEM}>
        <ConfigLogo provider={provider} />
        <ItemContent className="min-w-0">
          <ItemTitle className="max-w-full min-w-0">
            <RowName value={config.label} />
            {byMembers && (
              <Badge variant="secondary" className="shrink-0 gap-1">
                <Users className="size-3" aria-hidden />
                {t("modelConfigs.side.membersBadge")}
              </Badge>
            )}
          </ItemTitle>
          <ItemDescription>{summary}</ItemDescription>
        </ItemContent>
        <ItemActions className={MODEL_ROW_ACTIONS}>
          <ConfigStateBadge state={state} />
          {repair}
          <div className={MODEL_ROW_MENUS}>
            <TableRowActions
              menuLabel={t("modelConfigs.menu", { label: config.label })}
              actions={[
                {
                  id: "rename",
                  icon: Pencil,
                  label: t("btn.rename", { ns: "common" }),
                  onSelect: () => setRenameOpen(true),
                  hidden: !can.writeModels,
                },
                {
                  id: "endpoint",
                  icon: Server,
                  label: t("modelConfigs.editEndpoint"),
                  onSelect: onEditEndpoint,
                  hidden: !can.writeModels || config.base_url === null,
                },
                {
                  id: "provided-by",
                  icon: ArrowLeftRight,
                  label: t("modelConfigs.side.action"),
                  onSelect: onChangeProvidedBy,
                  hidden: !can.writeModels,
                },
                {
                  id: "delete",
                  icon: Trash2,
                  label: t("btn.delete", { ns: "common" }),
                  onSelect: onDelete,
                  destructive: true,
                  hidden: !can.deleteModels,
                },
              ]}
            />
            <CollapsibleTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="size-7 p-0"
                  aria-label={t(open ? "modelConfigs.collapse" : "modelConfigs.expand", {
                    label: config.label,
                  })}
                />
              }
            >
              <ChevronDown className={cn("transition-transform", open && "rotate-180")} />
            </CollapsibleTrigger>
          </div>
        </ItemActions>
      </Item>
      <CollapsibleContent>
        <div className="flex flex-col gap-6 border-t px-4 py-4">
          <ConnectionsSection
            config={config}
            connections={connections}
            onConnect={onConnect}
            deeds={connectionDeeds}
          />
          <Section
            title={t("modelConfigs.models.title")}
            action={
              can.writeModels && (
                <Button type="button" size="sm" variant="outline" onClick={onChooseModels}>
                  <ListChecks />
                  {t("modelConfigs.models.choose")}
                </Button>
              )
            }
          >
            <ModelChips models={enabled} onOpen={can.writeModels ? onOpenModel : undefined} />
          </Section>
        </div>
      </CollapsibleContent>
      <RenameModal
        open={renameOpen}
        onClose={() => setRenameOpen(false)}
        title={t("rename.modelConfig")}
        value={config.label}
        onSave={onRename}
      />
    </Collapsible>
  );
}

function Section({
  title,
  action,
  children,
}: {
  title: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-3">
        <h4 className="text-sm font-semibold">{title}</h4>
        {action}
      </div>
      {children}
    </section>
  );
}

function ConnectionsSection({
  config,
  connections,
  onConnect,
  deeds,
}: {
  config: ModelConfigInfo;
  connections: { org: ModelProviderCredentialInfo[]; personal: ModelProviderCredentialInfo[] };
  /** Open the connect step; absent when the caller has no way to connect it. */
  onConnect?: () => void;
  deeds: ConnectionDeeds;
}) {
  const { t } = useTranslation("settings");
  const byMembers = config.provided_by === "members";
  const test = useConnectionTest(useTestModelProviderCredential());
  // The serving side first; the other side's leftovers serve nothing.
  const serving = byMembers ? connections.personal : connections.org;
  const lists = [serving, byMembers ? connections.org : connections.personal];
  const places = servingPlaces(serving);

  return (
    <Section
      title={t("modelConfigs.connections.title")}
      action={onConnect && <ConnectButton label={config.label} onConnect={onConnect} />}
    >
      {byMembers ? (
        <Alert size="sm">
          <AlertDescription>{t("modelConfigs.connections.membersHint")}</AlertDescription>
        </Alert>
      ) : (
        config.org_connection === "none" && (
          <Alert size="sm">
            <AlertDescription>{t("modelConfigs.connections.noOrg")}</AlertDescription>
          </Alert>
        )
      )}
      {!byMembers && onlySubscriptions(connections.org) && (
        <Alert size="sm" variant="warning">
          <AlertDescription>{t("modelConfigs.connections.onlySubscriptions")}</AlertDescription>
        </Alert>
      )}
      {places.size > 0 && (
        <p className="text-muted-foreground text-xs">{t("modelConfigs.connections.order")}</p>
      )}
      {lists.map(
        (list) =>
          list[0] && (
            <ul key={list[0].id} className="flex flex-col divide-y rounded-md border">
              {list.map((c) => (
                <ConnectionLine
                  key={c.id}
                  credential={c}
                  unused={byMembers !== (c.owner_type === "user")}
                  place={places.get(c.id) ?? null}
                  deeds={deeds}
                  testing={test.testingIds.has(c.id)}
                  result={test.testResults[c.id] ?? null}
                  onTest={() => void test.handleTest(c.id)}
                />
              ))}
            </ul>
          ),
      )}
    </Section>
  );
}

function ConnectionLine({
  credential,
  unused,
  place,
  deeds,
  testing,
  result,
  onTest,
}: {
  credential: ModelProviderCredentialInfo;
  /** Of the side that does not provide its configuration: it serves nothing. */
  unused: boolean;
  /** Its place in the order its owner's connections are tried; `null` when it has none. */
  place: number | null;
  deeds: ConnectionDeeds;
  testing: boolean;
  result: TestResult | null;
  onTest: () => void;
}) {
  const { t } = useTranslation(["settings", "common"]);
  const [renameOpen, setRenameOpen] = useState(false);
  const quota = pendingQuota(credential, useNowTick());
  // A member's connection is named by who holds it, and only they rename it.
  const owner = credential.owner_type === "user" ? credential.owner_name : null;
  const detail =
    credential.authMode === "oauth2"
      ? (credential.oauth_email ?? t("modelConfigs.connections.subscription"))
      : t("modelConfigs.connections.apiKey");

  return (
    <li
      data-row
      className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 @xl/row:flex-nowrap"
    >
      {place !== null && (
        <span
          className="text-muted-foreground w-3 shrink-0 text-center text-xs tabular-nums"
          title={t("modelConfigs.connections.place", { place })}
        >
          {place}
        </span>
      )}
      <div className="min-w-0 flex-1">
        {owner ? (
          <span className="block truncate text-sm font-medium">{owner}</span>
        ) : (
          <RowName value={credential.label} />
        )}
        <div className="text-muted-foreground truncate text-xs">
          {owner ? `${credential.label} · ${detail}` : detail}
        </div>
        {result && (
          <div role="status" className="mt-1">
            <TestResultSpan result={result} successKey="credentials.testSuccess" wrap />
          </div>
        )}
      </div>
      {unused ? (
        <Badge variant="secondary">{t("modelConfigs.connections.unused")}</Badge>
      ) : credential.suspended ? (
        <Badge variant="secondary">{t("modelConfigs.state.suspended")}</Badge>
      ) : quota ? (
        // A sentence: on a narrow row it takes its own line, aligned on the name (the place's `w-3`
        // plus the row's `gap-x-3`).
        <div
          className={cn(
            "order-last w-full @xl/row:order-none @xl/row:w-auto @xl/row:pl-0",
            place !== null && "pl-6",
          )}
        >
          <QuotaBadge {...quota} />
        </div>
      ) : (
        <Badge variant={credential.needs_reconnection ? "warning" : "success"}>
          {t(
            credential.needs_reconnection
              ? "modelConfigs.state.reconnect"
              : "modelConfigs.connections.active",
          )}
        </Badge>
      )}
      <TableRowActions
        menuLabel={t("modelConfigs.connections.menu", { label: credential.label })}
        isPending={testing}
        actions={connectionActions(t, credential, {
          ...deeds,
          onRename: owner ? undefined : () => setRenameOpen(true),
          // The other side's leftover serves nothing: there is nothing to set aside.
          onSuspend: unused ? undefined : deeds.onSuspend,
          onTest,
        })}
      />
      <RenameModal
        open={renameOpen}
        onClose={() => setRenameOpen(false)}
        title={t("rename.connection")}
        value={credential.label}
        onSave={(label) => deeds.onRename(credential, label)}
      />
    </li>
  );
}
