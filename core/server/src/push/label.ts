/** In order: Edge and Opera also name Chrome, and Chrome also names Safari. */
const BROWSERS: ReadonlyArray<readonly [RegExp, string]> = [
	[/\bEdg(?:e|A|iOS)?\//, "Edge"],
	[/\bOPR\//, "Opera"],
	[/\bSamsungBrowser\//, "Samsung Internet"],
	[/\b(?:Firefox|FxiOS)\//, "Firefox"],
	[/\b(?:Chrome|CriOS)\//, "Chrome"],
	[/\bSafari\//, "Safari"],
];
const SYSTEMS: ReadonlyArray<readonly [RegExp, string]> = [
	[/\biPhone\b/, "iPhone"],
	[/\biPad\b/, "iPad"],
	[/\bAndroid\b/, "Android"],
	[/\bWindows\b/, "Windows"],
	[/\bCrOS\b/, "ChromeOS"],
	[/\bMac OS X\b/, "macOS"],
	[/\bLinux\b/, "Linux"],
];
const first = (list: typeof BROWSERS, value: string) =>
	list.find(([pattern]) => pattern.test(value))?.[1];

/** "Chrome on macOS", for a person who looks for one of their browsers. */
export function browserLabel(userAgent: string | undefined): string {
	const value = userAgent ?? "";
	const browser = first(BROWSERS, value) ?? "A browser";
	const system = first(SYSTEMS, value);
	return system ? `${browser} on ${system}` : browser;
}
