// SPDX-License-Identifier: Apache-2.0

/**
 * What a call of the conversation keeps in view under its activity's line, whatever the fold (the
 * shared renderer's `breakout` slot): the connect card of a connect kickoff or of a launch refused
 * for a missing connection, the link to a package the call created, the chip of a skill it read, the
 * memory it wrote, the card of the settings it proposes to change.
 * Every other call keeps nothing: its line says it all.
 */

import * as React from "react";
import { ArrowUpRightIcon } from "lucide-react";
import { ActivityId, ActivityLine } from "@appstrate/ui/transcript/activity-line";
import { platformOwnName } from "@appstrate/ui/transcript/tool-presentation";
import { unwrapToolResult } from "@appstrate/ui/transcript/tool-result";
import type { ToolCallItem } from "@appstrate/ui/transcript/rows";
import { asRecordOrNull } from "@appstrate/core/safe-json";
import { useChatHost } from "./runtime-context.ts";
import { OAuthConnectCard } from "./oauth-connect-card.tsx";
import { extractAuthOffers, isStartedRunResult } from "./auth-offer.ts";
import {
  packageCreatedByImport,
  packageCreatedByOperation,
  type CreatedPackage,
} from "./package-created.ts";
import { connectPackageIdOf, isConnectOperation } from "@appstrate/core/connect-offer";
import { callPhase, callSpaceOf } from "./chat-call.ts";
import { SkillReadBreakout } from "./skill-load.tsx";
import { MemoryBreakout } from "./memory-line.tsx";

function InvokeOperationBreakout({ item }: { item: ToolCallItem }) {
  const opId = asRecordOrNull(item.arguments)?.operation_id;
  const operation = typeof opId === "string" ? opId : "";
  const phase = callPhase(item);
  const result = item.response?.response;

  if (isConnectOperation(operation)) {
    const packageId = connectPackageIdOf(item.arguments);
    if (!packageId) return null;
    // One connect card: each connect route mints a single link.
    const offer = extractAuthOffers(result)[0];
    if (!offer && phase !== "running") return null;
    return (
      <OAuthConnectCard
        spaceId={callSpaceOf(item)}
        authUrl={offer?.authUrl}
        state={offer?.state}
        packageId={packageId}
        toolCallId={item.callId}
        expiresAt={offer?.expiresAt}
        offeredAt={offer?.offeredAt}
      />
    );
  }

  const created =
    phase === "success" ? packageCreatedByOperation(operation, unwrapToolResult(result)) : null;
  return created ? (
    <CreatedPackageLink created={created} toolCallId={item.callId} spaceId={callSpaceOf(item)} />
  ) : null;
}

/** Tool calls whose package write the host was already told about, this page life. */
const announcedPackageWrites = new Set<string>();

/** The package a call created, one click away; mounting it tells the host once per call. */
function CreatedPackageLink({
  created,
  toolCallId,
  spaceId,
}: {
  created: CreatedPackage;
  toolCallId: string;
  spaceId: string | undefined;
}) {
  const { t, onPackagesChanged, packageHref } = useChatHost();
  React.useEffect(() => {
    if (announcedPackageWrites.has(toolCallId)) return;
    announcedPackageWrites.add(toolCallId);
    onPackagesChanged();
  }, [toolCallId, onPackagesChanged]);
  const href = packageHref(created.type, created.packageId, spaceId);
  if (!href) return null;
  return (
    <ActivityLine lead={<ArrowUpRightIcon aria-hidden className="text-primary" />}>
      <a
        href={href}
        className="text-primary flex min-w-0 items-center gap-1.5 font-medium hover:underline"
      >
        {t("tool.packageCreated.open")}
        <ActivityId>{created.packageId}</ActivityId>
      </a>
    </ActivityLine>
  );
}

function ImportPackageBreakout({ item }: { item: ToolCallItem }) {
  const created =
    item.state === "success"
      ? packageCreatedByImport(unwrapToolResult(item.response?.response))
      : null;
  return created ? (
    <CreatedPackageLink created={created} toolCallId={item.callId} spaceId={callSpaceOf(item)} />
  ) : null;
}

/**
 * The connect cards of a launch refused for a missing connection, each a link the user
 * clicks straight through (the model never sees it); a run that started without an optional
 * integration carries the same link on its warning. Withheld while the call runs: a connect then
 * would append a resume turn over it.
 */
function RunConnectOffers({ item }: { item: ToolCallItem }) {
  if (item.state === "running") return null;
  const result = item.response?.response;
  return extractAuthOffers(result).map((offer) => (
    <OAuthConnectCard
      key={offer.authUrl}
      spaceId={callSpaceOf(item)}
      authUrl={offer.authUrl}
      state={offer.state}
      packageId={offer.packageId}
      toolCallId={item.callId}
      runStarted={isStartedRunResult(result)}
      expiresAt={offer.expiresAt}
      offeredAt={offer.offeredAt}
    />
  ));
}

const RunConnectOffersBreakout = React.memo(RunConnectOffers);

/** The card is the host's, drawn from what the platform stored: the call only says which one. */
function ProposalBreakout({ item }: { item: ToolCallItem }) {
  const { ProposalCard } = useChatHost();
  const answer =
    item.state === "success" ? asRecordOrNull(unwrapToolResult(item.response?.response)) : null;
  return typeof answer?.proposal_id === "string" ? (
    <ProposalCard proposalId={answer.proposal_id} />
  ) : null;
}

const MemoryWriteBreakout = React.memo(MemoryBreakout);

const BREAKOUTS: Partial<Record<string, React.ComponentType<{ item: ToolCallItem }>>> = {
  invoke_operation: React.memo(InvokeOperationBreakout),
  import_package_file: React.memo(ImportPackageBreakout),
  start_run: RunConnectOffersBreakout,
  continue_run: RunConnectOffersBreakout,
  read_resource: React.memo(SkillReadBreakout),
  read: React.memo(SkillReadBreakout),
  note: MemoryWriteBreakout,
  edit_note: MemoryWriteBreakout,
  pin: MemoryWriteBreakout,
  propose_settings: React.memo(ProposalBreakout),
};

/** What `item` keeps in view; nothing for most calls. */
export function CallBreakout({ item }: { item: ToolCallItem }) {
  const Breakout = BREAKOUTS[platformOwnName(item.name)];
  return Breakout ? <Breakout item={item} /> : null;
}
