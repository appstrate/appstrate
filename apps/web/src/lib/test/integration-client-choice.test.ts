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

function client(ref: string, source: IntegrationClient["source"], over = {}): IntegrationClient {
  return {
    client_ref: ref,
    source,
    client_id: `${ref}.apps.example.com`,
    auto_provisioned: false,
    has_client_secret: true,
    token_endpoint_auth_method: null,
    redirect_uri: null,
    system_client_ref: null,
    available: true,
    connection_count: 0,
    // The space's own clients were registered first: they lead the choices.
    createdAt: source === "space" ? "2026-01-01T00:00:00.000Z" : "2026-01-02T00:00:00.000Z",
    ...over,
  };
}

const list: IntegrationClientList = {
  clients: [client("sp_1", "space"), client("org_a", "org")],
  default: { client_ref: "org_a", inherited: true },
  org_default_ref: "org_a",
  default_enforced: false,
};

describe("clientChoiceOptions", () => {
  it("offers a space target every usable client, preselecting its effective default", () => {
    const options = clientChoiceOptions(list, false);

    expect(options.choices.map((c) => c.clientRef)).toEqual(["sp_1", "org_a"]);
    expect(options.defaultRef).toBe("org_a");
  });

  it("offers an org-level reconnect only org clients, defaulting to the org default", () => {
    const orgList: IntegrationClientList = {
      clients: [client("org_a", "org"), client("org_b", "org")],
      default: { client_ref: "org_a", inherited: false },
      org_default_ref: "org_a",
      default_enforced: false,
    };
    const options = clientChoiceOptions(orgList, true);

    expect(options.choices.map((c) => c.clientRef)).toEqual(["org_a", "org_b"]);
    expect(options.defaultRef).toBe("org_a");
  });

  it("offers the organization default alone while the organization enforces it", () => {
    const options = clientChoiceOptions({ ...list, default_enforced: true }, false);

    expect(options.choices.map((c) => c.clientRef)).toEqual(["org_a"]);
    expect(options.defaultRef).toBe("org_a");
    expect(
      clientChoiceOffered({ mayChoose: true, oauth2: true, autoProvisioned: false, ...options }),
    ).toBe(false);
  });

  it("leaves out an unavailable or auto-provisioned client", () => {
    const options = clientChoiceOptions(
      {
        ...list,
        clients: [
          ...list.clients,
          client("gone", "org", { available: false }),
          client("auto", "space", { auto_provisioned: true }),
        ],
      },
      false,
    );

    expect(options.choices.map((c) => c.clientRef)).toEqual(["sp_1", "org_a"]);
  });
});

describe("clientChoiceOffered", () => {
  const two = clientChoiceOptions(list, false).choices;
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

  it("counts only the clients of the target: an org row reads the org list", () => {
    const orgOnly = clientChoiceOptions(
      {
        clients: [client("org_a", "org")],
        default: null,
        org_default_ref: null,
        default_enforced: false,
      },
      true,
    ).choices;
    expect(orgOnly).toHaveLength(1);
    expect(clientChoiceOffered({ ...base, choices: orgOnly })).toBe(false);
  });
});

describe("the chosen client", () => {
  const options = clientChoiceOptions(list, false);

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
        forceAccountSelect: true,
        connectionId: "conn_1",
        clientRef: "sp_1",
      }),
    ).toEqual({
      scopes: ["a"],
      force_account_select: true,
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
