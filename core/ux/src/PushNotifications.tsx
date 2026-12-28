import type {
	PersonNoticeGroup,
	PushStatus,
	PushTestResult,
} from "@autonomo.us/common";
import { useEffect, useRef, useState } from "react";
import {
	fetchPushStatus,
	removePush,
	setMutedNotices,
	testPush,
} from "./api.js";
import {
	dismissPushOffer,
	offersPush,
	pushPermission,
	pushSupport,
	syncPush,
	turnOffPush,
	turnOnPush,
} from "./push.js";

const day = (value: string) =>
	new Date(value).toLocaleDateString(undefined, { dateStyle: "medium" });
const testText = ({ ok, error }: PushTestResult) =>
	ok
		? "We sent a test notification."
		: `The push service refused the test (${error}). Turn notifications off and on again.`;

/** Why this browser cannot turn notifications on, or null when it can. */
function obstacle(status: PushStatus): string | null {
	if (!status.available)
		return "This deployment cannot send browser notifications.";
	const support = pushSupport();
	if (support === "needs-install")
		return "On an iPhone or iPad, add autonomo.us to the Home Screen first. Tap Share, then Add to Home Screen. Open autonomo.us from the Home Screen, sign in, and turn on notifications here.";
	if (support === "unsupported")
		return "This browser cannot show notifications from autonomo.us.";
	if (pushPermission() === "denied")
		return "This browser blocks notifications from this site. Allow them in the site settings of the browser, then load this page again.";
	return null;
}

/** A person's browser notifications, in Profile settings. */
export function PushNotifications() {
	const [status, setStatus] = useState<PushStatus | null>(null);
	/** What runs now, as the text of its button. */
	const [busy, setBusy] = useState("");
	const [error, setError] = useState("");
	const [notice, setNotice] = useState("");
	const heading = useRef<HTMLHeadingElement>(null);

	useEffect(() => {
		let shown = true;
		const load = async () => {
			// A browser that cannot be renewed now still shows what is on.
			const synced = await syncPush().catch(() => null);
			const loaded = synced ?? (await fetchPushStatus());
			if (shown) setStatus(loaded);
		};
		load().catch(() => {
			if (shown) setError("Could not load your notifications.");
		});
		return () => {
			shown = false;
		};
	}, []);

	/** Runs `work`, then shows how things are. `moves`: its button goes away. */
	const run = async (
		label: string,
		work: () => Promise<string | undefined>,
		moves = false,
	) => {
		setBusy(label);
		setError("");
		setNotice("");
		try {
			// The first call of `work` must run in the click: Safari asks for
			// the permission only then.
			setNotice((await work()) ?? "");
			if (moves) heading.current?.focus();
		} catch (cause) {
			setError(
				cause instanceof Error
					? cause.message
					: "Could not change your notifications.",
			);
		} finally {
			await fetchPushStatus()
				.then(setStatus)
				.catch(() => {});
			setBusy("");
		}
	};

	const choice = (group: PersonNoticeGroup, text: string) => {
		const muted = status?.muted ?? [];
		return (
			<label className="push-choice">
				<input
					type="checkbox"
					checked={!muted.includes(group)}
					disabled={!!busy}
					onChange={(event) => {
						const on = event.target.checked;
						void run(group, async () => {
							await setMutedNotices([
								...muted.filter((each) => each !== group),
								...(on ? [] : [group]),
							]);
							return undefined;
						});
					}}
				/>
				<span>{text}</span>
			</label>
		);
	};
	const current = status?.subscriptions.find((each) => each.current);
	const others = status?.subscriptions.filter((each) => !each.current) ?? [];
	const blocked = status && obstacle(status);
	return (
		<section className="profile-card" aria-labelledby="notifications-heading">
			<h2 id="notifications-heading" ref={heading} tabIndex={-1}>
				Notifications
			</h2>
			{!status && !error && <p role="status">Loading…</p>}
			{status && (
				<>
					<p role="status">
						{notice ||
							blocked ||
							(current
								? "Notifications are on for this browser."
								: "Get a notification when an agent asks you a question, when a card is ready for your review or assigned to you, when someone mentions you, and when a decision waits for you.")}
					</p>
					{!blocked &&
						(current ? (
							<div className="profile-card-actions">
								<button
									className="button"
									type="button"
									disabled={!!busy}
									onClick={() =>
										run("test", async () => testText(await testPush()))
									}
								>
									{busy === "test" ? "Sending…" : "Send a test"}
								</button>
								<button
									className="button danger"
									type="button"
									disabled={!!busy}
									onClick={() =>
										run(
											"off",
											async () => {
												await turnOffPush();
												return undefined;
											},
											true,
										)
									}
								>
									{busy === "off" ? "Turning off…" : "Turn off"}
								</button>
							</div>
						) : (
							<button
								className="button primary"
								type="button"
								disabled={!!busy}
								onClick={() =>
									run(
										"on",
										async () => {
											const test = await turnOnPush(status.publicKey ?? "");
											if (test)
												return `Notifications are on for this browser. ${testText(test)}`;
											// A browser that blocks them now has its own text.
											return pushPermission() === "denied"
												? undefined
												: "You did not allow notifications. Turn them on again when you want them.";
										},
										true,
									)
								}
							>
								{busy === "on" ? "Turning on…" : "Turn on notifications"}
							</button>
						))}
					{others.length > 0 && (
						<>
							<h3>Other browsers</h3>
							<ul className="push-browsers">
								{others.map((each) => (
									<li key={each.id}>
										<span>
											{each.label}
											<small>
												Added {day(each.createdAt)}
												{each.lastError &&
													". The last notification did not arrive."}
											</small>
										</span>
										<button
											className="button"
											type="button"
											aria-label={`Remove ${each.label}`}
											disabled={!!busy}
											onClick={() =>
												run(
													each.id,
													async () => {
														await removePush(each.id);
														return undefined;
													},
													true,
												)
											}
										>
											Remove
										</button>
									</li>
								))}
							</ul>
						</>
					)}
					{status.available &&
						choice(
							"threads",
							"Also tell me of each reply in my threads, without a mention.",
						)}
					{status.available &&
						status.admin &&
						choice(
							"admin",
							"Also tell me what waits for a workspace admin, such as a Synapse proposal or a budget that is used up.",
						)}
				</>
			)}
			{error && (
				<p className="banner-error" role="alert">
					{error}
				</p>
			)}
		</section>
	);
}

/** Tells a person one time that this browser can show what needs them. */
export function PushHint() {
	const [shown, setShown] = useState(false);
	useEffect(() => {
		let mounted = true;
		if (offersPush())
			fetchPushStatus()
				.then(({ available, subscriptions }) => {
					if (mounted)
						setShown(available && !subscriptions.some((each) => each.current));
				})
				.catch(() => {});
		return () => {
			mounted = false;
		};
	}, []);
	if (!shown) return null;
	return (
		<p className="push-hint">
			<span>Get a notification when something needs you.</span>
			<a href="#/profile">Turn on notifications</a>
			<button
				className="button"
				type="button"
				onClick={() => {
					dismissPushOffer();
					setShown(false);
				}}
			>
				Dismiss
			</button>
		</p>
	);
}
