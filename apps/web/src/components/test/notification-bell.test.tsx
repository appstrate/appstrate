// SPDX-License-Identifier: Apache-2.0

/**
 * The bell's panel, drawn: each row says its kind, its space and what following it does; the head
 * offers « Toutes · Non lues » and « Tout marquer comme lu », the foot the history.
 */

import { describe, expect, it } from "bun:test";
import { installSpaStorage } from "../../test/fake-storage.ts";
import { makeNotification } from "../../test/notification-fixture.ts";

installSpaStorage({ location: { pathname: "/" } });

const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { memberSpaceClient, renderInSpace, testSpace } = await import("../../test/space-context.ts");
const { NotificationContent } = await import("../notification-bell.tsx");

await i18nReady;
await i18n.changeLanguage("fr");
await i18n.loadNamespaces(["common", "agents"]);

type Props = Parameters<typeof NotificationContent>[0];

const MEMBER = ["agents:read", "runs:read", "integrations:read"];

function draw(
  props: Partial<Props>,
  { spanning = false, permissions = MEMBER }: { spanning?: boolean; permissions?: string[] } = {},
): string {
  return renderInSpace(
    <NotificationContent
      unread={props.notifications?.length ?? 0}
      notifications={[]}
      filter="all"
      onFilterChange={() => {}}
      onLeave={() => {}}
      markAllRead={() => {}}
      {...props}
    />,
    {
      queryClient: memberSpaceClient([
        testSpace("spc_a", permissions, "Studio"),
        testSpace("spc_b", permissions, "Coffre"),
      ]),
      spanning,
      readSpace: false,
    },
  );
}

const textOf = (html: string) => html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
const RUN = "agents/@acme/worker/runs/run_1";

describe("a row of the bell", () => {
  it("says its kind and that it is unread, then its sender and message, its space and its action", () => {
    const html = draw({ notifications: [makeNotification("agent_message")] });
    const text = textOf(html);
    expect(text).toContain("Message d'un agent, non lue");
    expect(text).toContain("Factures prêtes");
    expect(text).toContain("Worker · 12 factures attendent votre relecture.");
    expect(text).toContain("Studio");
    expect(text).toContain("Lire le message");
    expect(html).toContain(`href="/o/acme/s/spc_a/${RUN}?notification=ntf_1"`);
  });

  it("reads every sentence in the reader's language, never a key", async () => {
    const payload = { packageId: "@acme/worker", agent_name: null, status: "failed" } as const;
    const refused = { retryable: false, status: 401, message: "no" } as const;
    const failures = [
      { ...refused, category: "credential_unavailable" },
      { ...refused, category: "rate_limited" },
      { ...refused, category: "invalid_request" },
      { ...refused, category: "invalid_request", reason: "runtime_version_too_old" },
      { ...refused, category: "rate_limited", reason: "quota_exhausted" },
    ] as const;
    const notifications = [
      ...failures.map((model_error) =>
        makeNotification("run_failed", { payload: { ...payload, error: "raw", model_error } }),
      ),
      makeNotification("run_failed", { payload: { ...payload, failures: 3 } }),
      makeNotification("run_failed", { payload: { ...payload, status: "timeout" } }),
      makeNotification("run_failed", { subject: null, payload: null, runId: null }),
      makeNotification("agent_message"),
      makeNotification("credential_needs_reconnection"),
      makeNotification("connection_scopes_requested"),
      makeNotification("connection_requested"),
      makeNotification("integration_tools_review", {
        payload: {
          packageId: "@acme/notes",
          integration_name: "Notes",
          tools: ["a", "b", "c"],
          tools_count: 3,
        },
      }),
    ].map((notification, i) => ({ ...notification, id: `ntf_${i}` }));
    const read = () => textOf(draw({ notifications }));
    const KEY = /\b(?:notifications|runs?|agents|common)[.:][a-zA-Z]+/;
    expect(read()).toContain(i18n.t("agents:run.error.modelRefused"));
    expect(read()).not.toMatch(KEY);
    await i18n.changeLanguage("en");
    try {
      expect(read()).toContain(i18n.t("agents:run.error.modelRateLimited"));
      expect(read()).not.toMatch(KEY);
    } finally {
      await i18n.changeLanguage("fr");
    }
  });

  it("draws its date once, on the grid its skeleton waits on", () => {
    const grid = (html: string) => html.match(/class="(grid [^"]*)"/)?.[1];
    const html = draw({ notifications: [makeNotification("run_failed")] });
    expect(html.match(/<time /g)).toHaveLength(1);
    expect(grid(html)).toBeDefined();
    expect(grid(draw({ loading: true }))).toBe(grid(html));
  });

  it("stands beside a kind this build does not know, whose row opens its own page", () => {
    const newer = { ...makeNotification("run_failed"), id: "ntf_9", type: "newer_kind" } as never;
    const html = draw({ notifications: [newer, makeNotification("agent_message")] });
    expect(html).toContain('href="/o/acme/s/spc_a/notifications/ntf_9"');
    expect(textOf(html)).toContain("Factures prêtes");
  });

  it("is one link, with nothing to press inside", () => {
    const html = draw({ unread: 0, notifications: [makeNotification("run_failed")] });
    const row = html.slice(html.indexOf("<ul"), html.indexOf("</ul>"));
    expect(row.match(/<a /g)).toHaveLength(1);
    expect(row).not.toContain("<button");
  });

  it("drops « non lue », the dot and the emphasis once read", () => {
    const read = { read_at: "2026-09-10T11:00:00.000Z" };
    const unread = draw({ notifications: [makeNotification("run_failed")] });
    const html = draw({ unread: 0, notifications: [makeNotification("run_failed", read)] });
    expect(textOf(html)).toContain("Exécution échouée");
    expect(textOf(html)).not.toContain("non lue");
    const dot = /rounded-full[^"]* bg-destructive"/;
    expect(unread).toMatch(dot);
    expect(html).not.toMatch(dot);
  });

  it("leads to the notification's own page, promising no action, when the target is closed", () => {
    const html = draw({ notifications: [makeNotification("run_failed")] }, { permissions: [] });
    expect(html).toContain('href="/o/acme/s/spc_a/notifications/ntf_1"');
    expect(html).not.toContain(RUN);
    expect(textOf(html)).not.toContain("Voir l'exécution");
  });

  it("opens in the notification's own space from another one, and names it", () => {
    const html = draw({ notifications: [makeNotification("run_failed", { spaceId: "spc_b" })] });
    expect(html).toContain(`href="/o/acme/s/spc_b/${RUN}"`);
    expect(textOf(html)).toContain("Coffre");
  });

  it("stays under « Tous les espaces » when opened from there", () => {
    const notifications = [makeNotification("run_failed", { spaceId: "spc_b" })];
    expect(draw({ notifications }, { spanning: true })).toContain(`href="/o/acme/s/all/${RUN}"`);
  });

  it("draws a notification whose package is gone", () => {
    const gone = makeNotification("integration_tools_review", { subject: null, payload: null });
    expect(textOf(draw({ notifications: [gone] }))).toContain("Outils à examiner");
  });
});

describe("the bell's foot", () => {
  it("leads to the history in every state of the panel", () => {
    const states: Partial<Props>[] = [
      {},
      { filter: "unread" },
      { loading: true },
      { failed: true },
      { notifications: [makeNotification("run_failed")] },
    ];
    for (const state of states) {
      for (const spanning of [false, true]) {
        const html = draw(state, { spanning });
        expect(html).toMatch(
          /href="\/o\/acme\/me\/notifications"[^>]*>Voir toutes les notifications</,
        );
      }
    }
  });
});

describe("the bell's head and its empty states", () => {
  it("offers to mark all read only while something is unread", () => {
    expect(draw({ unread: 2 })).toContain("Tout marquer comme lu");
    expect(draw({ unread: 0 })).not.toContain("Tout marquer comme lu");
  });

  it("presses the filter in force", () => {
    const pressed = (filter: Props["filter"]) =>
      [...draw({ filter }).matchAll(/<button[^>]*aria-pressed="true"[^>]*>([^<]*)/g)].map(
        ([, label]) => label,
      );
    expect(pressed("all")).toEqual(["Toutes"]);
    expect(pressed("unread")).toEqual(["Non lues"]);
  });

  it("tells nothing at all from nothing unread, and neither while the list loads or failed", () => {
    const NONE = "Aucune notification";
    const NONE_UNREAD = "Aucune notification non lue";
    expect(draw({ filter: "unread" })).toContain(NONE_UNREAD);
    expect(draw({})).toContain(NONE);
    expect(draw({})).not.toContain(NONE_UNREAD);
    expect(draw({ loading: true })).not.toContain(NONE);
    expect(draw({ failed: true })).not.toContain(NONE);
  });
});
