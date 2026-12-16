import { sha256 } from "@noble/hashes/sha2.js";
import { sha3_256 } from "@noble/hashes/sha3.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import { generateSecretKey, getPublicKey, nip44 } from "nostr-tools";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	__hybridKdfForTests,
	__openInnerKeyForTests,
	AgxHybridInputError,
	AgxHybridOpenError,
	generateMlKemKeyPair,
	HYBRID_SCHEME,
	MLKEM768_CIPHERTEXT_BYTES,
	MLKEM768_PUBLIC_KEY_BYTES,
	MLKEM768_SECRET_KEY_BYTES,
	openInner,
	sealInner,
} from "./hybrid";

const aliceSecret = generateSecretKey();
const bobSecret = generateSecretKey();
const ALICE = getPublicKey(aliceSecret);
const BOB = getPublicKey(bobSecret);
const CAROL = getPublicKey(generateSecretKey());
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

/** Length of `<scheme>:` and of the base64 ct. */
const PREFIX = `${HYBRID_SCHEME}:`;
const CT_B64 = 1452;

function sealToBob(plaintext = RUMOR): string {
	return sealInner({
		senderPubkey: ALICE,
		recipientPubkey: BOB,
		recipientMlKemPublicKey: bobKem.publicKey,
		plaintext,
	});
}

function bobOpens(
	payload: string,
	opts?: { senderPubkey?: string; recipientPubkey?: string; kemSecret?: Uint8Array },
): string {
	return openInner({
		senderPubkey: opts?.senderPubkey ?? ALICE,
		recipientPubkey: opts?.recipientPubkey ?? BOB,
		recipientMlKemSecretKey: opts?.kemSecret ?? bobKem.secretKey,
		payload,
	});
}

function parts(payload: string): { ctB64: string; body: string } {
	return {
		ctB64: payload.slice(PREFIX.length, PREFIX.length + CT_B64),
		body: payload.slice(PREFIX.length + CT_B64 + 1),
	};
}

function b64ToBytes(b64: string): Uint8Array {
	return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

function bytesToB64(bytes: Uint8Array): string {
	return btoa(String.fromCharCode(...bytes));
}

function caught(fn: () => unknown): unknown {
	try {
		fn();
	} catch (err) {
		return err;
	}
	return undefined;
}

function expectInputError(fn: () => unknown, field: string): void {
	const err = caught(fn);
	expect(err).toBeInstanceOf(AgxHybridInputError);
	expect((err as AgxHybridInputError).field).toBe(field);
	expect((err as Error).name).toBe("AgxHybridInputError");
}

/** Every open failure must look the same: no oracle. */
const OPEN_FAILURE = new AgxHybridOpenError().message;
function expectOpenError(fn: () => unknown): void {
	const err = caught(fn);
	expect(err).toBeInstanceOf(AgxHybridOpenError);
	expect((err as Error).name).toBe("AgxHybridOpenError");
	expect((err as Error).message).toBe(OPEN_FAILURE);
	expect((err as Error).cause).toBeUndefined();
}

describe("ML-KEM-768 sizes and scheme label", () => {
	it("pins ek 1184, dk 2400, ct 1088 (FIPS 203 Table 3)", () => {
		expect(MLKEM768_PUBLIC_KEY_BYTES).toBe(1184);
		expect(MLKEM768_SECRET_KEY_BYTES).toBe(2400);
		expect(MLKEM768_CIPHERTEXT_BYTES).toBe(1088);
	});

	it("names both layers in the scheme label", () => {
		expect(HYBRID_SCHEME).toBe("agx-hybrid-nip44-mlkem768-v1");
	});
});

describe("ML-KEM-768 known answers (NIST ACVP)", () => {
	// usnistgov/ACVP-Server @ c719d09ba78c58c8a2083f0967c23fafb2e088bc,
	// gen-val/json-files/ML-KEM-*-FIPS203/internalProjection.json, read 2026-12-16.
	// Only the inputs and SHA-256 digests of the long outputs are kept here.
	it("keyGen tgId 2 tcId 26: keygen(d || z)", () => {
		const d = "662f991d44c84d2580dd89393968ec2ddd33b905195c3596ec5293cd714f78cb";
		const z = "c843f5583d31b7593c28859da3a127764d124352b6a7cc5b87d74ffc22894e05";
		const { publicKey, secretKey } = ml_kem768.keygen(hexToBytes(d + z));
		expect(bytesToHex(sha256(publicKey))).toBe(
			"1d36fae0368a910719b0a7f18524d0c4d4bad9f531a6b83d1b61ad2c37e1b165",
		);
		expect(bytesToHex(sha256(secretKey))).toBe(
			"c9080ab64d442e821563837d4212f611ee0f7cdeca271e7f9623a4c7dd2c5a6a",
		);
	});

	it("encapsulation tgId 2 tcId 26: encapsulate(ek, m)", () => {
		const ek = hexToBytes(ACVP_ENCAP_EK);
		expect(bytesToHex(sha256(ek))).toBe(
			"98a21643a600d345ea374f2d9f4f8cdfad2568410f0257985c33c741b7f4893d",
		);
		const m = hexToBytes(
			"e6fdbf2bfa64beeac0fc8b546bdf79004a222e0aa372258f1f403246603258de",
		);
		const { cipherText, sharedSecret } = ml_kem768.encapsulate(ek, m);
		expect(bytesToHex(sha256(cipherText))).toBe(
			"bae62bf4f1e6fbdab0942c3fba15d785e21b7eec37d82ed4bfce24baddc91a70",
		);
		expect(bytesToHex(sharedSecret)).toBe(
			"35ef26ba6059871449db4367b76aac203869e75362f6e6af7864af6e0de22c88",
		);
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

	it("stores SHA3-256(ek) at dk[2336:2368] (FIPS 203: dk = dkPKE || ek || H(ek) || z, k = 3)", () => {
		const pair = generateMlKemKeyPair();
		expect(bytesToHex(pair.secretKey.subarray(2336, 2368))).toBe(
			bytesToHex(sha3_256(pair.publicKey)),
		);
	});

	it("is fresh randomness on every call", () => {
		const a = generateMlKemKeyPair();
		const b = generateMlKemKeyPair();
		expect(bytesToHex(a.publicKey)).not.toBe(bytesToHex(b.publicKey));
		expect(bytesToHex(a.secretKey)).not.toBe(bytesToHex(b.secretKey));
	});
});

describe("hybrid inner layer", () => {
	it("round-trips", () => {
		expect(bobOpens(sealToBob())).toBe(RUMOR);
	});

	it("is <scheme>:<base64 ct>:<NIP-44 v2 payload>", () => {
		const payload = sealToBob();
		expect(payload.startsWith(PREFIX)).toBe(true);
		const { ctB64, body } = parts(payload);
		expect(payload[PREFIX.length + CT_B64]).toBe(":");
		expect(b64ToBytes(ctB64).length).toBe(1088);
		expect(bytesToB64(b64ToBytes(ctB64))).toBe(ctB64);
		// A NIP-44 v2 payload: base64, version byte 2.
		expect(b64ToBytes(body)[0]).toBe(2);
	});

	it("uses fresh ML-KEM randomness per seal", () => {
		expect(parts(sealToBob()).ctB64).not.toBe(parts(sealToBob()).ctB64);
	});

	it("nests inside the classical NIP-44 layer: breaking that layer alone yields no plaintext", () => {
		// What part B does: the signer's ordinary NIP-44 encryption wraps the inner layer.
		const outer = nip44.encrypt(
			sealToBob(),
			nip44.getConversationKey(aliceSecret, BOB),
		);
		// Someone holding only the classical key (e.g. a future ECDH break) gets the
		// inner payload, which does not contain the plaintext...
		const inner = nip44.decrypt(outer, nip44.getConversationKey(bobSecret, ALICE));
		expect(inner).not.toContain("hello over a hybrid seal");
		// ...and cannot open it without Bob's ML-KEM secret key.
		expectOpenError(() => bobOpens(inner, { kemSecret: carolKem.secretKey }));
		expect(bobOpens(inner)).toBe(RUMOR);
	});

	it("a receiver that expects a plain rumor fails closed on the inner payload", () => {
		expect(() => JSON.parse(sealToBob())).toThrow();
	});

	it("implicit rejection: a ct it did not issue yields a wrong key, without throwing, and the open fails", () => {
		const payload = sealToBob();
		const { ctB64, body } = parts(payload);
		const ct = b64ToBytes(ctB64);
		const bad = ct.slice();
		bad[500] ^= 0x01;
		const keyFor = (c: Uint8Array) =>
			__openInnerKeyForTests({
				senderPubkey: ALICE,
				recipientPubkey: BOB,
				recipientMlKemSecretKey: bobKem.secretKey,
				ct: c,
			});
		const good = keyFor(ct);
		const wrong = keyFor(bad); // must not throw
		expect(wrong.length).toBe(32);
		expect(bytesToHex(wrong)).not.toBe(bytesToHex(good));
		expect(nip44.decrypt(body, good)).toBe(RUMOR);
		expect(() => nip44.decrypt(body, wrong)).toThrow();
		expectOpenError(() =>
			bobOpens(`${PREFIX}${bytesToB64(bad)}:${body}`),
		);
	});

	it("the ct of a different seal does not open the payload", () => {
		const first = parts(sealToBob());
		const second = parts(sealToBob());
		expectOpenError(() =>
			bobOpens(`${PREFIX}${second.ctB64}:${first.body}`),
		);
	});

	it("a different (valid) ML-KEM secret key does not open it", () => {
		expectOpenError(() =>
			bobOpens(sealToBob(), { kemSecret: carolKem.secretKey }),
		);
	});

	it("a wrong sender pubkey does not open it", () => {
		expectOpenError(() => bobOpens(sealToBob(), { senderPubkey: CAROL }));
	});

	it("a wrong recipient pubkey does not open it", () => {
		expectOpenError(() => bobOpens(sealToBob(), { recipientPubkey: CAROL }));
	});

	it("swapped sender and recipient do not open it", () => {
		expectOpenError(() =>
			bobOpens(sealToBob(), { senderPubkey: BOB, recipientPubkey: ALICE }),
		);
	});
});

describe("hybrid KDF known answer", () => {
	// Expected values computed independently with Python hashlib/hmac (RFC 5869
	// HKDF, self-checked against RFC 5869 test case 1), outside this repository
	// (pq-build/nos31-kat/kat.py). To re-check:
	//   prk = hmac(salt, ss, sha256); t1 = hmac(prk, info || 0x01, sha256)
	//   salt = b"agx-hybrid-nip44-mlkem768-v1", ss = bytes(range(32, 64)),
	//   info = ct || ekHash || sender || recipient with the values below.
	const sharedSecret = Uint8Array.from({ length: 32 }, (_, i) => 32 + i);
	const ct = Uint8Array.from({ length: 1088 }, (_, i) => (i * 7 + 3) % 256);
	const ekHash = Uint8Array.from({ length: 32 }, (_, i) => 64 + i);
	const SENDER = "aa".repeat(32);
	const RECIPIENT = "bb".repeat(32);
	const ok = { sharedSecret, ct, ekHash, senderPubkey: SENDER, recipientPubkey: RECIPIENT };

	it("HKDF-SHA256(ikm = ss, salt = scheme, info = ct || SHA3-256(ek) || sender || recipient) matches", () => {
		expect(bytesToHex(__hybridKdfForTests(ok))).toBe(
			"4df313a2599aabe2f28a1c30f722f6e71fd7e964e796211dbdef520de5474e71",
		);
	});

	it("matches with the pubkeys swapped too", () => {
		expect(
			bytesToHex(
				__hybridKdfForTests({ ...ok, senderPubkey: RECIPIENT, recipientPubkey: SENDER }),
			),
		).toBe("bf8322e0e1c66083c2747626a1d005d7f2f081cf902e3327951d133cf324659a");
	});

	it("rejects KDF inputs of the wrong length", () => {
		expect(() => __hybridKdfForTests({ ...ok, sharedSecret: new Uint8Array(31) })).toThrow(AgxHybridInputError);
		// Right element count, wrong element type: only our own type check stands here.
		expect(() => __hybridKdfForTests({ ...ok, sharedSecret: new Uint16Array(32) as unknown as Uint8Array })).toThrow(AgxHybridInputError);
		expect(() => __hybridKdfForTests({ ...ok, ct: new Uint8Array(1087) })).toThrow(AgxHybridInputError);
		expect(() => __hybridKdfForTests({ ...ok, ekHash: new Uint8Array(33) })).toThrow(AgxHybridInputError);
		expect(() => __hybridKdfForTests({ ...ok, senderPubkey: "aa".repeat(31) })).toThrow(AgxHybridInputError);
		expect(() => __hybridKdfForTests({ ...ok, recipientPubkey: "BB".repeat(32) })).toThrow(AgxHybridInputError);
	});
});

describe("hybrid input validation", () => {
	const seal = {
		senderPubkey: ALICE,
		recipientPubkey: BOB,
		recipientMlKemPublicKey: bobKem.publicKey,
		plaintext: RUMOR,
	};
	const open = {
		senderPubkey: ALICE,
		recipientPubkey: BOB,
		recipientMlKemSecretKey: bobKem.secretKey,
		payload: sealToBob(),
	};

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("rejects an encapsulation key that is not 1184 bytes", () => {
		for (const len of [0, 1183, 1185, 1568]) {
			expectInputError(
				() => sealInner({ ...seal, recipientMlKemPublicKey: new Uint8Array(len) }),
				"recipientMlKemPublicKey",
			);
		}
	});

	it("rejects an encapsulation key that fails the FIPS 203 modulus check", () => {
		expectInputError(
			() => sealInner({ ...seal, recipientMlKemPublicKey: new Uint8Array(1184).fill(0xff) }),
			"recipientMlKemPublicKey",
		);
	});

	it("does not report a randomness failure as a bad recipient key", () => {
		vi.spyOn(globalThis.crypto, "getRandomValues").mockImplementation(() => {
			throw new Error("no entropy");
		});
		const err = caught(() => sealInner(seal));
		expect(err).toBeInstanceOf(Error);
		expect(err).not.toBeInstanceOf(AgxHybridInputError);
	});

	it("rejects a decapsulation key that is not 2400 bytes", () => {
		for (const len of [0, 2399, 2401, 3168]) {
			expectInputError(
				() => openInner({ ...open, recipientMlKemSecretKey: new Uint8Array(len) }),
				"recipientMlKemSecretKey",
			);
		}
	});

	it("rejects a decapsulation key that fails the FIPS 203 hash check", () => {
		const bad = bobKem.secretKey.slice();
		// dk = dkPKE(1152) || ek(1184) || H(ek)(32) || z(32): corrupt H(ek).
		bad[2336] ^= 0x01;
		expectInputError(
			() => openInner({ ...open, recipientMlKemSecretKey: bad }),
			"recipientMlKemSecretKey",
		);
	});

	it("rejects pubkeys that are not 64 lowercase hex chars", () => {
		expectInputError(() => sealInner({ ...seal, recipientPubkey: BOB.slice(2) }), "recipientPubkey");
		expectInputError(() => sealInner({ ...seal, senderPubkey: ALICE.toUpperCase() }), "senderPubkey");
		expectInputError(() => openInner({ ...open, senderPubkey: `${ALICE}00` }), "senderPubkey");
		expectInputError(() => openInner({ ...open, recipientPubkey: 42 as unknown as string }), "recipientPubkey");
	});

	it("rejects byte inputs that are not exactly Uint8Array", () => {
		expectInputError(
			() => sealInner({ ...seal, recipientMlKemPublicKey: Array.from(bobKem.publicKey) as unknown as Uint8Array }),
			"recipientMlKemPublicKey",
		);
		expectInputError(
			() => sealInner({ ...seal, recipientMlKemPublicKey: bytesToHex(bobKem.publicKey) as unknown as Uint8Array }),
			"recipientMlKemPublicKey",
		);
		// Same byte length as a valid dk, but 16-bit elements.
		expectInputError(
			() => openInner({ ...open, recipientMlKemSecretKey: new Uint16Array(1200) as unknown as Uint8Array }),
			"recipientMlKemSecretKey",
		);
		expectInputError(
			() => openInner({ ...open, recipientMlKemSecretKey: new Uint16Array(2400) as unknown as Uint8Array }),
			"recipientMlKemSecretKey",
		);
	});

	it("rejects a plaintext that is not a string", () => {
		expectInputError(
			() => sealInner({ ...seal, plaintext: 7 as unknown as string }),
			"plaintext",
		);
	});

	it("rejects malformed payloads with one generic error", () => {
		const payload = sealToBob();
		const { ctB64, body } = parts(payload);
		const flipLast = (s: string) => s.slice(0, -1) + (s.endsWith("A") ? "B" : "A");
		const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
		// Guard the non-canonical case below: it must decode to the same bytes.
		const nonCanonical = `${ctB64.slice(0, -2)}${B64[B64.indexOf(ctB64[ctB64.length - 2]) + 1]}=`;
		expect(bytesToHex(b64ToBytes(nonCanonical))).toBe(bytesToHex(b64ToBytes(ctB64)));
		const malformed: unknown[] = [
			7,
			"",
			body, // no scheme
			payload.replace(HYBRID_SCHEME, "agx-hybrid-nip44-mlkem768-v2"),
			payload.replace(`${ctB64}:`, ctB64), // missing separator
			`${PREFIX}${ctB64.slice(1)}:${body}`, // 1451 chars
			`${PREFIX}${ctB64}A:${body}`, // 1453 chars
			`${PREFIX}${ctB64.slice(0, -2)}AA:${body}`, // no padding: decodes to 1089 bytes
			`${PREFIX}${ctB64.slice(0, -3)}!A=:${body}`, // not base64
			// Same 1088 bytes, non-canonical spelling: the char before "=" carries 4
			// data bits and 2 bits that must be zero; set the lowest one.
			`${PREFIX}${ctB64.slice(0, -2)}${B64[B64.indexOf(ctB64[ctB64.length - 2]) + 1]}=:${body}`,
			`${PREFIX}${ctB64};${body}`, // wrong separator
			`${PREFIX}${ctB64}:`, // empty NIP-44 part
			`${PREFIX}${ctB64}:${flipLast(body)}`, // MAC failure
		];
		for (const p of malformed) {
			expectOpenError(() => openInner({ ...open, payload: p as string }));
		}
	});

	it("does not put library error text in its messages", () => {
		const errors = [
			caught(() => sealInner({ ...seal, recipientMlKemPublicKey: new Uint8Array(1184).fill(0xff) })),
			caught(() => {
				const bad = bobKem.secretKey.slice();
				bad[2336] ^= 1;
				openInner({ ...open, recipientMlKemSecretKey: bad });
			}),
			caught(() => {
				const body = parts(open.payload).body;
				const last = body.endsWith("A") ? "B" : "A";
				openInner({ ...open, payload: `${PREFIX}${parts(open.payload).ctB64}:${body.slice(0, -1)}${last}` });
			}),
		];
		for (const err of errors) {
			expect(err).toBeInstanceOf(Error);
			expect((err as Error).message).not.toMatch(/modulus|hash check|ML-KEM\.|abytes|MAC|padding/);
			expect((err as Error).cause).toBeUndefined();
		}
	});
});

/** ACVP ML-KEM-768 encapsulation tgId 2 tcId 26, `ek`. */
const ACVP_ENCAP_EK =
	"018a1fc1e2bd2c86099ca1558111661dfc88832419cbeb09e5353c0d210fe7b8460807938f694247b9ab59f3024108848586ad27e376fc4abca36a300463015b470e819abd6da451a00ca1a4ca85fdab1c348b0640c03f64225e475957e515c2091c4c7b7c0307662a734cc9c39a6dbf3085a7a671cbc45e4124560d4b9acef99bcbf4364fb59ef725bf7e68c41cc52ddf788ab70c08bcb8723442484bdb4ead3863a3ccc385c83d466aac1920a825c1208384059fac353516cd259cba5bb13f8052ca89c4c8cf032906442d623c3fad02112a176576dc0af3c2b0f52cb33d69178d09ceba52a641c87b21338c66f1b0f8c7a39ce46a4c33047f0a5d0f34b3857461dc073e3b4c8e73e453c8e09f9c2b283d349e304c8d1f4a73b45026b8477e217a0ba28669410b913928ccdb03aefd0c8b4ae5c8c4165e1802c334d68f53f5bfd86aa1ef432e83b8ab34157a27e78237c81ba70c8ed21827fe2849c5271f443218b112b4fec66095b74a64cba9a9c07713fcc646025787182d03589e209a5eb671833bea59f6493fa4643393e34579e88aed44c5bb77c9fd6b8f4e214227f825f8e22135530d94c19ec309509da094f9b3a9272117617132d0f16c7d78bb56145b3bd26be33ac68379a4ef81bf348bc6f4f9178c4a85411b5cebcc02de10c0db133b2b64c96154b4ce48bb77acb130f3005f90810e4a8c02ca81a9178a19d81cd3a120920088b18322962980a0c3767d49a5b29313e8c65875675774f5b34c2a2a03ac2ab11595eae43e1d2c3d5fc753da454cfbca3601aba7a130cff84a6ea82526fda8c2e267a39e054ce43167e3b7a90b6088646c786e0a3c0d4a4e0d24279ca857f0539ede0a2536acbd1fe25db105a174babb2f5b462ef05b4b61818db60d261a95737b0659c376d2589f787a1f5187cea0d44578192829ac8cb9089dd5d95e03388e86600294869a88b8583c49c3013a7a9012997aa31441409a64c611541c3e70b55d28fa83dd4b6d02ab3314724fb2b60b38f5cdb6f647ec067c80697b8bf1b7f0ab8753919d90b24966497d2e46b6952966cfbca43296ba4ed21514f991aef705a39a02efe86d1dc547622c48176716565036ff54923758218ec0872fa0643382a3fe5392cb326b47bcc13d5a16956c93330b44f4345314b5c80adc00e3427ba3a62b39e5579781591f71925c7bbe246a0aae119b1865751feb27d280bd316013002496b9f7929869b308f76cc5590a96f54bb0dac28a323831a251b2e65da3415272e91bb03453b71275beec997318b08c327248208a9d7ba3d8e94d5f31c1f4f0476dc48ad5473fb6662243d71c9939926d6783f774bd7237188b0b585b4315fa209b2e78980ff8586372cb926a0ed97a018ad1c3e0820abbb05d97e6cf7f42b160d874e27037163a629d2b1e84851cee2793720113faf8b79fa3abf232448b71cba6e931120bceaa1363fb678985a20802bc6fb5a2c846ba1c404cbe0a1b9da6c482b00a288df11d47c906aec63281b170e775bc7555a50f49c8cae3698bb372a447242ac22a836cc4519b7b53ba1ec02b583a4320f39a4ee2ac80da994e989c8c88891c22c720c2e700d8a43d859a1c302b58ba31a8c0e0abcbbbb57626cb6aea0f9898c3d99d7754bdaea7c07b21f23b899db09539e4a021";
