# Chat and transcripts

Design decisions behind the chat module (`packages/module-chat`) and the transcript it shares with agent runs. The module's surfaces are in its [README](../../packages/module-chat/README.md); the transcript format is documented in `packages/core/src/transcript.ts`.

## One transcript format, two owners

A conversation and a run stay two objects. They share the entry format, the driver (`packages/runner-pi/src/transcript/`), the table (`transcript_entries`, one row per settled entry, appended and never rewritten), the live stream (`GET /api/realtime/transcript`) and the renderer (`packages/ui/src/transcript/`).

- **The format is ours**, shaped on Pi messages. It borrows the OpenTelemetry GenAI names, whose conventions are not stable, so a change there moves nothing here.
- **Reasoning is visible** to whoever may read the run or the conversation, with no permission of its own.
- **Live deltas are never stored.** A subscriber gets the stored entries after the last id it holds, then the message in progress, then the deltas. A run executed by the CLI sends settled entries only, so it is followed message by message.
- **Every step follows one rule in the thread**, in the chat and in the Journal. Per-turn token counts stay out of the thread.
- **The step cap is the chat's alone**: a run is bounded by its deadline and its cost.

## What a turn knows before its first tool call

The context block of the system prompt lists the spaces the turn can act in with the acts allowed in each (`src/space-acts.ts`), then what some of those spaces hold (`src/space-details.ts`).

- **Neutrality wins over detail.** Each section has one character budget, met by lowering the detail of every space at once. No space is cut or placed before another because it did not fit.
- **A detailed space is a touched space**: its data enters the conversation, which its author can then open only while they reach that space. The personal space is the exception: its data is the author's own, and they cannot lose access to it.
- **"Context of every space" is a preference of the user**, kept in the browser and sent with each turn. It says what the user wants loaded, not what the conversation is.

## Skills

A conversation carries the user's pins (`chat_sessions.pinned_skills`) and a discovery switch (`skill_discovery`).

- **A skill shown as loaded is in the model's context.** The server evaluates the pins and writes their status with the turn's claim; the client never infers it.
- **Pins belong to the user.** A skill the assistant reads pins nothing: the user did not choose it, and it would spend their budget.
- **Pins are injected at every turn**, not once: the history is bounded and summarized, so a skill injected once could leave the context while the panel still shows it pinned.
- **Citing a skill (`/skill`) pins nothing.** It loads the skill while the message that names it is in the history.
- **The only limit is the shared character budget** (`CHAT_SKILLS_CONTENT_BUDGET_CHARS`): a cap on the count would refuse a small skill while most of the budget is free.
- **One discovery switch**: listing skills and reading one both answer to `skills:read`, so a setting for the listing alone would not hold.
- **No listed skill loses its name.** With discovery on, the context block names every skill of the turn's spaces, grouped by space: a heading holds the space's URI prefix, each line the rest of the skill's address. Only descriptions give way, all cut to one length, or left out when too little of each would remain; `search` gives them whole.
- **The listing takes a share of the model's window**: 2 % at 4 characters per token, at most 40,000 characters. The skills are read beside the model catalogue, and only the rendering waits for the model.
- **`search` finds what the listing names.** On a turn that works on drafts, the chat's client asks for them in the request's `_meta` (`dev.appstrate/definition`), as it does for the listing; any other MCP client gets published versions unless it asks the same way.
