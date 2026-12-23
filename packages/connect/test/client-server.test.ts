// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import {
  clientServerOf,
  declaresAnotherServer,
  servesClient,
  type ClientServer,
} from "../src/index.ts";

const ISSUER = "https://auth.example.com";
const TOKEN = "https://auth.example.com/oauth/token";

describe("clientServerOf", () => {
  it("keeps the declared issuer and the origin of the token endpoint", () => {
    expect(
      clientServerOf({ issuer: ISSUER, tokenEndpoint: "https://api.example.com/v1/t" }),
    ).toEqual({ issuer: ISSUER, tokenOrigin: "https://api.example.com" });
  });

  it("leaves unknown what is not declared or not resolved", () => {
    expect(clientServerOf({ tokenEndpoint: TOKEN })).toEqual({
      issuer: null,
      tokenOrigin: "https://auth.example.com",
    });
    expect(clientServerOf({ issuer: ISSUER })).toEqual({ issuer: ISSUER, tokenOrigin: null });
  });
});

describe("servesClient", () => {
  const recorded: ClientServer = { issuer: ISSUER, tokenOrigin: "https://auth.example.com" };

  it("refuses nothing for a client whose server was not recorded", () => {
    expect(servesClient(undefined, { issuer: "https://other.example", tokenEndpoint: TOKEN })).toBe(
      true,
    );
  });

  it("holds the client to both its issuer and its token endpoint's origin", () => {
    expect(servesClient(recorded, { issuer: ISSUER, tokenEndpoint: TOKEN })).toBe(true);
    // The declared issuer stays, the secret would go elsewhere.
    expect(
      servesClient(recorded, {
        issuer: ISSUER,
        tokenEndpoint: "https://other.example/oauth/token",
      }),
    ).toBe(false);
    // Two issuers of one host are two servers (a realm per tenant).
    expect(servesClient(recorded, { issuer: `${ISSUER}/realms/b`, tokenEndpoint: TOKEN })).toBe(
      false,
    );
  });

  it("is no other server: another path, a trailing slash, a default port, a letter case", () => {
    for (const tokenEndpoint of [
      "https://auth.example.com/v2/token",
      "https://auth.example.com:443/oauth/token",
      "https://AUTH.example.com/oauth/token",
    ]) {
      expect(servesClient(recorded, { issuer: `${ISSUER}/`, tokenEndpoint })).toBe(true);
    }
  });

  it("is another server: another scheme, port or subdomain", () => {
    for (const tokenEndpoint of [
      "http://auth.example.com/oauth/token",
      "https://auth.example.com:8443/oauth/token",
      "https://login.auth.example.com/oauth/token",
    ]) {
      expect(servesClient(recorded, { issuer: ISSUER, tokenEndpoint })).toBe(false);
    }
  });

  it("accepts an issuer declared or dropped while the token endpoint keeps its origin", () => {
    const byEndpoint: ClientServer = { issuer: null, tokenOrigin: "https://auth.example.com" };
    expect(servesClient(byEndpoint, { issuer: ISSUER, tokenEndpoint: TOKEN })).toBe(true);
    expect(servesClient(recorded, { tokenEndpoint: TOKEN })).toBe(true);
  });

  it("refuses a server nothing recorded can be compared with", () => {
    // The endpoint was not known when the credentials were saved, and no issuer is declared now.
    expect(servesClient({ issuer: ISSUER, tokenOrigin: null }, { tokenEndpoint: TOKEN })).toBe(
      false,
    );
    expect(
      servesClient({ issuer: ISSUER, tokenOrigin: null }, { issuer: ISSUER, tokenEndpoint: TOKEN }),
    ).toBe(true);
  });

  it("refuses a token endpoint that is not a URL", () => {
    for (const tokenEndpoint of ["auth.example.com", "auth.example.com:443/token"]) {
      expect(servesClient(recorded, { issuer: ISSUER, tokenEndpoint })).toBe(false);
      expect(clientServerOf({ tokenEndpoint }).tokenOrigin).toBeNull();
    }
  });
});

describe("declaresAnotherServer", () => {
  const recorded: ClientServer = { issuer: ISSUER, tokenOrigin: "https://auth.example.com" };
  const elsewhere = "https://other.example/oauth/token";

  it("answers as the check before a request when the token endpoint is declared", () => {
    for (const server of [
      { issuer: ISSUER, tokenEndpoint: TOKEN },
      { issuer: ISSUER, tokenEndpoint: elsewhere },
      { issuer: `${ISSUER}/realms/b`, tokenEndpoint: TOKEN },
      { tokenEndpoint: elsewhere },
      { tokenEndpoint: "not a url" },
    ]) {
      expect(declaresAnotherServer(recorded, server)).toBe(!servesClient(recorded, server));
    }
  });

  it("compares the issuers alone when the token endpoint is left to discovery", () => {
    expect(declaresAnotherServer(recorded, { issuer: `${ISSUER}/` })).toBe(false);
    expect(declaresAnotherServer(recorded, { issuer: "https://other.example" })).toBe(true);
  });

  it("claims no change it cannot read in the declaration", () => {
    const byEndpoint: ClientServer = { issuer: null, tokenOrigin: "https://auth.example.com" };
    expect(declaresAnotherServer(byEndpoint, { issuer: "https://other.example" })).toBe(false);
    expect(declaresAnotherServer(recorded, {})).toBe(false);
  });
});
