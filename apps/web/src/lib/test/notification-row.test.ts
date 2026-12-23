// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { Bell, Clock, KeyRound, MessageSquare, Plug, Unplug, Wrench, X } from "lucide-react";
import i18n, { i18nReady } from "../../i18n.ts";
import { makeNotification } from "../../test/notification-fixture.ts";
import {
  followHandlers,
  notificationHref,
  notificationRow,
  type NotificationItem,
} from "../notification-row";
import type { StudioScope } from "../addresses";

await i18nReady;
await i18n.changeLanguage("fr");
await i18n.loadNamespaces(["common", "agents"]);

const HERE = { org: "acme", space: "spc_a" } as const;
const EVERYWHERE = { org: "acme", space: "all" } as const;

const NOW = Date.parse("2026-09-10T12:00:00.000Z");

/** The row with its locale keys resolved, as it is read. */
function read(
  notification: NotificationItem,
  { canReach = true, scope = HERE }: { canReach?: boolean; scope?: StudioScope } = {},
) {
  const { kind, action, ...row } = notificationRow(
    notification,
    () => canReach,
    // Bound to the first namespace alone, as `useTranslation(["common", "agents"])` binds it.
    i18n.getFixedT(i18n.language, "common"),
    scope,
    NOW,
  );
  return {
    ...row,
    icon: kind.icon,
    tone: kind.tone,
    kind: i18n.t(kind.label),
    action: i18n.t(action),
  };
}

const RUN = "/o/acme/s/spc_a/agents/@acme/worker/runs/run_1";

async function inEnglish(check: () => void) {
  await i18n.changeLanguage("en");
  try {
    check();
  } finally {
    await i18n.changeLanguage("fr");
  }
}

describe("notificationRow", () => {
  it("draws a kind this build does not know, which leads to its own page", () => {
    const newer = { ...makeNotification("run_failed"), type: "newer_kind" } as never;
    const neutral = {
      icon: Bell,
      tone: "info",
      kind: "Notification",
      title: "Notification",
      detail: null,
      sender: null,
      target: null,
      action: "Ouvrir la notification",
      link: null,
    } as const;
    expect(read(newer)).toEqual(neutral);
  });

  it("says a failed run by its agent, and leads to the run", () => {
    expect(read(makeNotification("run_failed"))).toEqual({
      icon: X,
      tone: "destructive",
      kind: "Exécution échouée",
      title: "Worker",
      detail: "L'exécution a échoué",
      sender: null,
      target: RUN,
      action: "Voir l'exécution",
      link: RUN,
    });
  });

  it("tells a run that ran out of time from one that failed", () => {
    const timedOut = makeNotification("run_failed", {
      payload: { packageId: "@acme/worker", agent_name: null, status: "timeout" },
    });
    expect(read(timedOut)).toMatchObject({
      icon: Clock,
      tone: "warning",
      kind: "Délai d'exécution dépassé",
      detail: "L'exécution a dépassé son délai",
    });
  });

  /** What a failed run's row says of it, `payload` over an ordinary failure's. */
  const failure = (
    payload: Partial<NonNullable<ReturnType<typeof makeNotification<"run_failed">>["payload"]>>,
  ) =>
    read(
      makeNotification("run_failed", {
        payload: { packageId: "@acme/worker", agent_name: null, status: "failed", ...payload },
      }),
    ).detail;

  it("says why a run failed as the run's page does, classified causes first", () => {
    expect(failure({ error: "ENOENT: rapport.csv", model_error: null })).toBe(
      "ENOENT: rapport.csv",
    );
    const model_error = {
      category: "rate_limited",
      retryable: true,
      status: 429,
      message: null,
    } as const;
    expect(failure({ error: "429 slow down", model_error, failures: 1 })).toBe(
      i18n.t("run.error.modelRateLimited", { ns: "agents" }),
    );
    expect(failure({ status: "timeout", error: null, model_error: null })).toBe(
      "L'exécution a dépassé son délai",
    );
  });

  it("leads with the count of an agent's failures, dated from the first, then the last cause", async () => {
    const repeated = {
      error: "ENOENT",
      failures: 3,
      first_failed_at: "2026-09-10T09:00:00.000Z",
    };
    expect(failure(repeated)).toBe("3 échecs, le premier il y a 3 heures · ENOENT");
    expect(failure({ ...repeated, error: null })).toBe(
      "3 échecs, le premier il y a 3 heures · L'exécution a échoué",
    );
    // The first one just now: the count alone.
    expect(failure({ ...repeated, first_failed_at: "2026-09-10T11:59:30.000Z" })).toBe(
      "3 échecs · ENOENT",
    );
    expect(failure({ ...repeated, failures: 1 })).toBe("ENOENT");
    await inEnglish(() => {
      expect(failure(repeated)).toBe("3 failures, the first 3 hours ago · ENOENT");
      expect(failure({ ...repeated, first_failed_at: undefined })).toBe("3 failures · ENOENT");
    });
  });

  it("gives an agent's message its own title and sender, and leads to the run showing it", () => {
    expect(read(makeNotification("agent_message"))).toEqual({
      icon: MessageSquare,
      tone: "info",
      kind: "Message d'un agent",
      title: "Factures prêtes",
      detail: "Worker · 12 factures attendent votre relecture.",
      fullDetail: "12 factures attendent votre relecture.",
      sender: "Worker",
      target: `${RUN}?notification=ntf_1`,
      action: "Lire le message",
      link: RUN,
    });
  });

  it("names the integration of a dead credential, then its connection and the cause", () => {
    expect(read(makeNotification("credential_needs_reconnection"))).toEqual({
      icon: Unplug,
      tone: "destructive",
      kind: "Connexion à reconnecter",
      title: "Notes à reconnecter",
      detail: `sam@notes.test · ${i18n.t("notifications.credentialCause.refresh_token_revoked")}`,
      sender: null,
      target: "/account/connections?connection=conn_1",
      action: "Reconnecter",
      link: null,
    });
  });

  it("names the integration that lacks permissions, then its connection", () => {
    expect(read(makeNotification("connection_scopes_requested"))).toEqual({
      icon: KeyRound,
      tone: "warning",
      kind: "Droits à accorder",
      title: "Notes : droits à accorder",
      detail: `sam@notes.test · ${i18n.t("notifications.connectionScopesRequestedHint")}`,
      sender: null,
      target: "/account/connections?connection=conn_1",
      action: "Accorder les droits",
      link: null,
    });
  });

  it("says who asks to connect which integration, and opens the dialog on the request", () => {
    expect(read(makeNotification("connection_requested"))).toEqual({
      icon: Plug,
      tone: "info",
      kind: "Connexion demandée",
      title: "Alice vous demande de connecter Notes",
      detail: "Jeu de permissions : Envoi",
      sender: null,
      target:
        "/o/acme/s/spc_a/integrations/@acme/notes?connectScopes=google&connectionRequest=6f1c0a52-0000-4000-8000-000000000001#connections",
      action: "Connecter",
      link: null,
    });
  });

  it("opens a request in its own space under « Tous les espaces », where the dialog acts", () => {
    expect(
      read(makeNotification("connection_requested"), { scope: EVERYWHERE }).target,
    ).toStartWith("/o/acme/s/spc_a/integrations/@acme/notes?");
  });

  it("leads to the « Outils » tab of the integration's sheet, where the organization decides", () => {
    expect(read(makeNotification("integration_tools_review"))).toEqual({
      icon: Wrench,
      tone: "warning",
      kind: "Outils à examiner",
      title: "Notes : outils à examiner",
      detail: null,
      fullDetail: null,
      sender: null,
      target: "/o/acme/packages/@acme/notes#tools",
      action: "Examiner les outils",
      link: "/o/acme/packages/@acme/notes#tools",
    });
  });

  it("names two of the tools to review and counts the others, each in full for its own page", async () => {
    const review = (tools: string[], tools_count = tools.length) => {
      const { detail, fullDetail } = read(
        makeNotification("integration_tools_review", {
          payload: { packageId: "@acme/notes", integration_name: "Notes", tools, tools_count },
        }),
      );
      return [detail, fullDetail];
    };
    expect(review(["search"])).toEqual(["search", "search"]);
    expect(review(["create_page", "search"])).toEqual([
      "create_page et search",
      "create_page et search",
    ]);
    expect(review(["a", "b", "c"])).toEqual(["a, b et 1 autre", "a, b et c"]);
    // The wire names the first 20 only: the count tells the rest.
    expect(review(["a", "b", "c"], 24)).toEqual(["a, b et 22 autres", "a, b, c et 21 autres"]);
    expect(review([], 0)).toEqual([null, null]);
    await inEnglish(() => {
      expect(review(["a", "b", "c"])).toEqual(["a, b, and 1 other", "a, b, and c"]);
      expect(review(["a", "b", "c"], 24)[0]).toBe("a, b, and 22 others");
    });
  });

  it("opens the plain page of connections when a notice names none", () => {
    const unnamed = makeNotification("credential_needs_reconnection", { payload: null });
    expect(read(unnamed).target).toBe("/account/connections");
  });

  it("gives a colleague a run's address in its own space, wherever the reader stands", () => {
    const elsewhere = { spaceId: "spc_b" };
    for (const scope of [HERE, EVERYWHERE]) {
      for (const type of ["run_failed", "agent_message"] as const) {
        expect(read(makeNotification(type, elsewhere), { scope }).link).toBe(
          "/o/acme/s/spc_b/agents/@acme/worker/runs/run_1",
        );
      }
    }
  });

  it("leads nowhere, and has no link to give, when the target is closed to the reader", () => {
    for (const type of [
      "run_failed",
      "agent_message",
      "credential_needs_reconnection",
      "connection_scopes_requested",
      "connection_requested",
      "integration_tools_review",
    ] as const) {
      expect(read(makeNotification(type), { canReach: false })).toMatchObject({
        target: null,
        link: null,
      });
    }
  });

  it("still says what happened once the package and the run are gone", () => {
    const gone = { subject: null, payload: null, runId: null };
    const agent = i18n.t("runs.deletedAgent", { ns: "agents" });
    expect(read(makeNotification("run_failed", gone))).toMatchObject({
      title: agent,
      target: null,
    });
    expect(read(makeNotification("agent_message", gone))).toMatchObject({
      title: agent,
      sender: agent,
      detail: null,
      fullDetail: null,
      target: null,
    });
    for (const type of [
      "credential_needs_reconnection",
      "connection_scopes_requested",
      "connection_requested",
      "integration_tools_review",
    ] as const) {
      const row = read(makeNotification(type, gone));
      expect(row.title).toBe(row.kind);
    }
  });
});

describe("notificationHref", () => {
  const elsewhere = makeNotification("agent_message", { spaceId: "spc_b" });

  it("opens the target in the notification's own space, what it carries kept", () => {
    expect(notificationHref(elsewhere, `${RUN}?notification=ntf_1`, HERE)).toBe(
      "/o/acme/s/spc_b/agents/@acme/worker/runs/run_1?notification=ntf_1",
    );
  });

  it("opens the notification's own page when no target is open to the reader", () => {
    expect(notificationHref(elsewhere, null, HERE)).toBe("/o/acme/s/spc_b/notifications/ntf_1");
  });

  it("keeps a run and a notification page under « Tous les espaces »", () => {
    const run = "/o/acme/s/all/agents/@acme/worker/runs/run_1";
    expect(notificationHref(elsewhere, run, EVERYWHERE)).toBe(run);
    expect(notificationHref(elsewhere, null, EVERYWHERE)).toBe("/o/acme/s/all/notifications/ntf_1");
  });
});

describe("followHandlers", () => {
  const NO_KEY = { metaKey: false, ctrlKey: false, shiftKey: false, altKey: false };
  function follow() {
    const done: string[] = [];
    const handlers = followHandlers(
      () => done.push("read"),
      () => done.push("leave"),
    );
    return { done, ...handlers };
  }

  it("reads and leaves on a plain click, which a keyboard activation fires too", () => {
    const { done, onClick } = follow();
    onClick(NO_KEY);
    expect(done).toEqual(["read", "leave"]);
  });

  it("reads without leaving when a modifier opens it elsewhere", () => {
    for (const key of ["metaKey", "ctrlKey", "shiftKey", "altKey"]) {
      const { done, onClick } = follow();
      onClick({ ...NO_KEY, [key]: true });
      expect(done).toEqual(["read"]);
    }
  });

  it("reads without leaving on a middle click, and does nothing on a right click", () => {
    const { done, onAuxClick } = follow();
    onAuxClick({ button: 2 });
    expect(done).toEqual([]);
    onAuxClick({ button: 1 });
    expect(done).toEqual(["read"]);
  });
});
