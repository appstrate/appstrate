// SPDX-License-Identifier: Apache-2.0

/**
 * Chat module: conversations with one's personal assistant.
 *
 * It owns the REST surface under `/api/orgs/:orgId/chat/*`, the conversations' own rows
 * (`chat_sessions`, in the core schema: modules own no table) and the full-page React UI exported
 * from `@appstrate/module-chat/ui`, which the app shell lazy-loads behind `features.chat`. The routes
 * answer the dashboard's own session alone, and are left out of the MCP catalog.
 *
 * It runs no conversation itself: a message is a run of its author's assistant, launched and recorded
 * by the platform (`ctx.services.chatMessages`).
 */

import type { AppstrateModule, ModuleInitContext } from "@appstrate/core/module";
import {
  chatSendSchema,
  conversationReadable,
  createChatRouter,
  createSessionSchema,
  showVersionSchema,
  updateSessionSchema,
  updateSessionSkillsSchema,
  type ChatDeps,
} from "./routes.ts";
import { chatPaths, chatComponentSchemas } from "./openapi.ts";
import { z } from "zod";

/** What the module takes of the platform; `createRouter()` runs after `init()`. */
let deps: ChatDeps | null = null;

declare module "@appstrate/core/permissions" {
  interface ModuleResources {
    chat: "read" | "write";
  }
}

const chatModule: AppstrateModule = {
  // `mcp` is a HARD peer requirement: the chat's whole value is piloting the
  // platform through the MCP meta-tools. Declaring it here both orders boot
  // (mcp first) and — via the loader's declared-dependency presence check —
  // turns a missing `mcp` module into a fatal boot/config error rather than a
  // silently degraded no-tools chat.
  manifest: { id: "chat", name: "Chat", version: "0.1.0", dependencies: ["mcp"] },

  async init(ctx: ModuleInitContext) {
    const { http, reachableSpaces, chatMessages } = ctx.services;
    deps = {
      publicOrigin: ctx.appUrl,
      rateLimit: http.rateLimit,
      requireDashboardSession: http.requireDashboardSession,
      reachableSpaces,
      messages: chatMessages,
    };
    // Fails the boot on a bad CHAT_* value rather than the first message.
    await chatMessages.start();
  },

  createRouter() {
    // The module loader registers a module only after `init()` returns, so
    // `deps` is always populated by the time anything can call this — in
    // production AND under the test harness, which runs the same pipeline.
    // An unset `deps` means a caller reached past the loader; fail
    // loudly rather than serve a degraded baseline that looks like it works.
    if (!deps) {
      throw new Error("chat module: createRouter() called before init() — no platform context");
    }
    return createChatRouter(deps);
  },

  openApiPaths() {
    return chatPaths;
  },

  openApiComponentSchemas() {
    return chatComponentSchemas;
  },

  openApiTags() {
    return [{ name: "Chat", description: "Chat sessions and messages" }];
  },

  openApiSchemas() {
    const base = "/api/orgs/{orgId}/chat";
    return [
      {
        method: "POST",
        path: base,
        jsonSchema: z.toJSONSchema(chatSendSchema, { io: "input" }) as Record<string, unknown>,
        description: "Send a message to a conversation",
      },
      {
        method: "POST",
        path: `${base}/sessions`,
        jsonSchema: z.toJSONSchema(createSessionSchema) as Record<string, unknown>,
        description: "Create chat session",
      },
      {
        method: "PATCH",
        path: `${base}/sessions/{id}`,
        jsonSchema: z.toJSONSchema(updateSessionSchema) as Record<string, unknown>,
        description: "Update chat session",
      },
      {
        method: "PATCH",
        path: `${base}/sessions/{id}/skills`,
        jsonSchema: z.toJSONSchema(updateSessionSkillsSchema) as Record<string, unknown>,
        description: "Update chat session skills",
      },
      {
        method: "PUT",
        path: `${base}/sessions/{id}/head`,
        jsonSchema: z.toJSONSchema(showVersionSchema) as Record<string, unknown>,
        description: "Show another version of a message",
      },
    ];
  },

  // The platform's transcript stream asks the session routes' own rule.
  hooks: {
    conversationAccess: conversationReadable,
  },

  events: {
    onRunStatusChange: async (params) => {
      await deps?.messages.runStatusChanged(params);
    },
  },

  features: { chat: true },

  // Chat sessions are personal (scoped org + user) — everyone with access to
  // the space can read/write their own. Read reaches `viewer` too: a
  // read-only preset that cannot open a chat transcript is a preset with a
  // hole. Write reaches `runner`, for which chat is the friendly way to launch
  // an agent — and every write a message can trigger is gated by the principal's
  // own permissions, so it grants nothing the preset withholds. Neither
  // API-key- nor end-user-grantable: every chat surface there is — the
  // dashboard and the embedded panels — authenticates with the user session,
  // so there is no key- or OIDC-token-shaped caller to grant.
  permissionsContribution: () => [
    {
      resource: "chat",
      actions: ["read"],
      level: "space",
      presets: ["admin", "builder", "operator", "runner", "viewer"],
    },
    {
      resource: "chat",
      actions: ["write"],
      level: "space",
      presets: ["admin", "builder", "operator", "runner"],
    },
  ],
};

export default chatModule;
