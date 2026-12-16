import { MAX_BODY_BYTES } from "@nostr-agx/core";
import { generateSecretKey, getPublicKey } from "nostr-tools";
import { describe, expect, it } from "vitest";
import { HYBRID_ENCRYPTION } from "./encryption";
import {
	INTEROP_MAX_EVENT_BYTES,
	INTEROP_MAX_PLAINTEXT_BYTES,
	interopMaxPlaintextBytes,
	worstCaseEventBytes,
} from "./events";
import { createRumor, wrapRumor } from "./giftwrap";
import { generateMlKemKeyPair } from "./hybrid";
import { MESSAGE_KIND } from "./kinds";
import { localSigner } from "./signer";

// NOS-31 part B: the hybrid seal (layout C) carries a 1,482-byte prefix
// (`<scheme>:<base64 ct>:`) in front of an ordinary NIP-44 payload of the
// rumor, and no NIP-44 layer from the signer. The prefix fits inside the
// padding slack the wrap already has at today's ceiling, so the largest rumor
// a default-configured relay accepts stays 28,672 bytes.

const senderSecret = generateSecretKey();
const SENDER = getPublicKey(senderSecret);
const RECIPIENT = getPublicKey(generateSecretKey());
const kem = generateMlKemKeyPair();
const signer = localSigner(senderSecret);

/** A rumor whose JSON is exactly `bytes` long. */
function rumorOf(bytes: number) {
	const base = createRumor({
		pubkey: SENDER,
		kind: MESSAGE_KIND,
		tags: [["p", RECIPIENT]],
		content: "",
		nowSec: 1_800_000_000,
	});
	const pad = bytes - JSON.stringify(base).length;
	const rumor = createRumor({
		pubkey: SENDER,
		kind: MESSAGE_KIND,
		tags: [["p", RECIPIENT]],
		content: "x".repeat(pad),
		nowSec: 1_800_000_000,
	});
	expect(JSON.stringify(rumor).length).toBe(bytes);
	return rumor;
}

async function hybridWrapBytes(rumorBytes: number): Promise<number> {
	const event = await wrapRumor({
		signer,
		rumor: rumorOf(rumorBytes),
		recipientPubkey: RECIPIENT,
		nowSec: 1_800_000_000,
		powBits: 0,
		encryption: HYBRID_ENCRYPTION,
		recipientMlKemPublicKey: kem.publicKey,
	});
	return new TextEncoder().encode(JSON.stringify(event)).length;
}

describe("hybrid size math", () => {
	it("keeps the largest deliverable rumor at 28,672 bytes, the same as nip44", () => {
		expect(interopMaxPlaintextBytes(HYBRID_ENCRYPTION)).toBe(28_672);
		expect(interopMaxPlaintextBytes("nip44")).toBe(INTEROP_MAX_PLAINTEXT_BYTES);
		expect(interopMaxPlaintextBytes(HYBRID_ENCRYPTION)).toBe(MAX_BODY_BYTES);
	});

	it("is the exact edge: one more byte does not fit", () => {
		expect(worstCaseEventBytes(28_672, HYBRID_ENCRYPTION)).toBeLessThanOrEqual(
			INTEROP_MAX_EVENT_BYTES,
		);
		expect(worstCaseEventBytes(28_673, HYBRID_ENCRYPTION)).toBeGreaterThan(
			INTEROP_MAX_EVENT_BYTES,
		);
	});

	it("counts the hybrid prefix: a small hybrid wrap is larger than a nip44 one", () => {
		// Prefix 1,482 B, plus the padding steps it crosses.
		expect(worstCaseEventBytes(300, HYBRID_ENCRYPTION)).toBeGreaterThan(
			worstCaseEventBytes(300) + 1_482,
		);
	});

	it("leaves the nip44 bound exactly as it was", () => {
		expect(worstCaseEventBytes(300, "nip44")).toBe(worstCaseEventBytes(300));
	});

	it.each([300, 1_000, 4_000, 16_000, 28_672])(
		"is an upper bound on a real hybrid wrap of a %i-byte rumor",
		async (bytes) => {
			const real = await hybridWrapBytes(bytes);
			expect(real).toBeLessThanOrEqual(worstCaseEventBytes(bytes, HYBRID_ENCRYPTION));
		},
	);

	it("builds a real hybrid wrap at 28,672 bytes that a default relay accepts", async () => {
		expect(await hybridWrapBytes(28_672)).toBeLessThanOrEqual(INTEROP_MAX_EVENT_BYTES);
	});
});
