// SPDX-License-Identifier: Apache-2.0

/**
 * What a call of the conversation keeps in view under its activity's line, whatever the fold (the
 * shared renderer's `breakout` slot): what a call keeps in any transcript (`keptByCall`), and what the
 * chat alone acts on: the connect card of a connect kickoff or of a launch refused for a missing
 * connection, the card of the settings it proposes to change.
 */

import * as React from "react";
import { CreatedPackageLine } from "@appstrate/ui/transcript/call-cards";
import { unwrapToolResult } from "@appstrate/ui/transcript/tool-result";
import type { ToolCallItem } from "@appstrate/ui/transcript/rows";
import { platformOwnName } from "@appstrate/core/integration";
import { asRecordOrNull } from "@appstrate/core/safe-json";
import { useChatHost } from "./runtime-context.ts";
import { OAuthConnectCard } from "./oauth-connect-card.tsx";
import { extractAuthOffers, isStartedRunResult } from "./auth-offer.ts";
import { connectPackageIdOf, isConnectOperation } from "@appstrate/core/connect-offer";
import {
  callPhase,
  callSpaceOf,
  keptByCall,
  type CreatedPackage,
} from "@appstrate/ui/transcript/call-outcome";
import { SkillLoad } from "./skill-load.tsx";
import { ChatMemoryLine } from "./memory-line.tsx";

function ConnectBreakout({ item }: { item: ToolCallItem }) {
  const operation = asRecordOrNull(item.arguments)?.operation_id;
  if (typeof operation !== "string" || !isConnectOperation(operation)) return null;
  const packageId = connectPackageIdOf(item.arguments);
  if (!packageId) return null;
  // One connect card: each connect route mints a single link.
  const offer = extractAuthOffers(item.response?.response)[0];
  if (!offer && callPhase(item) !== "running") return null;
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

/** Tool calls whose package write the host was already told about, this page life. */
const announcedPackageWrites = new Set<string>();

/** The package a call created, one click away; drawing it tells the host once per call. */
function CreatedPackageBreakout({
  item,
  created: { type, packageId },
}: {
  item: ToolCallItem;
  created: CreatedPackage;
}) {
  const { onPackagesChanged, packageHref } = useChatHost();
  const { callId } = item;
  React.useEffect(() => {
    if (announcedPackageWrites.has(callId)) return;
    announcedPackageWrites.add(callId);
    onPackagesChanged();
  }, [callId, onPackagesChanged]);
  const href = packageHref(type, packageId, callSpaceOf(item));
  return href ? <CreatedPackageLine packageId={packageId} href={href} /> : null;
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

/** The card is the host's, drawn from what the platform stored: the call only says which one. */
function ProposalBreakout({ item }: { item: ToolCallItem }) {
  const { ProposalCard } = useChatHost();
  const answer =
    item.state === "success" ? asRecordOrNull(unwrapToolResult(item.response?.response)) : null;
  return typeof answer?.proposal_id === "string" ? (
    <ProposalCard proposalId={answer.proposal_id} />
  ) : null;
}

const BREAKOUTS: Partial<Record<string, React.ComponentType<{ item: ToolCallItem }>>> = {
  invoke_operation: ConnectBreakout,
  start_run: RunConnectOffers,
  continue_run: RunConnectOffers,
  propose_settings: ProposalBreakout,
};

/** What `item` keeps in view; nothing for most calls. */
export const CallBreakout = React.memo(function CallBreakout({ item }: { item: ToolCallItem }) {
  const kept = keptByCall(item);
  switch (kept?.kind) {
    case "package":
      return <CreatedPackageBreakout item={item} created={kept} />;
    case "skill":
      return <SkillLoad skill={kept} phase={callPhase(item)} />;
    case "memory":
      return <ChatMemoryLine memory={kept} />;
  }
  const Breakout = BREAKOUTS[platformOwnName(item.name)];
  return Breakout ? <Breakout item={item} /> : null;
});
