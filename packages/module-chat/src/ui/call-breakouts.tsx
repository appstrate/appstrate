// SPDX-License-Identifier: Apache-2.0

/**
 * What a call of the conversation keeps in view under its activity's line, whatever the fold (the
 * shared renderer's `breakout` slot): the connect card of a connect kickoff or of a launch refused
 * for a missing connection, the link to a package the call created, the chip of a skill it read.
 * Every other call keeps nothing: its line says it all.
 */

import * as React from "react";
import { ArrowUpRightIcon } from "lucide-react";
import { ActivityId, ActivityLine } from "@appstrate/ui/transcript/activity-line";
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
import { connectPackageIdOf, isConnectOperation } from "../connect-offer.ts";
import { callPhase, callSpaceOf } from "./chat-call.ts";
import { SkillReadBreakout } from "./skill-load.tsx";

function InvokeOperationBreakout({ item }: { item: ToolCallItem }) {
  const opId = asRecordOrNull(item.arguments)?.operation_id;
  const operation = typeof opId === "string" ? opId : "";
  const phase = callPhase(item);
  const result = item.response?.response;

  if (isConnectOperation(operation)) {
    // A call still being written has no complete input: its integration is not known yet.
    const packageId = item.entryId === null ? undefined : connectPackageIdOf(item.arguments);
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
 * The connect cards of a `run_and_wait` refused for a missing connection, each a link the user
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

const BREAKOUTS: Partial<Record<string, React.ComponentType<{ item: ToolCallItem }>>> = {
  invoke_operation: React.memo(InvokeOperationBreakout),
  import_package_file: React.memo(ImportPackageBreakout),
  run_and_wait: React.memo(RunConnectOffers),
  read_resource: React.memo(SkillReadBreakout),
  read: React.memo(SkillReadBreakout),
};

/** What `item` keeps in view; nothing for most calls. */
export function CallBreakout({ item }: { item: ToolCallItem }) {
  const Breakout = BREAKOUTS[item.name];
  return Breakout ? <Breakout item={item} /> : null;
}
