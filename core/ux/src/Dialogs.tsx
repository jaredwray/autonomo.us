import { AlertDialog } from "@base-ui/react/alert-dialog";
import { Dialog } from "@base-ui/react/dialog";
import { type ReactNode, type RefObject, useState } from "react";
import { Icon } from "./Icons.js";

// Base UI owns the modal behaviour: the focus trap, Escape, returning focus
// to what opened the dialog, and hiding the page behind from assistive tech.

/**
 * A focused task over the page. `modal` is centered, for a short flow;
 * `drawer` slides over the right edge, for one record with a lot in it.
 */
export function Modal({
	open,
	title,
	description,
	variant = "modal",
	className = "",
	dismissible = true,
	locked = false,
	initialFocus,
	onBack,
	onClose,
	children,
}: {
	open: boolean;
	title: string;
	/** One line under the title, read out with it. */
	description?: string;
	variant?: "modal" | "drawer";
	className?: string;
	/** Whether a click outside closes it. Off where typing would be lost. */
	dismissible?: boolean;
	/**
	 * Nothing closes it or goes back but its own content: for a value shown
	 * only once, or a request whose answer would otherwise reach nobody.
	 */
	locked?: boolean;
	/** What takes focus on opening, instead of the first control. */
	initialFocus?: RefObject<HTMLElement | null>;
	/** Shows a Back button, for a step after the first. */
	onBack?(): void;
	onClose(): void;
	children: ReactNode;
}) {
	return (
		<Dialog.Root
			open={open}
			disablePointerDismissal={locked || !dismissible}
			onOpenChange={(next) => {
				if (!next && !locked) onClose();
			}}
		>
			<Dialog.Portal>
				<Dialog.Backdrop className="dialog-backdrop" />
				<Dialog.Popup
					className={`dialog-popup dialog-${variant} ${className}`}
					initialFocus={initialFocus}
				>
					<header className="dialog-header">
						{onBack && !locked && (
							<button
								type="button"
								className="button dialog-back"
								onClick={onBack}
							>
								Back
							</button>
						)}
						<div className="dialog-heading">
							<Dialog.Title className="dialog-title">{title}</Dialog.Title>
							{description && (
								<Dialog.Description className="dialog-description">
									{description}
								</Dialog.Description>
							)}
						</div>
						{!locked && (
							<Dialog.Close className="icon-button" aria-label="Close">
								<Icon name="close" />
							</Dialog.Close>
						)}
					</header>
					<div className="dialog-body">{children}</div>
				</Dialog.Popup>
			</Dialog.Portal>
		</Dialog.Root>
	);
}

/**
 * Asks before something that cannot be undone. It stays open while the work
 * runs, and shows the gateway's own words when the work is refused.
 */
export function ConfirmDialog({
	open,
	title,
	confirmLabel,
	busyLabel,
	onConfirm,
	onClose,
	children,
}: {
	open: boolean;
	title: string;
	confirmLabel: string;
	busyLabel: string;
	/** Does the work. If it rejects, the reason is shown and the dialog stays. */
	onConfirm(): Promise<void>;
	onClose(): void;
	/** What will happen, in a sentence or two. */
	children: ReactNode;
}) {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	return (
		<AlertDialog.Root
			open={open}
			onOpenChange={(next) => {
				if (next || busy) return;
				setError("");
				onClose();
			}}
		>
			<AlertDialog.Portal>
				<AlertDialog.Backdrop className="dialog-backdrop" />
				<AlertDialog.Popup className="dialog-popup dialog-modal dialog-confirm">
					<AlertDialog.Title className="dialog-title">
						{title}
					</AlertDialog.Title>
					<AlertDialog.Description className="dialog-confirm-text">
						{children}
					</AlertDialog.Description>
					{error && (
						<div className="banner-error" role="alert">
							{error}
						</div>
					)}
					<div className="form-actions">
						<AlertDialog.Close className="button" disabled={busy}>
							Cancel
						</AlertDialog.Close>
						<button
							className="button danger"
							type="button"
							disabled={busy}
							onClick={async () => {
								setBusy(true);
								setError("");
								try {
									await onConfirm();
								} catch (cause) {
									setError(
										cause instanceof Error
											? cause.message
											: "That did not work. Try again.",
									);
									setBusy(false);
									return;
								}
								setBusy(false);
								onClose();
							}}
						>
							{busy ? busyLabel : confirmLabel}
						</button>
					</div>
				</AlertDialog.Popup>
			</AlertDialog.Portal>
		</AlertDialog.Root>
	);
}
