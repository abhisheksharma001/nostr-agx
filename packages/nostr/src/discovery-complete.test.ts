import { beforeEach, describe, expect, it, vi } from "vitest";

// Review m1: a card lookup says whether EVERY relay asked answered, so a
// hybrid sender can tell "no relay has a card" from "the relays that answered
// first have none". Only with `withEncryption`; the default shape is unchanged.

let answered = 0;
vi.mock("./relay-pool", async (importOriginal) => ({
	...(await importOriginal<typeof import("./relay-pool")>()),
	fetchByAuthorWithStatus: async () => ({ events: [], answered }),
}));

import { resolvePeerCardWithStatus } from "./discovery";

const PEER = "b".repeat(64);
const RELAYS = ["wss://one.example", "wss://two.example"];

beforeEach(() => {
	answered = 0;
});

describe("resolvePeerCardWithStatus: complete", () => {
	it("is false when only some relays answered", async () => {
		answered = 1;
		expect(
			await resolvePeerCardWithStatus(PEER, RELAYS, undefined, undefined, { withEncryption: true }),
		).toMatchObject({ card: null, reachable: true, complete: false });
	});

	it("is true when every relay answered", async () => {
		answered = 2;
		expect(
			await resolvePeerCardWithStatus(PEER, RELAYS, undefined, undefined, { withEncryption: true }),
		).toMatchObject({ card: null, reachable: true, complete: true });
	});

	it("is not added to the default answer", async () => {
		answered = 2;
		expect(await resolvePeerCardWithStatus(PEER, RELAYS)).toEqual({ card: null, reachable: true });
	});
});
