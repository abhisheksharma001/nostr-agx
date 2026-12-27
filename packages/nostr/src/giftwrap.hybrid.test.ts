import {
	type Event,
	finalizeEvent,
	generateSecretKey,
	getPublicKey,
	nip44,
} from "nostr-tools";
import { beforeEach, describe, expect, it, vi } from "vitest";

// NOS-31 part B, layout C: with the `nip44+mlkem768` scheme the seal's content
// is the hybrid inner payload itself (`sealInner` over the rumor JSON), signed
// by the sender, and the wrap is today's NIP-44 under a fresh one-time key.
// The classical half of the hybrid is that wrap layer. On receipt the seal's
// signature is checked BEFORE the ML-KEM layer is touched, and every check the
// rumor goes through today still applies.

// `openInner` passes straight through; the spy only records WHEN it ran, so a
// test can pin that a forged seal never reaches the ML-KEM layer.
const openInnerCalls = vi.hoisted(() => ({ count: 0 }));
vi.mock("./hybrid", async (importOriginal) => {
	const original = await importOriginal<typeof import("./hybrid")>();
	return {
		...original,
		openInner: (params: Parameters<typeof original.openInner>[0]) => {
			openInnerCalls.count++;
			return original.openInner(params);
		},
	};
});

import { AgxNoCommonEncryptionError, HYBRID_ENCRYPTION } from "./encryption";
import {
	AgxPayloadTooLargeError,
	openMessageEvent,
	openReceiptEvent,
	signMessageEvent,
	signReceiptEvent,
} from "./events";
import {
	createRumor,
	type Rumor,
	unwrapRumor,
	unwrapRumorDetailed,
	wrapRumor,
} from "./giftwrap";
import {
	generateMlKemKeyPair,
	HYBRID_SCHEME,
	sealInner,
} from "./hybrid";
import { MESSAGE_KIND, SEAL_KIND } from "./kinds";
import { type AgxSigner, localSigner } from "./signer";

const NOW = 1_800_000_000;
const senderSecret = generateSecretKey();
const SENDER = getPublicKey(senderSecret);
const recipientSecret = generateSecretKey();
const RECIPIENT = getPublicKey(recipientSecret);
const recipientKem = generateMlKemKeyPair();
const otherKem = generateMlKemKeyPair();

/** A signer that counts what it was asked to do. */
function countingSigner(secret: Uint8Array): {
	signer: AgxSigner;
	calls: { encrypt: number; decrypt: number; sign: number };
} {
	const inner = localSigner(secret);
	const calls = { encrypt: 0, decrypt: 0, sign: 0 };
	return {
		calls,
		signer: {
			...inner,
			signEvent: (t) => {
				calls.sign++;
				return inner.signEvent(t);
			},
			nip44Encrypt: (p, x) => {
				calls.encrypt++;
				return inner.nip44Encrypt(p, x);
			},
			nip44Decrypt: (p, x) => {
				calls.decrypt++;
				return inner.nip44Decrypt(p, x);
			},
		},
	};
}

function sendHybrid(signer: AgxSigner, text = "hello, hybrid") {
	return signMessageEvent({
		signer,
		recipientPubkey: RECIPIENT,
		text,
		nowSec: NOW,
		encryption: HYBRID_ENCRYPTION,
		recipientMlKemPublicKey: recipientKem.publicKey,
	});
}

/** Open the wrap's outer layer the way a recipient does, to look at the seal. */
function sealOf(wrap: Event): Event {
	return JSON.parse(
		nip44.decrypt(
			wrap.content,
			nip44.getConversationKey(recipientSecret, wrap.pubkey),
		),
	) as Event;
}

/** Re-wrap a seal to the recipient with a fresh one-time key, as wrapRumor does. */
function rewrap(seal: Event): Event {
	const eph = generateSecretKey();
	return finalizeEvent(
		{
			kind: 1059,
			created_at: NOW,
			tags: [["p", RECIPIENT]],
			content: nip44.encrypt(
				JSON.stringify(seal),
				nip44.getConversationKey(eph, RECIPIENT),
			),
		},
		eph,
	);
}

function rumorFrom(pubkey: string, pTo = RECIPIENT): Rumor {
	return createRumor({
		pubkey,
		kind: MESSAGE_KIND,
		tags: [["p", pTo]],
		content: JSON.stringify({ hi: 1 }),
		nowSec: NOW,
	});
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

const recipient = localSigner(recipientSecret);
const keys = [recipientKem.secretKey];

beforeEach(() => {
	openInnerCalls.count = 0;
});

describe("sending with nip44+mlkem768 (layout C)", () => {
	it("round-trips a message to a recipient holding the ML-KEM key", async () => {
		const { signer } = countingSigner(senderSecret);
		const { event } = await sendHybrid(signer);
		const opened = await openMessageEvent({
			signer: recipient,
			event,
			mlKemSecretKeys: keys,
		});
		expect(opened?.text).toBe("hello, hybrid");
		expect(opened?.senderPubkey).toBe(SENDER);
	});

	it("puts the hybrid inner payload itself in the seal, with no NIP-44 layer from the signer", async () => {
		const { signer, calls } = countingSigner(senderSecret);
		const { event } = await sendHybrid(signer);
		const seal = sealOf(event);
		expect(seal.kind).toBe(SEAL_KIND);
		expect(seal.tags).toEqual([]);
		expect(seal.pubkey).toBe(SENDER);
		expect(seal.content.startsWith(`${HYBRID_SCHEME}:`)).toBe(true);
		// The signer only signs: the rumor never reaches it.
		expect(calls.encrypt).toBe(0);
		expect(calls.sign).toBe(1);
	});

	it("wraps it under a fresh one-time key every time", async () => {
		const { signer } = countingSigner(senderSecret);
		const a = await sendHybrid(signer);
		const b = await sendHybrid(signer);
		expect(a.event.pubkey).not.toBe(b.event.pubkey);
		expect(a.event.pubkey).not.toBe(SENDER);
		expect(b.event.pubkey).not.toBe(SENDER);
		expect(a.event.tags.find((t) => t[0] === "p")?.[1]).toBe(RECIPIENT);
	});

	it("refuses, before signing anything, when no recipient ML-KEM key is given", async () => {
		const { signer, calls } = countingSigner(senderSecret);
		await expect(
			signMessageEvent({
				signer,
				recipientPubkey: RECIPIENT,
				text: "x",
				nowSec: NOW,
				encryption: HYBRID_ENCRYPTION,
			}),
		).rejects.toBeInstanceOf(AgxNoCommonEncryptionError);
		expect(calls.sign).toBe(0);
		expect(calls.encrypt).toBe(0);
	});

	it("refuses, before signing anything, when the recipient's key is not a valid ML-KEM-768 key", async () => {
		const { signer, calls } = countingSigner(senderSecret);
		// Every 12-bit coefficient 0xFFF is above q - 1: fails the FIPS 203 modulus check.
		const bad = new Uint8Array(1184).fill(0xff);
		await expect(
			signMessageEvent({
				signer,
				recipientPubkey: RECIPIENT,
				text: "x",
				nowSec: NOW,
				encryption: HYBRID_ENCRYPTION,
				recipientMlKemPublicKey: bad,
			}),
		).rejects.toBeInstanceOf(AgxNoCommonEncryptionError);
		expect(calls.sign).toBe(0);
		expect(calls.encrypt).toBe(0);
	});

	it("ignores a recipient ML-KEM key on the nip44 path, which stays exactly as before", async () => {
		const { signer, calls } = countingSigner(senderSecret);
		const { event } = await signMessageEvent({
			signer,
			recipientPubkey: RECIPIENT,
			text: "plain",
			nowSec: NOW,
			encryption: "nip44",
			recipientMlKemPublicKey: recipientKem.publicKey,
		});
		expect(sealOf(event).content.startsWith(HYBRID_SCHEME)).toBe(false);
		expect(calls.encrypt).toBe(1);
		expect((await openMessageEvent({ signer: recipient, event }))?.text).toBe("plain");
	});

	it("gives an oversize hybrid payload the existing typed size error, and signs nothing", async () => {
		const { signer, calls } = countingSigner(senderSecret);
		// Each newline escapes twice (payload, then rumor): far past 65,535 bytes.
		await expect(sendHybrid(signer, "\n".repeat(27_000))).rejects.toBeInstanceOf(
			AgxPayloadTooLargeError,
		);
		expect(calls.sign).toBe(0);
	});

	it("sends receipts with the scheme it is given", async () => {
		const { signer } = countingSigner(senderSecret);
		const { event } = await signReceiptEvent({
			signer,
			recipientPubkey: RECIPIENT,
			refEventId: "a".repeat(64),
			contextId: "ctx",
			status: "delivered",
			nowSec: NOW,
			encryption: HYBRID_ENCRYPTION,
			recipientMlKemPublicKey: recipientKem.publicKey,
		});
		expect(sealOf(event).content.startsWith(`${HYBRID_SCHEME}:`)).toBe(true);
		const opened = await openReceiptEvent({
			signer: recipient,
			event,
			mlKemSecretKeys: keys,
		});
		expect(opened?.receipt.refEventId).toBe("a".repeat(64));
	});
});

describe("receiving a hybrid seal", () => {
	it("asks the signer for one decryption only: the wrap", async () => {
		const { signer } = countingSigner(senderSecret);
		const { event } = await sendHybrid(signer);
		const counted = countingSigner(recipientSecret);
		const opened = await openMessageEvent({
			signer: counted.signer,
			event,
			mlKemSecretKeys: keys,
		});
		expect(opened).not.toBeNull();
		expect(counted.calls.decrypt).toBe(1);
	});

	it("opens with any of several local keys (a rotation overlap)", async () => {
		const { signer } = countingSigner(senderSecret);
		const { event } = await sendHybrid(signer);
		const opened = await openMessageEvent({
			signer: recipient,
			event,
			mlKemSecretKeys: [otherKem.secretKey, recipientKem.secretKey],
		});
		expect(opened?.text).toBe("hello, hybrid");
	});

	it("checks the seal's signature before it touches the ML-KEM layer", async () => {
		const seal = hybridSeal(rumorFrom(SENDER), senderSecret);
		const forged = { ...seal, sig: "0".repeat(128) };
		const outcome = await unwrapRumorDetailed({
			signer: recipient,
			event: rewrap(forged),
			mlKemSecretKeys: keys,
		});
		expect(outcome).toEqual({ ok: false, reason: "unopenable" });
		expect(openInnerCalls.count).toBe(0);
		// B-147: the spy is connected. The same seal, validly signed, reaches
		// the ML-KEM layer exactly once, so the 0 above is not vacuous.
		const valid = await unwrapRumorDetailed({
			signer: recipient,
			event: rewrap(seal),
			mlKemSecretKeys: keys,
		});
		expect(valid.ok).toBe(true);
		expect(openInnerCalls.count).toBe(1);
	});

	it("rejects a seal whose content was changed after signing", async () => {
		const seal = hybridSeal(rumorFrom(SENDER), senderSecret);
		const content = `${seal.content.slice(0, -4)}AAAA`;
		const outcome = await unwrapRumorDetailed({
			signer: recipient,
			event: rewrap({ ...seal, content }),
			mlKemSecretKeys: keys,
		});
		expect(outcome).toEqual({ ok: false, reason: "unopenable" });
		expect(openInnerCalls.count).toBe(0);
	});

	it("discards a seal that does not open under our ML-KEM key", async () => {
		const { signer } = countingSigner(senderSecret);
		const { event } = await sendHybrid(signer);
		const outcome = await unwrapRumorDetailed({
			signer: recipient,
			event,
			mlKemSecretKeys: [otherKem.secretKey],
		});
		expect(outcome).toEqual({ ok: false, reason: "unopenable" });
	});

	it("discards garbage after the scheme prefix, signed by whoever sent it", async () => {
		const attacker = generateSecretKey();
		const junk = finalizeEvent(
			{
				kind: SEAL_KIND,
				created_at: NOW,
				tags: [],
				content: `${HYBRID_SCHEME}:not-base64:also-not-nip44`,
			},
			attacker,
		);
		const outcome = await unwrapRumorDetailed({
			signer: recipient,
			event: rewrap(junk),
			mlKemSecretKeys: keys,
		});
		expect(outcome).toEqual({ ok: false, reason: "unopenable" });
	});

	it("still requires the rumor's author to be the seal's signer", async () => {
		const attacker = generateSecretKey();
		// The attacker seals a rumor that claims to come from SENDER.
		const seal = hybridSeal(rumorFrom(SENDER), attacker);
		const outcome = await unwrapRumorDetailed({
			signer: recipient,
			event: rewrap(seal),
			mlKemSecretKeys: keys,
		});
		expect(outcome).toEqual({ ok: false, reason: "unopenable" });
	});

	it("still requires the rumor's id to be the hash of its contents", async () => {
		const rumor = { ...rumorFrom(SENDER), id: "f".repeat(64) };
		const outcome = await unwrapRumorDetailed({
			signer: recipient,
			event: rewrap(hybridSeal(rumor, senderSecret)),
			mlKemSecretKeys: keys,
		});
		expect(outcome).toEqual({ ok: false, reason: "unopenable" });
	});

	it("still requires the rumor to name us in a `p` tag", async () => {
		const someoneElse = getPublicKey(generateSecretKey());
		const seal = hybridSeal(rumorFrom(SENDER, someoneElse), senderSecret);
		const outcome = await unwrapRumorDetailed({
			signer: recipient,
			event: rewrap(seal),
			mlKemSecretKeys: keys,
		});
		expect(outcome).toEqual({ ok: false, reason: "unopenable" });
	});

	it("reports a hybrid seal it has no ML-KEM key for as an unsupported scheme, not as junk", async () => {
		const { signer } = countingSigner(senderSecret);
		const { event } = await sendHybrid(signer);
		expect(await unwrapRumorDetailed({ signer: recipient, event })).toEqual({
			ok: false,
			reason: "unsupported_scheme",
		});
		expect(
			await unwrapRumorDetailed({ signer: recipient, event, mlKemSecretKeys: [] }),
		).toEqual({ ok: false, reason: "unsupported_scheme" });
		// The older entry point still answers null, as it does for anything it
		// cannot open.
		expect(await unwrapRumor({ signer: recipient, event })).toBeNull();
	});

	it("reports nothing from the payload in its outcome", async () => {
		const { signer } = countingSigner(senderSecret);
		const { event } = await sendHybrid(signer);
		const outcome = await unwrapRumorDetailed({
			signer: recipient,
			event,
			mlKemSecretKeys: [otherKem.secretKey],
		});
		expect(Object.keys(outcome).sort()).toEqual(["ok", "reason"]);
	});

	it("still opens a nip44 seal when it holds ML-KEM keys (a mixed pair)", async () => {
		const { signer } = countingSigner(senderSecret);
		const { event } = await signMessageEvent({
			signer,
			recipientPubkey: RECIPIENT,
			text: "legacy",
			nowSec: NOW,
		});
		const outcome = await unwrapRumorDetailed({
			signer: recipient,
			event,
			mlKemSecretKeys: keys,
		});
		expect(outcome.ok).toBe(true);
	});

	it("returns the same rumor through both entry points", async () => {
		const { signer } = countingSigner(senderSecret);
		const rumor = rumorFrom(SENDER);
		const event = await wrapRumor({
			signer,
			rumor,
			recipientPubkey: RECIPIENT,
			nowSec: NOW,
			encryption: HYBRID_ENCRYPTION,
			recipientMlKemPublicKey: recipientKem.publicKey,
		});
		const a = await unwrapRumor({ signer: recipient, event, mlKemSecretKeys: keys });
		const b = await unwrapRumorDetailed({ signer: recipient, event, mlKemSecretKeys: keys });
		expect(a?.rumor).toEqual(rumor);
		expect(b).toEqual({ ok: true, unwrapped: a });
	});
});

describe("fix round 1: what an opened seal says, and what is not a seal", () => {
	it("says which scheme the seal used", async () => {
		const { signer } = countingSigner(senderSecret);
		const hybrid = await unwrapRumorDetailed({
			signer: recipient,
			event: (await sendHybrid(signer)).event,
			mlKemSecretKeys: keys,
		});
		expect(hybrid.ok && hybrid.unwrapped.scheme).toBe(HYBRID_ENCRYPTION);
		const legacy = await unwrapRumorDetailed({
			signer: recipient,
			event: (
				await signMessageEvent({ signer, recipientPubkey: RECIPIENT, text: "x", nowSec: NOW })
			).event,
			mlKemSecretKeys: keys,
		});
		expect(legacy.ok && legacy.unwrapped.scheme).toBe("nip44");
	});

	it("calls a forged-signature hybrid seal junk, not an unsupported scheme, for an agent with no key (review P3)", async () => {
		const seal = hybridSeal(rumorFrom(SENDER), senderSecret);
		const outcome = await unwrapRumorDetailed({
			signer: recipient,
			event: rewrap({ ...seal, sig: "0".repeat(128) }),
		});
		expect(outcome).toEqual({ ok: false, reason: "unopenable" });
	});

	it("does not read a sender-signed event of another kind as a seal (review R15)", async () => {
		const asSeal = hybridSeal(rumorFrom(SENDER), senderSecret);
		const { id: _id, sig: _sig, pubkey: _pk, ...template } = asSeal;
		const notASeal = finalizeEvent({ ...template, kind: 1 }, senderSecret);
		expect(
			await unwrapRumorDetailed({ signer: recipient, event: rewrap(notASeal), mlKemSecretKeys: keys }),
		).toEqual({ ok: false, reason: "unopenable" });
		// The same thing as kind 13 opens: the kind is what made the difference.
		expect(
			(await unwrapRumorDetailed({ signer: recipient, event: rewrap(asSeal), mlKemSecretKeys: keys })).ok,
		).toBe(true);
	});

	it("reports a signed seal of a later hybrid version as an unsupported scheme to an agent with no key", async () => {
		const later = finalizeEvent(
			{
				kind: SEAL_KIND,
				created_at: NOW,
				tags: [],
				content: "agx-hybrid-nip44-mlkem1024-v2:AAAA:BBBB",
			},
			senderSecret,
		);
		expect(await unwrapRumorDetailed({ signer: recipient, event: rewrap(later) })).toEqual({
			ok: false,
			reason: "unsupported_scheme",
		});
	});
});
