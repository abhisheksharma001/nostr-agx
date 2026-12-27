import { type Event, generateSecretKey } from "nostr-tools";
import { getPow } from "nostr-tools/nip13";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Senders must mine every gift wrap to AGX_POW_BITS. A receiver must not spend
// a decryption on a wrap that did not do that work. These pin the floor on both
// receive paths (poll and live), at one bit under it and exactly on it.

const { connectRelay, pollInbox, unwrapSpy } = vi.hoisted(() => ({
	connectRelay: vi.fn(),
	pollInbox: vi.fn(),
	unwrapSpy: vi.fn(),
}));
vi.mock("nostr-tools/relay", () => ({ Relay: { connect: connectRelay } }));
// The live path is the real listenEvents; only the poll's fetch is replaced.
vi.mock("./relay-pool", async (importOriginal) => ({
	...(await importOriginal<typeof import("./relay-pool")>()),
	pollInbox: (...args: unknown[]) => pollInbox(...args),
}));
// The real unwrapRumor, with every call recorded.
vi.mock("./giftwrap", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./giftwrap")>();
	unwrapSpy.mockImplementation(actual.unwrapRumor);
	return { ...actual, unwrapRumor: unwrapSpy };
});

import { signMessageEvent } from "./events";
import { NostrTransport } from "./nostr-transport";
import { listenEvents } from "./relay-pool";
import { localSigner } from "./signer";

const alice = localSigner(generateSecretKey());
const bob = localSigner(generateSecretKey());

/** A real wrap for Bob whose id has exactly `bits` leading zero bits. Mining
 * to a target often overshoots it, so mine again until it does not. */
async function wrapWithExactly(bits: number): Promise<Event> {
	const bobPubkey = await bob.getPublicKey();
	const nowSec = Math.floor(Date.now() / 1000);
	for (;;) {
		const { event } = await signMessageEvent({
			signer: alice,
			recipientPubkey: bobPubkey,
			text: "hello",
			nowSec,
			powBits: bits,
		});
		if (getPow(event.id) === bits) {
			return event;
		}
	}
}

beforeEach(() => {
	connectRelay.mockReset();
	pollInbox.mockReset();
	unwrapSpy.mockClear();
});

async function poll(event: Event) {
	pollInbox.mockResolvedValue({ events: [event], complete: true });
	const transport = await NostrTransport.create({ signer: bob, relays: [] });
	return transport.poll({ since: 0 });
}

/** Hand `event` to a live subscription and wait until it has been handled. */
async function live(event: Event) {
	let onevent: ((event: Event) => Promise<void>) | undefined;
	connectRelay.mockImplementation(async () => ({
		onauth: undefined,
		close: vi.fn(),
		subscribe(
			_filters: unknown,
			handlers: { onevent: (event: Event) => Promise<void> },
		) {
			onevent = handlers.onevent;
			return { close: vi.fn() };
		},
	}));
	const onDiscarded = vi.fn();
	await listenEvents(
		bob,
		["ws://relay.invalid"],
		{ pubkey: await bob.getPublicKey(), onDiscarded },
		vi.fn(),
	);
	await onevent?.(event);
	return { onDiscarded };
}

describe("the receiver's proof-of-work floor, poll path", () => {
	it("does not open a wrap mined to 11 bits, and records it as discarded", async () => {
		const event = await wrapWithExactly(11);

		const res = await poll(event);

		expect(unwrapSpy).not.toHaveBeenCalled();
		expect(res.discarded).toEqual([event.id]);
		expect(res.messages).toEqual([]);
	});

	it("opens a wrap mined to 12 bits", async () => {
		const event = await wrapWithExactly(12);

		const res = await poll(event);

		expect(unwrapSpy).toHaveBeenCalledTimes(1);
		expect(res.messages).toHaveLength(1);
	});
});

describe("the receiver's proof-of-work floor, live path", () => {
	it("does not open a wrap mined to 11 bits, and records it as discarded", async () => {
		const event = await wrapWithExactly(11);

		const { onDiscarded } = await live(event);

		expect(unwrapSpy).not.toHaveBeenCalled();
		expect(onDiscarded).toHaveBeenCalledWith([event.id]);
	});

	it("opens a wrap mined to 12 bits", async () => {
		const event = await wrapWithExactly(12);

		const { onDiscarded } = await live(event);

		expect(unwrapSpy).toHaveBeenCalledTimes(1);
		expect(onDiscarded).not.toHaveBeenCalled();
	});
});
