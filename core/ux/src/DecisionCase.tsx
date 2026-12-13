import type {
	ActOnDecision,
	DecisionAction,
	DecisionCase,
	WorkspaceAccess,
} from "@autonomo.us/common";
import { useState } from "react";
import { organizationRequest } from "./api.js";
import { boardHash } from "./board-route.js";
import { Dropdown } from "./Dropdown.js";
import { loopLink } from "./loops-state.js";
import {
	PositionPicker,
	RouteTrace,
	useOrgAction,
} from "./OrganizationControls.js";
import { orgLink, useOrgRead } from "./organization-state.js";
import "./organization.css";

function CaseDetail({
	workspace,
	id,
	revision,
	refresh,
}: {
	workspace: string;
	id: string;
	revision: number;
	refresh: () => void;
}) {
	const [choice, setChoice] = useState<DecisionAction | null>(null);
	const [reason, setReason] = useState("");
	const [note, setNote] = useState("");
	const [target, setTarget] = useState("");
	const action = useOrgAction();
	const resource = useOrgRead<DecisionCase>(
		workspace,
		`/cases/${encodeURIComponent(id)}`,
		revision,
		organizationRequest,
		!choice && !action.busy,
	);
	const c = resource.data;
	if (resource.error)
		return (
			<article className="card">
				<p role="alert">{resource.error}</p>
			</article>
		);
	if (!c)
		return (
			<article className="card" role="status">
				Loading decision…
			</article>
		);
	async function act(record: DecisionCase, kind: DecisionAction) {
		window.location.hash = orgLink(
			workspace,
			"board/decisions",
			"cases",
			record.id,
		);
		const input: ActOnDecision = {
			action: kind,
			expectedRevision: record.revision,
			reason: kind === "approve" ? undefined : reason.trim() || undefined,
			note: note.trim() || undefined,
			targetPositionId: kind === "handoff" ? target : undefined,
		};
		try {
			await organizationRequest<DecisionCase>(
				workspace,
				`/cases/${encodeURIComponent(record.id)}/act`,
				{ method: "POST", body: input },
			);
			setChoice(null);
			setReason("");
			setNote("");
			setTarget("");
		} finally {
			refresh();
		}
	}
	const linkedRun = /^loop-run:([\w-]+):([\w-]+)$/.exec(c.sourceWorkId);
	return (
		<article className="card org-case">
			<p className="eyebrow">
				{c.decisionKey} · {c.status.replaceAll("_", " ")}
			</p>
			<h2>{c.question}</h2>
			<dl>
				<dt>Blocked work</dt>
				<dd>
					{linkedRun ? (
						<a
							href={loopLink(
								workspace,
								linkedRun[1],
								"workflow",
								"activity",
								linkedRun[2],
							)}
						>
							View workflow run
						</a>
					) : c.cardId ? (
						<a href={boardHash(workspace, c.cardId)}>Card {c.cardId}</a>
					) : (
						c.sourceWorkId
					)}{" "}
					· revision {c.sourceRevision}
				</dd>
				<dt>Requested by</dt>
				<dd>{c.requester.name}</dd>
				<dt>Assigned to</dt>
				<dd>{c.assignee?.name ?? "Human triage"}</dd>
				<dt>Due</dt>
				<dd>
					{c.deadline
						? new Date(c.deadline).toLocaleString()
						: "No active deadline"}
				</dd>
			</dl>
			{c.evidence.length > 0 && (
				<section>
					<h3>Evidence</h3>
					<ul>
						{c.evidence.map((e) => (
							<li key={e.ref}>
								<strong>{e.label}</strong> <code>{e.ref}</code>
							</li>
						))}
					</ul>
				</section>
			)}
			{c.outcome && (
				<section>
					<h3>Outcome</h3>
					<p>
						{c.outcome.by.name} · {c.outcome.status.replaceAll("_", " ")}
						{c.outcome.reason && ` · ${c.outcome.reason}`}
					</p>
				</section>
			)}
			{action.error && <p role="alert">{action.error}</p>}
			{(c.canAct || c.canHandoff) && (
				<div className="org-form org-field">
					<label>
						Note for the case (optional)
						<textarea
							value={note}
							maxLength={2000}
							aria-describedby="org-case-note-hint"
							onChange={(e) => setNote(e.target.value)}
						/>
					</label>
					<small id="org-case-note-hint">
						Kept in this case's history with what you do next. Only the
						requester, whoever decides, and workspace admins read it.
						{c.cardId &&
							` Card ${c.cardId} shows the outcome and the reason given for it to everyone who can read the card, so reasoning that is not for everyone belongs here.`}
					</small>
				</div>
			)}
			{(c.canAct || c.canHandoff) && (
				<div className="org-actions">
					{c.canAct && (
						<>
							<button
								className="button primary"
								type="button"
								disabled={action.busy}
								onClick={() => void action.run(() => act(c, "approve"))}
							>
								Approve
							</button>
							<button
								className="button"
								type="button"
								disabled={action.busy}
								onClick={() => setChoice("request_changes")}
							>
								Request changes
							</button>
						</>
					)}
					{c.canHandoff && (
						<button
							className="button"
							type="button"
							disabled={action.busy}
							onClick={() => setChoice("handoff")}
						>
							Hand off
						</button>
					)}
				</div>
			)}
			{((choice === "request_changes" && c.canAct) ||
				(choice === "handoff" && c.canHandoff)) && (
				<form
					className="org-form"
					onSubmit={(e) => {
						e.preventDefault();
						if (choice) void action.run(() => act(c, choice));
					}}
				>
					{choice === "handoff" &&
						(c.status === "triage" ? (
							<PositionPicker
								workspace={workspace}
								label="Next position"
								value={target}
								onChange={setTarget}
							/>
						) : (
							<label>
								Next position
								<Dropdown
									value={target}
									onValueChange={setTarget}
									aria-label="Next position"
								>
									<option value="">Choose a fallback</option>
									{c.route.steps
										.slice(
											c.route.steps.findIndex(
												(s) => s.position.id === c.assigneePositionId,
											) + 1,
										)
										.map((s) => (
											<option key={s.position.id} value={s.position.id}>
												{s.position.title}
											</option>
										))}
								</Dropdown>
							</label>
						))}
					<label>
						Reason
						<textarea
							value={reason}
							onChange={(e) => setReason(e.target.value)}
							aria-describedby={
								choice === "request_changes" && c.cardId
									? "org-case-reason-hint"
									: undefined
							}
							required
						/>
					</label>
					{choice === "request_changes" && c.cardId && (
						<small id="org-case-reason-hint">
							Everyone who can read card {c.cardId} sees this reason.
						</small>
					)}
					<div className="org-actions">
						<button
							className="button primary"
							type="submit"
							disabled={
								action.busy ||
								!reason.trim() ||
								(choice === "handoff" && !target)
							}
						>
							Submit {choice === "handoff" ? "handoff" : "changes"}
						</button>
						<button
							className="button"
							type="button"
							onClick={() => setChoice(null)}
						>
							Cancel
						</button>
					</div>
				</form>
			)}
			<details>
				<summary>Routing at the time of request</summary>
				<RouteTrace workspace={workspace} route={c.route} />
			</details>
			<section>
				<h3>Decision history</h3>
				<ol className="org-history">
					{c.history.map((h, index) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: This immutable audit log is append-only and its sequence distinguishes simultaneous entries.
						<li key={`${h.at}-${index}`}>
							<strong>{h.event.replaceAll("_", " ")}</strong> ·{" "}
							{h.by?.name ?? "System"}
							{h.assignee ? ` · ${h.assignee.name}` : ""}
							<p>{h.reason}</p>
							{h.note && (
								<p className="org-case-note">
									<strong>Note for the case</strong> · {h.note}
								</p>
							)}
							<small>{new Date(h.at).toLocaleString()}</small>
						</li>
					))}
				</ol>
			</section>
		</article>
	);
}

/** One decision case on its own page, where whoever it waits on makes it. */
export function DecisionPage({
	workspace,
	id,
}: {
	workspace: WorkspaceAccess;
	id: string;
}) {
	const [revision, setRevision] = useState(0);
	return (
		<div className="dashboard">
			<a className="loop-back" href={boardHash(workspace.id)}>
				Back to the board
			</a>
			<header className="dashboard-header">
				<h1>Decision</h1>
			</header>
			<CaseDetail
				workspace={workspace.id}
				id={id}
				key={id}
				revision={revision}
				refresh={() => setRevision((v) => v + 1)}
			/>
		</div>
	);
}
