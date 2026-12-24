// SPDX-License-Identifier: Apache-2.0

/**
 * The test harness's response-contract middleware: an exchange its operation does not declare
 * (status, media type, query parameter) is a breach, a refusal of a request-level middleware is
 * not, and a response a proxy relays from its upstream is checked against the documented
 * `default`, never skipped.
 */

import { describe, it, expect } from "bun:test";
import { Hono } from "hono";
import { createResponseValidationMiddleware } from "../helpers/response-validation.ts";

const json = { content: { "application/json": { schema: { type: "object" } } } };
const problem = { content: { "application/problem+json": { schema: { type: "object" } } } };

const spec = {
  components: { responses: { Bad: problem }, parameters: { Q: { in: "query", name: "q" } } },
  paths: {
    "/proxy": { post: { responses: { "200": json, default: json } } },
    "/things": {
      get: {
        parameters: [{ $ref: "#/components/parameters/Q" }],
        responses: { "200": json, "204": {}, "400": { $ref: "#/components/responses/Bad" } },
      },
    },
    "/things/{id}": {
      patch: {
        requestBody: {
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["name"],
                properties: { name: { type: "string" } },
                additionalProperties: false,
              },
            },
          },
        },
        responses: { "200": json, "400": { $ref: "#/components/responses/Bad" } },
      },
      delete: { responses: { "204": {} } },
    },
    "/bind/{agentPackageId}/to/{integrationPackageId}": { get: { responses: { "200": json } } },
  },
};

/** The status the harness answers when the handler of `path` returns `response`. */
async function answer(
  path: string,
  response: Response,
  method = "GET",
  init: RequestInit = {},
): Promise<number> {
  const app = new Hono();
  app.use("*", createResponseValidationMiddleware(spec));
  app.onError(() => new Response("contract breach", { status: 599 }));
  app.all("*", () => response);
  return (await app.request(path, { ...init, method })).status;
}

const problemOf = (status: number, code: string) =>
  Response.json({ code }, { status, headers: { "content-type": "application/problem+json" } });

const BREACH = 599;

describe("response-contract middleware", () => {
  it("accepts a declared exchange", async () => {
    expect(await answer("/things?q=1", Response.json({}))).toBe(200);
    expect(await answer("/things", new Response(null, { status: 204 }))).toBe(204);
    expect(await answer("/things", problemOf(400, "invalid_request"))).toBe(400);
  });

  it("refuses an undeclared status, with or without a JSON body", async () => {
    expect(await answer("/things", problemOf(409, "conflict"))).toBe(BREACH);
    expect(await answer("/things", new Response(null, { status: 202 }))).toBe(BREACH);
  });

  it("accepts a request-level refusal the operation does not declare", async () => {
    expect(await answer("/things", problemOf(503, "shutting_down"))).toBe(503);
    expect(await answer("/things", problemOf(503, "encryption_key_unavailable"))).toBe(BREACH);
  });

  it("refuses an undeclared media type", async () => {
    expect(
      await answer("/things", new Response("hi", { headers: { "content-type": "text/plain" } })),
    ).toBe(BREACH);
  });

  it("refuses a query parameter it does not declare, on an accepted request only", async () => {
    expect(await answer("/things?page=2", Response.json({}))).toBe(BREACH);
    expect(await answer("/things?page=2", problemOf(400, "invalid_request"))).toBe(400);
  });

  it("refuses a body the operation does not declare, on an accepted request only", async () => {
    const patch = (body: string, response: Response, type = "application/json") =>
      answer("/things/1", response, "PATCH", { body, headers: { "content-type": type } });
    expect(await patch('{"name":"a"}', Response.json({}))).toBe(200);
    expect(await patch('{"name":"a","color":"red"}', Response.json({}))).toBe(BREACH);
    expect(await patch("{}", Response.json({}))).toBe(BREACH);
    expect(await patch("{}", problemOf(400, "validation_failed"))).toBe(400);
    expect(await patch("name=a", Response.json({}), "text/plain")).toBe(BREACH);

    const none = new Response(null, { status: 204 });
    const init = { body: "{}", headers: { "content-type": "application/json" } };
    expect(await answer("/things/1", none, "DELETE", init)).toBe(BREACH);
  });

  it("matches every parameter that carries a package id over two segments", async () => {
    const path = "/bind/@acme/agent/to/@acme/gmail";
    expect(await answer(path, Response.json({}))).toBe(200);
    expect(await answer(path, problemOf(409, "conflict"))).toBe(BREACH);
  });
});

describe("response-contract middleware — relayed responses", () => {
  const relayed = (status: number, body: unknown) =>
    Response.json(body, {
      status,
      headers: { "Proxy-Status": `appstrate; received-status=${status}` },
    });

  it("accepts a relayed upstream error the default documents, whatever its status", async () => {
    expect(await answer("/proxy", relayed(418, { error: "teapot" }), "POST")).toBe(418);
    expect(await answer("/proxy", relayed(201, { id: "x" }), "POST")).toBe(201);
  });

  it("validates a relayed error against the default instead of skipping it", async () => {
    expect(await answer("/proxy", relayed(418, ["not", "an", "object"]), "POST")).toBe(BREACH);
  });

  it("still refuses an undeclared status the proxy produced itself", async () => {
    const own = Response.json({ error: "teapot" }, { status: 418 });
    expect(await answer("/proxy", own, "POST")).toBe(BREACH);
  });
});
