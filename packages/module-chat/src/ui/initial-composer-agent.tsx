// SPDX-License-Identifier: Apache-2.0

import { useEffect, useState } from "react";
import { useAui, useAuiState } from "@assistant-ui/react";
import { Alert, AlertDescription } from "@appstrate/ui/components/alert";
import { ledByAgent } from "./agent-prompt-part.ts";
import { CatalogueReadNotice } from "./catalogue-read-notice.tsx";
import { namesAgent } from "./directive-send.ts";
import { useChatHost } from "./runtime-context.ts";
import { useChatCommands, useKnownAgent } from "./use-chat-commands.ts";

/** The agent a new conversation opens on, as the host names it. */
export interface InitialAgent {
  packageId: string;
  spaceId: string;
}

/**
 * Puts the agent handed to a new conversation at the head of what its composer holds, once
 * (`seeded`), as soon as the commands list names it. Meanwhile the composer is the person's: what
 * they typed stays, and an agent they chose themselves is kept instead. Until then, draws why
 * nothing came: the list does not offer the agent, or could not be read. A list held since before
 * says neither: the agent may have been published since, so it is read once more first.
 */
export function InitialComposerAgent({
  agent,
  seeded,
  onSeeded,
}: {
  agent: InitialAgent;
  seeded: boolean;
  onSeeded: () => void;
}) {
  const { t } = useChatHost();
  const aui = useAui();
  const commands = useChatCommands(true);
  const { isFetching, isFetchedAfterMount, refetch } = commands;
  const known = useKnownAgent(agent);
  const editing = useAuiState((s) => s.composer.isEditing);
  const unread = commands.data?.unavailable?.includes("agents") ?? false;
  const awaited = !seeded && !known;
  const outdated = awaited && commands.isEnabled && !!commands.data && !isFetchedAfterMount;
  // Final: a later read that names the agent must not write into a message being composed.
  const [absent, setAbsent] = useState(false);
  const lacking = awaited && commands.isSuccess && isFetchedAfterMount && !isFetching && !unread;
  if (!absent && lacking) setAbsent(true);

  useEffect(() => {
    if (outdated && !isFetching) void refetch();
  }, [outdated, isFetching, refetch]);

  useEffect(() => {
    if (!known || absent || !editing || seeded) return;
    const { text } = aui.composer.getState();
    if (!namesAgent(text)) aui.composer.setText(ledByAgent(text, known), { origin: "user" });
    onSeeded();
  }, [aui, known, absent, editing, seeded, onSeeded]);

  return (
    <>
      <div role="status" className="empty:hidden">
        {absent ? (
          <Alert role={undefined} variant="warning" size="sm">
            <AlertDescription>{t("composer.agentUnavailable")}</AlertDescription>
          </Alert>
        ) : null}
      </div>
      {awaited && !absent && isFetchedAfterMount && (
        <CatalogueReadNotice
          sources={unread ? ["agents"] : undefined}
          failed={commands.isError}
          retry={() => void refetch()}
          busy={isFetching}
        />
      )}
    </>
  );
}
