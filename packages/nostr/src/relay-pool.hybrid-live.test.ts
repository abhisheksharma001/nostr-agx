import { type Event, generateSecretKey, getPublicKey } from "nostr-tools";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Review M2, live path: a hybrid seal opened by the live listener is reported
// to the host (who records that the sender uses hybrid), with the sender and
// the rumor's own created_at. A nip44 seal is not. Real crypto; only the relay
// connection is replaced.

let deliver: Event[] = [];
vi.mock("nostr-tools/relay", () => ({
	Relay: {
		connect: vi.fn(async () => ({
			onauth: undefined,
			close: vi.fn(),
			subscribe(
				_filters: unknown[],
				h: { onevent: (e: Event) => void | Promise<void>; oneose?: () => void },
			) {
				queueMicrotask(async () => {
					for (const e of deliver) {
						await h.onevent(e);
					}
					h.oneose?.();
				});
				return { close: vi.fn() };
			},
		})),
	},
}));

import { HYBRID_ENCRYPTION } from "./encryption";
import { signMessageEvent } from "./events";
import { generateMlKemKeyPair } from "./hybrid";
import { listenEvents } from "./relay-pool";
import { localSigner } from "./signer";

const peerSecret = generateSecretKey();
const PEER = getPublicKey(peerSecret);
const meSecret = generateSecretKey();
const ME = getPublicKey(meSecret);
const kem = generateMlKemKeyPair();

beforeEach(() => {
	deliver = [];
});

async function listen() {
	const onHybridOpened = vi.fn();
	const callback = vi.fn();
	await listenEvents(
		localSigner(meSecret),
		["wss://a"],
		{ pubkey: ME, mlKemSecretKeys: [kem.secretKey], onHybridOpened },
		callback,
	);
	await new Promise((resolve) => setTimeout(resolve, 50));
	return { onHybridOpened, callback };
}

describe("listenEvents and hybrid senders", () => {
	it("reports the sender of a hybrid seal it opened, with the rumor's time", async () => {
		const nowSec = Math.floor(Date.now() / 1000);
		const { event } = await signMessageEvent({
			signer: localSigner(peerSecret),
			recipientPubkey: ME,
			text: "live pq",
			nowSec,
			encryption: HYBRID_ENCRYPTION,
			recipientMlKemPublicKey: kem.publicKey,
		});
		deliver = [event];
		const { onHybridOpened, callback } = await listen();
		expect(callback).toHaveBeenCalledOnce();
		expect(onHybridOpened).toHaveBeenCalledWith(PEER, nowSec, undefined);
	});

	it("reports the sender's ML-KEM key from its rumor (fix round 3, review N1)", async () => {
		const nowSec = Math.floor(Date.now() / 1000);
		const peerKem = generateMlKemKeyPair();
		const { event } = await signMessageEvent({
			signer: localSigner(peerSecret),
			recipientPubkey: ME,
			text: "live pq with key",
			nowSec,
			encryption: HYBRID_ENCRYPTION,
			recipientMlKemPublicKey: kem.publicKey,
			senderMlKemPublicKey: peerKem.publicKey,
		});
		deliver = [event];
		const { onHybridOpened } = await listen();
		expect(onHybridOpened).toHaveBeenCalledWith(PEER, nowSec, peerKem.publicKey);
	});

	it("reports nothing for a nip44 seal", async () => {
		const { event } = await signMessageEvent({
			signer: localSigner(peerSecret),
			recipientPubkey: ME,
			text: "live classical",
			nowSec: Math.floor(Date.now() / 1000),
		});
		deliver = [event];
		const { onHybridOpened, callback } = await listen();
		expect(callback).toHaveBeenCalledOnce();
		expect(onHybridOpened).not.toHaveBeenCalled();
	});
});
