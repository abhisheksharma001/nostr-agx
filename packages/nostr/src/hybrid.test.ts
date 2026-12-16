import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { generateSecretKey, getPublicKey, nip44 } from "nostr-tools";
import { describe, expect, it } from "vitest";
import {
	AgxHybridInputError,
	deriveHybridConversationKey,
	generateMlKemKeyPair,
	HYBRID_KDF_SALT,
	hybridDecapsulate,
	hybridEncapsulate,
	MLKEM768_CIPHERTEXT_BYTES,
	MLKEM768_PUBLIC_KEY_BYTES,
	MLKEM768_SECRET_KEY_BYTES,
} from "./hybrid";

const aliceSecret = generateSecretKey();
const bobSecret = generateSecretKey();
const carolSecret = generateSecretKey();
const ALICE = getPublicKey(aliceSecret);
const BOB = getPublicKey(bobSecret);
const CAROL = getPublicKey(carolSecret);
const bobKem = generateMlKemKeyPair();
const carolKem = generateMlKemKeyPair();

const RUMOR = JSON.stringify({
	id: "0".repeat(64),
	pubkey: ALICE,
	created_at: 1,
	kind: 3838,
	tags: [["p", BOB]],
	content: "hello over a hybrid seal",
});

/** Alice seals RUMOR to Bob with the hybrid key; returns what travels. */
function sealToBob() {
	const { conversationKey, ct } = hybridEncapsulate({
		senderSecret: aliceSecret,
		recipientPubkey: BOB,
		recipientMlKemPublicKey: bobKem.publicKey,
	});
	return { conversationKey, ct, content: nip44.encrypt(RUMOR, conversationKey) };
}

function bobOpens(content: string, ct: Uint8Array, opts?: { senderPubkey?: string; kemSecret?: Uint8Array }) {
	const key = hybridDecapsulate({
		recipientSecret: bobSecret,
		senderPubkey: opts?.senderPubkey ?? ALICE,
		recipientMlKemSecretKey: opts?.kemSecret ?? bobKem.secretKey,
		ct,
	});
	return nip44.decrypt(content, key);
}

function expectInputError(fn: () => unknown, field: string): void {
	let caught: unknown;
	try {
		fn();
	} catch (err) {
		caught = err;
	}
	expect(caught).toBeInstanceOf(AgxHybridInputError);
	expect((caught as AgxHybridInputError).field).toBe(field);
	expect((caught as Error).name).toBe("AgxHybridInputError");
}

describe("ML-KEM-768 sizes (FIPS 203 Table 3)", () => {
	it("pins ek 1184, dk 2400, ct 1088", () => {
		expect(MLKEM768_PUBLIC_KEY_BYTES).toBe(1184);
		expect(MLKEM768_SECRET_KEY_BYTES).toBe(2400);
		expect(MLKEM768_CIPHERTEXT_BYTES).toBe(1088);
	});
});

describe("generateMlKemKeyPair", () => {
	it("takes no input at all, so it cannot be derived from the nsec", () => {
		expect(generateMlKemKeyPair.length).toBe(0);
	});

	it("returns a FIPS 203 sized pair whose secret key embeds its public key", () => {
		const pair = generateMlKemKeyPair();
		expect(pair.publicKey).toBeInstanceOf(Uint8Array);
		expect(pair.publicKey.length).toBe(1184);
		expect(pair.secretKey.length).toBe(2400);
		expect(bytesToHex(ml_kem768.getPublicKey(pair.secretKey))).toBe(
			bytesToHex(pair.publicKey),
		);
	});

	it("is fresh randomness on every call", () => {
		const a = generateMlKemKeyPair();
		const b = generateMlKemKeyPair();
		expect(bytesToHex(a.publicKey)).not.toBe(bytesToHex(b.publicKey));
		expect(bytesToHex(a.secretKey)).not.toBe(bytesToHex(b.secretKey));
	});
});

describe("hybrid seal key", () => {
	it("round-trips: the recipient recomputes the sender's key and opens the seal", () => {
		const { conversationKey, ct, content } = sealToBob();
		expect(conversationKey.length).toBe(32);
		expect(ct.length).toBe(1088);
		const key = hybridDecapsulate({
			recipientSecret: bobSecret,
			senderPubkey: ALICE,
			recipientMlKemSecretKey: bobKem.secretKey,
			ct,
		});
		expect(bytesToHex(key)).toBe(bytesToHex(conversationKey));
		expect(bobOpens(content, ct)).toBe(RUMOR);
	});

	it("uses fresh ML-KEM randomness per seal", () => {
		const a = sealToBob();
		const b = sealToBob();
		expect(bytesToHex(a.ct)).not.toBe(bytesToHex(b.ct));
		expect(bytesToHex(a.conversationKey)).not.toBe(
			bytesToHex(b.conversationKey),
		);
	});

	it("a hybrid seal cannot be opened with the plain NIP-44 conversation key alone", () => {
		const { conversationKey, content } = sealToBob();
		const plain = nip44.getConversationKey(bobSecret, ALICE);
		expect(bytesToHex(plain)).not.toBe(bytesToHex(conversationKey));
		expect(() => nip44.decrypt(content, plain)).toThrow();
	});

	it("a wrong ct (one bit flipped) does not open the seal", () => {
		const { ct, content } = sealToBob();
		const bad = ct.slice();
		bad[500] ^= 0x01;
		expect(() => bobOpens(content, bad)).toThrow();
	});

	it("the ct of a different seal does not open the seal", () => {
		const first = sealToBob();
		const second = sealToBob();
		expect(() => bobOpens(first.content, second.ct)).toThrow();
	});

	it("a different (valid) ML-KEM secret key does not open the seal", () => {
		const { ct, content } = sealToBob();
		expect(() =>
			bobOpens(content, ct, { kemSecret: carolKem.secretKey }),
		).toThrow();
	});

	it("a wrong sender pubkey does not open the seal", () => {
		const { ct, content } = sealToBob();
		expect(() => bobOpens(content, ct, { senderPubkey: CAROL })).toThrow();
	});

	it("a seal bound to another recipient pubkey does not open, even with the right ML-KEM key", () => {
		// Alice encapsulates to Bob's ML-KEM key but names Carol as the Nostr
		// recipient: the ECDH half and the KDF info both bind Carol, not Bob.
		const { conversationKey, ct } = hybridEncapsulate({
			senderSecret: aliceSecret,
			recipientPubkey: CAROL,
			recipientMlKemPublicKey: bobKem.publicKey,
		});
		const content = nip44.encrypt(RUMOR, conversationKey);
		expect(() => bobOpens(content, ct)).toThrow();
	});

	it("binds direction: swapping sender and recipient in the KDF gives a different key", () => {
		const nip44Key = nip44.getConversationKey(aliceSecret, BOB);
		// NIP-44's key is symmetric (conv(a,B) == conv(b,A)); only the info
		// field's order tells the two directions apart.
		expect(bytesToHex(nip44.getConversationKey(bobSecret, ALICE))).toBe(
			bytesToHex(nip44Key),
		);
		const ss = new Uint8Array(32).fill(7);
		const ct = new Uint8Array(1088).fill(9);
		const ab = deriveHybridConversationKey({
			nip44ConversationKey: nip44Key,
			sharedSecret: ss,
			ct,
			senderPubkey: ALICE,
			recipientPubkey: BOB,
		});
		const ba = deriveHybridConversationKey({
			nip44ConversationKey: nip44Key,
			sharedSecret: ss,
			ct,
			senderPubkey: BOB,
			recipientPubkey: ALICE,
		});
		expect(bytesToHex(ab)).not.toBe(bytesToHex(ba));
	});
});

describe("hybrid KDF known answer", () => {
	// Fixed inputs; expected outputs computed independently with Python's
	// hashlib/hmac (RFC 5869 HKDF, self-checked against RFC 5869 test case 1),
	// outside this repository.
	const nip44ConversationKey = Uint8Array.from({ length: 32 }, (_, i) => i);
	const sharedSecret = Uint8Array.from({ length: 32 }, (_, i) => 32 + i);
	const ct = Uint8Array.from({ length: 1088 }, (_, i) => (i * 7 + 3) % 256);
	const SENDER = "aa".repeat(32);
	const RECIPIENT = "bb".repeat(32);

	it("salt is the ASCII string agx-hybrid-v1", () => {
		expect(HYBRID_KDF_SALT).toBe("agx-hybrid-v1");
	});

	it("HKDF-SHA256(ikm = convKey || ss, salt, info = ct || sender || recipient) matches", () => {
		const key = deriveHybridConversationKey({
			nip44ConversationKey,
			sharedSecret,
			ct,
			senderPubkey: SENDER,
			recipientPubkey: RECIPIENT,
		});
		expect(bytesToHex(key)).toBe(
			"31532aba74920b841ffea776be306bfc39ec7e11c4ad2067b2b426628decf879",
		);
	});

	it("matches with the pubkeys swapped too", () => {
		const key = deriveHybridConversationKey({
			nip44ConversationKey,
			sharedSecret,
			ct,
			senderPubkey: RECIPIENT,
			recipientPubkey: SENDER,
		});
		expect(bytesToHex(key)).toBe(
			"312b5c3d677ddc97bf88a9dd3f76c3f86e46cf1da35baba7d277a4d0ff33c2ac",
		);
	});

	it("rejects KDF inputs of the wrong length", () => {
		const ok = {
			nip44ConversationKey,
			sharedSecret,
			ct,
			senderPubkey: SENDER,
			recipientPubkey: RECIPIENT,
		};
		expectInputError(
			() => deriveHybridConversationKey({ ...ok, nip44ConversationKey: new Uint8Array(31) }),
			"nip44ConversationKey",
		);
		expectInputError(
			() => deriveHybridConversationKey({ ...ok, sharedSecret: new Uint8Array(33) }),
			"sharedSecret",
		);
		expectInputError(
			() => deriveHybridConversationKey({ ...ok, ct: new Uint8Array(1087) }),
			"ct",
		);
		expectInputError(
			() => deriveHybridConversationKey({ ...ok, senderPubkey: "aa".repeat(31) }),
			"senderPubkey",
		);
		expectInputError(
			() => deriveHybridConversationKey({ ...ok, recipientPubkey: "BB".repeat(32) }),
			"recipientPubkey",
		);
	});
});

describe("hybrid input validation", () => {
	const enc = {
		senderSecret: aliceSecret,
		recipientPubkey: BOB,
		recipientMlKemPublicKey: bobKem.publicKey,
	};
	const ct = sealToBob().ct;
	const dec = {
		recipientSecret: bobSecret,
		senderPubkey: ALICE,
		recipientMlKemSecretKey: bobKem.secretKey,
		ct,
	};

	it("rejects an encapsulation key that is not 1184 bytes", () => {
		for (const len of [0, 1183, 1185, 1568]) {
			expectInputError(
				() => hybridEncapsulate({ ...enc, recipientMlKemPublicKey: new Uint8Array(len) }),
				"recipientMlKemPublicKey",
			);
		}
	});

	it("rejects an encapsulation key that fails the FIPS 203 modulus check", () => {
		expectInputError(
			() => hybridEncapsulate({ ...enc, recipientMlKemPublicKey: new Uint8Array(1184).fill(0xff) }),
			"recipientMlKemPublicKey",
		);
	});

	it("rejects a ciphertext that is not 1088 bytes", () => {
		for (const len of [0, 1087, 1089, 768]) {
			expectInputError(
				() => hybridDecapsulate({ ...dec, ct: new Uint8Array(len) }),
				"ct",
			);
		}
	});

	it("rejects a decapsulation key that is not 2400 bytes", () => {
		for (const len of [0, 2399, 2401, 3168]) {
			expectInputError(
				() => hybridDecapsulate({ ...dec, recipientMlKemSecretKey: new Uint8Array(len) }),
				"recipientMlKemSecretKey",
			);
		}
	});

	it("rejects a decapsulation key that fails the FIPS 203 hash check", () => {
		const bad = bobKem.secretKey.slice();
		// dk = dkPKE(1152) || ek(1184) || H(ek)(32) || z(32): corrupt H(ek).
		bad[1152 + 1184] ^= 0x01;
		expectInputError(
			() => hybridDecapsulate({ ...dec, recipientMlKemSecretKey: bad }),
			"recipientMlKemSecretKey",
		);
	});

	it("rejects secp256k1 secrets that are not 32 bytes", () => {
		expectInputError(
			() => hybridEncapsulate({ ...enc, senderSecret: new Uint8Array(31) }),
			"senderSecret",
		);
		expectInputError(
			() => hybridDecapsulate({ ...dec, recipientSecret: new Uint8Array(33) }),
			"recipientSecret",
		);
	});

	it("rejects 32-byte secrets that are not valid secp256k1 scalars", () => {
		expectInputError(
			() => hybridEncapsulate({ ...enc, senderSecret: new Uint8Array(32) }),
			"senderSecret",
		);
		expectInputError(
			() => hybridDecapsulate({ ...dec, recipientSecret: new Uint8Array(32).fill(0xff) }),
			"recipientSecret",
		);
	});

	it("rejects pubkeys that are not 64 lowercase hex chars or not on the curve", () => {
		expectInputError(
			() => hybridEncapsulate({ ...enc, recipientPubkey: BOB.slice(2) }),
			"recipientPubkey",
		);
		expectInputError(
			() => hybridEncapsulate({ ...enc, recipientPubkey: BOB.toUpperCase() }),
			"recipientPubkey",
		);
		expectInputError(
			() => hybridDecapsulate({ ...dec, senderPubkey: `${ALICE}00` }),
			"senderPubkey",
		);
		// 64 hex chars, but no secp256k1 point has x = 0.
		expectInputError(
			() => hybridDecapsulate({ ...dec, senderPubkey: "0".repeat(64) }),
			"senderPubkey",
		);
	});

	it("rejects non-Uint8Array byte inputs", () => {
		expectInputError(
			() =>
				hybridDecapsulate({
					...dec,
					ct: Array.from(ct) as unknown as Uint8Array,
				}),
			"ct",
		);
		expectInputError(
			() =>
				hybridEncapsulate({
					...enc,
					recipientMlKemPublicKey: bytesToHex(bobKem.publicKey) as unknown as Uint8Array,
				}),
			"recipientMlKemPublicKey",
		);
	});

	it("does not put library error text in its messages", () => {
		let caught: unknown;
		try {
			hybridEncapsulate({ ...enc, recipientMlKemPublicKey: new Uint8Array(1184).fill(0xff) });
		} catch (err) {
			caught = err;
		}
		expect(caught).toBeInstanceOf(AgxHybridInputError);
		expect((caught as Error).message).not.toMatch(/modulus|ML-KEM\.|abytes/);
		expect((caught as Error).cause).toBeUndefined();
	});
});
