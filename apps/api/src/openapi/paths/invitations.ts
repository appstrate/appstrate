// SPDX-License-Identifier: Apache-2.0

import { STD_RESPONSE_HEADERS } from "../headers.ts";

export const invitationsPaths = {
  "/invite/{token}/info": {
    get: {
      operationId: "getInvitationInfo",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Invitations"],
      summary: "Get invitation info",
      description: "Public endpoint. Returns invitation metadata (email, org name, role, inviter).",
      security: [],
      parameters: [{ name: "token", in: "path", required: true, schema: { type: "string" } }],
      responses: {
        "200": {
          description: "Invitation metadata",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: [
                  "email",
                  "org_name",
                  "role",
                  "space_assignments",
                  "inviter_name",
                  "expiresAt",
                  "is_new_user",
                ],
                properties: {
                  email: { type: "string" },
                  org_name: { type: "string" },
                  role: { type: "string", enum: ["owner", "admin", "member", "guest"] },
                  space_assignments: {
                    type: "array",
                    items: { $ref: "#/components/schemas/SpaceAssignment" },
                    description: "Space memberships applied when the invitation is accepted.",
                  },
                  inviter_name: { type: "string" },
                  expiresAt: { type: "string" },
                  is_new_user: { type: "boolean" },
                },
              },
              example: {
                email: "newuser@example.com",
                org_name: "Acme Corp",
                role: "member",
                space_assignments: [{ spaceId: "spc_...", preset_role: "operator" }],
                inviter_name: "Alice Martin",
                expiresAt: "2026-02-15T10:30:00Z",
                is_new_user: true,
              },
            },
          },
        },
        "404": {
          description: "Invitation not found",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
              example: {
                type: "about:blank",
                title: "Not Found",
                status: 404,
                detail: "Invitation not found",
                code: "invitation_not_found",
                request_id: "req_mno345",
              },
            },
          },
        },
        "410": {
          description: "Invitation already accepted, cancelled, declined, or expired",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
              example: {
                type: "about:blank",
                title: "Gone",
                status: 410,
                detail: "Invitation has already been accepted",
                code: "invitation_accepted",
                request_id: "req_pqr678",
              },
            },
          },
        },
      },
    },
  },
  "/invite/{token}/accept": {
    post: {
      operationId: "acceptInvitation",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Invitations"],
      summary: "Accept invitation",
      description:
        "Accept an invitation. Requires an authenticated Better Auth session whose email matches the invitation; adds the user to the org and returns the joined organization. Account creation happens beforehand through the standard login/signup flow, never here.",
      security: [{ cookieAuth: [] }],
      parameters: [{ name: "token", in: "path", required: true, schema: { type: "string" } }],
      responses: {
        "200": {
          description:
            "Invitation accepted — returns the joined organization (same shape as the items in GET /api/orgs) plus `created`. For a new member `role` is the invitation's role. A caller who was already a member keeps their role: `created` is `false` and `role` is the one they hold, while the invitation's space assignments are still applied.",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: {
                allOf: [
                  { $ref: "#/components/schemas/Organization" },
                  {
                    type: "object",
                    required: ["created"],
                    properties: {
                      created: {
                        type: "boolean",
                        description:
                          "Whether the acceptance created the membership. `false` when the caller was already a member of the organization.",
                      },
                    },
                  },
                ],
              },
              example: {
                id: "550e8400-e29b-41d4-a716-446655440000",
                name: "Acme Corp",
                slug: "acme-corp",
                icon: null,
                color: null,
                role: "member",
                permissions: ["org:read", "spaces:read"],
                createdAt: "2026-01-10T08:00:00Z",
                deleting_at: null,
                created: true,
              },
            },
          },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": {
          description:
            "`email_mismatch` — the invitation is for another address than the session's. `not_a_platform_account` — the session's account belongs to a space's application (`end_user:<space>` realm) and cannot join an organization.",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
              example: {
                type: "about:blank",
                title: "Email mismatch",
                status: 403,
                detail: "This invitation is for newuser@example.com",
                code: "email_mismatch",
                request_id: "req_stu901",
              },
            },
          },
        },
        "404": {
          description: "Invitation not found",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
              example: {
                type: "about:blank",
                title: "Not Found",
                status: 404,
                detail: "Invitation not found",
                code: "invitation_not_found",
                request_id: "req_mno345",
              },
            },
          },
        },
        "410": {
          description: "Invitation already accepted, cancelled, declined, or expired",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
              example: {
                type: "about:blank",
                title: "Gone",
                status: 410,
                detail: "Invitation has already been accepted",
                code: "invitation_accepted",
                request_id: "req_pqr678",
              },
            },
          },
        },
        "500": { $ref: "#/components/responses/InternalServerError" },
      },
    },
  },
} as const;
