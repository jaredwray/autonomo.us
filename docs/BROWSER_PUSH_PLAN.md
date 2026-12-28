# Browser push plan

Status: **built**.

The work is different from the plan in these points:

- A sweep sends each retry: every 30 seconds on Node, every minute on the container. No process holds a timer, so the delays of section 8 are minimums.
- The new stores have no `close()`. They share the MongoDB connection of the server.
- The lease and the size of a sweep are constants in `people/notifier.ts`, not in `PUSH_LIMITS`. `PUSH_LIMITS.payloadBytes` does not exist, because each name has a limit of 80 characters.
- The server has one test option for time, `now`.
- A notice also ends when six attempts end without a result, as when the process stops in each one.
- The client has no `loadPush`. `syncPush()` reads the status itself, and only for a browser that has a subscription or had one.
- The page registers `sw.js` when the person turns notifications on and when it must subscribe again. A browser looks for a new `sw.js` itself.
- `App.tsx` calls `turnOffPush()` before `signOut()`. `api.ts` does not, because `push.ts` imports it.
- A browser that lost its subscription subscribes again at the next load, if the permission is still granted.
- The removal of a person from the team deletes their subscriptions and settings. Section 7.3 had no hook for this.
- `queue.takeSound` replaces `queue.sentSince`. It is one atomic write to `gateway_person_sounds`, so two notices that are sent at the same time make one sound.
- A later change added these events: `card.review`, `thread.replied`, `decision.unassigned`, `budget.used_up` and `agent.token_expiring`. `thread.replied` has its own group, `threads`, which is off until the person turns it on.
- A later change added a list in the dashboard, `GET /v1/notifications`. `gateway_person_notices` thus has a record for each person, with or without a browser that is on. A record with the status `listed` is never sent. The gateway keeps each record for 30 days, not 7.
- The card shows its state and the result of a test in one status line.

This plan gives people notifications outside the dashboard. The first channel is browser push (Web Push).
An engineer writes the code from this plan. A different engineer does the review.

The owner made this request:

- Today only agents get notifications. People see a change only when they open the dashboard.
- Browser push is the first channel for people.
- It must be really easy to turn on, and it must be robust.
- It must leave room for email and Slack. Do not build them now. (The owner later decided against both.)
- Build the smallest version that works end to end.

File references use the form `path:line`. Paths without a prefix are below `core/server/src/`.

## 1. Summary of the decisions

| # | Subject | Decision |
| --- | --- | --- |
| 1 | Events | Five events: a question on a card, a card assigned to the person, a mention, a decision for the person, a Synapse proposal for admins. |
| 2 | Preferences | Two groups, `direct` and `admin`. Both are on by default. One document for each person. |
| 3 | Payload | Names, ids and titles only. No message text. A hash route as the link. One tag for each object. |
| 4 | Protocol | Our own module of about 150 lines on `node:crypto`. No new package. The gateway makes the VAPID key and stores it in MongoDB. |
| 5 | Subscription | One subscription for each session. The server sends only while the session is live. |
| 6 | Delivery | A small durable queue with leases, four retries, and `Retry-After`. The operation that causes a notice never waits for it. |
| 7 | Service worker | `core/ux/public/sw.js`, plain JavaScript, scope `/`, no `fetch` handler. It always shows a notification. |
| 8 | iOS | A web app manifest and four PNG icons. The page tells the person to add the app to the Home Screen. |
| 9 | REST API | Six routes below `/v1/push`. Only a signed-in person can call them. |
| 10 | Dashboard | One card in Profile settings with one button. One hint on the Overview page. |
| 11 | Deployments | Node and the container send push. The retained Worker does not. |

## 2. How the code works today

### 2.1 Notifications go only to agents

- `AgentWebhooks.targetedNotice` sends each notice to the webhook, the MCP feed and the inbox of one agent (`agent-webhooks/webhooks.ts:669`).
- The board wakes only agents. `Wake` has an `agentId` (`board/service.ts:312`), and `wake` calls `notify` for agents (`board/service.ts:626`).
- A thread tells only the mentioned agents. `notify` drops each mention of a person (`board/threads.ts:407`).
- The organization drops each notice whose recipient is not an agent (`organization/organization.ts:118`).
- Synapse reports a proposal only when a person decides it (`server.ts:1092`). It reports nothing when an agent files one (`synapse/synapse.ts:2080`).
- `docs/AGENT_NOTIFICATIONS_PLAN.md:31` says that people get no notifications outside the dashboard.

### 2.2 What we use again

| Part | Where | Use |
| --- | --- | --- |
| Pinned HTTPS transport | `agent-webhooks/delivery.ts:408` | It connects to the checked address (`:412`) and verifies TLS by host name (`:432`). It follows no redirect. |
| SSRF guard | `web/url-guard.ts:94` | `resolvePublicAddress` refuses a host with a private address. |
| URL rule | `core/common/src/agent-webhooks.ts:567` | `agentWebhookUrlProblem`: https, default port, a public host name, no credentials. |
| `Retry-After` | `agent-webhooks/delivery.ts:528` | `retryAfterMs` reads seconds or an HTTP date. |
| Background pattern | `agent-webhooks/webhooks.ts:913`, `:927`, `:1286`, `:1308`, `:1316` | `track`, `schedule`, `sweep`, `idle`, `close`. |
| Sweep and drain | `server.ts:1227`, `:1236`, `:1266` | The interval, `settle`/`sweep`, and `stopBackground`. |
| Key that marks a thing as told | `notifications/reminders.ts` | The same idea: a duplicate key error means "told already". |
| Sessions | `auth/accounts.ts:69`, `:215`, `:916` | A session is a hash in the user document. It lives 14 days (`:40`). A person has at most 10 (`:63`). |
| Session-only routes | `auth/access.ts:612` | An `instance` rule without `token` refuses each API token. |
| Deep links | `core/ux/src/board-route.ts:9`, `core/ux/src/synapse-route.ts:11` | Hash routes for a card, a thread, a decision, and the proposals. |

### 2.3 Facts that shape the design

- The dashboard sends the session token in the `Authorization` header and keeps it in `localStorage` (`core/ux/src/api.ts:189`). There are no cookies. A service worker cannot read `localStorage`.
- Sign-out removes one session (`auth/accounts.ts:936`). A password change keeps only the current session (`:991`). A password reset removes all sessions (`:1203`). Removal of a member deletes the user document (`:1212`).
- There is no "disabled" state for a member. A member is in the team or is not.
- The team model says of the sign-in address: "No email is ever sent to it" (`core/common/src/team.ts:20`). We keep that rule.
- The retained Worker uses `fetch` (`worker.ts:43`). `fetch` cannot pin the address (`agent-webhooks/delivery.ts:476`). MCP Events are off there for that reason (`server.ts:553`).
- The container has no timers (`start.ts:36`). An alarm drains started work (`container-worker.ts:102`). A cron sweeps the durable queues each minute (`container-worker.ts:158`, `wrangler.jsonc:41`).
- `WebhookRequest.body` is a string (`agent-webhooks/delivery.ts:385`). Web Push sends bytes.
- The dashboard has only `favicon.png` (32 x 32) and `favicon.svg` in `core/ux/public/`.

## 3. Events (decision 1)

### 3.1 The first list

A person gets a notice only for these five events.

| Type | Group | When | Who gets it |
| --- | --- | --- | --- |
| `card.question` | `direct` | An agent moves its card to Needs you with a question (`board/service.ts:1282`). | The people of the card (see 3.2). |
| `card.assigned` | `direct` | A card gets a person as its assignee: at creation (`board/service.ts:1043`), by an edit (`:1104`), or by a loop run (`:1674`). | That person. |
| `thread.mentioned` | `direct` | A message in a board thread mentions a person (`board/threads.ts:402`). | Each mentioned person. |
| `decision.assigned` | `direct` | The organization assigns a decision case to a person (`organization/organization.ts:147`). | That person. |
| `proposal.waiting` | `admin` | An agent files a Synapse proposal (`synapse/synapse.ts:2080`). | The admins of that workspace. |

### 3.2 The people of a card

A question on a card is for these people, by name:

1. The person who made the card (`createdBy`, when its kind is `user`).
2. The person who last assigned the card to the agent that asks. Read the card activity from the newest entry. Take the first entry of type `assigned` whose `assignee` is that agent and whose `by` is a person.

If the card has no such person, the notice goes to the workspace admins. Its group is then `admin`.
Reason: a question with no reader stops the agent, and nobody knows.

### 3.3 Never their own action

- `card.assigned`: skip the notice when the assignee made the change.
- `thread.mentioned`: `mentions` drops the author already (`board/threads.ts:252`).
- `decision.assigned`: skip the notice when the requester is the assignee.
- `proposal.waiting`: skip the author when the author is a person.
- `card.question`: the author is always an agent.

`PeopleNotifier.tell` does this check a second time. It drops a notice whose `by` is the recipient.

### 3.4 The check just before the send

The notifier checks each notice again when it claims it from the queue. It drops a notice that does not hold.

For each notice:

1. The workspace exists and is not archived.
2. The person is a member of the workspace (`AccountStore.workspaceMember`, `auth/accounts.ts:1359`).
3. For a notice sent by role: the person is an admin of the workspace now.
4. The person did not mute the group.

Then, by type:

| Type | It holds while |
| --- | --- |
| `card.question` | The card exists, is in Needs you, and its `question.at` is the `at` of the notice. |
| `card.assigned` | The card exists, the person is its assignee, and it is not in Done. |
| `thread.mentioned` | The thread exists and is open, and the read cursor of the person is below `seq`. |
| `decision.assigned` | `OrganizationService.mayNotify` is true for the person (`organization/organization.ts:203`). |
| `proposal.waiting` | The proposal has the status `pending`. |

The channel then checks the session of each subscription (section 7.3).

### 3.5 Candidates that we leave out

| Candidate | Reason |
| --- | --- |
| A card moved to In review | It is not urgent. The Overview page shows it. It is the first candidate for a later list. |
| A reply in a thread without a mention | An agent can write 20 messages in a row. A mention is the request to act. |
| `decision.outcome` for a person who asked | The card shows the outcome. |
| A decision case in triage | It needs a new role notice in the case outbox. Add it later. |
| A budget with no money left, an agent token near its end, a stopped webhook | Admin events of the second list. Their hooks exist in `app-events.ts` and `notifications/watch.ts`. |
| Flags, overdue commitments, finished videos, web requests of a bot | The dashboard shows them. They are not urgent for a named person. |
| Team changes, sign-in from a new browser | Security notices belong to email, which does not exist. |

## 4. Groups and preferences (decision 2)

```ts
// core/common/src/person-notices.ts
export const PERSON_NOTICE_GROUPS = {
	direct: "What concerns you by name",
	admin: "What waits for a workspace admin",
} as const;
export type PersonNoticeGroup = keyof typeof PERSON_NOTICE_GROUPS;
```

- A preference belongs to a person, not to a browser. A later channel uses the same preference.
- The default is: both groups are on. The store keeps only the muted groups. A new group is thus on for each person.
- Collection `gateway_person_settings`: `{ _id: <user id>, muted: PersonNoticeGroup[], updatedAt: string }`.
- The dashboard shows one checkbox, and only to a person who is an admin of a workspace. It mutes or unmutes `admin`.
- There is no switch for `direct`. A person who does not want it turns notifications off.

## 5. Payload (decision 3)

### 5.1 Types

```ts
// core/common/src/person-notices.ts
import type { BoardActor } from "./board.js";
import type { SynapseProposalAction } from "./synapse.js";

/** One thing that a person must hear of. It has names and ids, and no message text. */
export type PersonNotice =
	| { type: "card.question"; at: string; cardId: string; revision: number; title: string; by: BoardActor }
	| { type: "card.assigned"; at: string; cardId: string; revision: number; title: string; by: BoardActor }
	| {
			type: "thread.mentioned";
			at: string;
			threadId: string;
			cardId: string | null;
			subject: string;
			seq: number;
			by: BoardActor;
	  }
	| { type: "decision.assigned"; at: string; caseId: string; cardId: string | null; by: BoardActor }
	| {
			type: "proposal.waiting";
			at: string;
			proposalId: string;
			action: SynapseProposalAction;
			title: string;
			by: BoardActor;
	  };

/** What a channel shows. `url` is a hash route of the dashboard. */
export type PersonMessage = {
	title: string;
	body: string;
	tag: string;
	url: string;
	urgency: "high" | "normal";
};
```

`by` of `decision.assigned` is the requester of the case.

### 5.2 The text, the link and the tag

`people/message.ts` exports `personMessage(workspaceId: string, notice: PersonNotice): PersonMessage`.
It cuts each name, title and subject to 80 characters with the same rule as `line` (`agent-webhooks/delivery.ts:87`).
`<ws>` is the workspace id.

| Type | `title` | `body` | `url` | `tag` | `urgency` |
| --- | --- | --- | --- | --- | --- |
| `card.question` | `B-12 needs you` | `Scout asks a question on "Fix the login page".` | `#/w/<ws>/board/B-12` | `card:<ws>:B-12` | `high` |
| `card.assigned` | `B-12 is assigned to you` | `Ada assigned you "Fix the login page".` | `#/w/<ws>/board/B-12` | `card:<ws>:B-12` | `high` |
| `thread.mentioned`, on a card | `Scout mentioned you` | `In the thread "Release plan" on B-12.` | `#/w/<ws>/board/B-12/threads/T-7` | `thread:<ws>:T-7` | `high` |
| `thread.mentioned`, on the board | `Scout mentioned you` | `In the thread "Release plan" on the board.` | `#/w/<ws>/board` | `thread:<ws>:T-7` | `high` |
| `decision.assigned`, from a card | `A decision waits for you` | `Scout asks you to decide on B-12.` | `#/w/<ws>/board/decisions/cases/<case id>` | `case:<case id>` | `high` |
| `decision.assigned`, other | `A decision waits for you` | `Scout asks you to decide.` | `#/w/<ws>/board/decisions/cases/<case id>` | `case:<case id>` | `high` |
| `proposal.waiting` | `A proposal waits for an admin` | `Scout proposes to update "Ada Lovelace" in Synapse.` | `#/w/<ws>/synapse/proposals` | `proposals:<ws>` | `normal` |
| The test | `Test from autonomo.us` | `Notifications work on this browser.` | `#/profile` | `test` | `high` |

Rules:

- A lock screen shows `title` and `body`. They never contain a question, a message, a note body, a reason, an email address, or a token.
- A card title and a thread subject are names. The webhook text uses the same rule (`agent-webhooks/delivery.ts:201`).
- The link is only a hash route. The service worker adds it to its own scope. The server never sends an origin.
- A new notice with the same tag replaces the old one on the screen.

### 5.3 The JSON that the service worker gets

```json
{ "v": 1, "title": "…", "body": "…", "tag": "…", "url": "#/…", "renotify": true }
```

- `renotify` is `false` when the person got a notice with the same tag in the last 60 seconds. The browser then replaces the text and makes no sound. This rule limits a burst.
- The plaintext has a limit of 3000 bytes (`PUSH_LIMITS.payloadBytes`). The longest message is below 600 bytes.

### 5.4 The headers of the push request

| Header | Value |
| --- | --- |
| `TTL` | `86400` (24 hours). `60` for the test. |
| `Urgency` | `high` or `normal`, from the message. |
| `Topic` | The first 32 characters of the base64url SHA-256 of the tag. The push service keeps only the newest message of a topic. |
| `Content-Encoding` | `aes128gcm` |
| `Content-Type` | `application/octet-stream` |
| `Authorization` | `vapid t=<JWT>, k=<public key>` |
| `User-Agent` | `autonomo.us-push/1` |

## 6. Web Push protocol (decision 4)

### 6.1 Our own module, no package

Recommendation: write `push/crypto.ts` on `node:crypto`. Do not add the package `web-push`.

| | Own module | `web-push` |
| --- | --- | --- |
| Size | About 150 lines | The package and its dependencies (`asn1.js`, `http_ece`, `jws`, `https-proxy-agent`, `minimist`) |
| Transport | Our pinned transport with the SSRF guard | Its own HTTPS client. It cannot pin the address. |
| Licence | MIT, as the repository | MPL-2.0. Examine the licence before use. |
| Supply chain | Nothing to install | Each install goes through Safe Chain and the 7-day rule in `pnpm-workspace.yaml:11`. |
| Runtime | Node, which sends each push | Node only. |
| Maintenance | Two RFCs that do not change | Releases of a package that we must follow |

`node:crypto` has all the parts: `createECDH("prime256v1")`, `hkdfSync`, `createCipheriv("aes-128-gcm")`, and `sign` with `dsaEncoding: "ieee-p1363"`.
The function was run against the test vector of RFC 8291, Appendix A, on Node 22. It gave the exact bytes of the RFC.
WebCrypto is not necessary: the Worker does not send push (section 8.6).

### 6.2 `push/crypto.ts`

```ts
/** A browser's keys, as `PushSubscription.toJSON()` gives them: base64url. */
export type PushKeys = { p256dh: string; auth: string };
/** base64url: the 65-byte public point, and the 32-byte private scalar. */
export type VapidKeyPair = { publicKey: string; privateKey: string };

export function newVapidKeys(): VapidKeyPair;

/** The `Authorization` header of RFC 8292: `vapid t=<ES256 JWT>, k=<public key>`. */
export function vapidAuthorization(
	keys: VapidKeyPair,
	/** The origin of the push endpoint. */
	audience: string,
	/** An https URL of the operator. */
	subject: string,
	nowMs: number,
): string;

/** One `aes128gcm` record of RFC 8291 for these keys. Throws when the keys are not valid. */
export function encryptPush(keys: PushKeys, plaintext: Uint8Array): Uint8Array;

/** Null, or why these are not the keys of a browser subscription. */
export function pushKeysProblem(keys: PushKeys): string | null;
```

`encryptPush`, step by step:

1. Make a new P-256 key pair (`as`) and a 16-byte salt for each message.
2. `secret = ECDH(as private, p256dh)`.
3. `ikm = HKDF-SHA256(ikm: secret, salt: auth, info: "WebPush: info\0" + p256dh + as public, 32)`.
4. `cek = HKDF-SHA256(ikm, salt, "Content-Encoding: aes128gcm\0", 16)`.
5. `nonce = HKDF-SHA256(ikm, salt, "Content-Encoding: nonce\0", 12)`.
6. Encrypt `plaintext + 0x02` with AES-128-GCM. Add the 16-byte tag.
7. Return `salt (16) + record size 4096 (4, big endian) + 65 (1) + as public (65) + ciphertext`.

`vapidAuthorization`:

- JWT header: `{"typ":"JWT","alg":"ES256"}`.
- Claims: `{ "aud": audience, "exp": now + 12 hours (in seconds), "sub": subject }`.
- Make the private key with `createPrivateKey({ format: "jwk", key: { kty: "EC", crv: "P-256", d, x, y } })`.
- Sign each request. Do not keep a JWT in memory.

`pushKeysProblem` checks that `auth` decodes to 16 bytes, and that `p256dh` decodes to 65 bytes and is a point on the curve. It does a trial `computeSecret`.

### 6.3 The VAPID key

`push/keys.ts`:

```ts
export const PUSH_KEYS_COLLECTION = "gateway_push_keys";
export class VapidKeys {
	constructor(mongo?: MongoConnection, now?: () => number);
	/** The key pair of the gateway. Makes it on the first call. */
	current(): Promise<VapidKeyPair>;
	/** Drops the copy in memory, after setup cleared the data. */
	forget(): void;
}
```

- Document: `{ _id: "vapid", publicKey, privateKey, createdAt }`.
- Creation by many replicas: each replica reads the document. If none exists, it makes a pair and calls `insertOne`. On a duplicate key error it reads the document of the winner.
- Each process keeps the pair in memory for 60 seconds (`PUSH_LIMITS.keyCacheSeconds`). A replica thus sees a new key in one minute.
- The private key is in clear in MongoDB, as the webhook secret is (`agent-webhooks/repository.ts:62`). There is no environment variable. The operator does nothing.
- Memory mode (no `MONGODB_URI`): the pair lives in the process. A restart makes a new pair. Each browser then shows Off (section 7.4), and one click turns it on again.
- Clear data: `GatewayData.clear` deletes the key and the subscriptions (`gateway-data.ts:196`). `clearData` in `server.ts:1002` calls `vapidKeys.forget()` next to `workspaces.forgetDefault()`.
- Subject claim: the origin of `PUBLIC_URL`. Without `PUBLIC_URL`, use the origin that the subscription stored (`publicOrigin` of the request that made it, `server.ts:613`). Never use the address of a person.
- Key rotation: there is no route and no button. The operator deletes the document `vapid`. Each subscription stores the public key that made it (`vapidKey`). The channel skips a subscription with an old key. The dashboard makes a new browser subscription at its next load (section 10.3).

## 7. Subscription model (decision 5)

### 7.1 The record

```ts
// push/subscriptions.ts
export const PUSH_SUBSCRIPTIONS_COLLECTION = "gateway_push_subscriptions";
export type StoredPushSubscription = {
	/** SHA-256 of the endpoint, in hex. One record for each endpoint. */
	_id: string;
	/** The public id that the dashboard uses. A UUID. */
	id: string;
	userId: string;
	/** The hash of the session that owns it (`Session.hash`, auth/accounts.ts:69). */
	sessionId: string;
	/** A secret: whoever has it can send to this browser. */
	endpoint: string;
	p256dh: string;
	auth: string;
	/** The VAPID public key that the browser subscribed with. */
	vapidKey: string;
	/** "Chrome on macOS", from the User-Agent of the request that made it. */
	label: string;
	/** The gateway origin of that request, for the VAPID subject. */
	origin: string;
	createdAt: string;
	seenAt: string;
	lastSentAt: string | null;
	lastError: string | null;
	/** The end of the session plus 30 days. A TTL index deletes the record then. */
	purgeAt: Date;
};

export interface PushSubscriptionRepository {
	readonly persistence: "mongodb" | "memory";
	/** Writes the record. Deletes each other record of the same session. Keeps the newest 10 of the person. */
	put(subscription: StoredPushSubscription): Promise<void>;
	byEndpoint(endpointHash: string): Promise<StoredPushSubscription | null>;
	forUser(userId: string): Promise<StoredPushSubscription[]>;
	forSession(sessionId: string): Promise<StoredPushSubscription | null>;
	/** By public id, only for its owner. */
	remove(userId: string, id: string): Promise<boolean>;
	removeByEndpoint(endpointHash: string): Promise<void>;
	removeUser(userId: string): Promise<void>;
	/** Records how the last send went. */
	sent(endpointHash: string, at: string, error: string | null): Promise<void>;
	close(): Promise<void>;
}
```

Indexes: `{ id: 1 }` unique, `{ sessionId: 1 }` unique, `{ userId: 1 }`, `{ purgeAt: 1 }` with `expireAfterSeconds: 0`.
Write a memory class and a MongoDB class, as `agent-webhooks/repository.ts` does. One contract test runs against both.

### 7.2 Rules

| Case | Behaviour |
| --- | --- |
| Many browsers | Each sign-in is a session. Each session has at most one subscription. A person has at most 10 sessions, thus at most 10 subscriptions. |
| Turn on | The page sends the endpoint and the keys. The server binds the record to the session of the request. If a different person had the endpoint, the server deletes that record. |
| Sign-out in that browser | The page calls `DELETE /v1/push/subscriptions/current`, calls `unsubscribe()` in the browser, and then signs out. |
| Session end or revocation | The record stays. The channel sends nothing to it (section 7.3). |
| Password change | The other sessions end (`auth/accounts.ts:991`). Their subscriptions get nothing. The current browser stays on. |
| Password reset, member removed | No session is live, or no user exists. The channel sends nothing. It deletes the records of a user that does not exist. |
| Membership or role changed | The check before the send drops the notice (section 3.4). |
| The same person signs in again | The page sends the same endpoint. The server binds the record to the new session. No click is necessary. |
| A different person signs in in that browser | The server answers 404 to the page. The page calls `unsubscribe()`. The old endpoint is then dead. |
| The push service answers 404 or 410 | The channel deletes the record. |
| The browser changes the endpoint | The page sends the new endpoint with `previousEndpoint`. The server replaces the record (section 9). |
| A person removes a different browser | The server deletes the record. That browser gets 404 at its next load and turns itself off. |

### 7.3 The session check of the channel

`AccountStore` gets one new method, and `authenticate` returns the session hash:

```ts
/** The live sessions of a person, or null when the account does not exist. */
async sessionsOf(userId: string): Promise<Array<{ id: string; expiresAt: string }> | null>;

async authenticate(token: string): Promise<{ member: TeamMember; expiresAt: string; sessionId: string } | null>;
```

`RequestAuth` of kind `user` gets `sessionId: string` (`auth/access.ts:20`).
Before each send, the channel reads `sessionsOf(userId)`:

- `null`: delete all subscriptions of that user. Send nothing.
- A subscription whose `sessionId` is not in the list: skip it. Do not retry it.
- A subscription whose `vapidKey` is not the current public key: skip it.

This design needs no hook in the sign-out, password and team routes. One read gives the truth at the moment of the send.

### 7.4 Endpoint validation and SSRF

A person supplies the endpoint. Treat it as a hostile URL.

- At registration: `agentWebhookUrlProblem(endpoint)` must return null (`core/common/src/agent-webhooks.ts:567`). On a problem, answer 400 with `That is not a push service address.`
- At registration: `pushKeysProblem(keys)` must return null.
- At each send: `resolvePublicAddress` checks the host, and the pinned transport connects to that address (`agent-webhooks/delivery.ts:412`). The transport follows no redirect. The code never reads the response body.
- There is no list of allowed push services. A new browser must work without a release of the gateway.
- The endpoint is a secret. Send it only in a request body, never in a URL. No response returns it. No log line contains it or the keys. A log line names the subscription by `id`.

## 8. Delivery (decision 6)

### 8.1 Components

```text
board / threads / organization / synapse
        │  tell(workspaceId, to, notice)   returns at once, never throws
        ▼
PeopleNotifier  (people/notifier.ts)   settings, queue, check before the send
        │  send(userId, message, …)
        ▼
PushChannel     (push/channel.ts)      sessions, VAPID, encryption, transport
        ▼
push service of the browser  ──►  service worker  ──►  notification
```

`people/` knows nothing of push. An email or Slack channel is a second `PersonChannel`.
Do not build a list of channels now. `PeopleNotifier` takes one channel.

```ts
// people/notifier.ts
export type PersonChannel = {
	readonly id: "push";
	/** Whether the person has a destination on this channel. */
	reaches(userId: string): Promise<boolean>;
	/** Sends to each destination, or only to `targets` on a retry. */
	send(
		userId: string,
		message: PersonMessage,
		options: { targets: string[] | null; quiet: boolean; signal: AbortSignal },
	): Promise<{ sent: number; retry: string[]; retryAfterMs: number | null }>;
};

export type PeopleNotifierOptions = {
	/** False on a deployment that cannot send. `tell` then does nothing. */
	available: boolean;
	queue: PersonNoticeQueue;
	settings: PersonSettings;
	channel: PersonChannel;
	/** The ids of the admins of a workspace, as they are now. */
	admins(workspaceId: string): Promise<string[]>;
	/** The check of section 3.4. */
	holds(workspaceId: string, userId: string, notice: PersonNotice, via: PersonNoticeGroup): Promise<boolean>;
	timing?: Partial<PeopleTiming>;
	now?: () => number;
	log?: (message: string, details: Record<string, unknown>) => void;
};

export class PeopleNotifier {
	/** Queues a notice for people by name, or for the admins of the workspace. */
	tell(workspaceId: string, to: readonly string[] | "admins", notice: PersonNotice & { key: string }): void;
	sweep(): Promise<void>;
	idle(): Promise<void>;
	close(): Promise<void>;
}
```

### 8.2 The queue

Recommendation: a durable queue. The push service has its own queue, but the gateway must survive a restart and a failed push service.

```ts
// people/queue.ts
export const PERSON_NOTICES_COLLECTION = "gateway_person_notices";
export type StoredPersonNotice = {
	/** `<user id>:<notice key>`. An insert of the same id fails: the person was told already. */
	_id: string;
	userId: string;
	workspaceId: string;
	/** `direct`: by name. `admin`: by role. */
	via: PersonNoticeGroup;
	notice: PersonNotice;
	/** A copy of the message tag, for the burst rule. */
	tag: string;
	status: "queued" | "sent" | "dropped" | "failed";
	createdAt: string;
	/** When the next attempt is due. Null when none is. */
	dueAt: string | null;
	attempts: number;
	leaseId: string | null;
	leaseUntil: string | null;
	/** Subscription ids that still need a send. Null before the first attempt. */
	remaining: string[] | null;
	sentAt: string | null;
	/** `createdAt` plus 7 days. A TTL index deletes the record then. */
	purgeAt: Date;
};

export interface PersonNoticeQueue {
	/** False when the id exists. */
	insert(notice: StoredPersonNotice): Promise<boolean>;
	/** Takes a queued notice that is due and has no live lease. Adds one to `attempts`. */
	claim(id: string, leaseId: string, now: string, leaseUntil: string): Promise<StoredPersonNotice | null>;
	/** Writes the result, only for the holder of the lease. */
	finish(
		id: string,
		leaseId: string,
		change: Pick<StoredPersonNotice, "status" | "dueAt" | "remaining" | "sentAt">,
	): Promise<void>;
	due(now: string, limit: number): Promise<string[]>;
	/** Whether the person got a notice with this tag after `since`. */
	sentSince(userId: string, tag: string, since: string): Promise<boolean>;
	close(): Promise<void>;
}
```

Indexes: `{ status: 1, dueAt: 1 }`, `{ userId: 1, tag: 1, sentAt: 1 }`, `{ purgeAt: 1 }` with `expireAfterSeconds: 0`.
`claim` is one `findOneAndUpdate`. Two replicas cannot claim the same notice.

Dedupe keys (`notice.key`):

| Type | Key |
| --- | --- |
| `card.question` | `card:question:<ws>:<card id>:<revision>` |
| `card.assigned` | `card:assigned:<ws>:<card id>:<revision>` |
| `thread.mentioned` | `thread:mention:<ws>:<thread id>:<seq>` |
| `decision.assigned` | The key of the case notice (`organization/organization.ts:124`) |
| `proposal.waiting` | `proposal:<proposal id>` |

### 8.3 The flow

`tell`, for each recipient, in tracked background work:

1. Drop the notice when `notice.by` is the recipient.
2. For `"admins"`: read `admins(workspaceId)`.
3. Drop the notice when the person muted the group.
4. Drop the notice when `channel.reaches(userId)` is false. Most people have no subscription, so the queue stays small.
5. `queue.insert`. Stop when it returns false.
6. Start `deliver(id)` at once.

`deliver(id)`:

1. `queue.claim`. Stop when it returns null.
2. Run `holds`. On false, finish with `dropped`.
3. `quiet = queue.sentSince(userId, tag, now - 60 s)`.
4. `channel.send(userId, personMessage(…), { targets: remaining, quiet, signal })`.
5. No retry is left: finish with `sent` when a push service accepted one send now or before, else `dropped`.
6. A retry is left and `attempts` is 5: finish with `failed`. Log `people.notice_failed` with the notice id and the count.
7. A retry is left: finish with `queued`, `remaining`, and the next `dueAt`. Start a timer when the delay is at most 60 seconds.

The result of one POST:

| Result | Action |
| --- | --- |
| 2xx | Record `lastSentAt`. Clear `lastError`. |
| 404, 410 | Delete the subscription. |
| 429 | Retry. Wait for `Retry-After`, at least 10 seconds and at most 1 hour (`retryAfterMs`, `agent-webhooks/delivery.ts:528`). |
| 5xx, network error, timeout | Retry. Record `lastError`. |
| Other 4xx, redirect, blocked address | Do not retry. Record `lastError`, such as `http_403`. Keep the subscription. |

Times (`PUSH_LIMITS` in `core/common/src/push.ts`):

| Name | Value |
| --- | --- |
| `retryDelaysSeconds` | `[10, 60, 300, 1800]`, the same as webhooks |
| `timeoutSeconds` | `10` for one POST |
| `leaseSeconds` | `45` |
| `quietSeconds` | `60` |
| `sweepBatch` | `50` |
| `keepDays` | `7` for a queue record |
| `graceDays` | `30` for a subscription after its session ends |

A process that stops in the middle of a send leaves a lease. The sweep claims the notice when the lease ends.
The person can then get the same notice twice. The topic and the tag make the second one replace the first.

### 8.4 When storage fails

- `tell` returns `void` at once. The board, the thread, the organization and Synapse do not wait for it.
- `tell` never throws. Each error goes to `log` as `people.notice_failed`, without an endpoint.
- If the insert into the queue fails, the gateway loses that one notice. The dashboard shows the card, the thread, the case or the proposal as before.
- If the read of the settings or of the subscriptions fails, the gateway loses the notice in the same way.
- If a write after a send fails, the lease ends and the sweep sends again.
- The operation that causes a notice never fails and never waits for a push service.

### 8.5 Connections in `server.ts`

- Make `vapidKeys`, the repositories, `pushChannel` and `people` after `accounts` (`server.ts:315`) and `webhookTransport` (`server.ts:363`).
- `available` is `pushTransport.pinsAddress`.
- The transport is `options.push?.transport ?? webhookTransport`. The resolver is `options.push?.resolver ?? systemResolver`.
- Add to `CreateServerOptions`: `push?: { transport?: WebhookTransport; resolver?: Resolver; timing?: Partial<PeopleTiming> }`, for tests.
- Interval (`server.ts:1227`): add `people.sweep().catch(() => {})`.
- `settle` (`server.ts:1237`): add `await people.idle()`.
- `sweep` (`server.ts:1246`): add `people.sweep()`.
- `stopBackground` (`server.ts:1266`): add `people.close()`.
- `closeAll` (`server.ts:1195`): close the four new stores.
- `gateway-data.ts:64`: add the four new collection names to `GATEWAY_COLLECTIONS`.

The container needs no other change. A request that causes a notice is a POST, so it arms the alarm (`container-worker.ts:96`).
The alarm calls the drain, which calls `settle`. The cron calls `sweep` each minute and sends each retry that is due.

### 8.6 The retained Worker

Browser push is off on the retained Worker (`wrangler.legacy.jsonc`). `GET /v1/push` answers `available: false` there.

- Its `fetch` cannot pin the address of a URL that a person supplies.
- It has no cron. A retry waits for a later request.
- It is the fallback deployment. MCP Events are off there for the same reason.

Do not turn it on. `server.ts` needs no special case: `fetchWebhookTransport` has `pinsAddress: false`.

### 8.7 The transport sends bytes

Add one optional field to `WebhookRequest` (`agent-webhooks/delivery.ts:380`):

```ts
/** A binary body. The transport sends it and ignores `body`. */
bytes?: Uint8Array;
```

- `nodeWebhookTransport`: use `request.bytes ?? request.body` for `content-length` and for `client.end` (`:428`, `:466`).
- `fetchWebhookTransport`: use `request.bytes ?? request.body` as the body.

`push/channel.ts` has its own small `sendPush`. It does not use `post` (`:552`), which signs a webhook.

```ts
export async function sendPush(
	target: Pick<StoredPushSubscription, "endpoint" | "p256dh" | "auth" | "origin">,
	payload: Uint8Array,
	options: {
		vapid: VapidKeyPair;
		subject: string;
		headers: { ttl: number; urgency: "high" | "normal"; topic: string };
		transport: WebhookTransport;
		resolver: Resolver;
		timeoutMs: number;
		now: () => number;
		signal?: AbortSignal;
	},
): Promise<PostResult>;
```

It returns the `PostResult` kinds of `agent-webhooks/delivery.ts:495`. Map 404 to `gone` too.

## 9. REST API (decision 9)

All routes are in `routes/push.ts`. Each one has the rule `{ scope: "instance" }` in `ROUTE_RULES` (`auth/access.ts:174`).
That rule refuses each API token with 403 (`auth/access.ts:612`). Each handler calls `signedInMember` and reads `request.auth.sessionId`.
Each response has `cache-control: no-store`.
CSRF: the session token is a header that the page sets. The browser sends no credential by itself. The CORS allow-list stays as it is. No CSRF token is necessary.

| Route | Body | Answer |
| --- | --- | --- |
| `GET /v1/push` | | `PushStatus` |
| `POST /v1/push/subscriptions` | `PushRegistration` | 201 `PushStatus`. Binds the endpoint to this session. Use it only after a click. |
| `PUT /v1/push/subscriptions/current` | `PushRegistration` and `previousEndpoint?` | 200 `PushStatus`, or 404, or 409. The page calls it at each load. |
| `DELETE /v1/push/subscriptions/:id` | | 204, or 404. `:id` is a UUID of the person, or `current`. `current` always answers 204. |
| `PUT /v1/push/settings` | `{ muted: PersonNoticeGroup[] }` | 200 `PushStatus` |
| `POST /v1/push/test` | | 200 `PushTestResult`, or 409 when this session has no subscription |

```ts
// core/common/src/push.ts
export type PushRegistration = {
	endpoint: string;
	keys: { p256dh: string; auth: string };
	/** The key that the browser subscribed with. 409 when it is not the current key. */
	applicationServerKey: string;
};
export type PushSubscriptionView = {
	id: string;
	label: string;
	/** True for the subscription of the session that asks. */
	current: boolean;
	createdAt: string;
	lastSentAt: string | null;
	lastError: string | null;
};
export type PushStatus = {
	/** False when this deployment cannot send browser push. */
	available: boolean;
	/** The VAPID public key, base64url. Null when `available` is false. */
	publicKey: string | null;
	subscriptions: PushSubscriptionView[];
	muted: PersonNoticeGroup[];
	/** The person is an admin of a workspace: show the admin checkbox. */
	admin: boolean;
};
export type PushTestResult = { ok: boolean; error: string | null };
```

JSON schemas (`additionalProperties: false` on each object):

- `endpoint` and `previousEndpoint`: string, `maxLength: 2000`.
- `keys.p256dh`: `^[A-Za-z0-9_-]{87}$`. `keys.auth`: `^[A-Za-z0-9_-]{22}$`.
- `applicationServerKey`: `^[A-Za-z0-9_-]{87}$`.
- `muted`: array of the group names, `uniqueItems: true`, `maxItems: 2`.
- `:id`: `^([0-9a-f-]{36}|current)$`.

`PUT /v1/push/subscriptions/current`, in this order:

1. `applicationServerKey` is not the current public key: 409.
2. A record with this endpoint exists for this person: update the keys, `sessionId`, `seenAt` and `purgeAt`.
3. Else a record with `previousEndpoint` exists for this person: replace it. Keep its `id`, `label` and `createdAt`.
4. Else: 404 with `This browser is not registered for notifications.` The same answer hides a record of a different person.

`POST /v1/push/test` does not use the queue. It sends the test message to the subscription of this session and waits for the result.
`error` uses the names of the delivery log: `timeout`, `network`, `blocked`, `http_<status>`.
`label` comes from a small pure function `browserLabel(userAgent)` in `push/label.ts`. It gives text such as `Chrome on macOS`, or `A browser`.
`admin` is true when `member.role` is not `member`, or when one of `member.workspaces` has the role `admin`.

## 10. Service worker, manifest and dashboard (decisions 7, 8, 10)

### 10.1 The service worker

File: `core/ux/public/sw.js`. Plain JavaScript, no import, no build step. Vite copies `public/` to the root of `dist/`.

| Subject | Decision |
| --- | --- |
| URL and scope | `/sw.js`, scope `/`. Register it with `new URL("sw.js", document.baseURI)`. |
| When | Only after the person turns notifications on, and at a load when `Notification.permission` is `granted`. A person without push never gets a service worker. |
| `fetch` | No `fetch` handler. The worker caches nothing. It cannot break a page load. |
| `install`, `activate` | `skipWaiting()` and `clients.claim()`. |
| `push` | Parse the JSON. Call `showNotification(title, { body, tag, renotify, icon: "icon-192.png", data: { url } })`. |
| A push that it cannot read | Show `autonomo.us` with the body `Something needs you.` and the url `#/`. |
| Dashboard open and visible | Show the notification all the same. Safari removes a subscription after pushes without a notification. Chrome shows its own text. |
| `notificationclick` | Close the notification. Accept the url only when it starts with `#/`. Else use `#/`. |
| Click, a tab is open | Take a window client below the scope. Prefer a visible one. Call `focus()`. Post `{ type: "autonomous:navigate", url }` to it. |
| Click, no tab is open | `clients.openWindow(self.registration.scope + url)`. |
| `pushsubscriptionchange` | Subscribe again with `event.oldSubscription.options`. The page reports the new endpoint at its next load. |

The page side:

- `App.tsx` listens to `navigator.serviceWorker` messages. For `autonomous:navigate` with a url that starts with `#/`, it sets `window.location.hash`. The `hashchange` listener does the rest (`core/ux/src/App.tsx:303`).
- The service worker cannot call the API, because it does not have the session token. Do not give it the token.

Cache headers, for each way to serve the dashboard:

| Way | `/sw.js` | Change |
| --- | --- | --- |
| Node and the container image (`dashboard.ts`) | `no-cache` with an ETag, because the path is not below `/assets/` (`dashboard.ts:87`). Type `text/javascript` (`dashboard.ts:8`). | None. Add a test. |
| Workers static assets (`wrangler.jsonc:20`, `wrangler.legacy.jsonc`) | Cloudflare serves it with `max-age=0, must-revalidate`. The path is not in `run_worker_first`. | None. |
| Vite dev server | From `public/`, with no cache. `localhost` is a secure context. | None. |
| A dashboard on its own origin (`DASHBOARD_URL`) | The host of that origin serves `dist/`. It must not cache `/sw.js` for a long time. | A line in the README. |

A dashboard on a different origin than the API works without more code:

- The service worker and the notification belong to the origin of the dashboard.
- The payload has only a hash route. The service worker adds its own scope.
- The page calls the API with `VITE_API_URL` (`core/ux/src/api.ts:159`) and the CORS allow-list, as each other call does.
- The VAPID subject uses `PUBLIC_URL`. The push service does not compare it with the origin of the page.

### 10.2 Manifest and icons

iOS and iPadOS give Web Push only to a web app on the Home Screen. That needs a manifest with `display: standalone`.

`core/ux/public/manifest.webmanifest`:

```json
{
	"name": "autonomo.us",
	"short_name": "autonomo.us",
	"start_url": "./",
	"scope": "./",
	"display": "standalone",
	"background_color": "#0d0d0d",
	"theme_color": "#0d0d0d",
	"icons": [
		{ "src": "icon-192.png", "sizes": "192x192", "type": "image/png" },
		{ "src": "icon-512.png", "sizes": "512x512", "type": "image/png" },
		{ "src": "icon-maskable-512.png", "sizes": "512x512", "type": "image/png", "purpose": "maskable" }
	]
}
```

`core/ux/index.html` gets three lines:

```html
<link rel="manifest" href="/manifest.webmanifest" />
<link rel="apple-touch-icon" href="/apple-touch-icon.png" />
<meta name="theme-color" content="#0d0d0d" />
```

New files in `core/ux/public/`: `icon-192.png`, `icon-512.png`, `icon-maskable-512.png`, `apple-touch-icon.png` (180 x 180).

- Make them from `favicon.svg`. The mark is on an opaque `#0d0d0d` square. iOS paints a transparent icon black.
- The mark fills 60% of the maskable icon and 75% of the others.
- Make them with the Chromium of Playwright, which `core/ux` has already. Install nothing. Commit the PNG files, not a script.
- `dashboard.ts:13` knows the type of `.webmanifest`. Cloudflare static assets know it too.

### 10.3 The client module

New file `core/ux/src/push.ts`. It is the only file that touches the browser push APIs.

```ts
export type PushSupport = "supported" | "unsupported" | "needs-install";
/** `needs-install`: an iPhone or iPad where the app is not on the Home Screen. */
export function pushSupport(): PushSupport;
/** Asks for permission, subscribes, registers, and sends a test. Call it from a click. */
export function turnOnPush(publicKey: string): Promise<PushStatus>;
/** Unsubscribes this browser and deletes its record. Never throws. */
export function turnOffPush(): Promise<void>;
/** At a load: repairs or removes the subscription of this browser. Never asks for permission. */
export function syncPush(status: PushStatus): Promise<PushStatus>;
```

`pushSupport`:

- `unsupported`: no `serviceWorker`, no `PushManager`, no `Notification`, or the context is not secure.
- `needs-install`: the device is an iPhone or iPad, and the display mode is not `standalone`. Find the device by `/iPad|iPhone|iPod/` in the user agent, or `MacIntel` with touch points.

`turnOnPush`, in this order:

1. Call `Notification.requestPermission()` first, before each other `await`. Safari needs the click.
2. Stop with the state "denied" when the answer is not `granted`.
3. Register `/sw.js` and wait for `navigator.serviceWorker.ready`.
4. Read `pushManager.getSubscription()`. If its `applicationServerKey` is not `publicKey`, call `unsubscribe()`.
5. Call `pushManager.subscribe({ userVisibleOnly: true, applicationServerKey })`.
6. `POST /v1/push/subscriptions`. On an error, call `unsubscribe()` and show the error.
7. Store the endpoint in `localStorage` under `autonomous.push.endpoint`.
8. `POST /v1/push/test`.

`syncPush` runs once after sign-in and at each load, when `pushSupport()` is `supported` and the permission is `granted`:

1. Read the browser subscription. With none: when the status has a `current` record, delete it. Stop.
2. If its key is not `status.publicKey`: unsubscribe, and subscribe again with the new key. This step handles a key rotation.
3. `PUT /v1/push/subscriptions/current`, with `previousEndpoint` from `localStorage` when it is different.
4. On 404: call `unsubscribe()` and remove the `localStorage` entry. The state is then Off.
5. On success: store the endpoint in `localStorage`.

`signOut` in `core/ux/src/api.ts:333` calls `turnOffPush()` before it deletes the session.
When a request gets 401, do nothing with push. The same person can then sign in again and stay subscribed.

### 10.4 The card in Profile settings

Put a new component `PushNotifications.tsx` in `ProfileView.tsx`, between "Your account" and "Change password".
It uses `section.profile-card`, `.button`, `.button.primary`, `.button.danger`, `.banner-error` and `.card-note`. Add no new colour.
Follow `docs/DESIGN.md`.

Heading: `Notifications` (an `h2`, with `aria-labelledby` on the section).

| State | What the card shows |
| --- | --- |
| The status loads | `Loading…` |
| `available` is false | `This deployment cannot send browser notifications.` |
| `unsupported` | `This browser cannot show notifications from autonomo.us.` |
| `needs-install` | `On an iPhone or iPad, add autonomo.us to the Home Screen first. Tap Share, then Add to Home Screen. Open autonomo.us from the Home Screen, sign in, and turn on notifications here.` |
| Permission `denied` | `This browser blocks notifications from this site. Allow them in the site settings of the browser, then load this page again.` |
| Off | The text below, and the primary button `Turn on notifications`. |
| On for this browser | `Notifications are on for this browser.` Buttons: `Send a test` and `Turn off`. |
| After a test | `We sent a test notification.` or `The push service refused the test (<error>). Turn notifications off and on again.` |

The text of the Off state:
`Get a notification when an agent asks you a question, when a card is assigned to you, when someone mentions you, and when a decision waits for you.`

Below the state, when the person has subscriptions in other browsers:

- A heading `Other browsers` and a list (`ul`).
- Each item: the label, `Added <date>`, and a button `Remove` with `aria-label="Remove <label>"`.
- When `lastError` has a value: `The last notification did not arrive.`

For a person with `admin: true`, one checkbox with a label:
`Also tell me what waits for a workspace admin, such as a Synapse proposal.`

Accessibility:

- The permission prompt opens only after a click on `Turn on notifications`. No code asks at a page load.
- The state text is in an element with `role="status"`. An error is in `.banner-error` with `role="alert"`.
- Each button is a `button` with visible text. Disable it and show `Turning on…` while the work runs.
- Focus stays on the button that the person used. When the button goes away, move focus to the heading of the card.

### 10.5 One hint on the Overview page

Show one line in the "Needs you" section (`core/ux/src/DashboardOverview.tsx:78`):
`Get a notification when something needs you.` with a link `Turn on notifications` to `#/profile`, and a button `Dismiss`.

Show it only when all of these are true:

- `pushSupport()` is `supported`, and the status has `available: true`.
- `Notification.permission` is `default`.
- The status has no `current` subscription.
- `localStorage` has no `autonomous.push.hint`.

`Dismiss` writes `autonomous.push.hint`. The hint never opens the permission prompt.

## 11. The hooks in the sources

Each service gets one optional option. `server.ts` passes `people.tell`.

```ts
type TellPeople = (
	workspaceId: string,
	to: readonly string[] | "admins",
	notice: PersonNotice & { key: string },
) => void;
```

### 11.1 Board (`board/service.ts`)

- Add `people?: TellPeople` to `BoardServiceOptions` (`:157`).
- In `tell` (`:499`), after the line that computes `entries` (`:505`), call a new private `tellPeople(card, entries)`.
- For each entry of type `question`: `to` is the people of the card (section 3.2), or `"admins"`. Notice `card.question` with `at: card.question.at`.
- For each entry of type `assigned` whose `assignee` is a person: skip it when `by` is that person, when the card is in Done, or when the card has a different assignee now. Else notice `card.assigned`.
- Each write path goes through `tell`: `create` (`:1046`), `change` (`:487`), and `syncLoopCard` (`:1674`). Do not change them.
- Add a public method for the check of section 3.4:

```ts
async personNoticeHolds(
	workspaceId: string,
	userId: string,
	notice: Extract<PersonNotice, { type: "card.question" | "card.assigned" }>,
): Promise<boolean>;
```

### 11.2 Threads (`board/threads.ts`)

- Add `people?: TellPeople` to `BoardThreadsOptions` (`:53`).
- In `notify` (`:402`), also tell each mention of kind `user`. Key: `thread:mention:<ws>:<thread id>:<seq>`.
- Add `mentionUnread(workspaceId: string, userId: string, threadId: string, seq: number): Promise<boolean>`. It uses the same reads as `mayNotify` (`:916`): the thread is open, and the cursor is below `seq`.

### 11.3 Organization (`organization/organization.ts`)

- Add the option `tellPerson?: (workspaceId: string, row: Pick<StoredCase, "id" | "cardId" | "requester">, notice: CaseNotice) => void`.
- `notice` (`:112`): keep a notice for a recipient of kind `user` when the option `tellPerson` exists and the type is `decision.assigned`. Skip it when the requester is the recipient.
- `deliver` (`:244`): for a recipient of kind `user`, run `mayNotify`, call `tellPerson`, and acknowledge the notice. Without `tellPerson`, leave the notice, as the code does for agents (`:253`).
- `mayNotify` (`:203`): change the second parameter from `agentId: string` to `actor: OrgActorRef`. Change its three callers in `server.ts` (`:420`, `:474`) and in `deliver`.
- The case outbox makes this notice durable up to the queue: a process that stops after the save delivers it at the next sweep.

### 11.4 Synapse (`synapse/synapse.ts`)

- Add `onProposal?: (proposal: SynapseProposal) => unknown` to `SynapseServiceOptions` (`:349`).
- Call it after `insertProposal` (`:2080`), in a `try` block. An error there must not fail `propose`.
- `server.ts` finds the workspace of the space (`shared` is the default workspace, `shared-<id>` names its workspace) and calls `people.tell(workspaceId, "admins", …)`.

### 11.5 The check in `server.ts`

`holds` does the four common checks of section 3.4, then calls:
`board.personNoticeHolds`, `threads.mentionUnread`, `organization.mayNotify(w, { kind: "user", id }, …)`, or `synapseRepository.getProposal`.
`admins(workspaceId)` reads `workspaces.get` and `accounts.workspaceMembers` (`auth/accounts.ts:1381`), and keeps the members with the role `admin`.

## 12. Files

New files:

| File | Content |
| --- | --- |
| `core/common/src/person-notices.ts` | `PersonNotice`, `PersonMessage`, the groups |
| `core/common/src/push.ts` | `PushStatus`, `PushRegistration`, `PushSubscriptionView`, `PushTestResult`, `PUSH_LIMITS` |
| `core/server/src/people/message.ts` | `personMessage`, the test message |
| `core/server/src/people/queue.ts` | `PersonNoticeQueue`, memory and MongoDB |
| `core/server/src/people/settings.ts` | `PersonSettings`: `muted(userId)`, `setMuted(userId, groups)` |
| `core/server/src/people/notifier.ts` | `PeopleNotifier`, `PersonChannel` |
| `core/server/src/push/crypto.ts` | RFC 8291 and RFC 8292 |
| `core/server/src/push/keys.ts` | `VapidKeys` |
| `core/server/src/push/subscriptions.ts` | The repository, memory and MongoDB |
| `core/server/src/push/label.ts` | `browserLabel` |
| `core/server/src/push/channel.ts` | `PushChannel`, `sendPush` |
| `core/server/src/routes/push.ts` | The six routes |
| `core/server/test/push-helpers.ts` | The fake push service and a fake browser |
| `core/ux/public/sw.js`, `manifest.webmanifest`, four PNG files | Section 10 |
| `core/ux/src/push.ts`, `core/ux/src/PushNotifications.tsx` | Section 10 |

Changed files:

| File | Change |
| --- | --- |
| `core/common/src/index.ts` | Export the two new modules |
| `agent-webhooks/delivery.ts` | `bytes` in `WebhookRequest`, in both transports |
| `auth/accounts.ts` | `sessionsOf`; `sessionId` from `authenticate` |
| `auth/access.ts` | `sessionId` in `RequestAuth`; six rules in `ROUTE_RULES` |
| `board/service.ts`, `board/threads.ts` | Section 11.1, 11.2 |
| `organization/organization.ts` | Section 11.3 |
| `synapse/synapse.ts` | Section 11.4 |
| `server.ts` | Section 8.5, 11.5; register `pushRoutes`; `vapidKeys.forget()` in `clearData` |
| `gateway-data.ts` | Four collection names |
| `core/ux/index.html` | Three lines |
| `core/ux/src/api.ts` | The six calls; `signOut` calls `turnOffPush` |
| `core/ux/src/App.tsx` | `syncPush` after sign-in; the `autonomous:navigate` listener |
| `core/ux/src/ProfileView.tsx`, `DashboardOverview.tsx` | The card and the hint |

## 13. Work packages

Do them in this order. Make one commit for each package. All packages go into one pull request.

| WP | Content | Done when |
| --- | --- | --- |
| 1 | Protocol: `push/crypto.ts`, `push/keys.ts`, `test/push-helpers.ts`, `bytes` in the transport | The fake push service decrypts a message from `encryptPush` and verifies the VAPID header. |
| 2 | Subscriptions and REST: the repository, `sessionsOf`, `sessionId`, `routes/push.ts`, `sendPush`, the test route | A session registers a fake browser, and `POST /v1/push/test` arrives decrypted at the fake push service. |
| 3 | Notifier: the queue, the settings, `PeopleNotifier`, `PushChannel`, the connections in `server.ts`, `gateway-data.ts` | A notice from `people.tell` arrives. Retry, 410, 429 and the session check work. |
| 4 | Sources: the four hooks and `holds` | Each of the five events arrives at the right person, through the real services. |
| 5 | Service worker, manifest, icons, `index.html` | A push shows a notification. A click opens the route. |
| 6 | Dashboard: `push.ts`, the card, the hint, sign-out, `syncPush` | A person turns it on with one click and gets the test. |
| 7 | Documentation | Section 15 |

## 14. Tests

Apply the test audit of `AGENTS.md` to each test. Test behaviour at the real boundary. Add no export that only a test uses.

### 14.1 Test helpers (`core/server/test/push-helpers.ts`)

- `fakeBrowser()`: makes a P-256 key pair, a 16-byte auth secret, and an endpoint `https://push.example.test/send/<random>`. It returns the registration body and a function `open(body)` that decrypts an `aes128gcm` record.
- `fakePushService()`: a `WebhookTransport` with `pinsAddress: true`. It records each request. It verifies the VAPID JWT with the key in `k`, and checks `aud`, `sub` and that `exp` is at most 24 hours away. It answers the next status from a list, or 201.
- A resolver that returns one public address, as the webhook tests have.
- The decrypt function is the proof of the helper. One test gives it the message of RFC 8291, Appendix A. It must return `When I grow up, I want to be a watermelon`.

The RFC 8291 vector, base64url:

| Name | Value |
| --- | --- |
| Receiver private key | `q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94` |
| Receiver public key | `BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4` |
| Auth secret | `BTBZMqHH6r4Tts7J_aSIgg` |
| Message | `DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN` |

### 14.2 Tests by file

| File | What each test protects |
| --- | --- |
| `core/server/test/push-crypto.test.ts` | The helper opens the RFC 8291 message. The helper opens a message from `encryptPush`, so a browser can read it. The record has the header of 86 bytes and the record size 4096. `encryptPush` throws for a key that is not on the curve. The VAPID signature verifies with the public key, and the claims are correct. |
| `core/server/test/push-subscriptions.test.ts` | One contract, run against the memory class and the MongoDB class. One record for each endpoint. One record for each session. At most 10 for a person. `remove` works only for the owner. |
| `core/server/test/people-queue.test.ts` | One contract, both classes. A second insert of an id returns false. Two claims of one notice give one winner. A claim after the lease ends succeeds. `sentSince` sees only that person and tag. |
| `core/server/test/push-routes.test.ts` | Through `createServer` and real sessions. An API token gets 403 on each route. No response contains an endpoint. A private or `http` endpoint gets 400. The test arrives decrypted with the right text. A second person who registers the same endpoint takes it over. `PUT …/current` gives 404 for an endpoint of a different person, and binds the endpoint of the same person to a new session. `previousEndpoint` replaces the record. A person cannot remove the subscription of a different person. |
| `core/server/test/people-notifications.test.ts` | Through `createServer`, the real services, and the fake push service. The five events of section 3.1, each to the right person and to nobody else. No notice for the own action. A question on a card without a person goes to the admins. The decrypted payload has the text of section 5.2 and no question text. |
| the same file | The checks before the send: a notice does not arrive after sign-out, after a password reset, after the member left the workspace, after an admin became a member, after the question got an answer, and after the person read the thread. |
| the same file | Delivery: 410 deletes the subscription. 500 retries after the delay and then arrives. 429 waits for `Retry-After`. The same event told twice arrives once. The second notice of a tag in 60 seconds has `renotify: false`. A queue that throws does not fail the request that moved the card. A muted `admin` group gets no proposal notice. |
| `core/server/test/dashboard.test.ts` (extend) | `/sw.js` has `cache-control: no-cache` and a JavaScript type. `/manifest.webmanifest` has the type `application/manifest+json`. |
| `core/server/test/gateway-data.test.ts` | The current test must pass with the four new collections. Do not add a test. |
| `core/ux/test/sw.test.ts` | Run the real `public/sw.js` with a fake `self`. A push shows the notification with the title, body, tag and url. A push without readable data shows the fallback. A click focuses an open tab and posts the route. A click with no tab opens the scope plus the route. A url that does not start with `#/` opens `#/`. |
| `core/ux/test/Push.test.tsx` | Against a real API with the fake push service, and fakes of `Notification`, `PushManager` and `navigator.serviceWorker`. One click asks for permission, registers, and shows "on". No prompt opens at a load. The states "denied", "unsupported" and "needs-install" show their text. `Remove` deletes a different browser. Sign-out unsubscribes the browser and deletes the record. A 404 at a load turns the browser off. |

Do not write a test for `personMessage` alone: `people-notifications.test.ts` reads the text at the fake push service.
Do not write a test for `browserLabel` alone: `push-routes.test.ts` reads the label in the status.

## 15. Documentation to change

| File | Change |
| --- | --- |
| `README.md` | A new section "Notifications for people" after "Sign-in and team": how to turn it on, the five events, iPhone and iPad, what a lock screen shows. The six routes in "Endpoints". One line for a dashboard on its own origin: do not cache `/sw.js`. |
| `docs/BOARD.md` | Who hears of a question, an assignment and a mention: people too. |
| `docs/CLOUDFLARE-CONTAINERS.md` | The container sends browser push with the pinned transport. The cron sweeps `gateway_person_notices`. The retained Worker does not send push. `/sw.js` and the manifest are static assets. |
| `docs/AGENT_NOTIFICATIONS_PLAN.md:31` | Replace the sentence with a link to this plan. |
| `SECURITY.md` | The endpoint and the VAPID private key are secrets in MongoDB. How to rotate the key. |
| This file | Set the status to **built**, and list what is different, when the work is done. |

## 16. Risks

| Risk | What we do |
| --- | --- |
| A lock screen shows a card title to a bystander. | The payload has names only (section 5.2). The owner can remove titles (section 17). |
| A session lasts 14 days. Push stops when it ends. | The same person signs in, and `syncPush` binds the browser again with no click. Say so in the README. |
| Apple refuses a VAPID subject that is not a real https origin. | Set `PUBLIC_URL` in production. Safari on `localhost` without `PUBLIC_URL` can fail. Say so in the README. |
| A wrong clock on the server makes each JWT invalid. | The test route shows `http_403` at once. The channel does not delete a subscription on 403. |
| A browser changes the endpoint while no tab is open. | The service worker subscribes again. The server learns the new endpoint at the next load. No notice arrives until then. |
| The person gets a notice twice after a crash. | The topic and the tag make the second replace the first. |
| An attacker registers an endpoint on a host that they control. | They get encrypted notices for their own account only. The guard stops private addresses. |
| An agent mentions a person many times. | One tag for each thread, and no sound for 60 seconds after a notice of that tag. |
| Safari removes a subscription after silent pushes. | The service worker shows a notification for each push, also for one that it cannot read. |
| Headless Chromium cannot subscribe to a real push service. | The tests use a fake `PushManager` and run the real `sw.js` with a fake `self`. A person tests one real browser before the merge. |
| Many replicas make a VAPID key at the same time. | `_id: "vapid"` lets one insert win. The others read it. |

Manual check before the merge, on a deployment with HTTPS:
Chrome or Edge on a desktop, Firefox, Safari on macOS, Chrome on Android, and Safari on an iPhone from the Home Screen.

## 17. Defaults that the owner can change

| Default | Value | Where |
| --- | --- | --- |
| The event list | The five events of section 3.1 | Section 3 |
| A question on a card without a person | Goes to the workspace admins | `board/service.ts`, `tellPeople` |
| Titles and subjects in a notification | Shown | `people/message.ts` |
| Push after the session ends | Stops until the next sign-in | Section 7.3 |
| The hint on the Overview page | Shown one time | Section 10.5 |
| Message lifetime at the push service | 24 hours | `PUSH_LIMITS.ttlSeconds` |
| Silent window for one tag | 60 seconds | `PUSH_LIMITS.quietSeconds` |
| Retries | 10 s, 60 s, 5 min, 30 min | `PUSH_LIMITS.retryDelaysSeconds` |
| The retained Worker | Does not send push | Section 8.6 |
| The icon background | `#0d0d0d` | Section 10.2 |

## 18. Later

- A public route that lets a service worker report a new endpoint with the old endpoint as its proof.
