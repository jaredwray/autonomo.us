import { describe, expect, it } from "vitest";
import {
	encryptPush,
	newVapidKeys,
	vapidAuthorization,
} from "../src/push/crypto.js";
import { fakeBrowser, openRecord, vapidClaims } from "./push-helpers.js";

const bytes = (value: string) => Buffer.from(value, "base64url");

describe("web push encryption", () => {
	it("is checked with a reader that opens the message of RFC 8291", () => {
		const opened = openRecord(
			bytes(
				"DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
			),
			{
				privateKey: bytes("q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94"),
				publicKey: bytes(
					"BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
				),
				auth: bytes("BTBZMqHH6r4Tts7J_aSIgg"),
			},
		);
		expect(opened.toString()).toBe("When I grow up, I want to be a watermelon");
	});

	it("makes one record of 4096 that only its browser can open", () => {
		const browser = fakeBrowser();
		const { keys } = browser.registration("");
		const text = JSON.stringify({ title: "Überraschung ✓" });
		const record = Buffer.from(encryptPush(keys, Buffer.from(text)));
		expect(record.readUInt32BE(16)).toBe(4096);
		expect(record.length).toBe(86 + Buffer.byteLength(text) + 1 + 16);
		expect(browser.open(record).toString()).toBe(text);
		expect(() => fakeBrowser().open(record)).toThrow();
		// Never the same salt and key two times.
		expect(encryptPush(keys, Buffer.from(text))).not.toEqual(record);
	});

	it("refuses keys that are not on the curve", () => {
		const { keys } = fakeBrowser().registration("");
		const off = Buffer.alloc(65, 1);
		off[0] = 4;
		expect(() =>
			encryptPush(
				{ ...keys, p256dh: off.toString("base64url") },
				Buffer.from("x"),
			),
		).toThrow("P-256");
	});

	it("signs who sends, to which service, and for 12 hours", () => {
		const keys = newVapidKeys();
		const now = Date.parse("2026-12-28T10:00:00.000Z");
		const header = vapidAuthorization(
			keys,
			"https://push.example.com",
			"https://gateway.example.com",
			now,
		);
		expect(vapidClaims(header)).toEqual({
			key: keys.publicKey,
			claims: {
				aud: "https://push.example.com",
				sub: "https://gateway.example.com",
				exp: now / 1000 + 12 * 3600,
			},
		});
	});
});
