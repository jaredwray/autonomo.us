import {
	createCipheriv,
	createECDH,
	createPrivateKey,
	hkdfSync,
	randomBytes,
	sign,
} from "node:crypto";

/** A browser's keys, as `PushSubscription.toJSON()` gives them: base64url. */
export type PushKeys = { p256dh: string; auth: string };
/** base64url: the 65-byte public point, and the 32-byte private scalar. */
export type VapidKeyPair = { publicKey: string; privateKey: string };

const CURVE = "prime256v1";
/** The point is not compressed: 0x04, then x and y of 32 bytes each. */
const POINT_BYTES = 65;
const AUTH_BYTES = 16;
const RECORD_SIZE = 4096;
/** RFC 8292 permits 24 hours at most. */
const JWT_SECONDS = 12 * 3600;

const decode = (value: string) => Buffer.from(value, "base64url");

export function newVapidKeys(): VapidKeyPair {
	const pair = createECDH(CURVE);
	const publicKey = pair.generateKeys("base64url");
	// A scalar that starts with a zero byte comes back shorter than 32 bytes.
	const privateKey = Buffer.alloc(32);
	const scalar = pair.getPrivateKey();
	scalar.copy(privateKey, 32 - scalar.length);
	return { publicKey, privateKey: privateKey.toString("base64url") };
}

/**
 * The `Authorization` header of RFC 8292: `vapid t=<ES256 JWT>, k=<public
 * key>`. `audience`: the origin of the push endpoint. `subject`: an https URL
 * of the operator.
 */
export function vapidAuthorization(
	keys: VapidKeyPair,
	audience: string,
	subject: string,
	nowMs: number,
): string {
	const point = decode(keys.publicKey);
	const json = (value: object) =>
		Buffer.from(JSON.stringify(value)).toString("base64url");
	const unsigned = `${json({ typ: "JWT", alg: "ES256" })}.${json({
		aud: audience,
		exp: Math.floor(nowMs / 1000) + JWT_SECONDS,
		sub: subject,
	})}`;
	const signature = sign("sha256", Buffer.from(unsigned), {
		key: createPrivateKey({
			format: "jwk",
			key: {
				kty: "EC",
				crv: "P-256",
				d: keys.privateKey,
				x: point.subarray(1, 33).toString("base64url"),
				y: point.subarray(33).toString("base64url"),
			},
		}),
		dsaEncoding: "ieee-p1363",
	});
	return `vapid t=${unsigned}.${signature.toString("base64url")}, k=${keys.publicKey}`;
}

/** Null, or why these are not the keys of a browser subscription. */
export function pushKeysProblem(keys: PushKeys): string | null {
	if (decode(keys.auth).length !== AUTH_BYTES)
		return "The auth secret of a subscription is 16 bytes.";
	const point = decode(keys.p256dh);
	if (point.length !== POINT_BYTES || point[0] !== 4)
		return "The public key of a subscription is a P-256 point.";
	try {
		const trial = createECDH(CURVE);
		trial.generateKeys();
		trial.computeSecret(point);
		return null;
	} catch {
		return "The public key of a subscription is a P-256 point.";
	}
}

/**
 * One `aes128gcm` record of RFC 8291 for these keys, with a new key pair and
 * a new salt. Throws when the keys are not valid.
 */
export function encryptPush(keys: PushKeys, plaintext: Uint8Array): Uint8Array {
	const problem = pushKeysProblem(keys);
	if (problem) throw new Error(problem);
	const receiver = decode(keys.p256dh);
	const pair = createECDH(CURVE);
	const sender = pair.generateKeys();
	const salt = randomBytes(16);
	const derive = (
		key: Uint8Array,
		saltOf: Uint8Array,
		info: Uint8Array,
		length: number,
	) => Buffer.from(hkdfSync("sha256", key, saltOf, info, length));
	const ikm = derive(
		pair.computeSecret(receiver),
		decode(keys.auth),
		Buffer.concat([Buffer.from("WebPush: info\0"), receiver, sender]),
		32,
	);
	const key = derive(
		ikm,
		salt,
		Buffer.from("Content-Encoding: aes128gcm\0"),
		16,
	);
	const nonce = derive(ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12);
	const cipher = createCipheriv("aes-128-gcm", key, nonce);
	const size = Buffer.alloc(5);
	size.writeUInt32BE(RECORD_SIZE);
	size[4] = POINT_BYTES;
	return Buffer.concat([
		salt,
		size,
		sender,
		cipher.update(plaintext),
		// 0x02 ends the last record, which is the only one.
		cipher.update(Buffer.from([2])),
		cipher.final(),
		cipher.getAuthTag(),
	]);
}
