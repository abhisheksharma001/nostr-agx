import type { Event } from "nostr-tools";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Every receive rule, broken one at a time, through every path that receives a
// gift wrap. A rule that one path runs and another skips shows up here (#166),
// as a failure or as a test named KNOWN GAP.
//
// The relay is a stand-in for nostr-tools' client that hands over whatever it is
// given, filter or not. A real client would itself drop bad signatures and
// filter mismatches, and so would hide whether the relay pool checks them.

/** What the stand-in relay answers a REQ with. */
let stored: Event[] = [];
let subscriptions: { onevent: (event: Event) => void | Promise<void> }[] = [];

vi.mock("nostr-tools/relay", () => ({
	Relay: {
		connect: async () => ({
			close: () => {},
			subscribe(
				_filters: unknown,
				handlers: {
					onevent: (event: Event) => void | Promise<void>;
					oneose?: () => void;
				},
			) {
				subscriptions.push(handlers);
				const replay = stored;
				queueMicrotask(() => {
					for (const event of replay) {
						void handlers.onevent(event);
					}
					handlers.oneose?.();
				});
				return { close: () => {} };
			},
		}),
	},
}));

import { unwrapRumor } from "./giftwrap";
import { NostrTransport } from "./nostr-transport";
import { listenEvents } from "./relay-pool";
import { localSigner } from "./signer";
import {
	type Expected,
	FORGERIES,
	forgedPair,
	ME,
	meSecret,
	POLL_SINCE,
	VECTORS,
} from "./test/fixtures/receive-rules";

const RELAYS = ["wss://relay.test"];
const signer = localSigner(meSecret);

beforeEach(() => {
	stored = [];
	subscriptions = [];
});

interface Outcome {
	delivered: number;
	discarded: string[];
}

async function direct(event: Event): Promise<Outcome> {
	const unwrapped = await unwrapRumor({ signer, event });
	// unwrapRumor records nothing itself; null is what makes a caller discard.
	return unwrapped
		? { delivered: 1, discarded: [] }
		: { delivered: 0, discarded: [event.id] };
}

/** The whole poll path: pollInbox, then what the transport does with it. */
async function poll(event: Event): Promise<Outcome> {
	stored = [event];
	const transport = await NostrTransport.create({ signer, relays: RELAYS });
	const result = await transport.poll({ since: POLL_SINCE });
	return {
		delivered: result.messages.length + result.receipts.length,
		discarded: result.discarded ?? [],
	};
}

async function listener() {
	const callback = vi.fn();
	const onDiscarded = vi.fn<(ids: string[]) => void>();
	await listenEvents(signer, RELAYS, { pubkey: ME, onDiscarded }, callback);
	const [subscription] = subscriptions;
	return {
		/** Resolves when the listener is done with the event. */
		async receive(event: Event): Promise<void> {
			await subscription!.onevent(event);
		},
		outcome: (): Outcome => ({
			delivered: callback.mock.calls.length,
			discarded: onDiscarded.mock.calls.flatMap(([ids]) => ids),
		}),
	};
}

async function listen(event: Event): Promise<Outcome> {
	const live = await listener();
	await live.receive(event);
	return live.outcome();
}

const PATHS = { direct, poll, listen };

function outcomeFor(expected: Expected, id: string): Outcome {
	return {
		delivered: expected === "deliver" ? 1 : 0,
		discarded: expected === "discard" ? [id] : [],
	};
}

for (const path of ["direct", "poll", "listen"] as const) {
	describe(`receive rules: ${path}`, () => {
		for (const vector of VECTORS) {
			const expected = vector[path];
			if (typeof expected !== "string" && "gap" in expected) {
				it(`${vector.name}: KNOWN GAP, delivered today (${expected.gap})`, async () => {
					const event = vector.build();
					expect(await PATHS[path](event)).toEqual({
						delivered: 1,
						discarded: [],
					});
				});
				continue;
			}
			if (typeof expected !== "string") {
				it.skip(`${vector.name} (n/a: ${expected.na})`, () => {});
				continue;
			}
			it(`${vector.name}: ${expected}`, async () => {
				const event = vector.build();
				expect(await PATHS[path](event)).toEqual(
					outcomeFor(expected, event.id),
				);
			});
		}
	});
}

describe("receive rules: forged copy of a genuine wrap", () => {
	for (const forgery of FORGERIES) {
		it.skip(`${forgery.name}, direct (n/a: ${forgery.direct.na})`, () => {});

		it(`${forgery.name}, poll: ignore, genuine still delivered`, async () => {
			const { forged, genuine } = forgedPair(forgery.forge);
			const ignored = { delivered: 0, discarded: [] };
			const delivered = { delivered: 1, discarded: [] };
			if (forgery.order === "forged first") {
				expect(await poll(forged)).toEqual(ignored);
				expect(await poll(genuine)).toEqual(delivered);
			} else {
				expect(await poll(genuine)).toEqual(delivered);
				expect(await poll(forged)).toEqual(ignored);
			}
		});

		it(`${forgery.name}, listen: ignore, genuine still delivered`, async () => {
			const { forged, genuine } = forgedPair(forgery.forge);
			const live = await listener();
			const order =
				forgery.order === "forged first"
					? [forged, genuine]
					: [genuine, forged];
			for (const event of order) {
				await live.receive(event);
			}
			expect(live.outcome()).toEqual({ delivered: 1, discarded: [] });
		});
	}
});
