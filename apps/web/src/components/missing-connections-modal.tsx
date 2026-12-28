// SPDX-License-Identifier: Apache-2.0

import { Card } from "@appstrate/ui/components/card";
import { PendingButton } from "@/components/app-ui/pending-button";
import { ActivateIntegrationButton } from "./activate-integration-button";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { AlertTriangle, XCircle, Puzzle, Check } from "lucide-react";
import type { AgentIntegrationEntry } from "@appstrate/shared-types";
import { Modal } from "./modal";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { IntegrationConnectionPicker } from "./integration-connect/integration-connection-picker";
import { unboundLabel } from "./integration-connect/integration-run-readiness";
import {
  blockingIntegrationIds,
  useAgentConnectionReadinessOptions,
  useIntegrationReadinessEntry,
} from "../hooks/use-integrations";
import { useIntegrationName } from "../hooks/use-integration-name";
import { usePermissions } from "../hooks/use-permissions";
import {
  integrationIdOfField,
  isStructuralCode,
  onlyAwaitingActivation,
  retryDecision,
  stillActivated,
  type MissingIntegrationFieldError,
} from "../lib/connection-choice";
import { refusalMessage } from "../lib/mutation-error";
import type { ConnectionPicks } from "../lib/run-launch";

interface MissingConnectionsModalProps {
  onClose: () => void;
  /** The refusal's items, one per refused integration (`integrations.{packageId}`). */
  errors: MissingIntegrationFieldError[];
  /** The refused agent; keys the server resolution each picker consumes. */
  agentPackageId: string;
  /** The refused version: `required` (and so "no connection") is that version's. */
  version: string | undefined;
  /** The agent's tools/scopes per integration, so a new connection requests exactly those. */
  integrationEntries: AgentIntegrationEntry[] | undefined;
  /** Sends the refused launch, under the sets the rows show. */
  onRetry: (chosen: ConnectionPicks) => void;
  /** Disables the retry button while the new run is in flight. */
  retrying: boolean;
  /** Raised from the readiness before any launch was sent: the button starts the run, it does not re-run it. */
  beforeLaunch?: boolean;
  /** The button opens the next step (the input form) and launches nothing yet. */
  continuesToInput?: boolean;
}

/**
 * Recovery surface for a launch refused `missing_integration_connection` (the 409, or the
 * readiness verdict before any request): one row per
 * `errors[]` entry. An actionable row embeds `IntegrationConnectionPicker`, which shows the
 * connection the agent's resolution binds and writes the member's pin for this agent, as the
 * Connexions tab does. "Re-run" replays the launch with what each row shows in place of its own pick
 * for the refused integrations (`retryLaunch`). Structural
 * failures keep a plain message: no pick fixes them.
 * Mounted only while a refusal stands, so it is always open.
 */
export function MissingConnectionsModal({
  onClose,
  errors,
  agentPackageId,
  version,
  integrationEntries,
  onRetry,
  retrying,
  beforeLaunch = false,
  continuesToInput = false,
}: MissingConnectionsModalProps) {
  const { t } = useTranslation(["agents"]);
  // An administrator may repair the placement outside this dialog. Recheck on opening and
  // on returning to the tab, using only a verdict fetched since this particular refusal.
  const readiness = useQuery({
    ...useAgentConnectionReadinessOptions(agentPackageId, version),
    refetchOnMount: "always",
    refetchOnWindowFocus: "always",
  });
  const live =
    readiness.isEnabled && readiness.isSuccess && readiness.isFetchedAfterMount
      ? readiness.data
      : undefined;
  const [switchedOn, setActivated] = useState<ReadonlySet<string>>(new Set());
  const activated = stillActivated(errors, switchedOn, live?.errors);
  const { showRetry, canRetry } = retryDecision(
    errors,
    retrying,
    live && blockingIntegrationIds(live),
    activated,
  );
  // A launcher who cannot read readiness can still ask the run gate after an administrator acts.
  const retryWithoutVerdict =
    (!readiness.isEnabled || readiness.isError) &&
    errors.some((e) => e.code === "integration_not_active");
  const allInactive = onlyAwaitingActivation(errors, activated);
  const refused = new Set(errors.map((e) => integrationIdOfField(e.field)));
  const chosen = Object.fromEntries(
    (live?.integrations ?? [])
      .filter((i) => refused.has(i.integration_package_id))
      .map((i) => [i.integration_package_id, i.resolution.resolved_connection_ids]),
  );

  return (
    <Modal
      inSpace
      onClose={onClose}
      title={t("missingConnections.title")}
      actions={
        <div className="flex items-center gap-2">
          {(showRetry || retryWithoutVerdict) && (
            <PendingButton
              onClick={() => onRetry(chosen)}
              pending={retrying}
              disabled={!canRetry}
              data-testid="missing-connections-retry"
            >
              {t(
                continuesToInput
                  ? "missingConnections.continue"
                  : beforeLaunch
                    ? "missingConnections.launch"
                    : "missingConnections.retry",
              )}
            </PendingButton>
          )}
        </div>
      }
    >
      <p className="text-muted-foreground mb-3 text-sm">
        {t(
          allInactive
            ? "missingConnections.introInactive"
            : beforeLaunch
              ? "missingConnections.introBeforeLaunch"
              : "missingConnections.intro",
        )}
      </p>
      {/* Cap the list height so a long set of integrations scrolls inside the
          modal instead of overflowing past it (and pushing the footer out of
          view). `-mr-2 pr-2` insets the scrollbar without clipping row borders. */}
      <div className="-mr-2 flex max-h-[55dvh] flex-col gap-2 overflow-y-auto pr-2">
        {errors.map((err, i) => (
          <MissingRow
            key={`${err.field}-${i}`}
            err={err}
            agentPackageId={agentPackageId}
            version={version}
            integrationEntries={integrationEntries}
            activated={activated.has(integrationIdOfField(err.field))}
            onActivated={(id) => setActivated((prev) => new Set(prev).add(id))}
          />
        ))}
      </div>
    </Modal>
  );
}

/** One refused integration: its live verdict for the launched version, and a picker when a pick can fix it. */
export function MissingRow({
  err,
  agentPackageId,
  version,
  integrationEntries,
  activated = false,
  onActivated,
}: {
  err: MissingIntegrationFieldError;
  agentPackageId: string;
  version: string | undefined;
  integrationEntries: AgentIntegrationEntry[] | undefined;
  /** An `integration_not_active` row now switched on in this space. */
  activated?: boolean;
  onActivated?: (packageId: string) => void;
}) {
  const { t } = useTranslation(["agents"]);
  const packageId = integrationIdOfField(err.field);
  const readsIntegrations = usePermissions().can("integrations:read");
  // Structural failures can't be fixed by connecting: the agent's dependency or configuration
  // must change. No picker.
  // Inactive in this space: the integration is unreadable here (its detail 404s), so the row
  // offers the activation instead of a picker and fetches nothing about it. Once activated it
  // is an ordinary row: the live verdict says what is left (connect, choose, ...).
  const isInactive = err.code === "integration_not_active";
  const awaitingActivation = isInactive && !activated;
  const isStructural = awaitingActivation || (!isInactive && isStructuralCode(err.code));

  // The server's verdict for the launched version, under the key the picker below reads it
  // from. The header follows it live: a connect, a renew or a `connection_update` event
  // invalidates the integration queries, this one refetches, and the header flips to resolved
  // without a manual Re-run.
  const { data: verdict } = useIntegrationReadinessEntry(
    isStructural ? undefined : packageId,
    agentPackageId,
    version,
  );
  const entry = integrationEntries?.find((e) => e.id === packageId);

  // Resolved = the run-kickoff gate lets this resolution through, and the replay names it. No
  // verdict is not "ready".
  const resolved = !!verdict && !verdict.run_blocking;
  // The verdict knows nothing of the connection that can serve no more, gone or no longer allowed:
  // said, for its replacement not to go unseen.
  const replaced =
    resolved &&
    (err.code === "override_connection_unavailable" || err.code === "override_outranked");
  const unbound = unboundLabel(verdict?.resolution.warning ?? null);
  // The picker needs the manifest + first verdict to render fully wired; a
  // non-structural row holds a spinner until both land. Both reads gate on
  // `integrations:read`: without it neither lands, so the row names the
  // integration and waits for nothing.
  const pickable = !isStructural && readsIntegrations && verdict?.connection_required !== false;
  const canRenderPicker = pickable && !!verdict;
  const loadingVerdict = pickable && !canRenderPicker;

  // An empty id keeps the detail query disabled: the row then names the package id.
  const detailName = useIntegrationName(awaitingActivation ? "" : packageId);
  const displayName = awaitingActivation ? packageId : detailName;
  // An item code this build has no sentence for keeps the resolver's own message.
  const message = refusalMessage(err) ?? err.message;
  // Once activated, a row the live verdict still blocks says why, in the same words as any refusal.
  const verdictCode = verdict?.resolution.error_code;
  const activatedMessage = verdictCode ? refusalMessage({ code: verdictCode }) : null;
  const settled = resolved && !replaced;
  const Icon = settled ? Check : isStructural ? XCircle : AlertTriangle;
  const colorClass = settled
    ? "text-emerald-600"
    : isStructural
      ? "text-destructive"
      : "text-amber-500";

  return (
    <Card className="flex flex-col gap-2 rounded-md px-3 py-2">
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <Puzzle className="text-muted-foreground size-4 shrink-0" />
          <div className="min-w-0">
            <div className="truncate text-sm font-medium">{displayName}</div>
            {loadingVerdict ? (
              <Skeleton className="mt-1 h-3 w-24" />
            ) : (
              <div className={`flex items-start gap-1.5 text-xs ${colorClass}`}>
                <Icon className="mt-0.5 size-3 shrink-0" />
                <span className="min-w-0 break-words">
                  {unbound ??
                    (resolved
                      ? t(replaced ? "missingConnections.replaced" : "missingConnections.resolved")
                      : activated
                        ? (activatedMessage ?? t("missingConnections.activated"))
                        : message)}
                </span>
              </div>
            )}
          </div>
        </div>
      </div>
      {awaitingActivation && (
        <div className="border-border/60 mt-1 border-t pt-2">
          <ActivateIntegrationButton
            packageId={packageId}
            onActivated={() => onActivated?.(packageId)}
          />
        </div>
      )}
      {canRenderPicker && (
        <div className="border-border/60 mt-1 border-t pt-2">
          <IntegrationConnectionPicker
            integration={{ id: packageId, tools: entry?.tools, scopes: entry?.scopes }}
            agentPackageId={agentPackageId}
            version={version}
          />
        </div>
      )}
    </Card>
  );
}
