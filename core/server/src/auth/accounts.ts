import { randomBytes, randomUUID } from "node:crypto";
import {
	type AcceptInviteRequest,
	type AddTeamMemberRequest,
	type AuthSession,
	type AuthStatus,
	type ChangePasswordRequest,
	type CreateTeamInviteRequest,
	type InvitePreview,
	type MembershipAction,
	PASSWORD_MAX_LENGTH,
	PASSWORD_MIN_LENGTH,
	type SetupRequest,
	type SignInRequest,
	type TeamInvite,
	type TeamInviteSecret,
	type TeamMember,
	type TeamRole,
	type TeamSettings,
	type UpdateTeamMemberRequest,
	type WorkspaceMember,
	type WorkspaceMembers,
	type WorkspaceMembership,
	type WorkspaceRole,
} from "@autonomo.us/common";
import type { Collection, Document } from "mongodb";
import { controlPlaneConnection, type MongoConnection } from "../mongo.js";
import { hashPassword, verifyDecoy, verifyPassword } from "./passwords.js";
import { secretMatches, tokenHash } from "./token-store.js";

export class AccountError extends Error {
	constructor(
		message: string,
		readonly statusCode = 400,
	) {
		super(message);
	}
}

export const SESSION_TTL_MS = 14 * 86_400_000;
export const SIGN_IN_WINDOW_MS = 15 * 60_000;
export const SIGN_IN_MAX_FAILURES = 10;
/** Upper bound on holding the owner-change lock if a request dies mid-change. */
export const OWNER_LOCK_MS = 60_000;
/**
 * A holder stops committing this long before its lease ends: longer than one
 * MongoDB write can take (1.5 s server selection + 3 s socket deadline), so an
 * expired holder can never commit after another request takes the lock.
 */
export const OWNER_LOCK_MARGIN_MS = 15_000;
/**
 * How long setup with the setup token holds its claim while it deletes data
 * or changes an existing account. A request that dies leaves setup open to
 * retry once the claim expires.
 */
export const SETUP_CLAIM_MS = 5 * 60_000;
/**
 * A holder stops starting work this long before its claim ends: longer than
 * one clearing deletion (120 s deadline) plus one write, so an expired holder
 * can't change anything after another request takes the claim.
 */
export const SETUP_CLAIM_MARGIN_MS = 150_000;
const MAX_SESSIONS = 10;
const LISTED_INVITES = 50;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const SESSION_PATTERN = new RegExp(`^ses_(${UUID})_[A-Za-z0-9_-]{43}$`);
const INVITE_PATTERN = new RegExp(`^inv_(${UUID})_[A-Za-z0-9_-]{43}$`);

type Session = { hash: string; createdAt: string; expiresAt: string };
type UserRecord = Omit<TeamMember, "id" | "workspaces"> & {
	_id: string;
	revision: number;
	/**
	 * Missing on accounts created before workspaces: a member without the field
	 * belongs to the default workspace (a permanent read rule, not a backfill).
	 */
	workspaces?: WorkspaceMembership[];
	/** Latest 100 membership changes, written in the same write as the change. */
	membershipActions?: MembershipAction[];
	passwordHash: string;
	/** Recent failed sign-ins, newest first, for throttling. */
	failedSignIns: string[];
	sessions: Session[];
};
type SetupRecord = {
	_id: string;
	revision: number;
	completedAt: string | null;
	ownerId: string | null;
	/**
	 * The first owner, written in the same atomic write that claims setup and
	 * then copied into gateway_users. Cleared once the copy exists.
	 */
	owner?: UserRecord | null;
	/** Serializes changes that remove an owner, so two can't drop the last one. */
	ownerLock?: { holder: string; expiresAt: string } | null;
	/**
	 * Digest of the SETUP_TOKEN that last completed setup. That token can't
	 * open setup again; a different one can, which is how a gateway is recovered.
	 */
	setupTokenHash?: string | null;
	/**
	 * Held by a setup that deletes data or changes an existing account, from
	 * before its first change until setup closes, so two can't interleave.
	 */
	setupClaim?: { holder: string; expiresAt: string } | null;
};
type SetupClaim = { holder: string; fence(): void };
const emptySetup = (): SetupRecord => ({
	_id: "default",
	revision: 0,
	completedAt: null,
	ownerId: null,
});
type InviteRecord = Omit<TeamInvite, "id" | "status" | "workspace"> & {
	/** Missing on invites created before workspaces: redeem as a default-workspace member. */
	workspace?: WorkspaceMembership | null;
	_id: string;
	revision: number;
	hash: string;
	acceptedUserId: string | null;
};
type Stored = { _id: string; revision: number };

const iso = (time: number) => new Date(time).toISOString();
export const normalizeEmail = (email: string) => email.trim().toLowerCase();
const incorrect = () => new AccountError("Incorrect email or password.", 401);
const invalidInvite = () =>
	new AccountError(
		"This invite link is invalid, expired, or already used. Ask an admin for a new one.",
		404,
	);
const missingMember = () => new AccountError("Team member not found.", 404);
const changedMember = () =>
	new AccountError(
		"This member changed during your request. Refresh and try again.",
		409,
	);
const lastOwner = () =>
	new AccountError(
		"Keep at least one owner. Make another member an owner first.",
		409,
	);

function assertPassword(password: string) {
	const length = [...password].length;
	if (length < PASSWORD_MIN_LENGTH || length > PASSWORD_MAX_LENGTH)
		throw new AccountError(
			`Passwords must be ${PASSWORD_MIN_LENGTH}–${PASSWORD_MAX_LENGTH} characters.`,
		);
}

/** Stored memberships, with the pre-workspace rule applied to accounts that have none. */
export function memberships(
	record: { role: TeamRole; workspaces?: WorkspaceMembership[] },
	defaultWorkspaceId: string,
): WorkspaceMembership[] {
	if (record.workspaces) return structuredClone(record.workspaces);
	return record.role === "member"
		? [{ workspaceId: defaultWorkspaceId, role: "member" }]
		: [];
}

const MAX_MEMBERSHIP_ACTIONS = 100;

function publicMember(
	record: UserRecord,
	defaultWorkspaceId: string,
): TeamMember {
	return {
		id: record._id,
		email: record.email,
		name: record.name,
		role: record.role,
		createdAt: record.createdAt,
		updatedAt: record.updatedAt,
		joinedVia: record.joinedVia,
		addedBy: record.addedBy,
		lastSignInAt: record.lastSignInAt,
		workspaces: memberships(record, defaultWorkspaceId),
	};
}

function publicInvite(record: InviteRecord, now: number): TeamInvite {
	return {
		id: record._id,
		role: record.role,
		prefix: record.prefix,
		createdAt: record.createdAt,
		createdBy: record.createdBy,
		expiresAt: record.expiresAt,
		status: record.revokedAt
			? "revoked"
			: record.acceptedAt
				? "accepted"
				: Date.parse(record.expiresAt) <= now
					? "expired"
					: "pending",
		acceptedAt: record.acceptedAt,
		acceptedBy: record.acceptedBy,
		revokedAt: record.revokedAt,
		workspace: record.workspace ?? null,
	};
}

function newSecret(prefix: string, id: string) {
	const secret = `${prefix}_${id}_${randomBytes(32).toString("base64url")}`;
	return {
		secret,
		hash: tokenHash(secret),
		masked: `${secret.slice(0, 12)}…${secret.slice(-4)}`,
	};
}

function issueSession(record: UserRecord, now: number) {
	const { secret, hash } = newSecret("ses", record._id);
	const expiresAt = iso(now + SESSION_TTL_MS);
	record.sessions = [
		{ hash, createdAt: iso(now), expiresAt },
		...record.sessions.filter((session) => Date.parse(session.expiresAt) > now),
	].slice(0, MAX_SESSIONS);
	return { token: secret, expiresAt };
}

function recentFailures(record: UserRecord, now: number) {
	return (record.failedSignIns ?? []).filter(
		(failure) => now - Date.parse(failure) < SIGN_IN_WINDOW_MS,
	);
}

const actorName = (actor: TeamMember) => actor.name || actor.email;

/** Owners and admins see every workspace, so only members carry memberships. */
function assertMembershipRole(
	role: TeamRole,
	workspace: WorkspaceMembership | undefined,
) {
	if (workspace && role !== "member")
		throw new AccountError(
			"Owners and admins can open every workspace. Choose a workspace only for members.",
		);
}

function membershipAction(
	record: { _id: string; email: string },
	workspaceId: string,
	actor: TeamMember,
	change: {
		before: WorkspaceRole | null;
		after: WorkspaceRole | null;
		at: string;
	},
): MembershipAction {
	return {
		id: randomUUID(),
		workspaceId,
		userId: record._id,
		userEmail: record.email,
		action:
			change.before === null
				? "granted"
				: change.after === null
					? "removed"
					: "changed",
		before: change.before,
		after: change.after,
		actorName: actorName(actor),
		timestamp: change.at,
	};
}

/** MongoDB or process memory with the same compare-and-swap semantics. */
class Documents<T extends Stored> {
	private readonly memory = new Map<string, T>();
	constructor(
		private readonly mongo?: () => Collection<Document>,
		private readonly unique?: keyof T,
	) {}
	private copy(record: Document | T | null | undefined) {
		return record ? (structuredClone(record) as T) : null;
	}
	async get(id: string) {
		return this.copy(
			this.mongo
				? await this.mongo().findOne({ _id: id as never })
				: this.memory.get(id),
		);
	}
	async findBy(field: keyof T, value: string) {
		return this.copy(
			this.mongo
				? await this.mongo().findOne({ [field]: value })
				: [...this.memory.values()].find((record) => record[field] === value),
		);
	}
	async list() {
		const records = this.mongo
			? await this.mongo().find().toArray()
			: [...this.memory.values()];
		return records.map((record) => this.copy(record) as T);
	}
	/** False when the ID (or the unique field) is already taken. */
	async insert(record: T) {
		if (!this.mongo) {
			const unique = this.unique;
			if (
				this.memory.has(record._id) ||
				(unique &&
					[...this.memory.values()].some(
						(item) => item[unique] === record[unique],
					))
			)
				return false;
			this.memory.set(record._id, structuredClone(record));
			return true;
		}
		try {
			await this.mongo().insertOne(structuredClone(record) as Document);
			return true;
		} catch (error) {
			if ((error as { code?: unknown }).code === 11000) return false;
			throw error;
		}
	}
	async replace(record: T, revision: number) {
		if (!this.mongo) {
			if (this.memory.get(record._id)?.revision !== revision) return false;
			this.memory.set(record._id, structuredClone(record));
			return true;
		}
		const write = await this.mongo().replaceOne(
			{ _id: record._id as never, revision },
			structuredClone(record) as Document,
		);
		return write.matchedCount > 0;
	}
	/** With a revision, deletes only if the record is unchanged since it was read. */
	async remove(id: string, revision?: number) {
		if (!this.mongo) {
			const current = this.memory.get(id);
			if (!current || (revision !== undefined && current.revision !== revision))
				return false;
			return this.memory.delete(id);
		}
		return (
			(
				await this.mongo().deleteOne({
					_id: id as never,
					...(revision === undefined ? {} : { revision }),
				})
			).deletedCount > 0
		);
	}
}

/**
 * Team accounts: first-run setup, email + password sign-in, revocable
 * sessions, invite links, and team management. Reads go to MongoDB on every
 * request so removals and role changes apply across API replicas.
 */
export class AccountStore {
	private readonly mongo?: MongoConnection;
	private fallbackWorkspaceId?: string;
	private readonly users: Documents<UserRecord>;
	private readonly setup: Documents<SetupRecord>;
	private readonly invites: Documents<InviteRecord>;
	private readonly setupHash: string | null;
	private completed = false;
	private indexed = false;
	readonly persistence: "mongodb" | "memory";
	constructor(
		private readonly options: {
			mongodbUrl?: string;
			/** A shared connection; takes precedence over `mongodbUrl`. */
			mongo?: MongoConnection;
			now?: () => number;
			/** Resolves the default workspace's id, for accounts that predate workspaces. */
			defaultWorkspaceId?: () => Promise<string>;
			/**
			 * SETUP_TOKEN. The access hook makes setup requests present it; this
			 * store keeps setup open until it has completed setup once.
			 */
			setupToken?: string;
		} = {},
	) {
		this.setupHash = options.setupToken ? tokenHash(options.setupToken) : null;
		this.mongo =
			options.mongo ??
			(options.mongodbUrl
				? controlPlaneConnection(options.mongodbUrl)
				: undefined);
		const mongo = (name: string) =>
			this.mongo ? () => this.collection(name) : undefined;
		this.persistence = this.mongo ? "mongodb" : "memory";
		this.users = new Documents(mongo("gateway_users"), "email");
		this.setup = new Documents(mongo("gateway_setup"));
		this.invites = new Documents(mongo("gateway_invites"));
	}
	private now() {
		return (this.options.now ?? Date.now)();
	}
	private collection(name: string) {
		return (this.mongo as MongoConnection).collection(name);
	}
	/** The default workspace's id, used to project accounts that predate workspaces. */
	private async defaultId(): Promise<string> {
		if (this.options.defaultWorkspaceId)
			return this.options.defaultWorkspaceId();
		this.fallbackWorkspaceId ??= randomUUID();
		return this.fallbackWorkspaceId;
	}
	private async storage<T>(operation: () => Promise<T>): Promise<T> {
		try {
			return await operation();
		} catch (error) {
			if (error instanceof AccountError) throw error;
			throw new AccountError(
				"Team accounts are unavailable. Check MongoDB and retry.",
				503,
			);
		}
	}
	private async mutate<T extends Stored, R>(
		documents: Documents<T>,
		id: string,
		change: (record: T, now: number) => R,
		fallback: (() => T) | AccountError,
	): Promise<R> {
		for (let attempt = 0; attempt < 5; attempt++) {
			const existing = await this.storage(() => documents.get(id));
			if (!existing && fallback instanceof AccountError) throw fallback;
			const record = existing ?? (fallback as () => T)();
			const revision = record.revision;
			const result = change(record, this.now());
			record.revision = revision + 1;
			const saved = await this.storage(() =>
				existing
					? documents.replace(record, revision)
					: documents.insert(record),
			);
			if (saved) return result;
		}
		throw new AccountError(
			"The team changed during this request. Refresh and try again.",
			409,
		);
	}
	/** `idempotent` accepts an insert that already happened (same ID). */
	private async insertUser(record: UserRecord, idempotent = false) {
		if (this.mongo && !this.indexed) {
			const users = this.collection("gateway_users");
			await users.createIndex({ "workspaces.workspaceId": 1 }).catch(() => {});
			await users
				.createIndex({ email: 1 }, { unique: true, name: "email_unique" })
				.then(() => {
					this.indexed = true;
				})
				// The lookup before each insert still rejects duplicates.
				.catch(() => {});
		}
		if (await this.storage(() => this.users.insert(record))) return;
		if (idempotent && (await this.storage(() => this.users.get(record._id))))
			return;
		throw new AccountError(
			"A team member with this email already exists.",
			409,
		);
	}
	private async assertEmailAvailable(email: string) {
		if (await this.storage(() => this.users.findBy("email", email)))
			throw new AccountError(
				"A team member with this email already exists.",
				409,
			);
	}
	private newUser(
		input: { email: string; name: string; role: TeamRole },
		passwordHash: string,
		joinedVia: TeamMember["joinedVia"],
		addedBy: string | null,
		now: number,
		signedIn: boolean,
		// Left undefined only for an invite from before workspaces: the record
		// then carries no field and the read rule grants the default workspace.
		// (No default value: passing undefined must not become [].)
		workspaces?: WorkspaceMembership[],
	): UserRecord {
		return {
			...(workspaces ? { workspaces } : {}),
			_id: randomUUID(),
			revision: 0,
			email: normalizeEmail(input.email),
			name: input.name.trim(),
			role: input.role,
			createdAt: iso(now),
			updatedAt: iso(now),
			joinedVia,
			addedBy,
			lastSignInAt: signedIn ? iso(now) : null,
			passwordHash,
			failedSignIns: [],
			sessions: [],
		};
	}

	/**
	 * Setup is complete once its marker names an owner. The owner account is
	 * written into the marker by the same atomic write that claims setup, and
	 * whichever request finds it not yet copied into gateway_users finishes the
	 * copy. A request that dies mid-setup therefore neither locks the gateway
	 * nor leaves room for a second owner.
	 */
	private async setupState(record: SetupRecord | null) {
		const ownerId = record?.ownerId;
		if (!record?.completedAt || !ownerId) return "open" as const;
		if (!(await this.storage(() => this.users.get(ownerId)))) {
			if (!record.owner) {
				// The first owner may since have been removed by another owner:
				// setup stays complete while any account exists. Only a gateway
				// with no accounts at all (which the API can't produce) reopens.
				const accounts = await this.storage(() => this.users.list());
				return accounts.length ? ("complete" as const) : ("open" as const);
			}
			try {
				await this.insertUser(record.owner, true);
			} catch (error) {
				// Setup that reran beside existing accounts lost its email to one
				// added meanwhile. That account stays and the embedded copy goes,
				// so the gateway can't be stuck retrying the copy.
				if (!(error instanceof AccountError && error.statusCode === 409))
					throw error;
			}
		}
		if (record.owner) await this.forgetEmbeddedOwner(ownerId);
		return "complete" as const;
	}

	/**
	 * Setup is open on first run, and while the API has a SETUP_TOKEN that
	 * hasn't completed setup yet. Setting a new token reopens setup on a
	 * gateway that is already set up; once that token completes it, it opens
	 * nothing again.
	 */
	private async setupOpen(record: SetupRecord | null): Promise<boolean> {
		if ((await this.setupState(record)) === "open") return true;
		return this.setupHash !== null && record?.setupTokenHash !== this.setupHash;
	}

	/** Drops the marker's copy of the owner once gateway_users has it. */
	private async forgetEmbeddedOwner(ownerId: string) {
		await this.mutate(
			this.setup,
			"default",
			(setup) => {
				if (setup.ownerId === ownerId) setup.owner = null;
			},
			new AccountError("Not found.", 404),
		).catch(() => {});
	}

	async isSetupComplete(): Promise<boolean> {
		if (this.completed) return true;
		const record = await this.storage(() => this.setup.get("default"));
		// Only a closed setup is cached; later requests then skip the reads.
		// SETUP_TOKEN can't change without a restart, and a token that closed
		// setup never reopens it.
		if (!(await this.setupOpen(record))) this.completed = true;
		return this.completed;
	}

	get setupTokenConfigured(): boolean {
		return this.setupHash !== null;
	}

	async status(): Promise<AuthStatus> {
		const setupComplete = await this.isSetupComplete();
		return {
			setupComplete,
			setupTokenRequired: this.setupTokenConfigured && !setupComplete,
			persistence: this.persistence,
		};
	}

	/** Team accounts and pending invites, for setup to show what it would keep. */
	async counts(): Promise<{ accounts: number; invites: number }> {
		const [users, invites] = await this.storage(() =>
			Promise.all([this.users.list(), this.invites.list()]),
		);
		const now = this.now();
		return {
			accounts: users.length,
			invites: invites.filter(
				(invite) => publicInvite(invite, now).status === "pending",
			).length,
		};
	}

	/**
	 * Creates an owner and closes setup in one atomic write. On first run that
	 * is the first owner. With SETUP_TOKEN, which the access hook has checked,
	 * setup also recovers a gateway that is already set up: `keep` adds the
	 * owner beside the saved data, or gives the account that already has this
	 * email the new password and the owner role, and `clear` calls `clear` to
	 * delete everything first. Either way the token then opens nothing again.
	 */
	async completeSetup(
		input: SetupRequest,
		clear?: (fence: () => void) => Promise<void>,
	): Promise<AuthSession> {
		assertPassword(input.password);
		const seen = await this.storage(() => this.setup.get("default"));
		if (!(await this.setupOpen(seen))) {
			this.completed = true;
			throw this.setupDone();
		}
		const clearing = input.data === "clear";
		if (clearing && !this.setupHash)
			throw new AccountError(
				"Set SETUP_TOKEN on the API to clear its data during setup.",
				403,
			);
		if (clearing && !clear)
			throw new AccountError(
				"Only a gateway with MongoDB can clear its data. Restart the API to start fresh.",
				409,
			);
		const email = normalizeEmail(input.email);
		// Without the setup token nobody may take over an existing account.
		if (!clearing && !this.setupHash) await this.assertEmailAvailable(email);
		const passwordHash = await hashPassword(input.password);
		const existing = clearing
			? null
			: await this.storage(() => this.users.findBy("email", email));
		// Deleting data or changing an existing account holds the setup claim
		// from before the first change until setup closes.
		const claim =
			clearing || existing ? await this.claimSetup(seen, clearing) : null;
		try {
			if (clearing && clear && claim)
				try {
					await clear(claim.fence);
				} catch (error) {
					if (error instanceof AccountError) throw error;
					throw new AccountError(
						"The gateway's data could not be cleared. Check MongoDB and retry.",
						503,
					);
				}
			if (existing && claim)
				return await this.recoverAccount(
					existing._id,
					input,
					passwordHash,
					claim,
				);
			return await this.createOwner(input, passwordHash, seen, claim);
		} catch (error) {
			// Setup stays open and the token unspent; releasing the claim lets a
			// retry start now instead of when the claim expires.
			if (claim) await this.releaseClaim(claim.holder);
			throw error;
		}
	}

	/** Adds the owner and closes setup in one compare-and-swap. */
	private async createOwner(
		input: SetupRequest,
		passwordHash: string,
		seen: SetupRecord | null,
		claim: SetupClaim | null,
	): Promise<AuthSession> {
		const now = this.now();
		const record = this.newUser(
			{ ...input, role: "owner" },
			passwordHash,
			"setup",
			null,
			now,
			true,
		);
		const session = issueSession(record, now);
		// This compare-and-swap is the only gate: a concurrent setup loses here.
		// It commits the owner too, so nothing after it can admit another owner.
		await this.mutate(
			this.setup,
			"default",
			(setup, at) => {
				this.assertSetupHeld(setup, seen, claim, at);
				setup.completedAt = iso(at);
				setup.ownerId = record._id;
				setup.owner = record;
				setup.setupTokenHash = this.setupHash;
				setup.setupClaim = null;
			},
			emptySetup,
		);
		try {
			await this.insertUser(record, true);
		} catch {
			// Committed already: the next request finishes copying the account.
			throw new AccountError(
				"Setup was saved, but your account isn't ready yet. Reload to sign in.",
				503,
			);
		}
		await this.forgetEmbeddedOwner(record._id);
		this.completed = true;
		return { ...session, user: publicMember(record, await this.defaultId()) };
	}

	/**
	 * Takes the setup claim if nothing changed since `seen` and nobody else
	 * holds it. With `reopen`, setup also reads as open until the new owner
	 * commits, as the data it guards is about to be deleted.
	 */
	private async claimSetup(
		seen: SetupRecord | null,
		reopen: boolean,
	): Promise<SetupClaim> {
		const holder = randomUUID();
		let deadline = 0;
		await this.mutate(
			this.setup,
			"default",
			(setup, now) => {
				if (setup.revision !== (seen?.revision ?? 0))
					throw this.setupConflict(setup);
				if (this.claimActive(setup, now)) throw this.setupBusy();
				setup.setupClaim = { holder, expiresAt: iso(now + SETUP_CLAIM_MS) };
				deadline = now + SETUP_CLAIM_MS - SETUP_CLAIM_MARGIN_MS;
				if (reopen) {
					setup.completedAt = null;
					setup.ownerId = null;
					setup.owner = null;
					setup.ownerLock = null;
				}
			},
			emptySetup,
		);
		return {
			holder,
			fence: () => {
				if (this.now() >= deadline)
					throw new AccountError(
						"Setup took too long and was not saved. Try again.",
						503,
					);
			},
		};
	}

	private claimActive(setup: SetupRecord, now: number) {
		return Boolean(
			setup.setupClaim && Date.parse(setup.setupClaim.expiresAt) > now,
		);
	}

	/**
	 * Whether this request may close setup: as the claim holder, or without a
	 * claim only if the record is unchanged since `seen` and nobody holds one.
	 */
	private assertSetupHeld(
		setup: SetupRecord,
		seen: SetupRecord | null,
		claim: SetupClaim | null,
		now: number,
	) {
		if (claim) {
			if (setup.setupClaim?.holder !== claim.holder)
				throw this.setupConflict(setup);
			claim.fence();
			return;
		}
		// Any write since we looked means another setup got there first.
		if (setup.revision !== (seen?.revision ?? 0))
			throw this.setupConflict(setup);
		if (this.claimActive(setup, now)) throw this.setupBusy();
	}

	private async releaseClaim(holder: string) {
		await this.mutate(
			this.setup,
			"default",
			(setup) => {
				if (setup.setupClaim?.holder === holder) setup.setupClaim = null;
			},
			new AccountError("Not found.", 404),
		).catch(() => {});
	}

	/**
	 * Setup with the setup token onto an account that already exists: it gets
	 * the new password and the owner role, and every other session signs out.
	 * The claim is held throughout, so a concurrent setup can't change the
	 * account too; a request that dies after changing it leaves setup open to
	 * retry once the claim expires.
	 */
	private async recoverAccount(
		id: string,
		input: SetupRequest,
		passwordHash: string,
		claim: SetupClaim,
	): Promise<AuthSession> {
		const defaultId = await this.defaultId();
		const recovered = await this.mutate(
			this.users,
			id,
			(record, now) => {
				claim.fence();
				// Stored memberships stay dormant while the account is an owner.
				record.workspaces = memberships(record, defaultId);
				record.name = input.name.trim();
				record.role = "owner";
				record.passwordHash = passwordHash;
				record.failedSignIns = [];
				record.sessions = [];
				record.lastSignInAt = iso(now);
				record.updatedAt = iso(now);
				const session = issueSession(record, now);
				return { ...session, user: publicMember(record, defaultId) };
			},
			missingMember(),
		);
		await this.mutate(
			this.setup,
			"default",
			(setup, at) => {
				this.assertSetupHeld(setup, null, claim, at);
				setup.completedAt ??= iso(at);
				setup.ownerId = id;
				setup.owner = null;
				setup.setupTokenHash = this.setupHash;
				setup.setupClaim = null;
			},
			emptySetup,
		);
		this.completed = true;
		return recovered;
	}
	private setupDone() {
		return new AccountError("Setup is already complete. Sign in instead.", 409);
	}
	private setupBusy() {
		return new AccountError(
			"Another setup is in progress. Try again in a moment.",
			409,
		);
	}
	/** The setup record changed after this request read it. */
	private setupConflict(setup: SetupRecord) {
		const closed =
			Boolean(setup.completedAt && setup.ownerId) &&
			(this.setupHash === null || setup.setupTokenHash === this.setupHash);
		return closed
			? this.setupDone()
			: new AccountError("Setup changed during this request. Try again.", 409);
	}

	/**
	 * Unknown emails take the same time and answer as a wrong password. After
	 * repeated failures an account is throttled for the rest of the window.
	 */
	async signIn(input: SignInRequest): Promise<AuthSession> {
		const email = normalizeEmail(input.email);
		const user = await this.storage(() => this.users.findBy("email", email));
		if (!user) {
			await verifyDecoy(input.password);
			throw incorrect();
		}
		const failures = recentFailures(user, this.now());
		if (failures.length >= SIGN_IN_MAX_FAILURES) throw this.throttled(failures);
		const valid = await verifyPassword(input.password, user.passwordHash);
		const defaultId = await this.defaultId();
		type Outcome =
			| { kind: "throttled"; failures: string[] }
			| { kind: "incorrect" }
			| { kind: "signed-in"; session: AuthSession };
		const outcome = await this.mutate<UserRecord, Outcome>(
			this.users,
			user._id,
			(record, now) => {
				// Re-check at commit: concurrent guesses must not slip past the limit,
				// and a correct guess beyond it must not be confirmed.
				const recent = recentFailures(record, now);
				if (recent.length >= SIGN_IN_MAX_FAILURES)
					return { kind: "throttled", failures: recent };
				if (!valid || record.passwordHash !== user.passwordHash) {
					record.failedSignIns = [iso(now), ...recent];
					return { kind: "incorrect" };
				}
				record.failedSignIns = [];
				record.lastSignInAt = iso(now);
				return {
					kind: "signed-in",
					session: {
						...issueSession(record, now),
						user: publicMember(record, defaultId),
					},
				};
			},
			incorrect(),
		);
		if (outcome.kind === "throttled") throw this.throttled(outcome.failures);
		if (outcome.kind === "incorrect") throw incorrect();
		return outcome.session;
	}
	private throttled(failures: string[]) {
		const wait =
			SIGN_IN_WINDOW_MS - (this.now() - Date.parse(failures.at(-1) ?? ""));
		return new AccountError(
			`Too many failed sign-in attempts. Try again in ${Math.max(1, Math.ceil(wait / 60_000))} minutes.`,
			429,
		);
	}

	async authenticate(token: string): Promise<{
		member: TeamMember;
		expiresAt: string;
		/** Names the session, and cannot sign in. */
		sessionId: string;
	} | null> {
		const match = SESSION_PATTERN.exec(token);
		if (!match) return null;
		const record = await this.storage(() => this.users.get(match[1]));
		if (!record) return null;
		const now = this.now();
		const session = record.sessions.find(
			(item) =>
				Date.parse(item.expiresAt) > now && secretMatches(token, item.hash),
		);
		return session
			? {
					member: publicMember(record, await this.defaultId()),
					expiresAt: session.expiresAt,
					sessionId: session.hash,
				}
			: null;
	}

	/**
	 * The live sessions of a person, or null when there is no such account. An
	 * id is the `sessionId` of `authenticate`.
	 */
	async sessionsOf(
		userId: string,
	): Promise<Array<{ id: string; expiresAt: string }> | null> {
		const record = await this.storage(() => this.users.get(userId));
		if (!record) return null;
		const now = this.now();
		return record.sessions
			.filter((session) => Date.parse(session.expiresAt) > now)
			.map(({ hash, expiresAt }) => ({ id: hash, expiresAt }));
	}

	async signOut(token: string) {
		const match = SESSION_PATTERN.exec(token);
		if (!match) return;
		const hash = tokenHash(token);
		await this.mutate(
			this.users,
			match[1],
			(record) => {
				record.sessions = record.sessions.filter(
					(session) => session.hash !== hash,
				);
			},
			new AccountError("Not found.", 404),
		).catch((error) => {
			if (!(error instanceof AccountError && error.statusCode === 404))
				throw error;
		});
	}

	/** Self-service change. Other sessions for the account are signed out. */
	async changePassword(
		member: TeamMember,
		currentToken: string,
		input: ChangePasswordRequest,
	) {
		assertPassword(input.newPassword);
		const record = await this.storage(() => this.users.get(member.id));
		if (!record) throw missingMember();
		if (recentFailures(record, this.now()).length >= SIGN_IN_MAX_FAILURES)
			throw new AccountError("Too many failed attempts. Try again later.", 429);
		const valid = await verifyPassword(
			input.currentPassword,
			record.passwordHash,
		);
		const passwordHash = valid ? await hashPassword(input.newPassword) : "";
		const keep = tokenHash(currentToken);
		const changed = await this.mutate(
			this.users,
			member.id,
			(current, now) => {
				if (!valid) {
					current.failedSignIns = [iso(now), ...recentFailures(current, now)];
					return false;
				}
				// A reset or sign-out since we verified wins over this change.
				if (
					current.passwordHash !== record.passwordHash ||
					!current.sessions.some((session) => session.hash === keep)
				)
					throw new AccountError(
						"Your account changed during this request. Sign in again and retry.",
						409,
					);
				current.passwordHash = passwordHash;
				current.failedSignIns = [];
				current.sessions = current.sessions.filter(
					(session) => session.hash === keep,
				);
				current.updatedAt = iso(now);
				return true;
			},
			missingMember(),
		);
		if (!changed)
			throw new AccountError("Your current password is incorrect.", 403);
	}

	static canManage(actor: TeamMember) {
		return actor.role !== "member";
	}

	async team(actor: TeamMember): Promise<TeamSettings> {
		const [users, invites, defaultId] = await Promise.all([
			this.storage(() => this.users.list()),
			this.storage(() => this.invites.list()),
			this.defaultId(),
		]);
		const now = this.now();
		// Owners and admins see every membership. A member sees others'
		// memberships only in workspaces they share, so the team list never
		// reveals who belongs to a workspace the caller cannot open.
		const shared = AccountStore.canManage(actor)
			? null
			: new Set(actor.workspaces.map((item) => item.workspaceId));
		const visible = (member: TeamMember): TeamMember =>
			shared && member.id !== actor.id
				? {
						...member,
						workspaces: member.workspaces.filter((item) =>
							shared.has(item.workspaceId),
						),
					}
				: member;
		return {
			members: users
				.map((user) => visible(publicMember(user, defaultId)))
				.sort(
					(a, b) =>
						a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
				),
			invites: invites
				.map((invite) => publicInvite(invite, now))
				.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
				.slice(0, LISTED_INVITES),
			persistence: this.persistence,
			currentUserId: actor.id,
			canManage: AccountStore.canManage(actor),
		};
	}

	private authorize(actor: TeamMember, roles: TeamRole[]) {
		if (!AccountStore.canManage(actor))
			throw new AccountError(
				"Only owners and admins can manage the team.",
				403,
			);
		if (roles.includes("owner") && actor.role !== "owner")
			throw new AccountError(
				"Only owners can invite, add, change, or remove owners.",
				403,
			);
	}

	private async ownerCount() {
		return (await this.storage(() => this.users.list())).filter(
			(record) => record.role === "owner",
		).length;
	}

	private async member(id: string) {
		const record = await this.storage(() => this.users.get(id));
		if (!record) throw missingMember();
		return record;
	}

	/** Adds an account directly with an initial password the admin shares. */
	async addMember(
		input: AddTeamMemberRequest,
		actor: TeamMember,
	): Promise<TeamMember> {
		this.authorize(actor, [input.role]);
		assertPassword(input.password);
		assertMembershipRole(input.role, input.workspace);
		await this.assertEmailAvailable(normalizeEmail(input.email));
		const record = this.newUser(
			input,
			await hashPassword(input.password),
			"added",
			actorName(actor),
			this.now(),
			false,
			input.workspace ? [input.workspace] : [],
		);
		if (input.workspace)
			record.membershipActions = [
				membershipAction(record, input.workspace.workspaceId, actor, {
					before: null,
					after: input.workspace.role,
					at: record.createdAt,
				}),
			];
		await this.insertUser(record);
		return publicMember(record, await this.defaultId());
	}

	/**
	 * Runs a change that may remove an owner while holding a lease on the setup
	 * record, so concurrent demotions or removals see each other's results and
	 * cannot leave the team without an owner. `fence` must run immediately
	 * before the final write: it refuses to commit once the lease is too close
	 * to expiring, so a stalled holder cannot race the next one.
	 */
	private async withOwnerLock<T>(
		work: (fence: () => void) => Promise<T>,
	): Promise<T> {
		const holder = randomUUID();
		const deadline = this.now() + OWNER_LOCK_MS - OWNER_LOCK_MARGIN_MS;
		const fence = () => {
			if (this.now() >= deadline)
				throw new AccountError(
					"This owner change took too long and was not saved. Try again.",
					503,
				);
		};
		await this.mutate(
			this.setup,
			"default",
			(setup, now) => {
				if (setup.ownerLock && Date.parse(setup.ownerLock.expiresAt) > now)
					throw new AccountError(
						"Another owner change is in progress. Try again in a moment.",
						409,
					);
				setup.ownerLock = { holder, expiresAt: iso(now + OWNER_LOCK_MS) };
			},
			new AccountError("Finish setup before managing the team.", 409),
		);
		try {
			return await work(fence);
		} finally {
			await this.mutate(
				this.setup,
				"default",
				(setup) => {
					if (setup.ownerLock?.holder === holder) setup.ownerLock = null;
				},
				new AccountError("Not found.", 404),
			).catch(() => {});
		}
	}

	async updateMember(
		id: string,
		input: UpdateTeamMemberRequest,
		actor: TeamMember,
	): Promise<TeamMember> {
		const current = await this.member(id);
		this.authorize(actor, [current.role, input.role]);
		const defaultId = await this.defaultId();
		const demotes = current.role === "owner" && input.role !== "owner";
		const apply = async (fence?: () => void) => {
			const owners = demotes ? await this.ownerCount() : 0;
			return this.mutate(
				this.users,
				id,
				(record, now) => {
					this.authorize(actor, [record.role, input.role]);
					if (record.role === "owner" && input.role !== "owner") {
						// Became an owner after we looked: retry so the lock applies.
						if (!demotes) throw changedMember();
						if (owners <= 1) throw lastOwner();
					}
					fence?.();
					// Stored memberships stay as they are: dormant while the account
					// is an owner or admin, and in force again after a demotion.
					record.workspaces = memberships(record, defaultId);
					record.name = input.name.trim();
					record.role = input.role;
					record.updatedAt = iso(now);
					return publicMember(record, defaultId);
				},
				missingMember(),
			);
		};
		return demotes ? this.withOwnerLock(apply) : apply();
	}

	/** Sets a new password for another member and signs them out everywhere. */
	async resetPassword(
		id: string,
		password: string,
		actor: TeamMember,
	): Promise<TeamMember> {
		const current = await this.member(id);
		this.authorize(actor, [current.role]);
		if (actor.id === id)
			throw new AccountError("Use Change password for your own account.", 409);
		assertPassword(password);
		const passwordHash = await hashPassword(password);
		const defaultId = await this.defaultId();
		return this.mutate(
			this.users,
			id,
			(record, now) => {
				// The member may have been promoted while the password hashed.
				this.authorize(actor, [record.role]);
				record.passwordHash = passwordHash;
				record.sessions = [];
				record.failedSignIns = [];
				record.updatedAt = iso(now);
				return publicMember(record, defaultId);
			},
			missingMember(),
		);
	}

	async removeMember(id: string, actor: TeamMember): Promise<TeamMember> {
		const seen = await this.member(id);
		this.authorize(actor, [seen.role]);
		if (actor.id === id)
			throw new AccountError(
				"You can't remove yourself. Ask another owner or admin.",
				409,
			);
		const remove = async (fence?: () => void) => {
			const record = seen.role === "owner" ? await this.member(id) : seen;
			if (record.role !== seen.role) throw changedMember();
			if (record.role === "owner" && (await this.ownerCount()) <= 1)
				throw lastOwner();
			fence?.();
			// Sessions live in the member document, so removal signs them out
			// everywhere. The revision check refuses a member changed meanwhile.
			if (!(await this.storage(() => this.users.remove(id, record.revision))))
				throw changedMember();
			return publicMember(record, await this.defaultId());
		};
		return seen.role === "owner" ? this.withOwnerLock(remove) : remove();
	}

	async createInvite(
		input: CreateTeamInviteRequest,
		actor: TeamMember,
	): Promise<TeamInviteSecret> {
		this.authorize(actor, [input.role]);
		assertMembershipRole(input.role, input.workspace);
		const now = this.now();
		const id = randomUUID();
		const { secret, hash, masked } = newSecret("inv", id);
		const record: InviteRecord = {
			_id: id,
			revision: 0,
			hash,
			prefix: masked,
			role: input.role,
			createdAt: iso(now),
			createdBy: actorName(actor),
			expiresAt: iso(now + input.ttlDays * 86_400_000),
			acceptedAt: null,
			acceptedBy: null,
			acceptedUserId: null,
			revokedAt: null,
			workspace: input.workspace ?? null,
		};
		await this.storage(() => this.invites.insert(record));
		return { invite: publicInvite(record, now), token: secret };
	}

	async revokeInvite(id: string, actor: TeamMember): Promise<TeamInvite> {
		const invite = await this.storage(() => this.invites.get(id));
		if (!invite) throw new AccountError("Invite not found.", 404);
		this.authorize(actor, [invite.role]);
		return this.mutate(
			this.invites,
			id,
			(record, now) => {
				if (!record.acceptedAt && !record.revokedAt)
					record.revokedAt = iso(now);
				return publicInvite(record, now);
			},
			new AccountError("Invite not found.", 404),
		);
	}

	private async openInvite(token: string) {
		const match = INVITE_PATTERN.exec(token);
		if (!match) throw invalidInvite();
		const record = await this.storage(() => this.invites.get(match[1]));
		if (
			!record ||
			!secretMatches(token, record.hash) ||
			publicInvite(record, this.now()).status !== "pending"
		)
			throw invalidInvite();
		return record;
	}

	async previewInvite(token: string): Promise<InvitePreview> {
		const record = await this.openInvite(token);
		return {
			role: record.role,
			invitedBy: record.createdBy,
			expiresAt: record.expiresAt,
		};
	}

	/** Redeems a single-use invite link: claims it, then creates the account. */
	async acceptInvite(input: AcceptInviteRequest): Promise<AuthSession> {
		assertPassword(input.password);
		const invite = await this.openInvite(input.token);
		const email = normalizeEmail(input.email);
		await this.assertEmailAvailable(email);
		const passwordHash = await hashPassword(input.password);
		const now = this.now();
		const record = this.newUser(
			{ email, name: input.name, role: invite.role },
			passwordHash,
			"invite",
			invite.createdBy,
			now,
			true,
			// An invite from before workspaces grants what a member had then:
			// the default workspace, through the missing-field read rule.
			invite.workspace === undefined
				? undefined
				: invite.workspace
					? [invite.workspace]
					: [],
		);
		await this.mutate(
			this.invites,
			invite._id,
			(current, at) => {
				if (publicInvite(current, at).status !== "pending")
					throw invalidInvite();
				current.acceptedAt = iso(at);
				current.acceptedBy = email;
				current.acceptedUserId = record._id;
			},
			invalidInvite(),
		);
		const session = issueSession(record, now);
		try {
			await this.insertUser(record);
		} catch (error) {
			// Give the link back if the account could not be created.
			await this.mutate(
				this.invites,
				invite._id,
				(current) => {
					if (current.acceptedUserId === record._id) {
						current.acceptedAt = null;
						current.acceptedBy = null;
						current.acceptedUserId = null;
					}
				},
				invalidInvite(),
			).catch(() => {});
			throw error;
		}
		return { ...session, user: publicMember(record, await this.defaultId()) };
	}

	/** Current workspace access for a single identity, including inherited org roles. */
	async workspaceMember(
		workspaceId: string,
		id: string,
	): Promise<WorkspaceMember | null> {
		const user = await this.storage(() => this.users.get(id));
		if (!user) return null;
		const implicit = user.role !== "member";
		const membership = memberships(user, await this.defaultId()).find(
			(item) => item.workspaceId === workspaceId,
		);
		if (!implicit && !membership) return null;
		return {
			id: user._id,
			email: user.email,
			name: user.name,
			orgRole: user.role,
			role: implicit ? "admin" : (membership as WorkspaceMembership).role,
			implicit,
		};
	}

	/** Everyone who can open `workspaceId`, and its recent membership changes. */
	async workspaceMembers(workspace: {
		id: string;
		isDefault: boolean;
	}): Promise<WorkspaceMembers> {
		const [users, defaultId] = await Promise.all([
			this.storage(() => this.users.list()),
			this.defaultId(),
		]);
		const members: WorkspaceMember[] = [];
		for (const user of users) {
			const implicit = user.role !== "member";
			const membership = memberships(user, defaultId).find(
				(item) => item.workspaceId === workspace.id,
			);
			if (!implicit && !membership) continue;
			members.push({
				id: user._id,
				email: user.email,
				name: user.name,
				orgRole: user.role,
				role: implicit ? "admin" : (membership as WorkspaceMembership).role,
				implicit,
			});
		}
		return {
			members: members.sort(
				(a, b) =>
					Number(b.implicit) - Number(a.implicit) ||
					a.email.localeCompare(b.email),
			),
			actions: users
				.flatMap((user) => user.membershipActions ?? [])
				.filter((action) => action.workspaceId === workspace.id)
				.sort((a, b) => b.timestamp.localeCompare(a.timestamp))
				.slice(0, MAX_MEMBERSHIP_ACTIONS),
		};
	}

	/**
	 * Grants or changes a member's role in a workspace. The membership and its
	 * audit entry live in the member's own document, so both commit in one
	 * compare-and-swap even on standalone MongoDB.
	 */
	async setWorkspaceMember(
		workspaceId: string,
		userId: string,
		role: WorkspaceRole | null,
		actor: TeamMember,
	): Promise<WorkspaceMembers> {
		const defaultId = await this.defaultId();
		const workspaceRef = {
			id: workspaceId,
			isDefault: workspaceId === defaultId,
		};
		const seen = await this.member(userId);
		const current =
			memberships(seen, defaultId).find(
				(item) => item.workspaceId === workspaceId,
			)?.role ?? null;
		// Nothing to change: skip the write, so a no-op never races a real edit.
		if (seen.role === "member" && current === role && role !== null)
			return this.workspaceMembers(workspaceRef);
		await this.mutate(
			this.users,
			userId,
			(record, now) => {
				if (record.role !== "member")
					throw new AccountError(
						"Owners and admins already have access to every workspace.",
						409,
					);
				const current = memberships(record, defaultId);
				const before =
					current.find((item) => item.workspaceId === workspaceId)?.role ??
					null;
				if (before === null && role === null)
					throw new AccountError(
						"This person is not a member of the workspace.",
						404,
					);
				if (before === role) return;
				record.workspaces = [
					...current.filter((item) => item.workspaceId !== workspaceId),
					...(role ? [{ workspaceId, role }] : []),
				];
				record.membershipActions = [
					membershipAction(record, workspaceId, actor, {
						before,
						after: role,
						at: iso(now),
					}),
					...(record.membershipActions ?? []),
				].slice(0, MAX_MEMBERSHIP_ACTIONS);
				record.updatedAt = iso(now);
			},
			missingMember(),
		);
		return this.workspaceMembers(workspaceRef);
	}

	async close() {
		await this.mongo?.close();
	}
}
