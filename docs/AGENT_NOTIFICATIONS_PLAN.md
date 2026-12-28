# Agent notifications plan

Status: **built**. Section 2 tells how the code worked before this plan. The user documents are [BOARD.md](BOARD.md#how-an-agent-hears-of-a-card), [MCP-EVENTS.md](MCP-EVENTS.md), and the [README](../README.md#webhooks-that-wake-an-agent).

The build is different from the plan in these points:

- `board_thread_read` marks the notifications of a thread as read only when the agent read to the end of the thread. A read of one part loses no notification.
- Of the card tools, only `board_read` marks the notifications of a card as read. A tool that changes a card does not show its files or its loop runs.
- `board_assignees` gives `wake: "webhook"` only when the active webhook has the groups `board` and `card-changes`. The status card gives `webhook` for each active webhook.
- The hint on the card names what wakes the agent, the webhook or an MCP client.
- The status card in the dashboard writes its own text for a person. The `advice` of the status is for the agent.
- The tests in `core/server/test/notifications-mcp.test.ts` go through the gateway and own the contract of the inbox. No separate test file tests `inbox.ts`.

The owner then asked for the events that were still missing. This plan does not describe them. They are in the same pull request:

| Event | Told to |
| --- | --- |
| `card.hold_ended` | The agent whose hold on a card ended. |
| `decision.reassigned` | The reviewer that lost a case because its time ran out. |
| `decision.waiting` | The requester of a case that has no reviewer left. |
| `flag.filed` | The curators of the workspace. |
| `flag.settled` | The agent that filed the flag. |
| `commitment.overdue` | The agent that keeps or owns the commitment. |
| `agent.token_expiring` | The agent whose token expires soon. |
| `webhook.stopped` | The agent whose webhook the gateway stopped. |
| `video.finished` | The agent that started the video. |
| `budget.reached` | The agents that the budget limits. |

`core/server/src/notifications/watch.ts` looks for the events that only time causes. `core/server/src/notifications/reminders.ts` marks each one that was told.

People get no notifications outside the dashboard. That needs a decision of the owner about the channel, such as email, Slack, or browser push.

This plan compares the agent notifications of Asterra with those of Autonomous.
It then gives the work that makes Autonomous as robust, in one pull request.

The owner made this request:

- An agent that a person adds to a card must hear of each change, not only of a mention.
- An agent must be able to subscribe with MCP notifications or with a webhook, and this must be easy.

All paths are relative to the repository root. `asterra:` marks a path in the Asterra repository.
A short path, such as `service.ts:489`, is in the directory that the sentence or the table named before it.
`server.ts` with no directory is `core/server/src/server.ts`. `mcp/server.ts` is `core/server/src/mcp/server.ts`.

## 1. Summary

Autonomous already sends most of the events. The fan-out for `card.changed` and `thread.changed` came on 2026-12-24 (commit `a3da3bc`).
The owner still sees the problem for five reasons. Each reason has evidence in section 2.

1. **Old webhooks do not have the new groups.** A webhook from before 2026-12-24 has no `card-changes` and no `thread-changes`. A person must set them by hand.
2. **An agent without a webhook hears nothing.** The gateway records an event only for a webhook, or for an MCP client that listens at that moment.
   An MCP app that only calls tools has no record to read later.
3. **The catch-up tools are not complete.** `board_inbox` lists only threads that the agent is in. No tool lists the changes to its cards.
4. **MCP Events is hard to use.** A client subscribes to each event name apart. A full view of one card needs eight subscriptions.
5. **The setup has traps.** A new agent has no board grants. An agent without `board:talk` hears no thread message. The MCP instructions tell agents that others hear a message "only when their webhook follows its threads".

The plan has these parts:

| Part | What it does |
| --- | --- |
| On a card | One rule says which agents are on a card. Each of them hears each change to the card and to its threads. |
| Old webhooks | A read rule gives an old webhook the two change groups. No person does a manual step. |
| Inbox | The gateway keeps each notification of an agent for 30 days. The tool `notifications_list` reads them. |
| One MCP event | The event `agent.notified` carries all that concerns the agent. One poll, one stream, or one subscription is sufficient. |
| Self-service | The tool `notifications_status` tells an agent how it is woken. With a new grant, an agent sets its own webhook. |
| Dashboard | Good default grants, a status card for each agent, and a hint on the card when its agent is not woken. |

The plan does not port the Asterra resource subscriptions, its notification levels, or its endpoint and subscription model. Section 4 gives the reasons.

## 2. How Autonomous works today

### 2.1 The path of a board event

1. A service saves the change. Then it reports it. `BoardService.tell` is at `core/server/src/board/service.ts:489`. `BoardThreadsService.report` is at `core/server/src/board/threads.ts:346`.
2. An event that asks an agent to act goes to `AgentWebhooks.onBoardNotice` (`core/server/src/agent-webhooks/webhooks.ts:612`). The events are `card.assigned`, `card.answered`, `card.decided`, `card.returned`, and `thread.mentioned`.
3. Each change also goes to `AppEvents.onBoardChanged` (`core/server/src/agent-webhooks/app-events.ts:179`). It sends `card.changed` or `thread.changed` with scope `own` to the agents in `own`.
   It sends the same event with scope `board` to each webhook that has the group `board-changes`.
4. `AgentWebhooks.notify` (`webhooks.ts:661`) has two sinks:
   - The webhook of the agent, if it is active and has the group of the event (`wants`, `core/server/src/agent-webhooks/state.ts:110`).
   - The MCP Events feed of the agent, if a client listens (`feedFor`, `webhooks.ts:560`).
5. No other sink exists. Without a webhook and without a client that listens, the event is not kept.

### 2.2 Who is in `own` today

| Event | Agents in `own` | Evidence |
| --- | --- | --- |
| `card.changed` | The agent that has the card (the assignee). The agent that lost the card gets one event with `unassigned`. | `service.ts:534-549` |
| `thread.changed` | The agents that are participants of the thread, and the assignee of its card. | `threads.ts:360-364` |

A card has one assignee (`core/common/src/board.ts`, `BoardCardSummary.assignee`). These are all the ways an agent is attached to a card:

| How the agent is attached | What it hears of the card today |
| --- | --- |
| It is the assignee | All of `card.changed`, and `thread.changed` of each thread on the card. |
| It holds the claim | The same. On a card that follows no loop, only the assignee holds the claim (`service.ts:1270`, `service.ts:1046`). |
| It is a participant of a thread on the card (it wrote, or someone mentioned it) | Only `thread.changed` of that thread. No `card.changed`. No event of a different thread on the card. |
| It created the card, or wrote a note on it | Nothing. |
| It asked a decision on the card | `decision.outcome` only. |
| It lost the card | One `card.changed` with `unassigned`. Then nothing. |

### 2.3 Each change, and who hears it today

"Webhook" tells the group that the webhook must have. A new webhook has `organization`, `board`, `card-changes`, `threads`, `thread-changes`, and `proposals` (`core/common/src/agent-webhooks.ts:171-178`).
Before 2026-12-24 the default was `proposals` only.
"MCP" means MCP Events. The feed has an event only if a client listened at that moment (`core/server/src/mcp-events/events.ts:845-849`).

| Change | By | Event to the assignee | Webhook group | MCP | Notes |
| --- | --- | --- | --- | --- | --- |
| Card created with an agent as assignee | Person, agent | `card.assigned` | `board` | Yes, also `card.changed` | `service.ts:982-986` |
| Title, brief, or tags edited | Person | `card.changed` `edited` | `card-changes` | Yes | `service.ts:1023-1038` |
| Card given to the agent | Person, agent | `card.assigned` | `board` | Yes | The old assignee gets `unassigned` (`service.ts:546`). |
| Card taken from the agent | Person | `card.changed` `unassigned` | `card-changes` | Yes | |
| Moved back to To do or Working | Person | `card.returned` | `board` | Yes | `service.ts:1141-1147` |
| Other move | Person | `card.changed` `moved` | `card-changes` | Yes | |
| Note | Person, other agent | `card.changed` `note` | `card-changes` | Yes | An agent with `board:read` writes a note on any card. No limit applies (owner decision). |
| Question answered | Person | `card.answered` | `board` | Yes | `service.ts:1370` |
| Decision asked | Person, other agent | `card.changed` `decision` | `card-changes` | Yes | |
| Decision made | Person, agent | `card.decided`, or `card.changed` `decided` when the card is in Done | `board`, `card-changes` | Yes | `service.ts:887-921` |
| Kind, pull request link, or diff | Person, other agent | `card.changed` `edited`, `linked`, `diff` | `card-changes` | Yes | `service.ts:1487-1548` |
| File added or removed on the card | Person | `card.changed` `files` | `card-changes` | Yes | `core/server/src/board/files.ts:227-233`, `files.ts:431-437` |
| Card deleted | Person | `card.changed` `deleted`, and `thread.changed` `deleted` for each thread | `card-changes`, `thread-changes` | Yes | `service.ts:1740-1747` |
| Loop step ready on a loop card | System | `card.assigned` | `board` | Yes | `service.ts:1700-1722` |
| Loop card moved, claimed, or given to a different agent | System, agent | `card.changed` | `card-changes` | Yes | Only when the activity gets an entry. |
| Loop card: only title, brief, or run state changed | System | **None** | - | - | `tell` sends nothing without an activity entry (`service.ts:503`). |
| A loop run about the card started or ended | System | **None** | - | - | The run has its own card. The card of the work says nothing. |
| Thread opened on the card | Person, agent | `thread.changed` `opened` | `thread-changes` | Yes | Needs `board:talk`. |
| Message in a thread on the card, no mention | Person, agent | `thread.changed` `message` | `thread-changes` | Yes | Needs `board:talk`. |
| Message that mentions the agent | Person, agent | `thread.mentioned` | `threads` | Yes, also `thread.changed` | `threads.ts:394-415` |
| Thread resolved, reopened, or continued | Person, agent | `thread.changed` | `thread-changes` | Yes | |
| The agent's own change | The agent | None, on purpose | - | - | `app-events.ts:190` |

### 2.4 Where an event stops

| Stop | Rule | Evidence |
| --- | --- | --- |
| No sink | No webhook and no client that listens: the event is not kept. | `webhooks.ts:661-676`, `events.ts:845-849` |
| Group not chosen | A webhook that does not have the group gets nothing. | `state.ts:110-120`, `state.ts:174-180` |
| Webhook paused or disabled | Five failed deliveries in a row disable a webhook. All later events stop without a record. | `state.ts:239-249` |
| Grants | `thread.changed` needs `board:talk`. `card.changed` with scope `own` needs `board:act`. | `state.ts:129-141`, `agent-webhooks.ts:60-80` |
| Own change | An agent is not told of its own change. | `app-events.ts:190` |
| Same change, two events | A webhook that got `card.assigned` does not get `card.changed` for that change (`unless`). An MCP client gets the two. | `state.ts:177-179` |
| Repeat | The 200 newest keys stop a repeat. | `state.ts:49` |
| Stale | An event is dropped at delivery when it is not true now: the card has a different assignee, or the agent read the message. | `service.ts:1787-1823`, `threads.ts:895-937` |
| Full queue | A POST carries 50 events. More events count in `omitted`. `card.changed` and `thread.changed` go first. | `state.ts:148-196` |
| Save conflict | Many changes at the same time can fail the save of the webhook queue. The event is then lost. | `core/server/src/agent-webhooks/repository.ts:154-176` |
| Crash | The notice is queued after the change. A crash between the two loses it. | `docs/BOARD.md`, "Wake an agent about its cards" |

No stop has a durable record that the agent can read later. This is the main gap.

### 2.5 What an old webhook gets

A webhook stores its groups in `events` (`repository.ts:67`). Nothing changes them after the save.
A webhook from before 2026-12-24 with `board` and `threads` gets the events that ask to act, and mentions. It gets no `card.changed` and no `thread.changed`.
The dashboard shows the groups that are not chosen (`core/ux/src/AgentWebhook.tsx:598-603`). A person must select them and save.

### 2.6 What the instructions tell agents

`core/server/src/board/mcp.ts:134` says: "The others in the thread hear of every message only when their webhook follows its threads."
`mcp.ts:76` says the same in the description of `mention`. Agents read this, and then mention each time or expect no answer.

## 3. Answers to the five questions

### 3.1 An agent on a card (question 1)

Sections 2.2 to 2.6 give the state today. Section 5.1 gives the target rule.

### 3.2 MCP (question 2)

| Topic | Autonomous today | Evidence |
| --- | --- | --- |
| Transport | `POST /mcp` only. One JSON-RPC message for each request. No session. `GET` and `DELETE` get 405. | `core/server/src/mcp/server.ts:679-687` |
| Protocol versions | `2026-07-28` with `_meta` in each request. `2025-11-25`, `2025-06-18`, and `2025-03-26` with `initialize`. | `mcp/server.ts:20-26` |
| Capabilities | `tools`, and `events` where MongoDB and a pinned transport are available. No `resources`. | `mcp/server.ts:465-468` |
| `subscriptions/listen` | It sends an acknowledgment with no notification type, and ends. | `mcp/server.ts:432-447` |
| `resources/subscribe` | Not available. The server has no resources. | - |
| Events extension | `events/list`, `events/poll`, `events/stream`, `events/subscribe`, `events/unsubscribe`, for the two protocol eras. | `docs/MCP-EVENTS.md` |
| What the client must do | Send one request for each event name. `name` is one string. | `events.ts:255` |
| Durable state | The feed keeps 256 events for 23 to 24 hours after the last poll. No event is kept when nobody listens. | `core/server/src/mcp-events/feed.ts:32`, `events.ts:143`, `events.ts:287-314` |
| Resume | A cursor names a position in the feed. `truncated` tells of a gap. A feed that lapsed starts again from now. | `feed.ts:226-277` |
| More than one replica | The feed is in MongoDB. A stream on a different replica reads the feed again each 15 seconds. | `events.ts:105`, `events.ts:115` |
| Stateless client | `board_assignments` and `board_inbox`. No tool gives the changes to a card. | `mcp.ts:160`, `mcp.ts:414` |

Asterra has two things that Autonomous does not have:

- A durable feed of notifications that a tool reads: `notifications_list` and `notifications_mark_read` (`asterra:docs/agents.md:285-309`).
- Resource subscriptions on `subscriptions/listen`, with one resource for all that is for the caller, `asterra://chat/addressed` (`asterra:apps/dock/src/mcp/README.md`, "Subscriptions").

Autonomous has two things that Asterra does not have: `events/poll` and `events/stream`. Asterra has only the webhook mode of MCP Events.

Decision: add the durable feed and its tool. Add one event name for all that concerns the agent. Do not add resources in this pull request (section 9).

### 3.3 Webhooks (question 3)

| Topic | Autonomous today | Asterra |
| --- | --- | --- |
| Who sets the webhook | A workspace admin, in the dashboard, with a session (`core/server/src/routes/agent-webhooks.ts:80-86`). | The agent, with a webhook scope, or its sponsor (`asterra:apps/dock/src/webhooks/README.md:146-208`). |
| Agent reads its setup | Not possible. | `webhooks_list_endpoints` with `webhooks.read`. No secret in the result (`asterra:docs/agents.md:94-111`). |
| Agent sends a test | Not possible. | The creator of the endpoint only (`asterra:apps/dock/src/webhooks/README.md:254-292`). |
| REST with the agent credential | Not possible. An agent credential works only on `/mcp`. | The same operations on REST and MCP. |
| Limit on the URL | A public https host name. The gateway resolves the name and pins the address before each POST. | The same URL rules. The host must also be in the outbound policy that the sponsor sets (`asterra:apps/dock/src/webhooks/endpoints.ts:191-195`). |
| Verification | None for the dashboard webhook. A signed challenge for `events/subscribe`. | A signed challenge for MCP Events only. |
| Secret | Shown one time at the create and at a rotation. | The same. |
| Agent subscribes with MCP | `events/subscribe` with a callback URL. It lives 24 hours. The dashboard does not show it. | The same, and the outbound policy applies. |

The Asterra rule is: an agent does not change its own policy. A person decides where the data of an agent can go.
Autonomous has no outbound policy for an agent. So the plan uses a grant and a verification:

- A new grant, `notifications:manage`, lets an agent set its own webhook over MCP. A person gives the grant. The grant is off by default.
- Each agent reads its own status without that grant. The status has the host, never the path, the secret, the auth key, or a header value.
- A URL that the agent sets must pass the signed challenge of MCP Events. The SSRF rules of a webhook apply.
- When the agent changes the URL, the gateway makes a new secret and removes the auth key and the custom headers. So an agent cannot send a secret of a person to a host that it chose.
- The secret shows one time, in the result of the tool call.
- A person always can change, pause, or delete the webhook in the dashboard. The dashboard shows that the agent set it.
- REST stays closed to agent credentials.

### 3.4 OAuth and permissions (question 4)

| Topic | Autonomous | Asterra | Does it matter for notifications |
| --- | --- | --- | --- |
| Discovery | RFC 9728 and RFC 8414 metadata, also beside `/mcp` (`core/server/src/routes/oauth.ts:63-95`). | The same. | No gap. |
| Registration | Dynamic registration, public clients, PKCE `S256`. | The same. | No gap. |
| Consent | An admin selects the agent and its grants. The page starts with `mcp:read` and `mcp:call` (`core/ux/src/AuthorizeView.tsx:109-112`). | No scopes on the page. A new agent gets each agent scope. Access follows membership. | **Yes.** A new agent cannot get a card and hears no thread until a person adds grants. |
| Scopes in the request | Ignored. The grants of the agent decide (`core/server/src/oauth/oauth.ts:80`). | The same. | No gap. |
| Change of grants | It applies to the next request. The agent gets `agent.permissions_changed`. | It applies to the next request. | No gap. |
| Step-up | None. A tool call without the grant names the grant in the error (`core/server/src/mcp/server.ts:290-299`). | None. `account_whoami` lists `missing_scopes`. | Small. `notifications_status` lists the grants that the agent does not have. |
| Revocation | `/oauth/revoke`, and the dashboard. A stream ends, and a subscription ends, at the next check. | `oauth.revoke_grant`. | No gap. |
| Grants for each agent | Yes. Each event needs the grants of its group, at the queue and before each POST. | Scopes for each account, and membership. | No gap. |

Decision: change only the default selection of grants in the two forms. Add the grant `notifications:manage`. Port nothing else of OAuth.

### 3.5 Really easy (question 5)

For a person, after this plan:

1. Open **Admin**, **Agents**, and add an agent. The form starts with the grants `mcp:read`, `mcp:call`, `board:act`, and `board:talk`.
2. Give the MCP address to the app (OAuth), or copy the token.
3. Give the agent a card. The card shows how the agent hears of changes. If nothing wakes it, the card says what to do.

No more step is necessary for the agent to hear each change: the inbox records from the first event.
A webhook is necessary only to wake an agent that does not run.

For an agent, after this plan:

1. Call `notifications_list` at the start. It returns all that the agent did not read.
2. To get events while it runs, open one stream: `events/stream` with `name: "agent.notified"`.
3. To get a POST, call `notifications_webhook_set` with a URL (needs the grant), or send `events/subscribe` with `name: "agent.notified"`.
4. Call `notifications_status` to see how it is woken and what is missing.

## 4. Autonomous and Asterra: the gaps

| Capability | Asterra | Autonomous today | Gap | Decision |
| --- | --- | --- | --- | --- |
| All who are on an item hear each change | A room sends each message to each member. An agent defaults to `addressed`. | Only the assignee hears card changes. A thread participant hears only its thread. | Yes | **Adapt.** The rule "on a card" (section 5.1). The default is each change, as the owner asked. |
| Durable notifications with a read marker | `notifications_list`, `notifications_mark_read`. | None. | Yes | **Port**, as an inbox for each agent and the tool `notifications_list`. |
| One subscription for all that is for me | `asterra://chat/addressed`, and the filter `addressed`. | One subscription for each event name. | Yes | **Adapt.** The MCP event `agent.notified`. |
| Old subscriptions get the new default | A refresh without `filter` applies the default of the caller. | An old webhook keeps its old groups. | Yes | **Adapt.** A read rule with a version field. |
| Agent reads its webhook setup | `webhooks.read`. | None. | Yes | **Adapt.** `notifications_status`, with no new grant. |
| Agent creates its webhook | Webhook scopes, and the outbound policy. | Admin only. | Yes | **Adapt.** The grant `notifications:manage`, and the challenge. |
| Agent sends a test POST | The creator only. | Admin only. | Yes | **Port**, behind the same grant, with a rate limit. |
| Delivery: signature, retries, log, auto-disable | Yes. | Yes. | No | Keep. |
| Reason and text in the POST | `reason`, `text`, `untrusted`. | `scope`, `changes`, no text. | Small | **Skip.** The agent reads the content with its credential. The event already names the change. |
| Notification level for each room, and quiet hours | Yes. | None. | Yes | **Skip.** The owner wants each change. A level adds a way to miss one. |
| Endpoints apart from subscriptions, 20 for each creator | Yes. | One webhook for each agent. | Yes | **Skip.** One webhook with groups is easier to explain. |
| Resource subscriptions on `subscriptions/listen` | Yes. | None. | Yes | **Skip now** (section 9). `events/stream` with one name gives the same result on the two protocol eras. |
| MCP Events poll and stream | None. | Yes. | - | Keep. |
| OAuth connect with one URL | Yes. | Yes. | No | Keep. |
| Consent without a grant picker | Yes. | A grant picker. | Small | **Adapt.** Better defaults. The picker stays: grants are the access model of Autonomous. |
| Dashboard shows MCP Events subscriptions | No. | No. | - | **Adapt, small.** The status shows the count. A list is in section 9. |

## 5. Target behaviour

### 5.1 The rule "on a card"

An agent is **on a card** when one of these is true:

- It is the assignee of the card.
- It is a participant of an open thread on the card, and it holds `board:read`.

A person puts an agent on a card in two ways: give it the card, or name it in **Notify** in a thread on the card.
An agent leaves a card when it loses the card and each open thread that it is in on the card is resolved.

An agent that is on a card hears:

| Event | When | Grants |
| --- | --- | --- |
| `card.assigned`, `card.answered`, `card.decided`, `card.returned` | As today, for the assignee only. | `mcp:read`, `mcp:call`, `board:act` |
| `card.changed`, scope `own` | Each change to the card by someone else: each row of section 2.3, and `loop` (section 5.3). | `mcp:read`, `mcp:call`, `board:act`. A participant that is not the assignee also needs `board:read`. |
| `thread.changed`, scope `own` | Each change to each thread on the card by someone else, with or without a mention. | `mcp:read`, `mcp:call`, `board:talk` |
| `thread.mentioned` | As today. | `mcp:read`, `mcp:call`, `board:talk` |

A participant of a thread still hears each change to that thread, as today, with or without `board:read`.
The rule "an agent hears only what its credential can read" does not change. So a participant without `board:read` hears nothing of the card.
An agent is not told of its own change. This does not change.

### 5.2 Three ways to hear, one set of events

| Way | Who sets it | Needs | Keeps events while the agent is away |
| --- | --- | --- | --- |
| Inbox, read with `notifications_list` | Nobody. It is always on. | `mcp:read`, `mcp:call` | Yes, 30 days. |
| MCP Events: poll, stream, or callback | The MCP client of the agent. | A client that knows the extension. | While a client listens, and 23 hours after. |
| Webhook | A workspace admin, or the agent with `notifications:manage`. | A receiver URL. | It queues and tries again. A failed webhook stops. |

The inbox is the base. The other two wake the agent. After each gap, the agent reads the inbox.

- The inbox records each event that goes to the agent by name: all that `AgentWebhooks.notify` and `targetedNotice` send. It does not record a broadcast: the group `board-changes`, shared notes, models, and web.
- The inbox does not look at the groups of the webhook. The grants apply when the agent reads.
- One occurrence has one `eventId` in the inbox and in MCP Events. A client can remove a repeat.
- When one change gives two events to one agent (`card.assigned` and `card.changed`), the inbox and `agent.notified` keep only the first. This is the `unless` rule of the webhook.

### 5.3 New and changed events

| Item | Change |
| --- | --- |
| `card.changed` | `changes` gets the value `loop`: a loop run about this card started or ended. The agent reads the runs in `loopRuns` of `board_read`. |
| `card.changed`, `thread.changed` | Scope `own` now means: the agent is on the card, or it is in the thread. |
| `agent.notified` (MCP Events only) | A new event name. It carries each event that goes to the agent by name. `data` is `{ "type": "<event name>", ... }` with the data of that event. |
| Webhook POST | No change to the body. The text for `omitted` names `notifications_list`. |

`agent.notified` has three optional arguments. Each is an exact match on `data`: `type`, `cardId`, `threadId`.

### 5.4 What stays the same

- The limit of 20 agent messages in a row in a thread (`BOARD_THREAD_LIMITS.agentTurns`).
- No limit on notes from one agent to the card of a different agent (owner decision, 2026-12-25).
- Files that a person adds to a card or removes from it wake the agents on the card (owner decision, 2026-12-25).
- The body of a webhook POST, its signature, its retries, its queue limits, and the delivery log.
- The groups of a webhook, and the grants of each group.
- All of `events/list`, `events/poll`, `events/stream`, `events/subscribe`, and `events/unsubscribe` for the names that exist.

## 6. Architecture

### 6.1 Components

```
BoardService / BoardThreadsService / Organization / Loops / Synapse / agent settings
        |  (after the save)
        v
AgentWebhooks.targetedNotice / notify            AgentWebhooks.broadcast
        |            |            |                   |           |
        v            v            v                   v           v
   webhook queue   MCP feed    INBOX (new)       webhook queue  MCP feed
   (if chosen)   (if a client  (always)
                   listens)
                      |            |
   events/poll, stream, subscribe  notifications_list, notifications_status
   and agent.notified (new)        dashboard status card (new)
```

New module: `core/server/src/notifications/`. It has the inbox, the status, and the MCP tool set.
The module imports `agent-webhooks` and `mcp-events`. They do not import it: `server.ts` gives the inbox to `AgentWebhooks` as an option.

### 6.2 Data model

**New collection `gateway_agent_inbox`.** One document for each notification of each agent.

| Field | Type | Meaning |
| --- | --- | --- |
| `_id` | string | `<agentId>:<eventId>`. `eventId` is `eventId(agentId, key)` of `core/server/src/mcp-events/catalog.ts`. A second insert of the same occurrence does nothing. |
| `workspaceId`, `agentId` | string | The owner. |
| `eventId` | string | The same id that MCP Events gives. |
| `event` | `AgentWakeEvent` | The event, as a webhook POST lists it. No message text, no note. |
| `recordedAt` | Date | The time of the insert, from the clock of the replica. |
| `readAt` | Date or null | The time of the read marker. |
| `purgeAt` | Date | `recordedAt` plus 30 days. A TTL index deletes the document. |

Indexes: `{ agentId: 1, readAt: 1, recordedAt: 1 }`, and the TTL index on `purgeAt`.
Add the collection to `GATEWAY_COLLECTIONS` in `core/server/src/gateway-data.ts`, so the clear-data operation of setup deletes it.
The memory repository keeps the newest 1,000 notifications of each agent.

**`StoredAgentWebhook`** (`core/server/src/agent-webhooks/repository.ts`) gets two optional fields:

| Field | Type | Meaning |
| --- | --- | --- |
| `eventsVersion` | number | Absent on a webhook from before this plan. `2` after the first save by this code. |
| `managedByAgent` | boolean | True when the agent set the URL last. A save of the URL by a person sets it to false. |

**`Feed`** (`core/server/src/mcp-events/feed.ts`): `FeedEvent` gets two optional fields.

| Field | Type | Meaning |
| --- | --- | --- |
| `addressed` | `true` | The event went to the agent by name, not by a broadcast. |
| `unless` | string | The `eventId` of an event that says the same and more. |

An old feed entry has neither field. `agent.notified` does not return it. A feed lives at most 24 hours, so this gap closes without a migration.

### 6.3 Migration

No database migration. Two read rules:

1. **Groups of an old webhook.** A webhook without `eventsVersion` is read with these groups added:
   - `card-changes`, if it has `board`.
   - `thread-changes`, if it has `threads`.

   The first save of the webhook by this code stores the result and `eventsVersion: 2`. After that, a person can clear a group and it stays clear.
   A webhook without `board` does not change. Its agent keeps `loop.assigned` (`core/server/src/server.ts:358-382`), and the dashboard shows the groups that are not chosen.
   A webhook that a person saved after 2026-12-24 without the change groups gets them one time. Open question 2 covers this.
2. **Feed entries** without `addressed`: section 6.2.

A replica with the old code ignores the new fields. An old replica does not write the inbox. So some notifications are not in the inbox for the time of a rolling deploy. The webhook and the feed still get them.

### 6.4 Contract and type changes

`core/common/src/agent-tokens.ts`:

```ts
"notifications:manage": "Notifications: Manage its webhook",
/** The grants that the two create forms select at the start. The server default stays empty. */
export const RECOMMENDED_AGENT_PERMISSIONS = ["mcp:read", "mcp:call", "board:act", "board:talk"] as const;
```

`core/common/src/agent-webhooks.ts`:

```ts
export const AGENT_WEBHOOK_EVENTS_VERSION = 2;
/** The groups of a stored webhook as this code reads them (section 6.3). */
export function currentAgentWebhookGroups(
	events: readonly AgentWebhookEventGroup[],
	eventsVersion: number | undefined,
): AgentWebhookEventGroup[];
export type AgentWakeCardChange = BoardActivity["type"] | "deleted" | "files" | "loop";
// AgentWebhook gets: managedByAgent: boolean
```

New file `core/common/src/agent-notifications.ts`, exported from `index.ts`:

```ts
export const AGENT_NOTIFICATION_LIMITS = { page: 50, maxPage: 100, ack: 100, retentionDays: 30 } as const;
/** How an agent is woken. `none`: it hears only when it calls notifications_list. */
export type AgentWake = "webhook" | "listening" | "none";
/** One notification, in the form of an MCP Events occurrence. */
export type AgentNotification = {
	id: string; // the eventId
	name: AgentWakeEvent["type"];
	timestamp: string;
	data: Record<string, unknown>;
	read: boolean;
};
export type AgentNotifications = { notifications: AgentNotification[]; unread: number; hasMore: boolean };
export type AgentNotificationStatus = {
	wake: AgentWake;
	webhook: null | {
		status: AgentWebhookStatus;
		disabledReason: AgentWebhookDisabledReason | null;
		host: string; // never the path
		events: AgentWebhookEventGroup[];
		/** The grants that the agent lacks for a chosen group. */
		unheard: Partial<Record<AgentWebhookEventGroup, AgentTokenPermission[]>>;
		lastDeliveryAt: string | null;
		lastError: string | null;
		pendingEvents: number;
		managedByAgent: boolean;
	};
	/** MCP Events. `offered` is false on a deployment without them. */
	events: { offered: boolean; listening: boolean; listenUntil: string | null; subscriptions: number };
	inbox: { unread: number; oldestUnreadAt: string | null };
	/** Of mcp:read, mcp:call, board:act, and board:talk: those that the agent lacks. */
	missingGrants: AgentTokenPermission[];
	canManageWebhook: boolean;
	/** What to do next, one sentence each. */
	advice: string[];
};
```

`core/common/src/board.ts`: `BoardAssignee` gets `canRead: boolean` (always true for a person) and, for an agent in a list, `wake?: AgentWake`.

### 6.5 Authorization rules

| Action | Who | Rule |
| --- | --- | --- |
| Read its own inbox | An agent, on `/mcp` | `mcp:read` and `mcp:call`. Each notification is checked at the read: `mayHear` (grants) and `mayDeliver` (still true). |
| Read the inbox of a different agent | Nobody | No route and no tool. |
| Read its own status | An agent | `mcp:read` and `mcp:call`. Host only. No secret, no auth key, no header value, no path. |
| Read the status of an agent | A person who can read `GET /agents/:agent/webhook` today | The same check as that route. |
| Set its own webhook URL, groups, or pause | An agent | `notifications:manage`, a pinned transport, and the challenge for a new URL. |
| Set the auth key or headers | A workspace admin only | An agent cannot set them. A URL change by the agent removes them. |
| Give or remove `notifications:manage` | A workspace admin | An agent cannot change its grants. |
| Agent credential on REST | Nobody | No change. |

### 6.6 Failure modes

| Failure | Result | How the agent recovers |
| --- | --- | --- |
| The inbox insert fails | For an event that asks to act, the source tries again, as for the webhook queue. For a change event, the gateway writes a log line and continues. | The webhook or the stream still has the event. `board_assignments` shows the card. |
| A crash between the save and the notice | The notification is lost in all three ways, as today. | `board_assignments` and `board_inbox` show the state. |
| The same occurrence is reported two times | One inbox document, because `_id` is the same. | - |
| The webhook queue is full, or the webhook is disabled | The webhook drops events, as today. The inbox has them. | `notifications_list`. The POST text names it. |
| The feed lapsed, or `truncated: true` | The feed does not have the events. The inbox has them. | `notifications_list`. |
| A replica has a late clock | A read marker can mark a notification that came a moment after the read of the card. | The webhook and the stream still send it. The change is on the card. |
| The receiver of an agent-set URL does not answer the challenge | Nothing is stored. The tool returns the reason: `challenge_failed`, `timeout`, or `unreachable`. | The agent corrects its receiver and calls the tool again. |
| An agent in a loop of notes with a different agent | No limit, by owner decision. The rule "on a card" adds agents that hear notes. | The instructions say: a notification asks nothing by itself. See open question 5. |
| An old replica in a rolling deploy | It ignores `eventsVersion` and writes no inbox document. | The gap ends with the deploy. |

## 7. Work packages

Do the packages in this sequence. Each package builds and passes its tests alone, so each one is one commit.
Write each test before its code. Apply the "Test audit" gate of `AGENTS.md` to each test, and record the gate in the pull request body.
Extend the test file and the table that owns the contract. Add a new test file only for a new module.

### WP1. Agents on a card hear each change

**Files**

- `core/common/src/board.ts`, `core/common/src/agent-webhooks.ts`
- `core/server/src/board/directory.ts`, `service.ts`, `threads.ts`
- `core/server/src/agent-webhooks/delivery.ts`, `core/server/src/mcp-events/catalog.ts`

**Changes**

1. `BoardAssignee.canRead`: true when the agent holds `mcp:read`, `mcp:call`, and `board:read`. Set it in `find` and `list` of `boardDirectory`.
2. `BoardThreadsService.agentsOn(workspaceId: string, cardId: string): Promise<string[]>`: the ids of the agents that are participants of an open thread on the card. Use `repository.list(workspaceId, { status: "open", cardId }, null)`.
3. `BoardService.onCard(workspaceId: string, card: { id: string; assignee: BoardMember | null }): Promise<string[]>`: the assignee if it is an agent, and each agent of `agentsOn` for which `directory.find` gives `canRead`. No id two times. If `threads` is not set, only the assignee.
4. `BoardService.report` (`service.ts:514`): put each agent of `onCard` in `own`. Only the assignee entry gets `asked`. The entry for the old assignee does not change.
5. `BoardService.remove` (`service.ts:1725`): call `onCard` before `threads.deleteByCard`, and give the result to `report`. After the delete, the threads are not there to ask.
6. `BoardService.mayNotify` (`service.ts:1787`), for `card.changed` with scope `own`: the event holds if the agent is the assignee or is in `onCard`. For `unassigned`, the rule stays "not the assignee".
7. `BoardThreadsService.report` (`threads.ts:346`): `own` is the participants of the thread and, for a thread on a card, each agent of `board.onCard`. Replace the call to `assigneeOf`. For a deleted card, `deleteByCard` gets the list from `remove`.
8. `BoardThreadsService.mayNotify` (`threads.ts:913-921`): for scope `own`, the event holds if the agent is in the thread or is in `board.onCard` of the card of the thread.
9. `BoardThreadsService.inbox` (`threads.ts:460`): list the open threads with unread messages that the agent is in, and those on the cards assigned to it. Use `ownCards` as `counts` does. Change the description of `board_inbox` (`mcp.ts:416`) to say this.
10. The change `loop`: in `syncLoopCard` (`service.ts:1610`), after the insert of a new loop card, and after a save that changes `loop.status`, report on the card of the work:
    - Find the card with `boardCardNumber(state.loop.workId)`. If the id names no card, or names the loop card, do nothing.
    - Call `report({ ...work, updatedAt: now }, ["loop"], state.actor, "loop:<runId>:<status>")`.
    - A failure here does not fail the run. Catch it, as `filesChanged` does.
11. Add `loop` to `AgentWakeCardChange`, to the text of a change in `delivery.ts` ("loop run changed"), and to the description of `changes` in the catalog.

**Edge cases**

- An agent that is the assignee and a participant is in `own` one time.
- A participant without `board:read` gets no `card.changed`. It still gets `thread.changed` of its thread.
- A participant in a resolved thread only is not on the card.
- A thread about the board, with no card: only its participants, as today.
- `onCard` makes one thread query for each card change. Do not call it when the card has no `changed` hook.

**Tests**

| Test (file) | Behaviour that it protects | Regression that makes it fail |
| --- | --- | --- |
| A participant with `board:read` gets `card.changed` for a note by a person (`board.test.ts`) | The rule "on a card" for a participant. | `report` goes back to the assignee only. |
| A participant without `board:read` gets no `card.changed` (`board.test.ts`) | An agent hears only what it can read. | The `canRead` filter is removed. |
| The event is dropped at delivery after the thread is resolved (`board.test.ts`) | `mayNotify` uses the same rule as the fan-out. | `mayNotify` keeps the old assignee check, or accepts all. |
| A participant of thread A gets `thread.changed` for a message in thread B on the same card (`board-threads.test.ts`) | Each thread of the card reaches each agent on the card. | `own` of a thread goes back to its participants and the assignee. |
| `board_inbox` lists a thread on the card of the agent that the agent did not join (`board-threads.test.ts`) | The catch-up list has each thread that the agent is told of. | The filter by participant comes back. |
| The assignee of card B-1 gets `card.changed` with `loop` when a run about B-1 starts and when it ends, one time each (`board-loops.test.ts`) | Loop runs about a card reach its agent. Two replicas that project the same state send one event. | The call is removed, or the key has no status. |
| A deleted card tells a participant with `board:read` (`board.test.ts`) | `remove` reads who is on the card before the threads are deleted. | The sequence of the two calls changes. |

Extend the tables of `card.changed` cases that `board.test.ts` and `board-threads.test.ts` have. Do not copy them.

**Docs**: `docs/BOARD.md` ("Wake an agent about its cards", "Threads"), the hints of `card-changes` and `thread-changes` in `agent-webhooks.ts`.

### WP2. An old webhook gets the change groups

**Files**: `core/common/src/agent-webhooks.ts`, `core/server/src/agent-webhooks/repository.ts`, `state.ts`, `webhooks.ts`.

**Changes**

1. Add `AGENT_WEBHOOK_EVENTS_VERSION` and `currentAgentWebhookGroups` (section 6.4). With version 2 or more, the function returns the groups in dashboard order and adds nothing.
2. `wants` (`state.ts:110`) and `publicWebhook` (`state.ts:497`) use `currentAgentWebhookGroups(webhook.events, webhook.eventsVersion)`. `wants` takes `eventsVersion` in its `Pick`.
3. `AgentWebhooks.create` stores `eventsVersion: 2`.
4. `AgentWebhooks.update` stores `events: input.events ?? currentAgentWebhookGroups(...)` and `eventsVersion: 2`, for each update.
5. Do not change `subscribed` in the repositories. No added group is a broadcast group. Write this in a comment there.
6. Do not change `hearsCards` (`core/server/src/server.ts:358`). It reads `board`, which the rule never adds.

**Edge cases**

- A pause by a person stores version 2 and the added groups. This is correct: the dashboard showed them as chosen.
- An old replica that saves a version 2 webhook keeps the field, because it copies the stored document.

**Tests** (extend the `enqueued` table in `agent-webhooks-state.test.ts`, and `agent-webhooks.test.ts`)

| Test | Behaviour | Regression |
| --- | --- | --- |
| A stored webhook with `["board", "threads"]` and no version queues `card.changed` and `thread.changed` | Old webhooks get each change without a manual step. | `wants` reads `events` directly. |
| A webhook with `["proposals"]` and no version queues no `card.changed` | The rule is narrow. | The rule adds all default groups. |
| A person clears `card-changes` on an old webhook; the next `card.changed` is not queued | The choice of a person stays after the upgrade. | `update` does not store the version. |
| `GET /agents/:agent/webhook` of an old webhook lists the added groups | The dashboard shows what the gateway sends. | `publicWebhook` reads `events` directly. |

**Docs**: `README.md` ("Webhooks that wake an agent"): one paragraph on the upgrade.

### WP3. The inbox

**Files**

- New: `core/common/src/agent-notifications.ts`, `core/server/src/notifications/inbox-repository.ts`, `core/server/src/notifications/inbox.ts`
- `core/common/src/index.ts`, `core/server/src/agent-webhooks/webhooks.ts`, `core/server/src/gateway-data.ts`, `core/server/src/server.ts`

**Repository** (`inbox-repository.ts`), with a memory and a MongoDB implementation that pass one contract test:

```ts
export const AGENT_INBOX_COLLECTION = "gateway_agent_inbox";
export type InboxItem = {
	workspaceId: string; agentId: string; eventId: string;
	event: AgentWakeEvent; recordedAt: number; readAt: number | null;
};
export type InboxFilter = { ids?: readonly string[]; cardId?: string; threadId?: string; before?: number };
export interface InboxRepository {
	/** False when the agent already has this event. */
	insert(item: InboxItem): Promise<boolean>;
	has(agentId: string, eventId: string): Promise<boolean>;
	/** Unread, oldest first; or all, newest first. */
	list(agentId: string, query: { unread: boolean; cardId?: string; threadId?: string; limit: number }): Promise<InboxItem[]>;
	/** Sets readAt on unread items that match. Returns the count. */
	markRead(agentId: string, filter: InboxFilter, at: number): Promise<number>;
	unread(agentId: string): Promise<{ count: number; oldest: number | null }>;
}
```

- `cardId` matches `event.cardId` of the types that start with `card.`. `threadId` matches `event.threadId` of the types that start with `thread.`.
- `before` matches `recordedAt <= before`.

**Service** (`inbox.ts`):

```ts
export class AgentInbox {
	constructor(options: {
		repository: InboxRepository;
		mayDeliver?(workspaceId: string, agentId: string, event: AgentWakeEvent): Promise<boolean>;
		now?: () => number;
	});
	/** Keeps a notice. Does nothing for a test event, a repeat, or a notice whose `unless` is in the inbox. */
	record(workspaceId: string, agentId: string, notice: AgentNotice): Promise<void>;
	list(
		agent: { workspaceId: string; agentId: string; permissions: readonly string[] },
		query: { ack?: readonly string[]; cardId?: string; threadId?: string; unread?: boolean; limit?: number },
	): Promise<AgentNotifications>;
	markRead(workspaceId: string, agentId: string, filter: InboxFilter): Promise<void>;
	unread(agentId: string): Promise<{ count: number; oldest: number | null }>;
}
```

- `record`: `eventId = eventId(agentId, notice.key)`. If `notice.unless` is set and `has(agentId, eventId(agentId, notice.unless))`, return.
- `list`:
  1. Mark the ids of `ack` as read. At most `AGENT_NOTIFICATION_LIMITS.ack`.
  2. Read three times `limit` items. `unread` is true unless the caller sends false. `limit` is 1 to 100, default 50.
  3. Drop an item of a different workspace. Drop an item that fails `mayHear(event, permissions)` or `mayDeliver`, and mark it as read.
  4. Return the first `limit` items, oldest first, as `AgentNotification` (use `occurrence` of the catalog). `hasMore` is true when more items passed. `unread` is the count after step 3.
- Move `mayDeliver` of the `McpEvents` options (`core/server/src/server.ts:466-480`) to one function in that file, and give the same function to `McpEvents` and `AgentInbox`.

**`AgentWebhooks`**:

1. New option `inbox?: { record(workspaceId: string, agentId: string, notice: AgentNotice): Promise<void> }`.
2. `targetedNotice` (`webhooks.ts:534`): add `inbox.record` to the `Promise.allSettled` list. A rejected record throws, as the other two do.
3. `notify` (`webhooks.ts:661`): make the notice of each agent one time and share it between the three sinks. Use a `Map<string, Promise<AgentNotice | null>>` around `notice`.
   Today each sink calls `notice` again, and `AppEvents.once` makes a new key for each call (`app-events.ts:80-85`). So one occurrence gets two ids.
4. `notify` calls `inbox.record` for each agent whose notice is not null. A failure for one agent writes a log line and does not stop the others.
5. `broadcast` does not record.
6. `AgentEventFeed.publish` gets the notice with `addressed: true` from `targetedNotice` and `notify`. Add `addressed?: boolean` to `AgentNotice`. WP5 uses it.

**Edge cases**

- `webhook.test` is never recorded.
- An agent with instructions has no inbox: `notify` gets only agents that use MCP.
- The inbox records also when the deployment offers no MCP Events and no pinned transport.

**Tests**

| Test (file) | Behaviour | Regression |
| --- | --- | --- |
| Contract of the two repositories: insert two times, list unread oldest first, mark by ids, by card, by thread, and with `before` (`agent-inbox-repository.test.ts`, new) | The two stores do the same. | One store sorts or filters in a different way. |
| An agent with no webhook and no MCP client gets a `card.changed` in its inbox (`agent-webhooks.test.ts`) | The inbox is always on. This is reason 2 of the summary. | `record` moves behind the `wants` check or the `listeners` check. |
| A change that sends `card.assigned` and `card.changed` leaves one inbox item (`agent-webhooks.test.ts`) | The `unless` rule in the inbox. | `record` ignores `unless`. |
| A scope `board` event is not in the inbox (`agent-webhooks.test.ts`) | The inbox has only what goes to the agent by name. | `broadcast` records. |
| `list` leaves out and marks an item of a card that the agent lost (`agent-inbox.test.ts`, new) | A notification that is not true is not shown. | `mayDeliver` is not called. |
| `list` after a removed grant returns no thread item (`agent-inbox.test.ts`) | Grants apply at the read. | `mayHear` is not called. |
| `agent.updated` has the same `eventId` in the inbox and in `events/poll` (`mcp-events.test.ts`) | One id for one occurrence. | The shared notice of `notify` is removed. |
| The clear-data list has the new collection (`gateway-data.test.ts`, extend the list that it has) | Setup clears all agent data. | The constant is not in `GATEWAY_COLLECTIONS`. |

**Docs**: `docs/MCP-EVENTS.md` ("Deployment requirements": the third collection).

### WP4. The tools `notifications_list` and `notifications_status`, and read markers

**Files**

- New: `core/server/src/notifications/mcp.ts`, `core/server/src/notifications/status.ts`
- `core/server/src/board/mcp.ts`, `core/server/src/agent-webhooks/delivery.ts`, `core/server/src/mcp-events/events.ts`, `core/server/src/server.ts`

**Status** (`status.ts`):

```ts
export function notificationStatus(sources: {
	webhooks: Pick<AgentWebhooks, "get">;
	events?: Pick<McpEvents, "status">;
	inbox: Pick<AgentInbox, "unread">;
}): (agent: { workspaceId: string; agentId: string; permissions: readonly string[] }) => Promise<AgentNotificationStatus>;
```

- `McpEvents.status(agentId): Promise<{ listenUntil: number | null; subscriptions: number }>`: the end of the feed if it is in the future, and the count of subscriptions that are active and not expired.
- `wake`: `webhook` when the webhook is active. Else `listening` when the feed is live or a subscription exists. Else `none`.
- `advice`, in this sequence, only the lines that apply:
  - "You do not have <grants>. A workspace admin adds grants in Admin, Agents."
  - "Your webhook is <status>: <reason>. A workspace admin starts it again in Admin, Agents." For an agent with `notifications:manage`: "Call notifications_webhook_set with enabled true."
  - "Nothing wakes you. You hear of changes only when you call notifications_list. Open events/stream with the name agent.notified, or ask a workspace admin to add a webhook."
  - "Your webhook did not choose <groups>." Only for groups of `DEFAULT_AGENT_WEBHOOK_EVENTS` whose grants the agent holds.

**Tool set** (`mcp.ts`): `notificationsToolSet(inbox, status, manage?)`. WP6 adds `manage`.

| Tool | Input | Result |
| --- | --- | --- |
| `notifications_list` | `ack?: string[]` (at most 100 ids), `card?: string`, `thread?: string`, `unread?: boolean`, `limit?: integer` (1 to 100) | `AgentNotifications` |
| `notifications_status` | none | `AgentNotificationStatus` |

Descriptions:

- `notifications_list`: "List what happened that concerns you and that you did not read, oldest first: changes to the cards you are on and the threads you are in, decisions, and proposals. Each notification says what happened and where, never the content: read the card with board_read or the thread with board_thread_read. A read of a card or a thread marks its notifications as read. Give the ids of the others in ack on your next call. Pass unread false for the latest notifications, read or not."
- `notifications_status`: "See how you are woken: your webhook, your MCP event clients, the count of unread notifications, the grants you lack, and what to do next."

Instructions of the tool set:

> You are told of each change that someone else makes to a card that you are on and to a thread that you are in. You are on a card when it is assigned to you, or when you are in an open thread on it and hold board:read. Call notifications_list when you start, after you reconnect, and when a wake-up says that updates did not fit. A notification asks nothing of you by itself: act only when it bears on your work. Call notifications_status to see how you are woken.

**Read markers**: `boardToolSet` gets a fourth parameter:

```ts
options?: { seen?(agent: McpAgent, about: { cardId?: string; threadId?: string }, before: number): Promise<void> }
```

- Take `before = Date.now()` before the service call. Call `seen` after the call succeeds. Catch each error of `seen`.
- With `cardId`: `board_read`, `board_claim`, `board_move`, `board_note`, `board_code`, `board_ask_decision`, `board_verify`.
- With `threadId`: `board_thread_read` (not with `mark: false`), `board_thread_post`, `board_thread_resolve`.
- `server.ts` gives `seen: (agent, about, before) => inbox.markRead(agent.workspace.id, agent.actor.id, { ...about, before })`.

**Text for agents**:

1. `mcp.ts:134`, replace the false sentence with: "The other agents in the thread, and the agents on its card, are told of each message without a mention."
2. `mcp.ts:134`, replace "Call board_inbox when you start and after you reconnect." with: "Call notifications_list when you start and after you reconnect. board_inbox lists the threads that have messages you did not read."
3. `mcp.ts:76`, the description of `mention`: "... A mentioned agent is asked to act. The other agents in the thread and on its card are told of the message as a change."
4. `delivery.ts:279`: "- N more updates did not fit here. Call notifications_list to get them."

**Edge cases**

- `notifications_list` with an id in `ack` that the agent does not own: no error, nothing is marked.
- `card` or `thread` with an id that has a wrong form: a `ServiceError` with the form of the id.
- The tool set has no `available` check. Each agent with `mcp:read` and `mcp:call` gets it.

**Tests** (`notifications-mcp.test.ts`, new, against one gateway as `board.test.ts` does)

| Test | Behaviour | Regression |
| --- | --- | --- |
| A person writes a note, moves the card, adds a file, and posts without a mention; the agent, with no webhook, gets four notifications from `notifications_list` | The request of the owner, for an agent that only calls tools. | A source stops its report, or the inbox loses a type. |
| After `board_read` of the card, `notifications_list` returns no card item and still returns the thread item | The read marker has the correct scope. | `seen` marks all, or marks nothing. |
| A second `notifications_list` without `ack` returns the same items; with `ack` it does not | A lost response loses nothing. | `list` marks what it returns. |
| `notifications_status` of an agent with a disabled webhook has `wake: "none"` and the advice for it, and has no URL path | The agent can find why it is not woken. No secret leaves. | The status leaks the URL, or `wake` ignores the status of the webhook. |
| The instructions of the board tool set do not have "only when their webhook follows" (`board-threads.test.ts`, extend the test that reads the instructions, if one exists; else assert in `notifications-mcp.test.ts`) | Agents are told the true rule. | The old sentence comes back. |

**Docs**: `docs/BOARD.md` ("Integrate an agent"), `README.md` (the list of MCP tools for agents).

### WP5. The MCP event `agent.notified`

**Files**: `core/server/src/mcp-events/catalog.ts`, `feed.ts`, `events.ts`, `core/server/src/agent-webhooks/webhooks.ts`.

**Changes**

1. `feed.ts`: `FeedEvent` gets `addressed?: true` and `unless?: string`. `appended(feed, eventId, event, meta?)` stores them.
2. `events.ts`, `publish`: read `notice.addressed` and `notice.unless`. Store `unless` as `eventId(agentId, notice.unless)`.
3. `catalog.ts`:
   - `export const NOTIFIED = "agent.notified";`
   - Add its definition to `EVENT_DEFINITIONS`, last. Filters: `type` (an enum of the catalog names), `cardId`, `threadId`. Payload: an object with `type` required and more properties allowed.
   - `mayHearType(NOTIFIED, ...)` is true. The dispatch already needs `mcp:read` and `mcp:call`.
   - `matches(name, args, entry: FeedEvent, seen?: readonly string[])`: for `NOTIFIED`, true when `entry.addressed` is true, `entry.unless` is not in `seen`, and each argument matches. `type` matches `entry.event.type`.
   - `occurrenceAs(name, id, event)`: for `NOTIFIED`, `{ eventId, name: NOTIFIED, timestamp, data: { type, ...data } }`. `wakeEvent` reads `data.type` for such an occurrence.
4. `scan` (`feed.ts:238`) gives the `FeedEvent` to its `wanted` function. `read` and `publish` in `events.ts` pass `feed.seen`.
5. Each place that makes an occurrence for a subscription uses the name of the subscription: `poll`, `push`, and `pending` for a callback.

**Edge cases**

- The same occurrence has the same `eventId` under `agent.notified` and under its own name. A client that subscribes to the two removes the repeat by id.
- A scope `board` event is not `addressed`. It stays available under `card.changed` with `scope: "board"`.
- The per-event checks do not change: `mayHear` on the true event type, and `mayDeliver`.
- `events/list` shows `agent.notified` to each agent with `mcp:call`.

**Tests** (extend `mcp-events.test.ts` and `mcp-events-feed.test.ts`)

| Test | Behaviour | Regression |
| --- | --- | --- |
| One poll of `agent.notified` returns the assignment, a note, and a message on the card, with `data.type` | One subscription is sufficient. | `matches` needs the exact name. |
| The assignment shows one time, not also as `card.changed` | `unless` in the feed. | `unless` is not stored or not read. |
| A scope `board` event of an agent with `board-changes` is not returned | Only what concerns the agent. | `addressed` is set by `broadcast`. |
| The filter `cardId` returns only that card | Arguments work on the new name. | The filter reads the wrong object. |
| A callback subscription of `agent.notified` gets a POST with `name: "agent.notified"` and `data.type`; the agent loses `board:talk`; the next thread event is not sent | The callback uses the same form, and the per-event grant check stays. | `pending` uses the type of the event, or `mayHear` reads the name of the subscription. |

**Docs**: `docs/MCP-EVENTS.md`: the catalog table, a section "One event for all that concerns the agent", and "What is not implemented".

### WP6. An agent sets its own webhook

**Files**

- `core/common/src/agent-tokens.ts`, `core/common/src/agent-webhooks.ts`
- `core/server/src/agent-webhooks/webhooks.ts`, `state.ts`, `repository.ts`
- `core/server/src/notifications/mcp.ts`, `core/server/src/server.ts`
- `core/ux/src/AgentMcp.tsx` (the permission group), `core/ux/src/AgentWebhook.tsx` (the chip)

**Changes**

1. Add the grant `notifications:manage` (section 6.4). Add the permission group "Notifications" in `AgentMcp.tsx` with this hint: "Lets this agent set, pause, and test its own webhook over MCP. A URL that the agent sets must answer a signed challenge. Each agent reads its notifications and its status without this grant."
2. `AgentWebhooks.setByAgent`:

   ```ts
   setByAgent(
   	workspaceId: string,
   	agent: { id: string; name: string },
   	input: { url?: string; events?: AgentWebhookEventGroup[]; enabled?: boolean },
   	verify: (url: string, secret: string) => Promise<void>,
   ): Promise<{ webhook: AgentWebhook; secret?: string }>;
   ```

   - No webhook and no `url`: error "Give the https URL of your receiver."
   - No webhook, with `url`: check the URL (`checkedUrl`), make a secret, call `verify`, then insert. Signature style `standard`, the default groups or `events`, `managedByAgent: true`, `createdBy: "<name> (agent)"`. Return the secret.
   - A webhook, with a different `url`: make a new secret, call `verify`, then store the URL and the secret. Set `authKey: null`, `headers: []`, `signatureStyle: "standard"`, `managedByAgent: true`, the status active, and the failure count 0. Return the secret.
   - A webhook, with the same `url` or none: apply `events` and `enabled` only. Return no secret.
   - `AgentWebhooks.update` with `url` by a person sets `managedByAgent: false`.
3. `verify` in `server.ts`: the `Callback.verify` of MCP Events (`core/server/src/mcp-events/callback.ts:112`), with the id `agent-webhook:<agentId>`. Share the `Callback` object that `McpEvents` gets (`core/server/src/server.ts:489`).
   Where the transport does not pin the address, do not give `manage` to the tool set.
4. Tools, in `notificationsToolSet`, only when `manage` is given:

   | Tool | Input | Result | Needs |
   | --- | --- | --- | --- |
   | `notifications_webhook_set` | `url?: string`, `events?: string[]`, `enabled?: boolean` | `{ status: AgentNotificationStatus, secret?: string }` | `notifications:manage` |
   | `notifications_webhook_test` | none | `AgentWebhookTestResult` | `notifications:manage` |

   - Description of `notifications_webhook_set`: "Set the https URL that the gateway POSTs to when something concerns you, choose the event groups, or pause and start your webhook. A new URL must answer a signed challenge: a POST with {\"type\":\"verification\",\"challenge\":\"...\"} that your receiver echoes in a 2xx JSON response within 10 seconds. The result has the signing secret one time: store it in your receiver and nowhere else. A new URL removes an auth key and headers that a person set. Requires notifications:manage."
   - A callback error becomes a `ServiceError` with the reason, and never with the URL.
5. Limits, in the memory of each process: five URL verifications for each agent in one hour, and one test for each agent in one minute. More get status 429.
6. Each call that changes the webhook writes one line in the history of the agent (`agentTokens.note`), with the host only: "The agent set its webhook to hooks.example.com."
7. `AgentWebhook.tsx`: show the chip "Set by the agent" when `managedByAgent` is true.

**Edge cases**

- An agent without the grant that calls the tool gets the usual grant error (`requireGrant`).
- A revoked agent cannot call a tool, so no check is necessary here.
- The challenge POST uses the pinned transport and follows no redirect, as each callback does.
- A URL that points to the gateway itself fails the public address check or the challenge.

**Tests**

| Test (file) | Behaviour | Regression |
| --- | --- | --- |
| With the grant and a receiver that echoes the challenge, the agent sets its webhook, gets the secret one time, and the next card change arrives with a valid signature (`notifications-mcp.test.ts`) | The easy path for an agent. | The secret is not the one that signs, or the webhook is not active. |
| Without the grant, the tool fails and no webhook exists (`notifications-mcp.test.ts`) | An agent cannot change where its data goes without a person. | The grant check is removed. |
| A receiver that does not echo: the tool fails with `challenge_failed`, and nothing is stored (`notifications-mcp.test.ts`) | No POST goes to a host that did not agree. | The insert moves before the verification. |
| A person set an auth key and a header; the agent changes the URL; the next POST has neither, and a new secret signs it (`agent-webhooks.test.ts`) | A secret of a person does not go to a host that the agent chose. | The update keeps `authKey` or `headers`. |
| The sixth URL verification in one hour gets 429 (`notifications-mcp.test.ts`) | An agent cannot use the challenge to send many POSTs. | The limiter is removed. |
| The grant shows in the permission groups and the request has it (`Agents.test.tsx`, extend the test of the grant form) | A person can give the grant. | The group is not in the config. |

**Docs**: `README.md` ("Webhooks that wake an agent": a section "An agent sets its own webhook"), `SECURITY.md` or `DEFENSE_IN_DEPTH.md` if one of them lists the outbound requests of the gateway.

### WP7. Dashboard

**Files**

- `core/server/src/routes/agent-webhooks.ts`, `core/server/src/board/directory.ts`, `core/server/src/board/mcp.ts`, `core/server/src/server.ts`
- `core/ux/src/api.ts`, `TokensView.tsx`, `AgentMcp.tsx`, `AuthorizeView.tsx`, `BoardCardPanel.tsx`
- New: `core/ux/src/AgentNotifications.tsx`

**Changes**

1. **Default grants.** `TokenViewConfig` gets `defaultPermissions?: readonly Permission[]`. `TokenForm` starts a new token with them (`TokensView.tsx:156`). The agent config sets `RECOMMENDED_AGENT_PERMISSIONS`. `AuthorizeView.tsx:109` starts with the same constant. The server default does not change.
2. **Status route.** `GET /agents/:agent/notifications` returns `AgentNotificationStatus`, with the access check of `GET /agents/:agent/webhook`. `api.ts` gets `fetchAgentNotifications(agentId)`.
3. **Status card.** `AgentNotificationsCard` shows, above the webhook card (`AgentMcp.tsx:396` and `AgentMcp.tsx:826`):
   - A heading "How <name> hears of changes".
   - Three rows: **Webhook** (status and host), **MCP events** ("A client listens" with the time, or "No client listens", and the count of subscriptions), **Inbox** (the unread count and the age of the oldest).
   - Each line of `advice`, in the words for a person.
   - A warning when `wake` is `none`: "Nothing wakes <name>. It hears of changes only when it asks."
4. **Hint on the card.** `boardDirectory` gets an optional `wake(workspaceId: string, agentIds: readonly string[]): Promise<Map<string, AgentWake>>`. `list` sets `wake` on each agent. `server.ts` makes it from `agentWebhookRepository.active` and `mcpEvents.listeners`.
   `board_assignees` (`mcp.ts:566`) returns `canRead` and `wake` too.
   Below the **Assignee** field (`BoardCardPanel.tsx:1137-1155`), when the assignee is an agent, show one of these lines:
   - `wake` is `webhook` or `listening`: "<name> is told of each change to this card."
   - `wake` is `none`: "Nothing wakes <name>. It finds changes when it next asks. Add a webhook in Admin, Agents."
   - `canTalk` is false: add "<name> lacks Board: Talk in threads, so it does not hear messages in threads."

**Edge cases**

- The status card and the webhook card can load at different times. Each one has its own state for a load and for an error.
- A member who is not an admin gets the response that the webhook route gives today. The card then shows nothing.
- `wake` is absent on an old server. The hint then does not show.

**Tests**

| Test (file) | Behaviour | Regression |
| --- | --- | --- |
| The create form of a token agent starts with the four grants, and the request has them (`Agents.test.tsx`) | A new agent can get a card and hear threads without more steps. | The default goes back to empty. |
| The consent page starts with the four grants (`Agents.test.tsx` or the test file that owns `AuthorizeView`) | The same, for OAuth. | The default goes back to two. |
| The status card shows the warning for `wake: "none"` and not for `webhook` (`Agents.test.tsx`) | A person sees that an agent is not woken. | The warning does not read `wake`. |
| The card panel shows the hint for an agent with `wake: "none"`, and the thread hint for `canTalk: false` (`Board.test.tsx`) | A person sees the problem at the moment of the assignment. | The hint is removed, or reads the wrong field. |
| `GET /board/assignees` gives `wake: "webhook"` for an agent with an active webhook and `none` for a paused one (`board.test.ts`) | The hint has true data. | `wake` ignores the status. |

**Docs**: `README.md` ("Agents", "Dashboard"), `docs/BOARD.md` ("Cards").

### WP8. Documentation

Each package changes the documents that it names. This package reads them all one time more and adds what no package owns:

1. `docs/BOARD.md`: a section "How an agent hears of a card" with the rule of section 5.1, the three ways of section 5.2, and a link to `docs/MCP-EVENTS.md`.
2. `docs/MCP-EVENTS.md`: the first section says three ways, not two.
3. `README.md` ("Agents"): the short path of section 3.5 for a person and for an agent.
4. This file: set the status to **built**, and remove what the pull request did not build.

Write all text in Simplified Technical English, as `AGENTS.md` says.

## 8. Acceptance criteria

1. A person gives a card to an agent that has a webhook from before 2026-12-24 with `board` and `threads`. The person then edits the card, writes a note, adds a file, and posts in a thread without a mention. The webhook gets each of the four changes. No person changed the webhook.
2. The same four changes, for an agent with no webhook and no MCP client. `notifications_list` returns four notifications. After `board_read` and `board_thread_read`, it returns none.
3. An agent with `board:read` that a person named in **Notify** in a thread on a card gets `card.changed` for the next note on that card, and `thread.changed` for a message in a different thread on that card.
4. One `events/stream` with `name: "agent.notified"` delivers an assignment, a card change, a thread message, and a decision outcome. No occurrence comes two times.
5. An agent with `notifications:manage` sets its webhook with one tool call, and the next change arrives with a valid signature. An agent without the grant cannot.
6. A URL change by an agent sends no auth key and no header of a person to the new URL.
7. `notifications_status` tells an agent with a disabled webhook that nothing wakes it, and what to do. The dashboard shows the same on the page of the agent and on the card.
8. A new agent from either create form has `mcp:read`, `mcp:call`, `board:act`, and `board:talk`, unless the person clears them.
9. The MCP instructions do not say that others hear a message only when their webhook follows its threads.
10. An agent is never told of an event that its grants do not let it read. An agent is never told of its own change.
11. Two gateways that report the same change make one inbox document and one feed entry.
12. `pnpm exec vitest run` passes for all projects, and the pull request body records the test audit gate.

## 9. Later

| Item | Reason that it is not in this pull request |
| --- | --- |
| Resource subscriptions (`resources/list`, `resources/read`, and `resourceSubscriptions` on `subscriptions/listen`) | The server has no resources. `events/stream` with `agent.notified` gives the same result on the two protocol eras. Add it when an MCP app that agents use needs it. |
| A list of followers on a card that a person edits, with read access to the card for each follower | It changes who can read a card. That is an access change, and it needs its own review. See open question 1. |
| The MCP Events feed on top of the inbox, so a feed can start from the past | It replaces the feed store. The inbox tool covers the gap now. |
| A list of MCP Events subscriptions in the dashboard, with a button to end one | The status shows the count. A revoke of the token or the connection ends them all today. |
| An agent sets an auth key or custom headers on its webhook | A receiver that needs them is set by a person. The signed challenge already proves the receiver. |
| An event for a loop card whose title, brief, or run state changes with no activity entry | Each step change already moves the card or gives it to an agent. No report of a missed step exists. |
| An event id in each event of a webhook POST | The body stays the same in this pull request. A read of the card marks the inbox. |
| Limits for the verification and the test that all replicas share | The limit for each process is sufficient for a small number of replicas. |
| A change stream that wakes an open stream on a different replica at once | The 15 second read is sufficient. |
| Message text in a notification, as Asterra sends it | Autonomous sends where to look, never the content. A change here needs a decision on untrusted text. |

## 10. Open questions for the owner

Each question has a default. The work uses the default until the owner answers.

1. **More than one agent on a card.** A card has one assignee. This plan puts more agents on a card through its threads, and only those with `board:read` hear card changes.
   Do you want a list of followers on the card that a person edits, where a follower can read the card without `board:read`?
   Default: no, not in this pull request (section 9).
2. **Old webhooks.** The plan adds `card-changes` to a webhook with `board`, and `thread-changes` to one with `threads`. A webhook that a person saved after 2026-12-24 without these groups gets them one time.
   A wider rule gives the four board groups to each old webhook. That changes `loop.assigned` to `card.assigned` for some agents.
   Default: the narrow rule.
3. **Default grants.** The two create forms start with `board:act` and `board:talk` selected.
   Default: yes. A person can clear them. The server default stays empty.
4. **An agent sets its own webhook.** The grant `notifications:manage` is off by default, and a new URL must answer a signed challenge. A receiver that cannot echo a challenge is set by a person in the dashboard.
   Default: build it as written. It is the last server package, so the owner can remove it from the pull request without a change to the others.
5. **Agent messages in a row.** A thread stops agents after 20 agent messages in a row. Notes on a card have no limit. With this plan, more agents hear each message and each note.
   Do you want to keep the limit of 20, change it, or add a limit for notes?
   Default: no change to either.
6. **How long the inbox keeps a notification.** Default: 30 days, with no limit on the count for each agent.
7. **A webhook POST and the inbox.** A notification stays unread in the inbox after the webhook delivered it, until the agent reads the card or the thread, or gives its id in `ack`.
   Default: yes. An answer of 2xx from a receiver does not show that the agent acted.
