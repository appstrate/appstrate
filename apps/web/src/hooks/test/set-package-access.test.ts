// SPDX-License-Identifier: Apache-2.0

// The `PUT …/access` request behind « Accès »: the whole access in one body.

import { afterAll, describe, expect, it, spyOn } from "bun:test";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { setPackageAccess } = await import("../use-library.ts");
const { client } = await import("../../api/client.ts");
const { movePackageHome } = await import("../use-packages.ts");
const { removePackageFromSpace } = await import("../use-package-shares.ts");

const answer = {
  all_team_spaces: false,
  space_ids: ["spc_b"],
  warnings: [],
};
const put = spyOn(client, "PUT").mockResolvedValue({
  data: answer,
  response: new Response(),
});
const del = spyOn(client, "DELETE").mockResolvedValue({
  data: undefined,
  response: new Response(),
});
afterAll(() => {
  put.mockRestore();
  del.mockRestore();
});

/** The request's `params.header`, naming the space it acts from. */
const SPACE_HOME = { "X-Org-Id": undefined, "X-Space-Id": "spc_home" };

describe("setPackageAccess", () => {
  it("writes the whole access with one PUT …/access, naming its space, and answers the flat response", async () => {
    const access = { all_team_spaces: false, space_ids: ["spc_b"] };
    expect(await setPackageAccess("@acme/notes", access, "spc_home")).toEqual(answer);
    // Every `/api/packages/…` route requires a space: the Organization shell's address names none.
    expect(put).toHaveBeenCalledWith("/api/packages/{scope}/{name}/access", {
      params: { path: { scope: "@acme", name: "notes" }, header: SPACE_HOME },
      body: access,
    });
  });
});

// The catalogue and the sheet are Organization pages: their address names no space, and every
// `/api/packages/…` route answers 400 « Space context required » to a request naming none.
describe("the other writes about a package as a whole", () => {
  it("name the space they act from when moving the home", async () => {
    await movePackageHome("@acme/notes", "spc_new", false, "spc_home");
    expect(put).toHaveBeenLastCalledWith("/api/packages/{scope}/{name}/home", {
      params: { path: { scope: "@acme", name: "notes" }, header: SPACE_HOME },
      body: { home_space_id: "spc_new", keep_in_previous_home: false },
    });
  });

  it("name the space they act from when withdrawing a placement", async () => {
    await removePackageFromSpace("@acme/notes", "spc_b", "spc_home");
    expect(del).toHaveBeenLastCalledWith("/api/packages/{scope}/{name}/shares/{spaceId}", {
      params: {
        path: { scope: "@acme", name: "notes", spaceId: "spc_b" },
        header: SPACE_HOME,
      },
    });
  });
});
