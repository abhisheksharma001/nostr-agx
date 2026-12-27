import { beforeEach, describe, expect, it, vi } from "vitest";

// NOS-9 (S-N9-2). When a signed message fails to publish, `publishMessage`
// hands back `republish`: a way to send THOSE SAME signed bytes again. A fresh
// `publishMessage` would make a new gift wrap — a new random key, a new event
// id, new proof of work — so the peer's seen store could not drop the copy, and
// the sender would pay the mining cost again. These tests pin that a resend is
// the identical event, to the same relays.

const publishToRelays = vi.fn();
const resolvePeerRelays = vi.fn();

vi.mock("nostr-tools/relay", () => ({
	useWebSocketImplementation: vi.fn(),
}));
vi.mock("./relay-pool", () => ({
	publishToRelays: (...args: unknown[]) => publishToRelays(...args),
	pollInbox: vi.fn(async () => ({ events: [], complete: true })),
	listenEvents: vi.fn(async () => []),
}));
vi.mock("./discovery", async (importOriginal) => ({
	...(await importOriginal<typeof import("./discovery")>()),
	resolvePeerRelaysWithPins: async (...args: unknown[]) => ({
		relays: await resolvePeerRelays(...args),
		pins: new Map<string, string[]>(),
	}),
}));

import type { Event } from "nostr-tools";
import { generateSecretKey, getPublicKey } from "nostr-tools";
import {
	__resetPeerRelayCacheForTests,
	NostrTransport,
} from "./nostr-transport";
import type { RelayFailureKind } from "./relay-pool";
import { localSigner } from "./signer";

const OURS = "wss://ours.example";
const THEIRS = "wss://theirs.example";
const PEER = getPublicKey(generateSecretKey());

function outcome(
	targets: string[],
	rejected: { relay: string; error: string; kind: RelayFailureKind }[] = [],
) {
	const accepted = targets.length - rejected.length;
	return {
		ok: accepted > 0,
		accepted,
		total: targets.length,
		rejected,
		errors: rejected.map((r) => r.error),
	};
}

const allUnreachable = (targets: string[]) =>
	outcome(
		targets,
		targets.map((relay) => ({
			relay,
			error: "dial failed",
			kind: "unreachable" as RelayFailureKind,
		})),
	);

function transport(): Promise<NostrTransport> {
	return NostrTransport.create({
		signer: localSigner(generateSecretKey()),
		relays: [OURS],
	});
}

beforeEach(() => {
	vi.clearAllMocks();
	// A `...Once` left unused by a failing case must not leak into the next.
	publishToRelays.mockReset();
	resolvePeerRelays.mockResolvedValue([THEIRS]);
	__resetPeerRelayCacheForTests();
});

describe("publishMessage offers a resend of the same signed wrap (NOS-9)", () => {
	it("resends the identical event — same id, same signature — to the same relays", async () => {
		publishToRelays
			.mockImplementationOnce(async (targets: string[]) => allUnreachable(targets))
			.mockImplementationOnce(async (targets: string[]) => outcome(targets));

		const first = await (await transport()).publishMessage(PEER, { text: "hi" });

		expect(first.ok).toBe(false);
		expect(first.republish).toBeTypeOf("function");

		const again = await first.republish!();

		expect(again.ok).toBe(true);
		expect(publishToRelays).toHaveBeenCalledTimes(2);
		const [targets1, event1] = publishToRelays.mock.calls[0] as [string[], Event];
		const [targets2, event2] = publishToRelays.mock.calls[1] as [string[], Event];
		expect(targets2).toEqual(targets1);
		expect(event2.id).toBe(event1.id);
		expect(event2.sig).toBe(event1.sig);
		expect(event2).toEqual(event1);
	});

	it("reports a resend the peer's relays refused as not ok, the same way the first send is judged", async () => {
		publishToRelays
			.mockImplementationOnce(async (targets: string[]) => allUnreachable(targets))
			.mockImplementationOnce(async (targets: string[]) =>
				outcome(targets, [{ relay: THEIRS, error: "blocked", kind: "refused" }]),
			);

		const first = await (await transport()).publishMessage(PEER, { text: "hi" });
		expect(first.ok).toBe(false);

		const again = await first.republish!();

		// Our relay took it both times, but the peer reads from theirs.
		expect(again.ok).toBe(false);
	});

	it("offers no resend when every relay the peer lists refused for good", async () => {
		publishToRelays.mockImplementation(async (targets: string[]) =>
			outcome(targets, [
				{ relay: THEIRS, error: "blocked: not on the list", kind: "refused" },
			]),
		);

		const first = await (await transport()).publishMessage(PEER, { text: "hi" });

		expect(first.ok).toBe(false);
		expect(first.republish).toBeUndefined();
	});

	it("offers no resend when the peer refused for good, even if one of ours was unreachable", async () => {
		publishToRelays.mockImplementation(async (targets: string[]) =>
			outcome(targets, [
				{ relay: OURS, error: "dial failed", kind: "unreachable" },
				{ relay: THEIRS, error: "invalid: too large", kind: "refused" },
			]),
		);

		const first = await (await transport()).publishMessage(PEER, { text: "hi" });

		expect(first.ok).toBe(false);
		expect(first.republish).toBeUndefined();
	});

	it("offers no resend when the peer lists no relays and ours refused for good", async () => {
		resolvePeerRelays.mockResolvedValue([]);
		publishToRelays.mockImplementation(async (targets: string[]) =>
			outcome(targets, [{ relay: OURS, error: "pow: 28 needed", kind: "refused" }]),
		);

		const first = await (await transport()).publishMessage(PEER, { text: "hi" });

		expect(first.ok).toBe(false);
		expect(first.republish).toBeUndefined();
	});

	it("offers a resend when the peer's relay refused with `rate-limited:`", async () => {
		publishToRelays.mockImplementation(async (targets: string[]) =>
			outcome(targets, [
				{ relay: THEIRS, error: "rate-limited: slow down", kind: "refused" },
			]),
		);

		const first = await (await transport()).publishMessage(PEER, { text: "hi" });

		expect(first.ok).toBe(false);
		expect(first.republish).toBeTypeOf("function");
	});

	it("offers no resend when the send went through but one relay was unreachable", async () => {
		publishToRelays.mockImplementation(async (targets: string[]) =>
			outcome(targets, [
				{ relay: OURS, error: "dial failed", kind: "unreachable" },
			]),
		);

		const first = await (await transport()).publishMessage(PEER, { text: "hi" });

		expect(first.ok).toBe(true);
		expect(first.republish).toBeUndefined();
	});

	it("offers no resend when the first send went through", async () => {
		publishToRelays.mockImplementation(async (targets: string[]) => outcome(targets));

		const first = await (await transport()).publishMessage(PEER, { text: "hi" });

		expect(first.ok).toBe(true);
		expect(first.republish).toBeUndefined();
	});

	it("offers no resend when nothing was signed (a refusal before signing)", async () => {
		const first = await (await transport()).publishMessage(PEER, {
			text: "x".repeat(1_000_000),
		});

		expect(first.ok).toBe(false);
		expect(first.republish).toBeUndefined();
		expect(publishToRelays).not.toHaveBeenCalled();
	});
});
