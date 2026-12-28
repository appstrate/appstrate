// SPDX-License-Identifier: Apache-2.0

/**
 * Claude 5.5 and later sign a `thinking` block for the request that produced it. Sent back after
 * another system prompt, tool list or earlier message (a summary, for one), the block is refused
 * with a 400, on this request and on every later one that carries it.
 *
 * At Anthropic, Pi asks the API to drop such a block by itself (`block_binding: drop_block`, behind
 * an `anthropic-beta` header). A compatible endpoint may not pass the header, and then refuses the
 * setting: Pi is not told to send it there, and the refusal itself is answered here, by one replay
 * without the blocks the refused request carried.
 */

import {
  createAssistantMessageEventStream,
  type AssistantMessageEvent,
  type Context,
  type ModelRuntime,
} from "./pi-sdk.ts";

/** Anthropic's words for it; a gateway that wraps the provider's error keeps them. */
const REFUSED = /bound to a different conversation/;

const refusesThinking = (event: AssistantMessageEvent): boolean =>
  event.type === "error" && REFUSED.test(event.error.errorMessage ?? "");

function signaturesIn({ messages }: Context): string[] {
  return messages.flatMap((message) =>
    message.role === "assistant"
      ? message.content.flatMap((part) =>
          part.type === "thinking" && part.thinkingSignature ? [part.thinkingSignature] : [],
        )
      : [],
  );
}

function withoutThinking(context: Context, signatures: ReadonlySet<string>): Context {
  return {
    ...context,
    messages: context.messages.map((message) =>
      message.role === "assistant"
        ? {
            ...message,
            content: message.content.filter(
              (part) => part.type !== "thinking" || !signatures.has(part.thinkingSignature ?? ""),
            ),
          }
        : message,
    ),
  };
}

/**
 * Replay a request of `runtime` refused for its thinking, once, without it. What was refused stays
 * out of the session's later requests; what the model thinks from there on is sent back as usual.
 */
export function replayWithoutStaleThinking(runtime: Pick<ModelRuntime, "streamSimple">): void {
  const next = runtime.streamSimple.bind(runtime);
  const stale = new Set<string>();
  runtime.streamSimple = (model, context, options) => {
    const send = () => next(model, stale.size ? withoutThinking(context, stale) : context, options);
    const sent = send();
    if (model.api !== "anthropic-messages") return sent;
    const outer = createAssistantMessageEventStream();
    void (async () => {
      for await (const event of sent) {
        if (!refusesThinking(event)) {
          outer.push(event);
          continue;
        }
        for (const signature of signaturesIn(context)) stale.add(signature);
        for await (const replayed of send()) outer.push(replayed);
      }
      outer.end();
    })();
    return outer;
  };
}
