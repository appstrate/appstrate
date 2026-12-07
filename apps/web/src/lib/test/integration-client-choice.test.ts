// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import type { IntegrationClient, IntegrationClientList } from "../../hooks/use-integrations";
import {
  clientChoiceOffered,
  clientChoiceOptions,
  clientChoiceRef,
  clientListsLoading,
  connectSessionBody,
  initialClientChoice,
  selectedClientChoice,
} from "../integration-client-choice";
import { integrationClient, type ClientOverrides } from "../../test/integration-client.ts";

/** A client homed in `spc_home`; `over` widens its reach. */
function client(ref: string, over: ClientOverrides = {}): IntegrationClient {
  return integrationClient(ref, over);
}

/** A client reaching every space of the organization. */
const everywhere = (ref: string, over: ClientOverrides = {}) =>
  client(ref, {
    all_personal_spaces: true,
    all_team_spaces: true,
    createdAt: "2026-01-02T00:00:00.000Z",
    ...over,
  });

const list: IntegrationClientList = {
  clients: [client("sp_1"), everywhere("org_a")],
  default: { client_ref: "org_a", inherited: true },
  automatic: null,
  org_default_ref: "org_a",
};

describe("clientChoiceOptions", () => {
  it("keeps, for a reconnect, the clients reaching every space the connection is used in", () => {
    const wide = {
      clients: [
        client("sp_1", { space_ids: ["spc_team"] }),
        client("sp_2", { all_team_spaces: true }),
        client("sp_3", { all_personal_spaces: true, space_ids: ["spc_team"] }),
      ],
      default: { client_ref: "sp_1", inherited: false },
      automatic: null,
      org_default_ref: null,
    };
    const refs = (spaceIds: string[]) =>
      clientChoiceOptions(wide, { spaceIds, isPersonal: (id) => id === "spc_me" }).choices.map(
        (choice) => choice.clientRef,
      );
    expect(refs(["spc_home", "spc_team"])).toEqual(["sp_1", "sp_2", "sp_3"]);
    expect(refs(["spc_home", "spc_other"])).toEqual(["sp_2"]);
    expect(refs(["spc_team", "spc_me"])).toEqual(["sp_3"]);
  });

  it("offers a space target every usable client reaching it, preselecting its effective default", () => {
    const options = clientChoiceOptions(list);

    expect(options.choices).toEqual([
      { clientRef: "sp_1", name: "sp_1.apps.example.com", everywhere: false },
      { clientRef: "org_a", name: "org_a.apps.example.com", everywhere: true },
    ]);
    expect(options.defaultRef).toBe("org_a");
  });

  it("has no preselected default when the list names none", () => {
    expect(clientChoiceOptions({ ...list, default: null }).defaultRef).toBeNull();
  });

  it("leaves out an unavailable or auto-provisioned client", () => {
    const options = clientChoiceOptions({
      ...list,
      clients: [
        ...list.clients,
        client("gone", { available: false }),
        client("auto", { auto_provisioned: true }),
      ],
    });

    expect(options.choices.map((c) => c.clientRef)).toEqual(["sp_1", "org_a"]);
  });

  it("offers an adopted platform client under its platform name", () => {
    const options = clientChoiceOptions({
      ...list,
      clients: [client("sys", { system_client_ref: "gmail", client_id: null })],
    });

    expect(options.choices).toEqual([{ clientRef: "sys", name: "gmail", everywhere: false }]);
  });
});

describe("clientChoiceOffered", () => {
  const two = clientChoiceOptions(list).choices;
  const base = { mayChoose: true, oauth2: true, autoProvisioned: false, choices: two };

  it("is offered to a manager of an oauth2 auth with two clients", () => {
    expect(clientChoiceOffered(base)).toBe(true);
  });

  it("is never offered to someone the server would refuse", () => {
    expect(clientChoiceOffered({ ...base, mayChoose: false })).toBe(false);
  });

  it("is not offered with fewer than two clients, on a non-oauth2 or an auto-provisioned auth", () => {
    expect(clientChoiceOffered({ ...base, choices: two.slice(0, 1) })).toBe(false);
    expect(clientChoiceOffered({ ...base, choices: [] })).toBe(false);
    expect(clientChoiceOffered({ ...base, oauth2: false })).toBe(false);
    expect(clientChoiceOffered({ ...base, autoProvisioned: true })).toBe(false);
  });

  it("counts only the clients reaching the target: a single one is no choice", () => {
    const orgOnly = clientChoiceOptions({
      clients: [everywhere("org_a")],
      default: null,
      automatic: null,
      org_default_ref: null,
    }).choices;
    expect(orgOnly).toHaveLength(1);
    expect(clientChoiceOffered({ ...base, choices: orgOnly })).toBe(false);
  });
});

describe("the chosen client", () => {
  const options = clientChoiceOptions(list);

  it("preselects the default, else the first client", () => {
    expect(initialClientChoice(options)).toBe("org_a");
    expect(initialClientChoice({ ...options, defaultRef: null })).toBe("sp_1");
  });

  it("keeps the picked client while the list offers it, else falls back to the preselected one", () => {
    expect(selectedClientChoice(options, null)).toBe("org_a");
    expect(selectedClientChoice(options, "sp_1")).toBe("sp_1");
    expect(selectedClientChoice(options, "deleted")).toBe("org_a");
  });

  it("sends the reference only when it differs from the default", () => {
    expect(clientChoiceRef("org_a", "org_a")).toBeUndefined();
    expect(clientChoiceRef("sp_1", "org_a")).toBe("sp_1");
    expect(clientChoiceRef("sp_1", null)).toBe("sp_1");
  });
});

describe("connectSessionBody", () => {
  it("carries client_ref only when a client was chosen", () => {
    expect(connectSessionBody({})).toEqual({});
    expect(connectSessionBody({ clientRef: "sp_1" })).toEqual({ client_ref: "sp_1" });
  });

  it("keeps the other fields beside it", () => {
    expect(
      connectSessionBody({
        scopes: ["a"],
        connectionId: "conn_1",
        clientRef: "sp_1",
      }),
    ).toEqual({
      scopes: ["a"],
      connection_id: "conn_1",
      client_ref: "sp_1",
    });
  });
});

describe("clientListsLoading", () => {
  it("waits only for lists the caller reads, until each has answered", () => {
    expect(clientListsLoading(true, [{ isPending: false }, { isPending: true }])).toBe(true);
    expect(clientListsLoading(true, [{ isPending: false }])).toBe(false);
    expect(clientListsLoading(false, [{ isPending: true }])).toBe(false);
  });
});
