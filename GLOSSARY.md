# Glossary

The words this project gives one meaning to, in code, documents and issues.

## Runs and conversations

**Exchange**: runs of one saved agent that continue each other (`previous_response_id`). Its key is
the id of the run that opened it.

**Conversation**: an exchange in which a run continues another. A run nobody continued yet is none.

**Named conversation**: a conversation its person replied to from the dashboard. It is stored, so it
has a name and a place in lists; everything else it shows is read from its runs.

**Chat conversation**: a conversation with a person's own assistant, held in the chat.

**Reply**: a run a person launches from the dashboard that continues one of their own runs: a message,
the answer to a question the agent asked, or a relaunch of such a run.
