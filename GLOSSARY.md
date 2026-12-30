# Glossary

The words this project gives one meaning to, in code, documents and issues.

## Runs and conversations

**Message**: what someone says to an agent for this run: a text, files, or both. It is not a parameter.

**Parameters** (`input`): the values the agent's work needs, under the names its author gave them.

**Run**: one execution of an agent. It can have a message and belong to no conversation.

**Exchange**: runs of one saved agent that continue each other (`previous_response_id`) and share a
context. Its key is the id of the run that opened it. Nobody opens an exchange: runs can follow each
other without a conversation.

**Branch**: one path in an exchange, from the run that opened it to one of its runs. An exchange has
several once a run was continued more than once.

**Conversation**: what a person opened in the chat, with their assistant or with an agent. It has a name,
follows one branch, and exists from its first message. It can hold a single run.

**Assistant conversation**: a conversation with a person's own assistant.

**Agent conversation**: a conversation with an agent, opened from a run or by writing to the agent. All it
shows but its name is read from its runs.

**Recipient**: who a new conversation is written to, the person's assistant or one agent in one space. It
can change until the first message is accepted, never after.

**The box**: the message box under a thread, the same on a run's page and in the chat. What it sends
follows the last run of the version shown. It is also the message box of a new conversation, where what
it sends follows no run.

**Studio**: the pages where agents are built and followed, a run's page included.
