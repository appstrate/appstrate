// SPDX-License-Identifier: Apache-2.0

/**
 * In-chat integration connect card, drawn as one activity line of the thread.
 *
 * When the assistant calls a connect operation (`initiateIntegrationConnect` or
 * `initiateIntegrationOAuth`), the platform returns a URL to open. Instead of
 * dumping that raw link (which, opened in a full tab, dead-ends on a blank
 * `window.close()` page), we render a one-click button that opens the flow in a
 * popup and *resumes the conversation automatically* once the connection lands
 * — no copy-paste, no "did it work?" round-trip. The URL dispatches server-side
 * to the provider OAuth screen or the hosted credential form, so the card is
 * auth-type-agnostic.
 *
 * Completion is detected from three signals, in order of immediacy:
 *  1. `postMessage` from the callback popup (same-browser, instant).
 *  2. a `BroadcastChannel` publish (same browser even if the user finished in a
 *     plain tab rather than the popup).
 *  3. a card-local `connection_update` SSE stream (cross-tab/device backstop).
 * A failure settles at once and leaves the card retryable; a success waits for
 * the card's popup to close — see `connect-waiter.ts`. `resumed` guards against
 * a double resume.
 *
 * The callback page contract — channel name, message type, payload and the
 * origin policy both directions must agree on — lives in
 * `@appstrate/core/connect-handshake`.
 *
 * Layout invariant: the card is mounted from the FIRST frame of the initiate
 * tool call (before the auth url exists) and is ONE activity line in every
 * state — preparing (no `authUrl` yet), idle, pending, error, expired (the link
 * lapsed unused: no button), and connected. No state may change its height: the
 * transcript must never jump. An initiate call that fails draws no card: its
 * step's cross says so, and the context panel says why.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useAui, useAuiState } from "@assistant-ui/react";
import { REVEAL_RING_CLASS, useRevealAnchor } from "./reveal-tool-call.ts";
import { CheckIcon } from "lucide-react";
import type { AppstrateResumeMetadata } from "@appstrate/core/chat-turn-metadata";
import { encodePackageIdPath } from "@appstrate/core/naming";
import { realtimeRunsUrl } from "@appstrate/core/realtime-url";
import { followSseStream } from "@appstrate/ui/sse-reconnect";
// The correlation rule and the origin check in front of it come from core, not
// from this module: every connect surface applies the same one, and a copy only
// this module could import is what let the SPA's connect popup ship with no
// correlation at all.
import {
  CONNECT_POPUP_FEATURES,
  connectPopupName,
  listenConnectCompletion,
} from "@appstrate/core/connect-handshake";
import { Button } from "@appstrate/ui/components/button";
import { Spinner } from "@appstrate/ui/components/spinner";
import { useCanIn, useChatHost, useChatTransport } from "./runtime-context.ts";
import { sentenceWithName } from "./sentence-with-name.tsx";
import { orgSpaceFromHeaders, requestInSpace } from "./run-events.ts";
import {
  claimResume,
  connectedSince,
  isOfferExpired,
  offerTaken,
  resumeInstruction,
  resumeMessage,
  type CompletionDetail,
  type OfferConnection,
} from "./auth-offer.ts";
import { createConnectWaiter, routeCompletion } from "./connect-waiter.ts";
import { IntegrationIcon } from "@appstrate/ui/components/integration-icon";
import { ActivityLabel, ActivityLine, FailedGlyph } from "@appstrate/ui/transcript/activity-line";

/** The line's one action: inside the line's height on touch and under a mouse. */
const ACTION_CLASS = "desktop-pointer:h-7 shrink-0 gap-1.5 px-2.5 text-xs";

/** What the card reads of `GET /api/integrations/{packageId}`. */
interface IntegrationRead {
  display_name: string;
  icon: string | null;
}

type Phase = "idle" | "pending" | "connected" | "error";

/**
 * Open a short-lived SSE stream that resolves when a `connection_update` for
 * `packageId` arrives. `onReconnect` runs when the stream reopens: a completion
 * announced while it was down is read from the connections instead. Returns a
 * cleanup fn (always — even on the no-op path).
 */
function watchConnectionSse(
  getHeaders: (() => Record<string, string>) | undefined,
  packageId: string | undefined,
  onHit: () => void,
  onReconnect: () => void,
  callSpaceId?: string,
): () => void {
  const { orgId, spaceId: workingSpaceId, viewAs } = orgSpaceFromHeaders(getHeaders?.() ?? {});
  const spaceId = callSpaceId ?? workingSpaceId;
  if (!orgId || !spaceId) return () => {};

  const controller = new AbortController();
  void followSseStream(
    // The org-wide stream (it also carries `connection_update`), declared to
    // `connection_update` alone: one stream is opened PER rendered card and
    // the listener below reads nothing else. A role preview travels as
    // `view_as` — the realtime routes REFUSE the header — and the effect that
    // opens this depends on `getHeaders`, whose identity moves with the
    // persona, so entering or leaving reconnects.
    realtimeRunsUrl({ orgId, spaceId, channels: ["connection_update"], viewAs }),
    controller.signal,
    {
      onOpen: (reconnected) => {
        if (reconnected) onReconnect();
      },
      onFrame: ({ event, data }) => {
        if (event !== "connection_update") return;
        try {
          const d = JSON.parse(data) as { operation?: string; integrationPackageId?: string };
          if (d.operation === "DELETE") return;
          if (!packageId || d.integrationPackageId === packageId) onHit();
        } catch {
          // A malformed frame is not actionable; the other signals still cover us.
        }
      },
    },
  );
  return () => controller.abort();
}

export function OAuthConnectCard({
  authUrl,
  state,
  packageId,
  toolCallId,
  anchorsCall = false,
  runStarted = false,
  expiresAt,
  offeredAt,
  spaceId: callSpaceId,
}: {
  /** Absent while the initiate call is still streaming — renders the preparing state. */
  authUrl?: string;
  state?: string;
  packageId?: string;
  /**
   * Tool call this card was rendered from. Several cards share one when a
   * run-kickoff 409 lists several integrations to connect; it is the second
   * axis of the resume claim (see {@link claimResume}).
   */
  toolCallId?: string;
  /** The call's own card, revealed by the context panel; not one drawn under its run's. */
  anchorsCall?: boolean;
  /** The offer came from a run that started without the integration. */
  runStarted?: boolean;
  /** RFC 3339 expiry of the connect session behind `authUrl`. */
  expiresAt?: string;
  /** RFC 3339, when the chat offered the link. */
  offeredAt?: string;
  /** The space the call acted in (the call names one): the card reads there. */
  spaceId?: string;
}) {
  const anchor = useRevealAnchor(anchorsCall ? toolCallId : undefined);
  const aui = useAui();
  const transport = useChatTransport();
  // The scoping headers alone: the host keeps this function across a list-filter change, which
  // rebuilds the transport around it, so the completion listener does not reconnect then.
  const getHeaders = transport?.getHeaders;
  const { t } = useChatHost();
  // Without `integrations:read` (in the call's space) the chip keeps the bare package id.
  const readsIntegration = useCanIn()(callSpaceId, "integrations:read");
  const [phase, setPhase] = useState<Phase>("idle");
  const [errMsg, setErrMsg] = useState<string | null>(null);
  const [popupBlocked, setPopupBlocked] = useState(false);
  const [expired, setExpired] = useState(() => isOfferExpired(expiresAt));
  const resumed = useRef(false);

  // The integration's display name + icon, so the connect button and the resume chip show its
  // brand instead of the bare `@scope/name` id. Under the shell's typed key for
  // `GET /api/integrations/{packageId}`: its detail reads and this one are one cache entry. A
  // failed read is not fatal: the chip falls back to the package id, no brand icon.
  const { orgId, spaceId: workingSpaceId } = orgSpaceFromHeaders(getHeaders?.());
  const spaceId = callSpaceId ?? workingSpaceId;
  const integration = useQuery({
    queryKey: [
      "get",
      "/api/integrations/{packageId}",
      {
        params: {
          path: { packageId: packageId ?? "" },
          header: { "X-Org-Id": orgId, "X-Space-Id": spaceId },
        },
      },
    ],
    queryFn: async (): Promise<IntegrationRead> =>
      (
        await requestInSpace(
          transport!.request,
          callSpaceId,
        )(`/api/integrations/${encodePackageIdPath(packageId!)}`)
      ).json(),
    enabled: !!packageId && readsIntegration && !!transport && !!orgId && !!spaceId,
  });
  const meta = useMemo<AppstrateResumeMetadata | null>(() => {
    const read = integration.data;
    if (!packageId || !read) return null;
    return { packageId, name: read.display_name, icon: read.icon ?? undefined };
  }, [packageId, integration.data]);
  const label = meta?.name ?? packageId ?? t("connect.integrationName");
  // Taken already (a reloaded conversation, or a card of the same package that appended the
  // resume): the connected state, not the button. No resume: it is the turn that follows.
  const taken = useAuiState((s) => offerTaken(s.thread.messages, s.message.index, packageId));
  // A connection that landed with no card on screen left no resume turn: the integration's
  // connections say it, under the shell's typed key for the list (one cache entry, refreshed by
  // its `connection_update`). Read only by a card nobody is acting on: a flow under way settles
  // through `complete`, which appends the resume this state would suppress.
  const connectionsKey = useMemo(
    () => [
      "get",
      "/api/integrations/{packageId}/connections",
      {
        params: {
          path: { packageId: packageId ?? "" },
          header: { "X-Org-Id": orgId, "X-Space-Id": spaceId },
        },
      },
    ],
    [packageId, orgId, spaceId],
  );
  const qc = useQueryClient();
  const connections = useQuery({
    queryKey: connectionsKey,
    queryFn: async (): Promise<{ data: OfferConnection[] }> =>
      (
        await requestInSpace(
          transport!.request,
          callSpaceId,
        )(`/api/integrations/${encodePackageIdPath(packageId!)}/connections`)
      ).json(),
    enabled:
      !taken &&
      phase === "idle" &&
      !!offeredAt &&
      !!packageId &&
      readsIntegration &&
      !!transport &&
      !!orgId &&
      !!spaceId,
  });
  const connectedElsewhere = phase === "idle" && connectedSince(connections.data?.data, offeredAt);
  const connected = taken || phase === "connected" || connectedElsewhere;
  useEffect(() => {
    if (connected) resumed.current = true;
  }, [connected]);

  const complete = useCallback(
    (ok: boolean, error?: string) => {
      if (resumed.current) return;
      if (!ok) {
        setPhase("error");
        setErrMsg(error ?? t("connect.failed"));
        return;
      }
      resumed.current = true;
      setPhase("connected");
      // Another card already appended the resume for this burst (same package, or a sibling
      // card from the same tool call): a second append would fork the conversation into two
      // concurrent turns.
      if (!claimResume({ packageId, toolCallId })) return;
      // The typed resume metadata makes the thread draw this turn as a discreet connected line
      // rather than a raw user bubble; the instruction is what the model acts on.
      aui
        .thread()
        .append(
          resumeMessage(
            meta ?? (packageId ? { packageId } : {}),
            resumeInstruction(label, runStarted),
          ),
        );
    },
    [aui, label, meta, packageId, runStarted, t, toolCallId],
  );

  // One waiter for the card's lifetime: an SSE hit parked until the popup
  // closes must survive the listener effect re-running (phase, headers, meta).
  const [waiter] = useState(createConnectWaiter);
  useEffect(() => {
    waiter.bind(
      () => complete(true),
      // The popup was closed with nothing connected: the button again. A failure keeps its text.
      () => setPhase((phase) => (phase === "pending" ? "idle" : phase)),
    );
  }, [waiter, complete]);
  useEffect(() => {
    waiter.resume();
    return () => waiter.stop();
  }, [waiter]);

  // Listen from mount until the connection lands — NOT only after the user
  // clicks our button. The assistant may also paste the raw auth_url as a link;
  // if the user opens that in a full tab, completion arrives via the callback
  // page's BroadcastChannel (or the SSE backstop), and we must still resume.
  useEffect(() => {
    if (connected) return;

    // Correlation lives in `completionMatches` — see its doc. Both identifiers
    // are passed because neither alone covers every flow: the hosted-connect
    // offer carries no state, and a card whose tool args never produced a
    // `packageId` has only the state. A card that ends up with neither takes no
    // package-addressed completion on either carrier — the intended direction,
    // since it cannot tell its own integration's completion from anyone else's.
    const card = { state, packageId };
    const onCompletion = (d: CompletionDetail) =>
      routeCompletion(d, waiter, (error) => complete(false, error));

    const stopListening = listenConnectCompletion(card, onCompletion, window);

    const closeSse = watchConnectionSse(
      getHeaders,
      packageId,
      () => waiter.connected(),
      () => void qc.invalidateQueries({ queryKey: connectionsKey }),
      callSpaceId,
    );

    return () => {
      stopListening();
      closeSse();
    };
  }, [connected, state, packageId, getHeaders, waiter, complete, callSpaceId, qc, connectionsKey]);

  // Flip to the expired state when the session lapses, so the button never
  // outlives its link; `start` re-checks for anything the timer misses.
  useEffect(() => {
    if (expired || !expiresAt) return;
    const delay = Math.max(Date.parse(expiresAt) - Date.now(), 0);
    const timer = setTimeout(() => setExpired(isOfferExpired(expiresAt)), delay);
    return () => clearTimeout(timer);
  }, [expired, expiresAt]);

  const start = () => {
    if (!authUrl) return;
    if (isOfferExpired(expiresAt)) {
      setExpired(true);
      return;
    }
    setErrMsg(null);
    setPhase("pending");
    // Keep the opener (no `noopener`) so the callback can postMessage us back.
    const popup = window.open(authUrl, connectPopupName(packageId), CONNECT_POPUP_FEATURES);
    waiter.popupOpened(popup);
    if (!popup) {
      // Blocked. Never navigate THIS tab to the flow: the conversation that must
      // resume lives here. A link to a new tab replaces the button instead.
      setPopupBlocked(true);
      setPhase("error");
      setErrMsg(t("connect.popupBlocked"));
    }
  };

  const preparing = !authUrl;
  // A flow already opened has consumed the link; only an unused one can lapse.
  // Completion listeners stay mounted, so connecting elsewhere still resumes.
  const showExpired = expired && !connected && phase !== "pending";

  // One activity line for every state, like every other line of the thread: the integration's
  // icon in the lead slot, the integration's name (the button says the act), then what the state
  // offers (the button, or the tick).
  // A failure or a lapsed link takes the sentence's place — one text at a time, so a narrow
  // thread truncates a single label and never crushes two.
  const problem = showExpired ? t("connect.expired") : phase === "error" ? errMsg : null;
  return (
    <ActivityLine
      {...anchor}
      lead={<IntegrationIcon src={meta?.icon} className="size-4" />}
      className={`rounded-sm ${REVEAL_RING_CLASS}`}
    >
      {problem ? (
        <>
          <FailedGlyph />
          <ActivityLabel>{problem}</ActivityLabel>
        </>
      ) : (
        <ActivityLabel className="text-foreground">
          {connected ? (
            sentenceWithName(t, "connect.connected", label)
          ) : (
            <span className="font-medium">{label}</span>
          )}
        </ActivityLabel>
      )}
      {connected ? (
        <CheckIcon aria-hidden className="text-primary size-3.5 shrink-0" />
      ) : showExpired ? null : popupBlocked ? (
        <Button
          size="sm"
          className={ACTION_CLASS}
          render={<a href={authUrl} target="_blank" rel="noopener noreferrer" />}
        >
          {t("connect.openInTab")}
        </Button>
      ) : (
        <Button
          type="button"
          size="sm"
          onClick={start}
          disabled={preparing || phase === "pending"}
          className={ACTION_CLASS}
        >
          {preparing || phase === "pending" ? <Spinner /> : null}
          {preparing
            ? t("connect.preparing")
            : phase === "pending"
              ? t("connect.waiting")
              : t("connect.start")}
        </Button>
      )}
    </ActivityLine>
  );
}
