import {
	type Event,
	finalizeEvent,
	generateSecretKey,
	getPublicKey,
	nip44,
} from "nostr-tools";
import { afterEach, describe, expect, it, vi } from "vitest";

// NOS-31 part B fix round 3 (review N1, owner choice (a)): a hybrid sender puts
// its own ML-KEM-768 encapsulation key in the RUMOR of every hybrid message,
// result and receipt, as the tag ["agx-mlkem768", <canonical base64 ek>]. The
// rumor is encrypted and bound to the seal's verified signer, so the key is as
// trustworthy as one from the sender's signed card, and a peer can answer a
// hybrid requester that never published a card.

import { HYBRID_ENCRYPTION } from "./encryption";
import {
	exchangeMessagePlaintextBytes,
	interopMaxPlaintextBytes,
	INTEROP_MAX_EVENT_BYTES,
	MLKEM_KEY_TAG_BYTES,
	signMessageEvent,
	signReceiptEvent,
	worstCaseEventBytes,
} from "./events";
import { createRumor, type Rumor, unwrapRumorDetailed } from "./giftwrap";
import {
	generateMlKemKeyPair,
	isValidMlKem768PublicKey,
	MLKEM_KEY_TAG,
	MLKEM768_PUBLIC_KEY_BYTES,
	mlKemPublicKeyToBase64,
	parseMlKemPublicKeyBase64,
	sealInner,
} from "./hybrid";
import { MESSAGE_KIND, SEAL_KIND } from "./kinds";
import { localSigner } from "./signer";

const NOW = 1_800_000_000;
const senderSecret = generateSecretKey();
const SENDER = getPublicKey(senderSecret);
const recipientSecret = generateSecretKey();
const RECIPIENT = getPublicKey(recipientSecret);
const recipientKem = generateMlKemKeyPair();
const senderKem = generateMlKemKeyPair();
const recipient = localSigner(recipientSecret);
const keys = [recipientKem.secretKey];

afterEach(() => {
	vi.restoreAllMocks();
});

/** An ek that fails FIPS 203's modulus check: its first coefficient is 4095. */
function badModulusKey(): Uint8Array {
	const ek = senderKem.publicKey.slice();
	ek[0] = 0xff;
	ek[1] = 0x0f | (ek[1] & 0xf0);
	return ek;
}

function rewrap(seal: Event): Event {
	const eph = generateSecretKey();
	return finalizeEvent(
		{
			kind: 1059,
			created_at: NOW,
			tags: [["p", RECIPIENT]],
			content: nip44.encrypt(JSON.stringify(seal), nip44.getConversationKey(eph, RECIPIENT)),
		},
		eph,
	);
}

/** A hybrid seal over `rumor`, signed by `signerSecret`, for the recipient. */
function hybridSeal(rumor: Rumor, signerSecret: Uint8Array): Event {
	return finalizeEvent(
		{
			kind: SEAL_KIND,
			created_at: NOW,
			tags: [],
			content: sealInner({
				senderPubkey: getPublicKey(signerSecret),
				recipientPubkey: RECIPIENT,
				recipientMlKemPublicKey: recipientKem.publicKey,
				plaintext: JSON.stringify(rumor),
			}),
		},
		signerSecret,
	);
}

/** A nip44 seal over `rumor`, signed by `signerSecret`. */
function classicalSeal(rumor: Rumor, signerSecret: Uint8Array): Event {
	return finalizeEvent(
		{
			kind: SEAL_KIND,
			created_at: NOW,
			tags: [],
			content: nip44.encrypt(
				JSON.stringify(rumor),
				nip44.getConversationKey(signerSecret, RECIPIENT),
			),
		},
		signerSecret,
	);
}

function rumorWithTags(pubkey: string, extra: string[][]): Rumor {
	return createRumor({
		pubkey,
		kind: MESSAGE_KIND,
		tags: [["p", RECIPIENT], ...extra],
		content: JSON.stringify({ hi: 1 }),
		nowSec: NOW,
	});
}

async function openedKey(wrap: Event) {
	const outcome = await unwrapRumorDetailed({ signer: recipient, event: wrap, mlKemSecretKeys: keys });
	return outcome;
}

describe("parsing a peer's ML-KEM key from text", () => {
	const good = mlKemPublicKeyToBase64(senderKem.publicKey);

	it("names the tag and accepts a canonical 1,184-byte key", () => {
		expect(MLKEM_KEY_TAG).toBe("agx-mlkem768");
		expect(good).toHaveLength(1580);
		expect(parseMlKemPublicKeyBase64(good)).toEqual(senderKem.publicKey);
	});

	it("refuses a key that is not canonical base64 (no padding, other trailing bits)", () => {
		const short = mlKemPublicKeyToBase64(senderKem.publicKey.slice(0, 1183));
		expect(short.endsWith("=")).toBe(true);
		expect(parseMlKemPublicKeyBase64(short)).toBeNull();
		// 1,184 bytes is 1,580 characters with one "=": the last data character
		// carries 2 unused bits, and only zero bits are canonical.
		const last = good.at(-2) as string;
		const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
		const flipped = alphabet[alphabet.indexOf(last) ^ 1] as string;
		expect(parseMlKemPublicKeyBase64(`${good.slice(0, -2)}${flipped}=`)).toBeNull();
		expect(parseMlKemPublicKeyBase64(good.replace(/=$/, ""))).toBeNull();
		expect(parseMlKemPublicKeyBase64(` ${good}`)).toBeNull();
	});

	it("checks the length before it decodes anything", () => {
		const atob = vi.spyOn(globalThis, "atob");
		expect(parseMlKemPublicKeyBase64("A".repeat(10_000_000))).toBeNull();
		expect(parseMlKemPublicKeyBase64(`${good}AAAA`)).toBeNull();
		expect(parseMlKemPublicKeyBase64(42)).toBeNull();
		expect(atob).not.toHaveBeenCalled();
	});

	it("checks both coefficients of every 3 bytes, against q = 3,329 exactly", () => {
		const withFirst3 = (b0: number, b1: number, b2: number) => {
			const ek = senderKem.publicKey.slice();
			ek[0] = b0;
			ek[1] = b1;
			ek[2] = b2;
			return ek;
		};
		// (3,328, 3,328): both below q.
		expect(isValidMlKem768PublicKey(withFirst3(0x00, 0x0d, 0xd0))).toBe(true);
		// (3,329, 3,328) and (3,328, 3,329): one equals q.
		expect(isValidMlKem768PublicKey(withFirst3(0x01, 0x0d, 0xd0))).toBe(false);
		expect(isValidMlKem768PublicKey(withFirst3(0x00, 0x1d, 0xd0))).toBe(false);
		// A bad coefficient at the end of the 1,152 checked bytes.
		const last = senderKem.publicKey.slice();
		last[1151] = 0xff;
		expect(isValidMlKem768PublicKey(last)).toBe(false);
	});

	it("runs FIPS 203's modulus check (section 7.2) on the key", () => {
		expect(isValidMlKem768PublicKey(senderKem.publicKey)).toBe(true);
		expect(isValidMlKem768PublicKey(badModulusKey())).toBe(false);
		expect(isValidMlKem768PublicKey(senderKem.publicKey.slice(0, 1183))).toBe(false);
		expect(parseMlKemPublicKeyBase64(mlKemPublicKeyToBase64(badModulusKey()))).toBeNull();
	});
});

describe("a hybrid sender puts its key in the rumor", () => {
	it("in a hybrid message, and the recipient reads it back", async () => {
		const { event } = await signMessageEvent({
			signer: localSigner(senderSecret),
			recipientPubkey: RECIPIENT,
			text: "hi",
			nowSec: NOW,
			encryption: HYBRID_ENCRYPTION,
			recipientMlKemPublicKey: recipientKem.publicKey,
			senderMlKemPublicKey: senderKem.publicKey,
		});
		const outcome = await openedKey(event);
		if (!outcome.ok) throw new Error("did not open");
		const tags = outcome.unwrapped.rumor.tags.filter((t) => t[0] === MLKEM_KEY_TAG);
		expect(tags).toEqual([[MLKEM_KEY_TAG, mlKemPublicKeyToBase64(senderKem.publicKey)]]);
		expect(outcome.unwrapped.senderMlKemPublicKey).toEqual(senderKem.publicKey);
	});

	it("in a hybrid receipt", async () => {
		const { event } = await signReceiptEvent({
			signer: localSigner(senderSecret),
			recipientPubkey: RECIPIENT,
			refEventId: "a".repeat(64),
			contextId: "c",
			status: "delivered",
			nowSec: NOW,
			encryption: HYBRID_ENCRYPTION,
			recipientMlKemPublicKey: recipientKem.publicKey,
			senderMlKemPublicKey: senderKem.publicKey,
		});
		const outcome = await openedKey(event);
		if (!outcome.ok) throw new Error("did not open");
		expect(outcome.unwrapped.senderMlKemPublicKey).toEqual(senderKem.publicKey);
	});

	it("never in a nip44 seal, even when given the key", async () => {
		const { event } = await signMessageEvent({
			signer: localSigner(senderSecret),
			recipientPubkey: RECIPIENT,
			text: "hi",
			nowSec: NOW,
			encryption: "nip44",
			senderMlKemPublicKey: senderKem.publicKey,
		});
		const outcome = await openedKey(event);
		if (!outcome.ok) throw new Error("did not open");
		expect(outcome.unwrapped.rumor.tags.some((t) => t[0] === MLKEM_KEY_TAG)).toBe(false);
		const receipt = await signReceiptEvent({
			signer: localSigner(senderSecret),
			recipientPubkey: RECIPIENT,
			refEventId: "a".repeat(64),
			contextId: "c",
			status: "delivered",
			nowSec: NOW,
			senderMlKemPublicKey: senderKem.publicKey,
		});
		const opened = await openedKey(receipt.event);
		if (!opened.ok) throw new Error("did not open");
		expect(opened.unwrapped.rumor.tags.some((t) => t[0] === MLKEM_KEY_TAG)).toBe(false);
	});
});

describe("the receiver reads the key only from a verified hybrid seal", () => {
	it("has no key when the rumor carries no tag", async () => {
		const outcome = await openedKey(rewrap(hybridSeal(rumorWithTags(SENDER, []), senderSecret)));
		if (!outcome.ok) throw new Error("did not open");
		expect(outcome.unwrapped.senderMlKemPublicKey).toBeUndefined();
	});

	it.each([
		["not canonical", () => mlKemPublicKeyToBase64(senderKem.publicKey).replace(/=$/, "")],
		["too long", () => "A".repeat(100_000)],
		["the wrong length", () => mlKemPublicKeyToBase64(senderKem.publicKey.slice(0, 1000))],
		["failing the modulus check", () => mlKemPublicKeyToBase64(badModulusKey())],
	])("marks a key that is %s as invalid (null), and still delivers the rumor", async (_name, value) => {
		const outcome = await openedKey(
			rewrap(hybridSeal(rumorWithTags(SENDER, [[MLKEM_KEY_TAG, value()]]), senderSecret)),
		);
		if (!outcome.ok) throw new Error("did not open");
		expect(outcome.unwrapped.senderMlKemPublicKey).toBeNull();
	});

	it("marks two key tags as invalid", async () => {
		const k = mlKemPublicKeyToBase64(senderKem.publicKey);
		const outcome = await openedKey(
			rewrap(hybridSeal(rumorWithTags(SENDER, [[MLKEM_KEY_TAG, k], [MLKEM_KEY_TAG, k]]), senderSecret)),
		);
		if (!outcome.ok) throw new Error("did not open");
		expect(outcome.unwrapped.senderMlKemPublicKey).toBeNull();
	});

	it("ignores the tag in a nip44 seal", async () => {
		const k = mlKemPublicKeyToBase64(senderKem.publicKey);
		const outcome = await openedKey(
			rewrap(classicalSeal(rumorWithTags(SENDER, [[MLKEM_KEY_TAG, k]]), senderSecret)),
		);
		if (!outcome.ok) throw new Error("did not open");
		expect(outcome.unwrapped.scheme).toBe("nip44");
		expect(outcome.unwrapped.senderMlKemPublicKey).toBeUndefined();
	});

	it("never yields a key from a rumor whose author is not the seal's signer", async () => {
		const k = mlKemPublicKeyToBase64(senderKem.publicKey);
		const other = generateSecretKey();
		const outcome = await openedKey(
			rewrap(hybridSeal(rumorWithTags(SENDER, [[MLKEM_KEY_TAG, k]]), other)),
		);
		expect(outcome.ok).toBe(false);
	});
});

describe("size: the key tag counts inside the rumor bound", () => {
	it("is exactly 1,600 bytes of rumor", () => {
		expect(MLKEM_KEY_TAG_BYTES).toBe(1_600);
		expect(
			exchangeMessagePlaintextBytes("hello", { mlKemKeyTag: true }) -
				exchangeMessagePlaintextBytes("hello"),
		).toBe(1_600);
		expect(MLKEM768_PUBLIC_KEY_BYTES).toBe(1_184);
	});

	it("leaves the largest hybrid rumor at 28,672 bytes, tag included", () => {
		expect(interopMaxPlaintextBytes(HYBRID_ENCRYPTION)).toBe(28_672);
		// An ASCII body of 25,871 characters fills it exactly with the tag; one
		// more does not fit. Without the tag the body is capped by MAX_BODY
		// (27,400 characters) first.
		expect(exchangeMessagePlaintextBytes("a".repeat(25_871), { mlKemKeyTag: true })).toBe(28_672);
		expect(exchangeMessagePlaintextBytes("a".repeat(25_872), { mlKemKeyTag: true })).toBe(28_673);
		expect(
			worstCaseEventBytes(
				exchangeMessagePlaintextBytes("a".repeat(25_871), { mlKemKeyTag: true }),
				HYBRID_ENCRYPTION,
			),
		).toBeLessThanOrEqual(INTEROP_MAX_EVENT_BYTES);
	});

	it("builds a real hybrid wrap at that edge that a default relay accepts", async () => {
		const { event } = await signMessageEvent({
			signer: localSigner(senderSecret),
			recipientPubkey: RECIPIENT,
			text: "a".repeat(25_871),
			nowSec: NOW,
			encryption: HYBRID_ENCRYPTION,
			recipientMlKemPublicKey: recipientKem.publicKey,
			senderMlKemPublicKey: senderKem.publicKey,
		});
		expect(new TextEncoder().encode(JSON.stringify(event)).length).toBeLessThanOrEqual(
			INTEROP_MAX_EVENT_BYTES,
		);
	});
});
