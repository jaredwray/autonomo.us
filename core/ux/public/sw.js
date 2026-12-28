// The service worker of the dashboard. It shows notifications, and nothing
// more: it has no fetch handler, so it never changes how a page loads.

const NAME = "autonomo.us";
/** Only a route of this dashboard, never another address. */
const route = (url) =>
	typeof url === "string" && url.startsWith("#/") ? url : "#/";

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) =>
	event.waitUntil(self.clients.claim()),
);

self.addEventListener("push", (event) => {
	let message = {};
	try {
		message = event.data?.json() ?? {};
	} catch {
		// It is shown all the same: a browser ends a subscription whose pushes
		// show nothing.
	}
	const known = typeof message.title === "string" && message.title !== "";
	event.waitUntil(
		self.registration.showNotification(known ? message.title : NAME, {
			body: known ? String(message.body ?? "") : "Something needs you.",
			tag: String(message.tag || "autonomous"),
			renotify: message.renotify !== false,
			icon: "icon-192.png",
			data: { url: route(message.url) },
		}),
	);
});

self.addEventListener("notificationclick", (event) => {
	event.notification.close();
	const url = route(event.notification.data?.url);
	event.waitUntil(open(url));
});

/** Shows the route in a tab that is open, or in a new one. */
async function open(url) {
	const { scope } = self.registration;
	const tabs = (
		await self.clients.matchAll({ type: "window", includeUncontrolled: true })
	).filter((tab) => tab.url.startsWith(scope));
	const tab =
		tabs.find((each) => each.visibilityState === "visible") ?? tabs[0];
	if (!tab) return self.clients.openWindow(scope + url);
	tab.postMessage({ type: "autonomous:navigate", url });
	return tab.focus();
}

// The browser replaced its subscription. The page tells the gateway of the new
// one at its next load: this worker has no session.
self.addEventListener("pushsubscriptionchange", (event) => {
	const options = event.oldSubscription?.options;
	if (options)
		event.waitUntil(self.registration.pushManager.subscribe(options));
});
