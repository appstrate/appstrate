# Glossary

The words this project gives one meaning to, in code, documents and issues.

## Runs and conversations

**Exchange**: runs of one saved agent that continue each other (`previous_response_id`). Its key is
the id of the run that opened it.

**Conversation**: an exchange in which a run continues another. A run nobody continued yet is none,
unless a person opened an agent conversation on it.

**Branch**: the runs that lead from the one that opened an exchange to one of its runs. An exchange has
several once a run was continued more than once.

**Assistant conversation**: a conversation with a person's own assistant, held in the chat.

**Agent conversation**: a conversation with an agent, which a person opened in the chat, from a run or by
writing to the agent. It follows one branch, by its last message, and has a name; everything else it
shows is read from its runs. It may hold a single run.

**Recipient**: who a new conversation is written to, the person's assistant or one agent in one space. It
can change until the first message is accepted, never after.

**The box**: the message box under a thread, the same on a run's page and in the chat. What it sends
follows the last run of the version shown. It is also the message box of a new conversation, where what
it sends follows no run.

**Studio**: the pages where agents are built and followed, a run's page included.
