// SPDX-License-Identifier: Apache-2.0

// The `PUT …/access` request behind « Accès »: the whole access in one body.

import { afterAll, describe, expect, it, spyOn } from "bun:test";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { setPackageAccess } = await import("../use-library.ts");
const { client } = await import("../../api/client.ts");

const answer = {
  all_personal_spaces: true,
  all_team_spaces: false,
  space_ids: ["spc_b"],
  warnings: [],
};
const put = spyOn(client, "PUT").mockResolvedValue({
  data: answer,
  response: new Response(),
});
afterAll(() => put.mockRestore());

describe("setPackageAccess", () => {
  it("writes the whole access with one PUT …/access and answers the flat response", async () => {
    const access = { all_personal_spaces: true, all_team_spaces: false, space_ids: ["spc_b"] };
    expect(await setPackageAccess("@acme/notes", access)).toEqual(answer);
    expect(put).toHaveBeenCalledWith("/api/packages/{scope}/{name}/access", {
      params: { path: { scope: "@acme", name: "notes" } },
      body: access,
    });
  });
});
