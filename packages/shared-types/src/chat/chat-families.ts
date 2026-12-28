// SPDX-License-Identifier: Apache-2.0

/**
 * The apiShapes the chat can use. API-key families bind to the llm-proxy; an
 * oauth subscription (`anthropic-messages` with a `claude-code` credential,
 * `openai-codex-responses`) is called by the message's own loop with the real
 * token, and pi-ai emits the provider's request shape natively from it
 * (anthropic detects `sk-ant-oat`; codex decodes `chatgpt_account_id`), so the
 * platform forges nothing.
 *
 * Shared by the server-side picker (`pickMessageModel`) and the client model picker
 * (`ui/models-data.ts` of the chat module) so the two filters can never drift. Kept dependency-
 * free so importing it into the browser bundle pulls in nothing else — which
 * is also why this is a literal set rather than one derived from a shared
 * constant elsewhere.
 *
 * This is a strict SUPERSET of the proxy-routed families, by design: it answers
 * "can the chat use this family at all?" (= proxy-routed ∪ subscriptions
 * the loop calls), a different question from "does the llm-proxy route it?". The
 * extra member today is `openai-codex-responses`. The superset relation is
 * enforced by `chat-families.test.ts` — a proxy family missing from this
 * set would be filtered out by the picker before a binding could be built.
 *
 * LLM_PROXY_ROUTES in @appstrate/runner-pi defines the proxy side of this relation.
 */
export const CHAT_USABLE_FAMILIES = new Set([
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "mistral-conversations",
  "google-generative-ai",
  "openai-codex-responses",
]);
