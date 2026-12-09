/** What waits for the person behind a tab or a sidebar link, as a count. */
export type Attention = { count: number; one: string; many: string };

/**
 * A page's sections as ARIA tabs: arrow keys, Home, and End move between
 * them, and one panel follows the selected tab. Tab ids are
 * `<idPrefix>-tab-<tab>` and the panel's is `<idPrefix>-panel`, so the panel
 * can name the tab that labels it. A tab with `attention` shows its count
 * the way the sidebar does: the tab keeps its name and the count describes it.
 */
export function PageTabs<T extends string>({
	label,
	idPrefix,
	tabs,
	selected,
	onSelect,
}: {
	label: string;
	idPrefix: string;
	tabs: readonly { id: T; label: string; attention?: Attention }[];
	selected: T;
	onSelect(tab: T): void;
}) {
	return (
		<div
			className="page-tabs"
			role="tablist"
			aria-label={label}
			onKeyDown={(event) => {
				const at = tabs.findIndex((tab) => tab.id === selected);
				const next =
					event.key === "ArrowRight"
						? tabs[(at + 1) % tabs.length]
						: event.key === "ArrowLeft"
							? tabs[(at + tabs.length - 1) % tabs.length]
							: event.key === "Home"
								? tabs[0]
								: event.key === "End"
									? tabs[tabs.length - 1]
									: undefined;
				if (!next) return;
				event.preventDefault();
				onSelect(next.id);
				document.getElementById(`${idPrefix}-tab-${next.id}`)?.focus();
			}}
		>
			{tabs.map((tab) => {
				const waiting = tab.attention?.count ? tab.attention : null;
				const id = `${idPrefix}-tab-${tab.id}`;
				return (
					<button
						key={tab.id}
						type="button"
						role="tab"
						id={id}
						aria-controls={`${idPrefix}-panel`}
						aria-selected={selected === tab.id}
						aria-label={waiting ? tab.label : undefined}
						aria-describedby={waiting ? `${id}-attention` : undefined}
						tabIndex={selected === tab.id ? 0 : -1}
						onClick={() => onSelect(tab.id)}
					>
						{tab.label}
						{waiting && (
							<span id={`${id}-attention`} className="nav-attention approvals">
								{waiting.count > 99 ? "99+" : waiting.count}
								<span className="visually-hidden">
									{" "}
									{waiting.count === 1 ? waiting.one : waiting.many}
								</span>
							</span>
						)}
					</button>
				);
			})}
		</div>
	);
}
