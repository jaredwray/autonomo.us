/** The most notifications that the dashboard lists for a person. */
export const NOTIFICATION_LIST_LIMIT = 50;

/** One thing that a person was told of, as the dashboard lists it. */
export type PersonNotification = {
	id: string;
	/** When the gateway recorded it. */
	at: string;
	workspaceId: string;
	title: string;
	body: string;
	/** A hash route of the dashboard. */
	url: string;
	read: boolean;
};
/** A person's own notifications from each workspace they can open. */
export type PersonNotifications = {
	/** All that the person did not read, also when the list is shorter. */
	unread: number;
	/** The newest first. */
	notifications: PersonNotification[];
};
/** Marks some notifications as read, or each one up to a time. */
export type ReadNotificationsRequest = { ids: string[] } | { upTo: string };
