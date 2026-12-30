# Glossary

The words this project gives one meaning to, in code, documents and issues.

## Runs and conversations

**Exchange**: runs of one saved agent that continue each other (`previous_response_id`). Its key is
the id of the run that opened it.

**Conversation**: an exchange in which a run continues another. A run nobody continued yet is none.

**Branch**: the runs that lead from the one that opened an exchange to one of its runs. An exchange has
several once a run was continued more than once.

**Assistant conversation**: a conversation with a person's own assistant, held in the chat.

**Agent conversation**: a conversation with an agent, which a person opened in the chat from a run. It
follows one branch, by its last message, and has a name; everything else it shows is read from its runs.

**The box**: the message box under a thread, the same on a run's page and in the chat. What it sends
follows the last run of the version shown.

**Reply**: a run a person launches from the dashboard that continues one of their own runs: a message,
the answer to a question the agent asked, or a relaunch of such a run.
