import { type Event, finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools";
import { describe, expect, it } from "vitest";
import { buildCard, parsePeerCard, parsePeerEncryption } from "./discovery";
import { HYBRID_ENCRYPTION } from "./encryption";
import { generateMlKemKeyPair } from "./hybrid";
import { CARD_KIND } from "./kinds";

// NOS-31 part B: an agent with hybrid on publishes its ML-KEM-768 encapsulation
// key in its Agent Card, under `encryptionKeys`, and lists
// ["nip44+mlkem768", "nip44"]. A sender reads the scheme list and the key on
// their own, bounded, so a card that is unreadable in some OTHER field still
// tells the sender it wants hybrid (NOS-30 review S2): it never reads as legacy.

const secret = generateSecretKey();
const PUBKEY = getPublicKey(secret);
const kem = generateMlKemKeyPair();
const B64 = btoa(String.fromCharCode(...kem.publicKey));

function cardEvent(content: unknown, createdAt = 1_700_000_000): Event {
	return finalizeEvent(
		{
			kind: CARD_KIND,
			created_at: createdAt,
			tags: [],
			content: typeof content === "string" ? content : JSON.stringify(content),
		},
		secret,
	);
}

const base = {
	org: "Acme",
	pubkey: PUBKEY,
	relays: ["wss://r.example"],
	capabilities: ["x.y"],
	payloadTypes: ["application/a2a+json"],
};

describe("buildCard with an ML-KEM key", () => {
	it("publishes the key and lists hybrid first", () => {
		const card = buildCard({ ...base, mlKemPublicKey: kem.publicKey });
		expect(card.encryption).toEqual([HYBRID_ENCRYPTION, "nip44"]);
		expect(card.encryptionKeys).toEqual({ [HYBRID_ENCRYPTION]: B64 });
	});

	it("is unchanged without a key: nip44 only, no key field", () => {
		const card = buildCard(base);
		expect(card.encryption).toEqual(["nip44"]);
		expect("encryptionKeys" in card).toBe(false);
	});

	it("refuses to list hybrid without a key to go with it", () => {
		expect(() => buildCard({ ...base, encryption: [HYBRID_ENCRYPTION, "nip44"] })).toThrow(
			/ML-KEM/,
		);
	});

	it("refuses a key that is not 1,184 bytes", () => {
		expect(() => buildCard({ ...base, mlKemPublicKey: new Uint8Array(1183) })).toThrow();
	});

	it("does not list hybrid twice", () => {
		const card = buildCard({
			...base,
			encryption: ["nip44", HYBRID_ENCRYPTION],
			mlKemPublicKey: kem.publicKey,
		});
		expect(card.encryption).toEqual([HYBRID_ENCRYPTION, "nip44"]);
	});
});

describe("parsePeerEncryption", () => {
	it("reads the list, the key and the card's time from a published card", () => {
		const event = cardEvent(buildCard({ ...base, mlKemPublicKey: kem.publicKey }));
		const view = parsePeerEncryption(event);
		expect(view?.schemes).toEqual([HYBRID_ENCRYPTION, "nip44"]);
		expect(view?.mlKem768PublicKey).toEqual(kem.publicKey);
		expect(view?.createdAt).toBe(1_700_000_000);
	});

	it("reads no list for a card without the field (legacy) and no key", () => {
		const view = parsePeerEncryption(cardEvent({ org: "Acme" }));
		expect(view?.schemes).toBeUndefined();
		expect(view?.mlKem768PublicKey).toBeNull();
	});

	it("is null when there is no card, or its content is not a JSON object", () => {
		expect(parsePeerEncryption(undefined)).toBeNull();
		expect(parsePeerEncryption(cardEvent("not json"))).toBeNull();
		expect(parsePeerEncryption(cardEvent([1, 2]))).toBeNull();
	});

	it("still reads hybrid from a card that is invalid in another field (NOS-30 S2)", () => {
		const event = cardEvent({
			org: "o".repeat(201),
			encryption: [HYBRID_ENCRYPTION],
			encryptionKeys: { [HYBRID_ENCRYPTION]: B64 },
		});
		expect(parsePeerCard(event)).toBeNull();
		const view = parsePeerEncryption(event);
		expect(view?.schemes).toEqual([HYBRID_ENCRYPTION]);
		expect(view?.mlKem768PublicKey).toEqual(kem.publicKey);
	});

	it("reads an unreadable list as listing nothing, as parsePeerCard does", () => {
		expect(parsePeerEncryption(cardEvent({ encryption: "nip44" }))?.schemes).toEqual([]);
		expect(
			parsePeerEncryption(cardEvent({ encryption: Array(17).fill("nip44") }))?.schemes,
		).toEqual(Array(16).fill("nip44"));
	});

	it("reads the list entry by entry: a bad entry never hides hybrid next to it", () => {
		// The same per-entry reading as parsePeerCard, on the encryption view a
		// sender negotiates from, also for a card dropped for another field.
		const event = cardEvent({
			org: "o".repeat(201),
			encryption: [{ future: "object-entry" }, 7, "x".repeat(65), HYBRID_ENCRYPTION, "nip44"],
			encryptionKeys: { [HYBRID_ENCRYPTION]: B64 },
		});
		expect(parsePeerCard(event)).toBeNull();
		const view = parsePeerEncryption(event);
		expect(view?.schemes).toEqual([HYBRID_ENCRYPTION, "nip44"]);
		expect(view?.mlKem768PublicKey).toEqual(kem.publicKey);
	});

	it.each([
		["the wrong length", btoa(String.fromCharCode(...kem.publicKey.subarray(1)))],
		["not base64", "!".repeat(1580)],
		["missing its padding", B64.replace(/=+$/, "")],
		["far too long", "A".repeat(100_000)],
		["not a string", 42],
	])("has no key when it is %s", (_name, value) => {
		const view = parsePeerEncryption(
			cardEvent({ encryption: [HYBRID_ENCRYPTION], encryptionKeys: { [HYBRID_ENCRYPTION]: value } }),
		);
		expect(view?.schemes).toEqual([HYBRID_ENCRYPTION]);
		expect(view?.mlKem768PublicKey).toBeNull();
	});

	it("has no key when encryptionKeys is not an object", () => {
		const view = parsePeerEncryption(
			cardEvent({ encryption: [HYBRID_ENCRYPTION], encryptionKeys: "x" }),
		);
		expect(view?.mlKem768PublicKey).toBeNull();
	});

	it("does not change what parsePeerCard returns for a hybrid card", () => {
		const parsed = parsePeerCard(
			cardEvent(buildCard({ ...base, mlKemPublicKey: kem.publicKey })),
		);
		expect(parsed?.encryption).toEqual([HYBRID_ENCRYPTION, "nip44"]);
		expect(parsed?.capabilities).toEqual(["x.y"]);
	});
});
