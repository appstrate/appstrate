// SPDX-License-Identifier: Apache-2.0

export const healthPaths = {
  "/health": {
    get: {
      operationId: "getHealth",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Health"],
      summary: "Health check",
      description: "Returns platform health status. No authentication required.",
      security: [],
      responses: {
        "200": {
          description:
            "`healthy`, or `degraded` while the instance cannot launch runs yet (`checks.agents`).",
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  status: { type: "string", enum: ["healthy", "degraded", "unhealthy"] },
                  version: {
                    type: "object",
                    properties: {
                      app: { type: "string" },
                      commit: { type: "string" },
                    },
                    required: ["app"],
                  },
                  uptime_ms: { type: "number" },
                  checks: {
                    type: "object",
                    properties: {
                      database: {
                        type: "object",
                        properties: {
                          status: { type: "string", enum: ["healthy", "unhealthy"] },
                          latency_ms: { type: "number" },
                        },
                      },
                      agents: {
                        type: "object",
                        description:
                          "Agent runtime readiness: `degraded` until the run orchestrator has initialized. A failed boot handshake is retried in the background, so this recovers without a restart.",
                        properties: {
                          status: { type: "string", enum: ["healthy", "degraded"] },
                        },
                      },
                      realtime: {
                        type: "object",
                        description:
                          "PG LISTEN fan-out behind the realtime SSE streams. `degraded` when a channel failed to install. Advisory: not part of the top-level `status`.",
                        properties: {
                          status: { type: "string", enum: ["healthy", "degraded"] },
                        },
                      },
                    },
                  },
                },
              },
              example: {
                status: "healthy",
                version: { app: "v1.0.0-beta.38", commit: "5bbe1d9" },
                uptime_ms: 3600000,
                checks: {
                  database: { status: "healthy", latency_ms: 2.3 },
                  agents: { status: "healthy" },
                  realtime: { status: "healthy" },
                },
              },
            },
          },
        },
        "503": {
          description:
            "Not ready to take traffic. `unhealthy`: the database is unreachable (with `uptime_ms` and `checks`). `starting`: the process is listening but its boot has not finished. `draining`: shutdown has begun; in-flight runs still finish here, but new writes are refused (`503 shutting_down`), so a load balancer should route elsewhere. `starting` and `draining` carry `status` and `version` only, with `Retry-After`.",
          headers: {
            "Retry-After": {
              description: "Seconds before asking again; sent with `starting` and `draining`.",
              schema: { type: "integer" },
            },
          },
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["status"],
                properties: {
                  status: { type: "string", enum: ["unhealthy", "starting", "draining"] },
                  version: {
                    type: "object",
                    properties: {
                      app: { type: "string" },
                      commit: { type: "string" },
                    },
                    required: ["app"],
                  },
                  uptime_ms: { type: "number" },
                  checks: { type: "object" },
                },
              },
              example: {
                status: "unhealthy",
                uptime_ms: 3600000,
                checks: {
                  database: { status: "unhealthy", latency_ms: 5000 },
                  agents: { status: "healthy" },
                },
              },
            },
          },
        },
      },
    },
  },
} as const;
