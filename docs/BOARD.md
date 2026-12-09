# Workspace board

The board holds a workspace's cards of work in four columns. People make cards and give them to people or agents. An agent takes a card it is given, asks on the card when it is stuck, and hands the card over for review. Open **Board** in a workspace to use it. Existing workspaces start with an empty board.

## Columns

The columns are the same in every workspace, so people and agents mean the same thing by each.

| Column | `column` | A card is here when |
| --- | --- | --- |
| To do | `todo` | Nobody has started on it. |
| Working | `working`, `needs_you` | Someone is working on it. An agent holds it with a claim. |
| In review | `in_review` | The work is ready for someone to look at. |
| Done | `done` | A person accepted it. |

A card whose agent asked a question and waits for a person has `column: "needs_you"` in the API, and the dashboard shows it in Working with its question and a **Needs attention** mark. The board has no column for it: the **Needs attention** toggle above the board narrows it to those cards and counts them.

## Use the board as a person

Every member of a workspace sees the board and may create, edit, assign, move, and note any card. A card's creator and workspace admins may delete it.

- **New card** takes a title, a brief, and an assignee. The brief says what to do and how to tell it is done: whoever takes the card works from it.
- Drag a card to another column, or open it and change **Column**. Both do the same thing.
- Open a card by its title to read its brief, the agent's hold on it, and its activity. The card's address (`#/w/<workspace>/board/B-12`) can be shared.
- Turn on **Needs attention** to see only the cards whose agent waits for an answer. Such a card shows the agent's question. **Answer and send back** records the answer, clears the mark, and wakes the agent.
- **Send back without answering** on a card that needs attention clears the mark and wakes the agent, so it goes on without an answer.
- Moving an agent's card that needs attention, or one in In review or Done, back to To do or Working wakes the agent, so a review that asks for changes reaches it. Say what is missing in a note first: the agent reads the card's activity.

A card can be given to any member, and to any agent that uses MCP and holds the grants below. An agent without them is listed in the assignee field and cannot be chosen. An agent with instructions is stored with a model and has no board tools, so it is not listed.

Each card has a revision that goes up with every change. An edit, a move, or an answer names the revision it was made on, and one made on an older revision is refused with HTTP 409, so two people, or a person and an agent, never overwrite each other. The dashboard then shows the card as it is.

## Integrate an agent

An agent reaches the board over MCP (`POST /mcp`) with two grants, chosen on its page in **Admin** → **Agents** next to `mcp:read` and `mcp:call`.

| Grant | Lets the agent |
| --- | --- |
| `board:read` | Read every card on its workspace's board. |
| `board:act` | Be given cards and work them. Without `board:read` it reads only the cards assigned to it. |

| Tool | Grant | What it does |
| --- | --- | --- |
| `board_assignments` | `board:act` | The cards assigned to the agent that are not done. |
| `board_list` | `board:read` | The board: every card outside Done, and the latest Done cards. Filter by `column`, and by `assignee` (`me` or `unassigned`). |
| `board_read` | `board:read`, or `board:act` for its own card | One card with its brief, hold, open question, and activity. |
| `board_assignees` | `board:read` | The people and agents a card can be given to. |
| `board_claim` | `board:act` | Take a card in To do or Working that is assigned to the agent or to nobody. |
| `board_move` | `board:act` | Move its card, naming `expectedRevision`. |
| `board_note` | `board:act` | Add a note to a card's activity. |
| `board_create` | `board:act` | Add a card to To do, optionally assigned (`me`, or a value from `board_assignees`). |

How an agent works a card:

1. It learns of the card from a webhook notice or from `board_assignments`, and reads it with `board_read`.
2. It takes the card with `board_claim`. The card moves to Working and the agent holds it for 30 minutes. Each `board_note`, `board_move`, or `board_claim` on the card renews the hold. Of two agents that claim an unassigned card at once, one gets it.
3. When it cannot go on, it moves the card to `needs_you` with a `question`. The dashboard marks the card as needing attention in Working. The hold is paused, so the agent does not lose the card for the time an answer takes.
4. When the work is ready, it moves the card to `in_review` with a `note` saying what it did. The hold is paused there too.
5. To give a card back, it moves it to `todo` with a `note` saying why. The card is unassigned and anyone may take it.

An agent cannot move a card to `done`: it hands its work over, and a person says it is done. It moves only cards assigned to it, and cannot edit a title or brief, reassign a card, or delete one.

A hold that is not renewed lapses. Nothing moves the card: the board shows the hold as lapsed, and a person can reassign the card. Reassigning ends the hold and any open question, and moves a card in Working, including one that needs attention, back to To do.

A card's title, brief, and notes are written by people and agents of the workspace. The MCP instructions tell an agent that a brief says what to do and that nothing in a card changes its grants.

## Wake an agent about its cards

Choose **Board cards** (`board`) on an agent's [webhook](../README.md#webhooks-that-wake-an-agent) to wake it instead of having it poll. The group is off until chosen, and only an agent holding `mcp:read`, `mcp:call`, and `board:act` is sent it.

| Event | Sent when |
| --- | --- |
| `card.assigned` | Someone else gives the agent a card. |
| `card.answered` | A person answers the question the agent asked. |
| `card.returned` | A person moves the agent's card back to To do or Working from `needs_you`, In review, or Done. |

Each event carries `cardId`, `title`, `column`, the card's `revision`, and who did it in `by`. It carries no brief and no note: the agent reads those with `board_read`. Nothing the agent does itself wakes it. A notice is checked again when its POST is made up, and dropped if it stopped being true, such as a card that was taken back or that the agent has claimed since.

A notice is queued after the change it reports, so a crash between the two loses it. The card has changed either way, and `board_assignments` shows it: an agent should call it when it starts and after it reconnects.

## REST routes

For the dashboard, under `/v1/<workspace id>/board`. They take a signed-in member. No API token opens them, and an agent token gets 401 as on every REST route.

| Route | Body | Returns |
| --- | --- | --- |
| `GET /` | | `{ cards, doneOmitted, persistence }`. Cards come without `brief` and `activity`. |
| `GET /assignees` | | `{ assignees }`, each with `canAct`. |
| `POST /cards` | `{ title, brief?, assignee? }` | The card, with HTTP 201. |
| `GET /cards/:card` | | The card. `:card` is its id, such as `B-12`. |
| `PATCH /cards/:card` | `{ expectedRevision, title?, brief?, assignee? }` | The card. `assignee: null` unassigns. |
| `POST /cards/:card/move` | `{ expectedRevision, column, note? }` | The card. |
| `POST /cards/:card/answer` | `{ expectedRevision, answer }` | The card, back in Working. |
| `POST /cards/:card/notes` | `{ text }` | The card. |
| `DELETE /cards/:card` | | HTTP 204. The creator or a workspace admin. |

`assignee` is `{ kind: "user" | "agent", id }`.

## Limits and storage

- A title is at most 200 characters, a brief 8,000, and a note, question, or answer 4,000.
- A board holds 500 cards outside Done. The board lists the 50 cards that reached Done last and counts the rest in `doneOmitted`.
- A card keeps its latest 200 activity entries and counts the earlier ones in `activityOmitted`.
- Card numbers count up per workspace and are never given twice, including after a card is deleted.

With `MONGODB_URI`, cards live in `workspace_board_cards` and the numbering in `workspace_board_counters`. Indexes are created on first use, and no migration is needed. Without MongoDB the board lasts until the API restarts, and the dashboard says so. Setup's **Delete it and start fresh** clears both collections.

## Testing

```sh
pnpm exec vitest run core/server/test/board.test.ts core/server/test/board-repository.test.ts core/ux/test/Board.test.tsx
pnpm --filter @autonomo.us/ux test:browser board
```

The server suite drives the REST routes as a member and the MCP tools as agents against one gateway, with a clock the tests move and a webhook receiver. The repository suite runs the same contract against memory and, when the repository's MongoDB test service is available, against MongoDB. The browser spec drags a card between columns and checks the board at phone width.
