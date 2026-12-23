// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import { clientServerOf, servesClient, type ClientServer } from "../src/index.ts";

const ISSUER = "https://auth.example.com";
const TOKEN = "https://auth.example.com/oauth/token";

describe("clientServerOf", () => {
  it("keeps the declared issuer and the origin of the token endpoint", () => {
    expect(
      clientServerOf({ issuer: ISSUER, tokenEndpoint: "https://api.example.com/v1/t" }),
    ).toEqual({ issuer: ISSUER, tokenOrigin: "https://api.example.com" });
    expect(clientServerOf({ tokenEndpoint: TOKEN })).toEqual({ issuer: null, tokenOrigin: ISSUER });
  });

  it("names no server without a token endpoint that has an origin", () => {
    for (const tokenEndpoint of [undefined, "auth.example.com", "auth.example.com:443/token"]) {
      expect(clientServerOf({ issuer: ISSUER, tokenEndpoint })).toBeNull();
    }
  });
});

describe("servesClient", () => {
  const recorded: ClientServer = { issuer: ISSUER, tokenOrigin: ISSUER };

  it("refuses nothing for a client whose server was not recorded", () => {
    const server = { issuer: "https://other.example", tokenEndpoint: TOKEN };
    expect(servesClient(undefined, server)).toBe(true);
    expect(servesClient(null, server)).toBe(true);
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

  it("is another server: another scheme, port or subdomain, or no origin at all", () => {
    for (const tokenEndpoint of [
      "http://auth.example.com/oauth/token",
      "https://auth.example.com:8443/oauth/token",
      "https://login.auth.example.com/oauth/token",
      "auth.example.com:443/token",
    ]) {
      expect(servesClient(recorded, { issuer: ISSUER, tokenEndpoint })).toBe(false);
    }
  });

  it("accepts an issuer declared or dropped while the token endpoint keeps its origin", () => {
    const byEndpoint: ClientServer = { issuer: null, tokenOrigin: ISSUER };
    expect(servesClient(byEndpoint, { issuer: ISSUER, tokenEndpoint: TOKEN })).toBe(true);
    expect(servesClient(recorded, { tokenEndpoint: TOKEN })).toBe(true);
  });

  it("compares the issuers alone when the token endpoint is left to discovery", () => {
    expect(servesClient(recorded, { issuer: `${ISSUER}/` })).toBe(true);
    expect(servesClient(recorded, { issuer: "https://other.example" })).toBe(false);
    expect(servesClient(recorded, {})).toBe(true);
  });
});
