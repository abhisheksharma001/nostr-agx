import { generateSecretKey, getPublicKey, type Event } from "nostr-tools";
import { describe, expect, it, vi } from "vitest";
import {
	AgxEncryptionDowngradeError,
	AgxNoCommonEncryptionError,
	generateMlKemKeyPair,
	HYBRID_ENCRYPTION,
	localSigner,
	type Rumor,
	unwrapRumor,
	unwrapRumorDetailed,
	wrapRumor,
} from "@nostr-agx/nostr";
import { generateRoomKey } from "./cipher.js";
import { createKeyShareRumor, receiveKeyShare, shareRoomKey } from "./key-share.js";

// A room key share takes the encryption the host's transport negotiates
// (`NostrTransport.wrapRumorFor` / `openGiftWrap`), through two optional seams:
// `wrap` on the sending side and `unwrap` on the receiving side. Without them,
// both behave exactly as before (plain `wrapRumor` / `unwrapRumor`).

const NOW = 1_800_000_000;

describe("shareRoomKey with a negotiated wrap", () => {
	const senderSecret = generateSecretKey();
	const sender = localSigner(senderSecret);
	const senderHex = getPublicKey(senderSecret);
	const aSecret = generateSecretKey();
	const bSecret = generateSecretKey();
	const aHex = getPublicKey(aSecret);
	const bHex = getPublicKey(bSecret);

	it("seals each member's share through the given wrap, and publishes what it returns", async () => {
		const wraps: Event[] = [];
		const wrap = vi.fn(async (rumor: Rumor, recipientPubkey: string, nowSec: number) => {
			const w = await wrapRumor({ signer: sender, rumor, recipientPubkey, nowSec, powBits: 0 });
			wraps.push(w);
			return w;
		});
		const published: string[] = [];
		const result = await shareRoomKey({
			signer: sender,
			room: "room-a",
			key: generateRoomKey(),
			recipients: [aHex, bHex],
			allowlist: [aHex, bHex],
			publish: async (w) => {
				published.push(w.id);
			},
			wrap,
			nowSec: NOW,
		});
		expect(wrap).toHaveBeenCalledTimes(2);
		expect(wrap.mock.calls.map((c) => c[1])).toEqual([aHex, bHex]);
		expect(wrap.mock.calls.every((c) => c[2] === NOW)).toBe(true);
		// The rumor handed to the wrap is the key share for that member.
		const first = wrap.mock.calls[0]?.[0] as Rumor;
		expect(first.pubkey).toBe(senderHex);
		expect(first.tags).toContainEqual(["p", aHex]);
		expect(published).toEqual(wraps.map((w) => w.id));
		expect(result.delivered.map((d) => d.wrapId)).toEqual(wraps.map((w) => w.id));
		expect(result.refused).toEqual([]);
	});

	it("refuses a member the wrap refuses for encryption, in the refusal's own fixed words, and still serves the others", async () => {
		const downgrade = new AgxEncryptionDowngradeError();
		const publish = vi.fn(async (_wrap: Event, _recipientPubkey: string) => {});
		const result = await shareRoomKey({
			signer: sender,
			room: "room-a",
			key: generateRoomKey(),
			recipients: [aHex, bHex],
			allowlist: [aHex, bHex],
			publish,
			wrap: async (rumor, recipientPubkey, nowSec) => {
				if (recipientPubkey === aHex) {
					throw downgrade;
				}
				return wrapRumor({ signer: sender, rumor, recipientPubkey, nowSec, powBits: 0 });
			},
			nowSec: NOW,
		});
		expect(result.refused).toEqual([{ recipient: aHex, pubkey: aHex, reason: downgrade.message, code: "encryption_downgrade" }]);
		expect(result.delivered.map((d) => d.pubkey)).toEqual([bHex]);
		// Nothing was published for the refused member.
		expect(publish).toHaveBeenCalledTimes(1);
		expect(publish.mock.calls[0]?.[1]).toBe(bHex);
	});

	it("refuses on a plain no-common-scheme refusal too", async () => {
		const noCommon = new AgxNoCommonEncryptionError();
		const result = await shareRoomKey({
			signer: sender,
			room: "room-a",
			key: generateRoomKey(),
			recipients: [aHex],
			allowlist: [aHex],
			publish: async () => {},
			wrap: async () => {
				throw noCommon;
			},
			nowSec: NOW,
		});
		expect(result.delivered).toEqual([]);
		expect(result.refused).toEqual([{ recipient: aHex, pubkey: aHex, reason: noCommon.message, code: "no_common_encryption" }]);
	});

	it("knows the refusal family by name too (a second copy of @nostr-agx/nostr)", async () => {
		const foreign = (name: string, message: string) => Object.assign(new Error(message), { name });
		const errors: Record<string, Error> = {
			[aHex]: foreign("AgxEncryptionDowngradeError", "Encryption downgrade refused: fixed text."),
			[bHex]: foreign("AgxEncryptionRecordUnavailableError", "Encryption refused: fixed text."),
		};
		const result = await shareRoomKey({
			signer: sender,
			room: "room-a",
			key: generateRoomKey(),
			recipients: [aHex, bHex],
			allowlist: [aHex, bHex],
			publish: async () => {},
			wrap: async (_rumor, recipientPubkey) => {
				throw errors[recipientPubkey];
			},
			nowSec: NOW,
		});
		expect(result.delivered).toEqual([]);
		expect(result.refused).toEqual([
			{ recipient: aHex, pubkey: aHex, reason: "Encryption downgrade refused: fixed text.", code: "encryption_downgrade" },
			{ recipient: bHex, pubkey: bHex, reason: "Encryption refused: fixed text.", code: "no_common_encryption" },
		]);
	});

	it("gives the other refusals a code as well", async () => {
		const result = await shareRoomKey({
			signer: sender,
			room: "room-a",
			key: generateRoomKey(),
			recipients: [aHex, "not-a-pubkey"],
			allowlist: [bHex],
			publish: async () => {},
			nowSec: NOW,
		});
		expect(result.refused.map((r) => r.code)).toEqual(["not_member", "invalid_pubkey"]);
	});

	it("lets any other wrap failure through", async () => {
		await expect(
			shareRoomKey({
				signer: sender,
				room: "room-a",
				key: generateRoomKey(),
				recipients: [aHex],
				allowlist: [aHex],
				publish: async () => {},
				wrap: async () => {
					throw new Error("signer offline");
				},
				nowSec: NOW,
			}),
		).rejects.toThrow("signer offline");
	});
});

describe("receiveKeyShare with a negotiated unwrap", () => {
	const recipientSecret = generateSecretKey();
	const recipient = localSigner(recipientSecret);
	const recipientHex = getPublicKey(recipientSecret);
	const recipientKem = generateMlKemKeyPair();

	async function hybridShare(senderSecret: Uint8Array, key: Uint8Array): Promise<Event> {
		return wrapRumor({
			signer: localSigner(senderSecret),
			rumor: createKeyShareRumor({
				senderPubkey: getPublicKey(senderSecret),
				room: "room-pq",
				key,
				recipientPubkey: recipientHex,
				nowSec: NOW,
			}),
			recipientPubkey: recipientHex,
			nowSec: NOW,
			powBits: 0,
			encryption: HYBRID_ENCRYPTION,
			recipientMlKemPublicKey: recipientKem.publicKey,
		});
	}

	it("opens a hybrid-sealed share through the given unwrap", async () => {
		const senderSecret = generateSecretKey();
		const key = generateRoomKey();
		const event = await hybridShare(senderSecret, key);
		const result = await receiveKeyShare({
			signer: recipient,
			event,
			allowlist: [getPublicKey(senderSecret)],
			unwrap: async (e) => {
				const outcome = await unwrapRumorDetailed({ signer: recipient, event: e, mlKemSecretKeys: [recipientKem.secretKey] });
				return outcome.ok ? outcome.unwrapped : null;
			},
		});
		if (!result || result.kind === "refused") {
			throw new Error(`expected a received share, got ${JSON.stringify(result)}`);
		}
		expect(result.room).toBe("room-pq");
		expect(result.from).toBe(getPublicKey(senderSecret));
		expect(Array.from(result.key)).toEqual(Array.from(key));
	});

	it("still refuses a hybrid share from a sender not on the allowlist", async () => {
		const event = await hybridShare(generateSecretKey(), generateRoomKey());
		const result = await receiveKeyShare({
			signer: recipient,
			event,
			allowlist: ["a".repeat(64)],
			unwrap: async (e) => {
				const outcome = await unwrapRumorDetailed({ signer: recipient, event: e, mlKemSecretKeys: [recipientKem.secretKey] });
				return outcome.ok ? outcome.unwrapped : null;
			},
		});
		expect(result).toMatchObject({ kind: "refused", reason: expect.stringMatching(/allowlist/) });
	});

	it("without an unwrap, a hybrid share does not open (as before)", async () => {
		const senderSecret = generateSecretKey();
		const event = await hybridShare(senderSecret, generateRoomKey());
		expect(await unwrapRumor({ signer: recipient, event })).toBeNull();
		expect(await receiveKeyShare({ signer: recipient, event, allowlist: [getPublicKey(senderSecret)] })).toBeNull();
	});
});
