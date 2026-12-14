import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { expect } from "vitest";

/** Exercise custom dropdowns through the visible popup; keep native input events. */
export function changeControl(
	element: HTMLElement,
	init: { target: { value?: string; files?: File[] } },
) {
	if (!element.classList.contains("dropdown-trigger"))
		return fireEvent.change(element, init);
	fireEvent.click(element);
	const option = screen
		.getAllByRole("option")
		.find((item) => item.getAttribute("data-value") === init.target.value);
	if (!option) throw new Error(`No dropdown option ${init.target.value}`);
	fireEvent.pointerDown(option, { pointerType: "mouse" });
	fireEvent.click(option);
}

/**
 * Opens a tab of Admin from the sidebar.
 * jsdom 31 follows the anchor on a later task. Drain that task first so the
 * tab click sets the address that stays.
 */
export async function openAdmin(
	tab: "Agents" | "Service Accounts" | "Team" | "Workspaces",
) {
	fireEvent.click(screen.getByRole("link", { name: "Admin" }));
	await act(async () => {
		for (let step = 0; step < 6; step++)
			await new Promise((resolve) => setImmediate(resolve));
	});
	fireEvent.click(await screen.findByRole("tab", { name: tab }));
	await waitFor(() =>
		expect(
			screen.getByRole("tab", { name: tab }).getAttribute("aria-selected"),
		).toBe("true"),
	);
}

export function dropdownOptions(element: HTMLElement) {
	fireEvent.click(element);
	const options = screen.getAllByRole("option");
	fireEvent.keyDown(screen.getByRole("listbox"), { key: "Escape" });
	return options;
}
