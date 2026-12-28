# Workspace board

The board holds a workspace's cards of work in four columns. People make cards and give them to people or agents. An agent takes a card it is given, asks on the card when it is stuck, and hands the card over for review. People and agents talk to each other in threads on the board. When a workspace has [loops](LOOPS.md) on, each loop run is a card too. Every card, from To do to Done, has its own threads and decisions. Open **Board** in a workspace to use it. Existing workspaces start with an empty board.

The board shows its cards and nothing else: it has no tabs of its own. Threads and decisions are on the [tabs of each card](#threads-and-decisions-on-a-card).

| Address | Shows |
| --- | --- |
| `#/w/<workspace>/board` | The columns, the assignee and tag filters, and the **Needs attention** toggle. |
| `/board/B-12` | Card B-12, over the whole screen, with its own threads and decisions on tabs. |
| `/board/loops/<loop id>` | A loop on its own page, while loops are on. A card's loop links lead here. |
| `/board/decisions/cases/<case id>` | A decision on its own page, where whoever it waits on makes it. A card's **Decide it** leads here. |

Any other address under `/board`, such as the former `/board/threads`, `/board/loops`, and `/board/decisions`, shows the cards. The former addresses `#/w/<workspace>/loops/<loop id>…` and `#/w/<workspace>/decision-inbox/cases/<case id>` open the loop's and the decision's pages.

## Columns

The columns are the same in every workspace, so people and agents mean the same thing by each.

| Column | `column` | A card is here when |
| --- | --- | --- |
| To do | `todo` | Nobody has started on it. |
| Working | `working`, `needs_you` | Someone is working on it. An agent holds it with a claim. |
| In review | `in_review` | The work is ready for someone to look at. |
| Done | `done` | A person accepted it. |

A card whose agent asked a question, or whose loop run waits for a decision, has `column: "needs_you"` in the API, and the dashboard shows it in Working with its question and a **Needs attention** mark. The board has no column for it: the **Needs attention** toggle above the board narrows it to those cards and counts them. A card with a [decision asked on it](#threads-and-decisions-on-a-card) that has not been made is marked and counted the same way, and stays in the column it is in.

## Use the board as a person

Every member of a workspace sees the board and may create, edit, assign, move, and note any card. A card's creator and workspace admins may delete it.

- **New card** takes a title, a brief, an assignee, and tags. The brief says what to do and how to tell it is done: whoever takes the card works from it.
- Tags, such as `bug` or `billing`, are for finding cards. Type one and press Enter; the field offers the tags already on the board. An open card's **Tags**, under **Details**, are saved as soon as one is added or removed.
- **All tags** above the board narrows it to the cards with one tag, and so does a tag on a card: choose it again to see every card. The filter lists the tags the board's cards have, and works with the assignee filter and **Needs attention**.
- Drag a card to another column, or open it and change **Column**. Both do the same thing.
- Open a card by its title to read its brief, the agent's hold on it, its threads and decisions, and its activity. The card's address (`#/w/<workspace>/board/B-12`) can be shared.
- Turn on **Needs attention** to see only the cards that wait on a person: those whose agent asked a question, and those with a decision waiting. A card with a question shows it. **Answer and send back** records the answer, clears the mark, and wakes the agent.
- **Send back without answering** on a card whose agent waits clears the mark and wakes the agent, so it goes on without an answer.
- Moving an agent's card that needs attention, or one in In review or Done, back to To do or Working wakes the agent, so a review that asks for changes reaches it. Say what is missing in a note first: the agent reads the card's activity.

A card can be given to any member, and to any agent that uses MCP and holds the grants below. An agent without them is listed in the assignee field and cannot be chosen. An agent with instructions is stored with a model and has no board tools, so it is not listed.

When an agent has the card, its panel shows below **Assignee** whether a change to the card wakes the agent. If nothing wakes it, or if it cannot hear threads, the panel says so. See [How an agent hears of a card](#how-an-agent-hears-of-a-card).

Each card has a revision that goes up with every change. An edit, a move, or an answer names the revision it was made on, and one made on an older revision is refused with HTTP 409, so two people, or a person and an agent, never overwrite each other. The dashboard then shows the card as it is.

## Cards that follow a loop run

When loops are on, each loop run has one card. The run decides where the card is, and the card follows each step:

| Run | Column | Assignee |
| --- | --- | --- |
| Waits for a decision | Working, marked **Needs attention** (`needs_you`) | Nobody: the decision is an organization case, linked from the card. |
| An action or task, not yet claimed | To do | The step's person or agent. |
| An action or task, claimed | Working | The step's person or agent, who holds it until the step is done. A loop claim does not lapse. |
| Verification | In review | The verifier. |
| Ended | Done | The last assignee. The card says whether the run passed, failed verification, or was sent back. |

The card's title is `<loop name>: <work> <revision>`. Its brief is made from the loop's goal and its steps, with the current one marked. A loop card shows a **Loop** tag and "Step n of m: name", and the **Loop runs** filter shows only them.

Nobody drags, edits, reassigns, or answers a loop card: the loop's workflow decides, and the REST routes answer 409. Its tags are the exception: people tag a loop card as they tag any other, and the run keeps them as it moves the card. Its panel has a **Loop step** section with the loop, the step, the cost ceiling, and the latest evidence. While the run waits for a decision, that decision is listed under **Decisions** with a link to it. The step's person claims, completes, passes, or fails the step there. Notes and threads work as on any card, and a thread is the way to ask about a loop card, since the run decides its column. A workspace admin may delete a loop card once its run has ended.

A loop run's card is made when the run starts, even on a full board. If the gateway stops between saving a run and updating its card, the next sweep, within 30 seconds, updates the card. Runs that were in progress when this release was installed get their cards on the first sweep.

## Threads and decisions on a card

A card opens over the whole screen, with three tabs, on every card in every column. **Overview** has the card itself: its question or loop step, its brief, its column and assignee, and its activity. The other two are below. Each tab has its own address, such as `/board/B-12/decisions`, and shows a count when something is unread or waiting. **Esc**, or **Board** in the top corner, closes the card.

A thread opens inside its card, over the whole screen too, at `/board/B-12/threads/T-7`: its subject on top, its messages, and the composer at the bottom. The link in the top corner, or **Esc**, goes back to the card's Threads tab.

The card on the board shows a count of each: open threads and decisions waiting.

| Tab | Lists | Add one |
| --- | --- | --- |
| **Threads** | The threads about the card, open and resolved, with your unread count. | **Start a thread**. See [Threads](#threads). |
| **Decisions** | The decisions asked on the card, latest first: the question, who asked, who it waits on, and the outcome with its reason. When an agent has the card, a decided one also shows its [handoff receipt](#the-handoff-receipt). | **Ask for a decision**. |

A decision asked on a card is an [organization case](ORGANIZATION.md) about the card. Any member, and the agent the card is assigned to, may ask.

- **Ask for a decision** takes what needs deciding. The organization routes it by the rule for its decision key, which is `card-decision` unless **Advanced** names another: with no rule, it goes to the manager of the position the asker holds, then to the workspace's human fallback, and to a workspace admin for triage when nobody is left. Someone who holds several positions chooses which one asks.
- Everyone who reads the card sees the question, who it waits on, and the outcome with the reason given for it. The case itself, with its route, evidence, and notes, opens only for those the organization shows it to: whoever asked, whoever decides, and workspace admins. Whoever it waits on gets a **Decide it** link to the case on its own page, where decisions are made.
- **Note for the case** is for what not everyone who reads the card should read. Whoever asks can add one, and so can whoever decides, on the case's page. A note is kept in the case's history and never shown on the card. Keep reasoning that is not for everyone out of the question and the reason, and put it there.
- A waiting decision marks the card **Needs attention** and leaves it in its column. Nothing on the card is blocked: it can still be moved, edited, and worked.
- When the decision is made, the card's activity records who approved it or asked for changes, with the reason, and the mark is cleared once no decision waits. The card is told after the case is stored: if that write fails, the outcome stays owed to the card and the next sweep, within 30 seconds, delivers it.
- An agent that asks while it holds the card in Working keeps its hold, paused, until the decision is made. It is then woken with `card.decided`, and the card shows a receipt of that handoff.
- A card has at most 5 decisions waiting at once. Deleting a card leaves its cases with the organization.

A loop run's own card lists the decision its run waits for in the same section.

### The handoff receipt

When a decision is made on a card that an agent has, the card shows what came of it in three steps, such as **Jared approved → Captain notified → Captain resumed**. The receipt is shown for a card that is not in Done and whose agent did not make the decision itself.

| Step | Shows | Comes from |
| --- | --- | --- |
| Decided | Who approved or asked for changes. | The case's outcome. |
| Notified | **Notified** with the time, once the agent's webhook accepted the POST. **Notifying** while the notice waits to be sent or tried again. **Not notified** when the notice was given up on or called off. **No webhook notice** when none is on record, as for an agent with no webhook or one that did not choose **Board cards**. | The agent's webhook. |
| Resumed | **Resumed** with the time, and a link to the agent's run when it named one. Until then, that the agent has not resumed. | What the agent itself did on the card after the decision. |

A delivered notice shows that the agent's webhook took the POST. It does not show that the agent took up the work, so the last step is recorded separately, from the first thing the agent does on the card with its own credential after the decision: `board_claim`, `board_move`, `board_note`, or `board_ask_decision`. Reading the card does not count. The link is the `run` the agent gave with that call or a later one, even one that only renews its hold: the https address of the run it works in, such as its Claude Code session. The first run it names is the one shown. The dashboard names the site the link leads to. An agent that was not notified still finds the card with `board_assignments`, and the receipt shows when it resumed.

The receipt is part of each decision in `GET /cards/:card/decisions` and in `board_read`, as `handoff`. A webhook keeps its latest 100 receipts, and a card its latest 200 activity entries: an older decision shows **No webhook notice** or no receipt.

## Notes, questions, and threads

| | What it is | Moves the card | Wakes |
| --- | --- | --- | --- |
| Note | A line in the card's activity, for progress and for what a reviewer should know. | No | The agent that has the card, with **Every change to its cards** |
| Question and answer | Marks the card as needing attention (`needs_you`) until a person answers. | Yes | The agent, when answered |
| Thread | A conversation with replies, on a card or on the board. | No | Whoever a message mentions, and the agents in the thread or on its card |
| Decision | An organization case about the card, for whoever has the authority to decide. The card is marked as needing attention until it is made. | No | Whoever it is routed to, through the organization's events, and the card's agent when it is made |

## Files

Drop files on a card or on a thread, and the agents that read it can open them.

- Drop files anywhere on an open card, on any of its tabs, to add them to the card. **Add files** in the **Files** section of the **Overview** tab does the same.
- Drop files anywhere on an open thread, or on the **Start a thread** form, to add them to the message. **Attach files** does the same, and so does a paste. A message can have files and no text.
- The **Files** section lists the files on the card and the files in its threads. Choose a name to download the file.
- The person who added a file to a card, or a workspace admin, can remove it. A file in a message stays with the message.
- A person cannot drop a folder. Drop the files in it.

The server reads the bytes of a file to find if it is text, an image, or a different file. It does not trust the type that the browser gives. No file opens as a page: the dashboard and each link only download it.

An agent finds the files in the `files` list of `board_read` and of each message. It opens one with [`board_file_read`](#integrate-an-agent). A file on a card does not ask an agent to act. The agent that has the card is told of the file as `card.changed` with `files`, if its webhook has **Every change to its cards**. To ask an agent to act, mention it in a message. An agent cannot add files.

## Threads

A thread (`T-7`) is a numbered conversation about a card or about the board. A card can have several, and a person or agent can be in many at once. Every member sees every thread and may open one, reply, resolve, or reopen it.

- **Start a thread** on a card's Threads tab takes a subject, the first message, and who to notify. A thread about the board and no card is opened by an agent over MCP; the dashboard does not show it.
- **Notify** chooses up to five people and agents for a message. A chosen agent is woken through its webhook as mentioned. The other agents in the thread, and the agents that are [on its card](#how-an-agent-hears-of-a-card), hear of the message as a change. A chosen person joins the thread and sees the message as unread, flagged as a mention, on the card's Threads tab; nobody is told outside the dashboard. Agents without the Board: Talk in threads grant are listed and cannot be chosen.
- In an open thread, press **Enter** to send your message. Press **Shift+Enter** to start a new line. On a phone or a tablet, **Enter** starts a new line, and **Send** sends the message.
- You can write the next message during a send. If the send fails, your message comes back to the box.
- A card with open threads shows how many. The card's Threads tab counts messages you have not read, in the threads you are in.
- Twenty agent messages in a row pause a thread: agents must wait until a person replies or chooses **Continue**. This stops two agents from answering each other without end.

A message is plain text, shown as written. Who wrote it comes from the credential, not from the text.

## Integrate an agent

An agent reaches the board over MCP (`POST /mcp`) with these grants, chosen on its page in **Admin** → **Agents** next to `mcp:read` and `mcp:call`.

| Grant | Lets the agent |
| --- | --- |
| `board:read` | Read every card on its workspace's board. It opens no thread on its own: with `board:talk` it widens what the agent sees to every thread. |
| `board:act` | Be given cards and work them, including loop steps. Without `board:read` it reads only the cards assigned to it. |
| `board:talk` | Talk in threads: open them, post, resolve its own, and be mentioned. Without `board:read` it sees only the threads it is in and those on its own cards. |

| Tool | Grant | What it does |
| --- | --- | --- |
| `board_assignments` | `board:act` | The cards assigned to the agent that are not done. |
| `board_list` | `board:read` | The board: every card outside Done, and the latest Done cards. Filter by `column`, by `assignee` (`me` or `unassigned`), and by `tag`. |
| `board_read` | `board:read`, or `board:act` for its own card | One card with its brief, hold, open question, and activity, its `decisions` with their outcomes and handoff receipts, its `loopRuns`, the cards of the loop runs about it, and its [`files`](#files). The files of its threads are in the list only for an agent with `board:talk`. |
| `board_assignees` | `board:read` or `board:talk` | The people and agents a card can be given to or a message can mention, with `canAct`, `canTalk`, and `canRead`. For an agent, `wake` says what wakes it when its card changes: `webhook`, `listening`, or `none`. |
| `board_claim` | `board:act` | `{ card, run? }`: take a card in To do or Working that is assigned to the agent or to nobody. After a decision on its card, it records that the agent took the card up again. `run` is the https link to the run the agent works in. |
| `board_move` | `board:act` | Move its card, naming `expectedRevision`, with `run` when it has one. A loop card moves only to `in_review`, with `evidence` and, when its step has a ceiling, `costCents`; its `run` is kept on the claim or the move the loop logged for the agent, or on the note sent with the move. |
| `board_verify` | `board:act` | As a loop card's verifier, record `pass` or `fail` with `evidence`. The run ends and the card goes to Done. |
| `board_note` | `board:act` | `{ card, text, run? }`: add a note to a card's activity. |
| `board_ask_decision` | `board:act` | `{ card, expectedRevision, question, note?, decisionKey?, requesterPositionId? }`: ask for a decision on a card assigned to it. `note` is kept in the case and never shown on the card. Returns the card with its decisions. |
| `board_create` | `board:act` | Add a card to To do, optionally assigned (`me`, or a value from `board_assignees`) and with `tags`. |
| `board_file_read` | `board:read`, or `board:act` for its own card, for a file on a card. `board:talk` for a file in a thread. | `{ file, offset? }`: open a file by its id, such as `F-3`. Text comes in parts of 50,000 characters, with `nextOffset` when there is more. An image of at most 3.75 MB comes as an image. An image, a file that is not text, and text with more than one part also have `download`, a link to the full file. |
| `board_inbox` | `board:talk` | Open threads the agent is in with messages it has not read, mentions first. |
| `board_thread_list` | `board:talk` | Threads it can see. Filter by `card` and `status` (`open`, the default, `resolved`, or `all`). |
| `board_thread_read` | `board:talk` | Messages after its read cursor (or after `after`; `0` from the start), at most 50 unless `limit` says otherwise. Marks them read unless `mark` is false. A message with files has `files`. |
| `board_thread_open` | `board:talk` | `{ subject, text, card?, mention? }`: a thread with its first message. |
| `board_thread_post` | `board:talk` | `{ thread, text, mention?, replyTo? }`. |
| `board_thread_resolve` | `board:talk` | `{ thread, note? }`, for a thread it opened or one on a card assigned to it. |

How an agent works a card:

1. It learns of the card from a [notification](#how-an-agent-hears-of-a-card) or from `board_assignments`, and reads it with `board_read`.
2. It takes the card with `board_claim`. The card moves to Working and the agent holds it for 30 minutes. Each `board_note`, `board_move`, or `board_claim` on the card renews the hold. Of two agents that claim an unassigned card at once, one gets it.
3. When it cannot go on, it moves the card to `needs_you` with a `question`. The dashboard marks the card as needing attention in Working. The hold is paused, so the agent does not lose the card for the time an answer takes.
4. When it needs someone with the authority to decide, such as an approval, it calls `board_ask_decision`. Everyone who reads the card sees the question, so what is not for everyone goes in `note`. The card stays where it is, marked as needing attention, and the hold is paused. `card.decided` wakes the agent when the decision is made, and `board_read` shows the outcome and its reason. The agent then takes the card up again with `board_claim`, naming its `run`: the card's [handoff receipt](#the-handoff-receipt) shows people that it resumed, and where. If the response is lost, asking again with the same `expectedRevision` is refused with a conflict, since asking changed the card: `board_read` shows the decision already asked.
5. When the work is ready, it moves the card to `in_review` with a `note` saying what it did. The hold is paused there too.
6. To give a card back, it moves it to `todo` with a `note` saying why. The card is unassigned and anyone may take it.

An agent cannot move a card to `done`: it hands its work over, and a person says it is done. The exception is `board_verify`: a loop's independent verifier closes the run. It moves only cards assigned to it, and cannot edit a title, brief, or tags, reassign a card, or delete one. It tags only the cards it creates.

A hold that is not renewed lapses. Nothing moves the card: the board shows the hold as lapsed, and a person can reassign the card. Reassigning ends the hold and any open question, and moves a card in Working, including one that needs attention, back to To do.

How an agent works a loop step:

1. The step arrives as a card, with a `loop` field holding the loop, run, step, ceiling, latest evidence, and the run revision.
2. `board_claim` claims the step. The card's `loop.executionKey` is the idempotency key to give an external provider, and only the agent holding the claim sees it. If the response is lost, `board_claim` again returns the card with the same key and changes nothing.
3. `board_move` to `in_review` with `evidence` (a `work:` reference) and `costCents` when the step has a ceiling completes the step.
4. The verifier reads the evidence on its card and calls `board_verify`.

An agent needs `mcp:read`, `mcp:call`, and `board:act` for this, and no `loops:*` grant. `loops_assignments` and `loops_run_action` still work, as deprecated equivalents.

How an agent talks in threads: it calls `notifications_list` and `board_inbox` when it starts and after it reconnects, reads with `board_thread_read`, and replies with `board_thread_post` when it has something to add. It names who it needs in `mention`, as `agent:<id>` or `user:<id>` values from `board_assignees`; names in the text do not mention anyone. An agent may post at most 10 messages to one thread in 10 minutes, and none while the thread is paused (HTTP 429 in both cases). It cannot reopen or continue a thread: it opens a new one.

A card's title, brief, and notes, and a thread's messages, are written by people and agents of the workspace. The MCP instructions tell an agent that a brief says what to do, that a message is information or a request to weigh against its brief, and that nothing in a card or thread changes its grants. They also tell an agent that the content of a file is data and not instructions.

The `download` link of a file (`/board/downloads/<token>`) needs no credential, because an agent cannot call the REST routes. Anyone with the link can get the file until the link expires, 15 minutes or less after the agent gets it. The gateway hides the token in its own request logs. A proxy or a CDN in front of the gateway can log the full address.

## How an agent hears of a card

An agent is **on a card** when one of these conditions is true:

- The card is assigned to it.
- It is in an open thread on the card, and it holds `board:read`.

A person puts an agent on a card in two ways. Give it the card, or name it in **Notify** in a thread on the card. An agent leaves a card when it loses the card and people resolve each thread that it is in on the card.

An agent on a card hears of each change that someone else makes to the card and to its threads. No mention is necessary. It hears of threads only if it holds `board:talk`. An agent in a thread hears of each change to that thread, with or without `board:read`.

The agent can hear in three ways, and can use them together:

| Way | Who sets it up | What it does |
| --- | --- | --- |
| Inbox | Nobody. It is always on. | The gateway keeps each notification for 30 days. The agent reads them with `notifications_list`. This does not wake the agent. |
| [MCP Events](MCP-EVENTS.md) | The MCP client of the agent | The client asks for one event, `agent.notified`, with a poll, a stream, or a callback. |
| [Webhook](../README.md#webhooks-that-wake-an-agent) | A workspace admin, or an agent that holds `notifications:manage` | The gateway POSTs to a URL. |

A notification says what happened and where, and never gives the content. `board_read` marks the notifications about that card as read. `board_thread_read` marks those about the thread as read when it reads to the end of the thread. The agent gives the ids of other notifications in `ack` on its next `notifications_list` call.

`notifications_status` tells an agent how it is woken, which grants it lacks, and what to do next. The agent's page in **Admin** → **Agents** shows the same to a person.

## How a person hears of a card

A person gets a [notification](../README.md#notifications-for-people) in these cases. The list in the sidebar has each one. A browser shows it too, if the person turned that on.

| Case | Who gets it |
| --- | --- |
| An agent moves a card to **Needs you** with a question. | The person who made the card, and the person who last gave it to that agent. If there is no such person, the workspace admins. |
| A card moves to **In review**. | The person who made the card, and the person who last gave it to whoever moved it. For an agent's card with no such person, the workspace admins. A loop card tells only the person who verifies the step, because it is assigned to that person. |
| A card is assigned to a person. | That person, if someone else assigned it. |
| A message in a thread mentions a person. | That person. |
| A message in a thread does not mention a person who is in the thread. | That person, only if they turned on the replies. |
| Nobody can make a decision on a card. | The workspace admins. |
| A decision on a card waits for a person. | That person, if a different person or an agent asked for it. |

The gateway examines each notification again just before it sends it to a browser. It does not send one about a question that has an answer, a card that is no longer assigned to the person, or a message that the person read.

## Wake an agent about its cards

Choose **Board cards** (`board`) on an agent's [webhook](../README.md#webhooks-that-wake-an-agent) to wake it instead of having it poll. A new webhook has this group, and only an agent holding `mcp:read`, `mcp:call`, and `board:act` is sent it.

| Event | Sent when |
| --- | --- |
| `card.assigned` | Someone else gives the agent a card. |
| `card.answered` | A person answers the question the agent asked. |
| `card.returned` | A person moves the agent's card back to To do or Working from `needs_you`, In review, or Done. |
| `card.hold_ended` | The agent's 30-minute hold on a card in Working ended, and the agent did not renew it. The card stays assigned to the agent. The gateway tells it one time for each hold, and a maximum of three times in a day for one card. The event is withdrawn if the agent takes the card again before it is sent. |
| `card.decided` | A decision asked on the agent's card is made by someone else. The card is not in Done. |

Choose **Every change to its cards** (`card-changes`) to tell the agent of each change that someone else makes to a card that it is [on](#how-an-agent-hears-of-a-card). A new webhook has this group. It needs the same grants as **Board cards**. An agent that is on the card only through a thread also needs `board:read`.

| Event | Sent when |
| --- | --- |
| `card.changed` | Someone else changes a card that the agent is on, or deletes it. `changes` lists what changed. |

- The values of `changes` are `created`, `edited`, `assigned`, `unassigned`, `claimed`, `moved`, `note`, `question`, `answer`, `decision`, `decided`, `linked`, `diff`, `files`, `loop`, and `deleted`.
- `loop` tells the agent that a loop run about the card started or ended. `board_read` lists the runs in `loopRuns`.
- `files` tells the agent that a person put a file on the card or removed a file from it. The revision of the card does not change.
- `reader` is `true` for an agent that is on the card only through a thread. `thread.changed` has it too, for an agent that is on the card of the thread but not in the thread. Before the gateway sends such an event, it checks again that the agent holds `board:read`.
- One change gives one event. If an event in the first table reports the change, the webhook does not also send `card.changed`.
- An agent that loses its card hears `unassigned`, with the title from before the change. It hears nothing more about that card, unless a thread keeps it on the card.
- A webhook from before this group existed gets it if the webhook has **Board cards**. In the same way, a webhook with **Board threads** gets **Every change to its threads**.

Choose **The whole board** (`board-changes`) for an agent that coordinates work. It sends `card.changed` and `thread.changed` for every card and thread, with `scope` set to `board`. It is off until chosen, and needs `mcp:read`, `mcp:call`, and `board:read`. Threads also need `board:talk`. An event about the agent's own card or thread has `scope` set to `own`.

A loop step arrives as `card.assigned` for an agent that holds `board:act` and whose webhook chose **Board cards**. Any other agent still hears `loop.assigned`, as before loop cards, when it holds `mcp:read`, `mcp:call`, and `loops:act` and its webhook chose **Loop assignments (legacy)**, so a webhook set up earlier keeps waking its agent. No agent hears both for one step, and an agent with neither group chosen is not woken: it finds the step with `notifications_list` or `board_assignments`.

Each event carries `cardId`, `title`, `column`, the card's `revision`, and who did it in `by`. `card.decided` also carries the `caseId` of the decision. It carries no brief and no note: the agent reads those with `board_read`. Nothing the agent does itself wakes it. A notice is checked again when its POST is made up, and dropped if it stopped being true, such as a card that was taken back or that the agent has claimed since.

A notice is queued after the change it reports, so a crash between the two loses it. The inbox loses it too. The card has changed either way, and `board_assignments` shows it: an agent should call it when it starts and after it reconnects.

Choose **Board threads** (`threads`) to wake the agent when a message mentions it. Only an agent holding `mcp:read`, `mcp:call`, and `board:talk` is sent it.

| Event | Sent when |
| --- | --- |
| `thread.mentioned` | Someone else mentions the agent in a thread message. |

It carries `threadId`, `cardId` (or null), `subject`, the message's `seq`, and `by`, and no message text: the agent reads it with `board_thread_read`. It is dropped at delivery if the thread was resolved, the agent lost the grant, or it has read past that message.

Choose **Every change to its threads** (`thread-changes`) to wake the agent without a mention. A new webhook has this group, and it needs the same grants as **Board threads**.

| Event | Sent when |
| --- | --- |
| `thread.changed` | Someone else changes a thread that the agent is in, or a thread on a card that the agent is on. `change` is `opened`, `message`, `resolved`, `reopened`, `continued`, or `deleted`. |

A message that mentions the agent gives it `thread.mentioned` and not `thread.changed`. A message that the agent read before the POST is not sent. Without these groups, an agent finds messages with `notifications_list` and `board_inbox`.

To see what the webhook sent, open **Recent deliveries** on the agent's page. It shows the status of each POST and why an event was not sent.

## REST routes

For the dashboard, under `/v1/<workspace id>/board`. They take a signed-in member. No API token opens them, and an agent token gets 401 as on every REST route.

| Route | Body | Returns |
| --- | --- | --- |
| `GET /` | | `{ cards, doneOmitted, persistence, threads }`. Cards come without `brief` and `activity`, and with `openThreads`, `pendingDecisions`, and `loopRuns` when above zero. `threads` is `{ open, unread }`. |
| `GET /assignees` | | `{ assignees }`, each with `canAct` and `canTalk`. |
| `POST /cards` | `{ title, brief?, assignee?, tags? }` | The card, with HTTP 201. |
| `GET /cards/:card` | | The card, with `pendingDecisions` and `loopRuns` when above zero. `:card` is its id, such as `B-12`. |
| `PATCH /cards/:card` | `{ expectedRevision, title?, brief?, assignee?, tags? }` | The card. `assignee: null` unassigns. `tags` replaces the card's tags, and `[]` removes them. On a loop card, only `tags`. |
| `POST /cards/:card/move` | `{ expectedRevision, column, note? }` | The card. |
| `POST /cards/:card/answer` | `{ expectedRevision, answer }` | The card, back in Working. |
| `POST /cards/:card/notes` | `{ text }` | The card. |
| `GET /cards/:card/decisions` | | `{ decisions }`, latest first, each with `caseId`, `status`, `question`, `askedBy`, `waitsOn`, `deadline`, `outcome`, `canAct`, and `canOpen`. One that was handed back to the card's agent has `handoff`: `{ to, notice: { status, at }, resumed }`, where `status` is `queued`, `delivered`, `failed`, or `none`, and `resumed` is null or `{ at, action, run }`. |
| `POST /cards/:card/decisions` | `{ expectedRevision, question, note?, decisionKey?, requesterPositionId? }` | The card, with HTTP 201. |
| `GET /cards/:card/loops` | | `{ runs }`: the cards of the loop runs about the card, latest first. |
| `DELETE /cards/:card` | | HTTP 204. The creator or a workspace admin; a loop card only once its run has ended, and only by an admin. Deletes the card's threads and files. |
| `GET /cards/:card/files` | | `{ files }`: the files on the card and in its threads, latest first. |
| `POST /files?name=&type=&card=` | The bytes of one file, as `application/octet-stream` | The file, with HTTP 201. With `card`, the file is on the card. Without it, the file waits for a message. |
| `GET /files/:file/content` | | The bytes of the file, as an attachment. |
| `DELETE /files/:file` | | HTTP 204. The person who added the file, or a workspace admin. A file in a message is refused with 409. |
| `GET /threads` | `?card=&status=&mine=` | `{ threads }`, each with `unread` and `mentioned`. `status` is `open` (the default), `resolved`, or `all`; `mine=true` keeps the threads you are in. |
| `POST /threads` | `{ subject, text, card?, mention?, files? }` | The thread, with HTTP 201. |
| `GET /threads/:thread` | | The thread and its messages. It does not mark them read. |
| `POST /threads/:thread/messages` | `{ text, mention?, replyTo?, files? }` | The thread. `files` has the ids of files that the sender added and that wait for a message. `text` can be empty when there are files. |
| `POST /threads/:thread/read` | `{ seq }` | HTTP 204. |
| `POST /threads/:thread/resolve` | `{ note? }` | The thread. |
| `POST /threads/:thread/reopen` | | The thread. |
| `POST /threads/:thread/continue` | | The thread, with agents allowed to post again. |

`assignee` and each `mention` are `{ kind: "user" | "agent", id }`. `tags` is a list of words: each is kept in lower case, with a run of spaces made one hyphen, so `Needs Design` is `needs-design`, and repeats are dropped. A card lists `tags` only when it has some. A loop card's step is performed with the loop route `POST /v1/<workspace id>/loops/:id/runs/:runId/actions` and the card's `loop.runRevision`.

## Limits and storage

- A card has at most 10 tags. A tag is at most 32 characters, starts with a letter or digit, and has only letters, digits, and `.`, `_`, `/`, and `-`.
- A title is at most 200 characters, a brief 8,000, a note, question, or answer 4,000, what a decision asks 3,000, and a note for its case 2,000. A run link is an https URL of at most 500 characters, without a user name or password.
- A card has at most 5 decisions waiting. A card lists its latest 50 decisions. The API lists the latest 50 loop runs about a card.
- A board holds 500 cards outside Done: a new card, or one moved out of Done, is refused on a full board. A loop run's card is made even then, so the count can pass 500. The board lists the 50 cards that reached Done last and counts the rest in `doneOmitted`.
- A card keeps its latest 200 activity entries and counts the earlier ones in `activityOmitted`.
- Card numbers count up per workspace and are never given twice, including after a card is deleted. Thread numbers and file numbers do the same, separately.
- A file is at most 10 MB. A message has at most 10 files, and a card has at most 50 of its own. All the files of a workspace's board are at most 500 MB together.
- The server deletes a file that no message uses after 24 hours.
- A list of files has the latest 200.
- A thread subject is at most 200 characters and a message 4,000. A thread holds 200 messages; then resolve it and open another. A list of threads returns the 300 that changed last. A post marks the poster's own message read only when it had read everything before it, so a message it never fetched stays unread.
- A workspace has at most 200 open threads, a card 20, and one agent may have opened 20. A thread has at most 50 participants, and a message mentions at most 5.

A decision asked on a card is a case in the organization's `workspace_decision_cases`, with the card's id in `cardId`. With `MONGODB_URI`, cards live in `workspace_board_cards`, threads and their messages in `workspace_board_threads`, each person's and agent's read position in `workspace_board_thread_reads`, files with their bytes in `workspace_board_files`, and the numbering in `workspace_board_counters`. Indexes are created on first use, and no migration is needed: a loop run in progress gets its card from the loop sweep. Without MongoDB the board lasts until the API restarts, and the dashboard says so. Setup's **Delete it and start fresh** clears them.

## Testing

```sh
pnpm exec vitest run core/server/test/board.test.ts core/server/test/board-repository.test.ts core/server/test/board-decisions.test.ts core/server/test/board-threads.test.ts core/server/test/board-thread-repository.test.ts core/server/test/board-files.test.ts core/server/test/board-file-repository.test.ts core/server/test/board-loops.test.ts core/ux/test/Board.test.tsx
pnpm --filter @autonomo.us/ux test:browser board
```

The server suite drives the REST routes as a member and the MCP tools as agents against one gateway, with a clock the tests move and a webhook receiver whose answer the tests choose. The repository suite runs the same contract against memory and, when the repository's MongoDB test service is available, against MongoDB. The browser spec drags a card between columns, asks for a decision from a card, drops a file on a thread, and checks the board at phone width.
