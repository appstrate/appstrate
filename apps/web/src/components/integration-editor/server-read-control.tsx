// SPDX-License-Identifier: Apache-2.0

import { useId, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { RefreshCw } from "lucide-react";
import { Button } from "@appstrate/ui/components/button";
import { Spinner } from "@appstrate/ui/components/spinner";
import { useCurrentSpaceId } from "../../hooks/use-scope";
import { useSpaces } from "../../hooks/use-spaces";
import { errorMessage } from "../../lib/mutation-error";
import type { SnapshotRefreshBlock } from "../../lib/integration-tool-snapshot";
import { spaceLabel } from "../../lib/space-label";
import { ConnectionChoice } from "./connection-choice";

/**
 * The control that reads an integration's remote server: one button, shown disabled with its
 * reason written under it (never only on hover) when the read can only be refused, the refusal inline and, when several connections could
 * answer, the candidates the refusal offers (the chosen one retries). What the read does with the
 * answer, and the mutation behind it, are the caller's.
 */
export function ServerReadControl({
  label,
  blockedBy,
  isPending,
  error,
  onRun,
  testId,
  buttonTestId,
  children,
}: {
  label: string;
  /** Why the server cannot be read; `null` when it can. */
  blockedBy: SnapshotRefreshBlock | null;
  isPending: boolean;
  error: unknown;
  onRun: (connectionId?: string) => void;
  testId?: string;
  buttonTestId?: string;
  /** What sits under the button: its help, the outcome of the last read. */
  children?: ReactNode;
}) {
  const reasonId = useId();
  const reason = useBlockedReason(blockedBy);
  return (
    <div className="flex flex-col items-start gap-2" data-testid={testId}>
      <Button
        type="button"
        variant="outline"
        disabled={isPending || blockedBy !== null}
        onClick={() => onRun()}
        aria-describedby={reason ? reasonId : undefined}
        data-testid={buttonTestId}
      >
        {isPending ? <Spinner /> : <RefreshCw />}
        {label}
      </Button>
      {reason && (
        <p
          id={reasonId}
          className="text-muted-foreground text-sm"
          data-testid="server-read-blocked-reason"
        >
          {reason}
        </p>
      )}
      {children}
      {error != null && (
        <p role="alert" className="text-destructive text-sm">
          {errorMessage(error)}
        </p>
      )}
      <ConnectionChoice error={error} onChoose={onRun} disabled={isPending} />
    </div>
  );
}

/**
 * Why the read is refused, as a sentence. The read runs in the page's space (`useCurrentSpaceId`):
 * the refusals that depend on that space name it, a page of « Tous les espaces » or a sheet
 * reading in a space it does not show. A personal space is never switched on by itself: it holds
 * what its owner's team spaces hold, so an integration inactive there is to be activated in a team.
 */
function useBlockedReason(blockedBy: SnapshotRefreshBlock | null): string | null {
  const { t } = useTranslation(["agents", "settings"]);
  const spaceId = useCurrentSpaceId();
  const spaceDependent = blockedBy === "inactive" || blockedBy === "no_connection";
  const { data: spaces } = useSpaces(spaceDependent && !!spaceId);
  if (!blockedBy) return null;
  const space = spaceDependent ? spaces?.find((candidate) => candidate.id === spaceId) : undefined;
  if (!space) return t(`serverRead.blocked.${blockedBy}`);
  if (blockedBy === "inactive" && space.personal) return t("serverRead.blockedIn.inactivePersonal");
  return t(`serverRead.blockedIn.${blockedBy as "inactive" | "no_connection"}`, {
    space: spaceLabel(space, t),
  });
}
