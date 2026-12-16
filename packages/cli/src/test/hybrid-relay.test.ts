import { AgxClient } from "@nostr-agx/core";
import {
	configureWebSocket,
	generateKeypair,
	generateMlKemKeyPair,
	HYBRID_SCHEME,
	localSigner,
	NostrTransport,
	type NostrEvent,
	unwrapRumorDetailed,
} from "@nostr-agx/nostr";
import { nip44 } from "nostr-tools";
import WebSocket from "ws";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { effectiveProfile } from "../lib/config.js";
import { loadIdentity } from "../lib/identity.js";
import { hybridSeenPath } from "../lib/paths.js";
import { createTransport } from "../lib/transport.js";
import { type RunningRelay, startRelay } from "../relay/server.js";
import { agx, sandbox } from "./helpers.js";

// NOS-31 part B end to end: real agents (AgxClient over NostrTransport) on an
// in-process relay on a free loopback port. Two hybrid agents exchange a task
// and its result over nip44+mlkem768; a hybrid agent and a legacy one still
// talk over nip44; and a sender that saw a peer advertise hybrid refuses to
// send once the peer's card is gone, instead of falling back to nip44.

beforeAll(() => {
	configureWebSocket(WebSocket);
});

let relay: RunningRelay;
const running: { stop(): Promise<void> }[] = [];

beforeEach(async () => {
	relay = await startRelay({ port: 0 });
});

afterEach(async () => {
	for (const r of running.splice(0)) {
		await r.stop().catch(() => undefined);
	}
	await relay.close();
	vi.useRealTimers();
});

const url = () => `ws://127.0.0.1:${relay.port}`;

interface Agent {
	secretKey: Uint8Array;
	publicKey: string;
	mlKem?: Uint8Array;
	transport: NostrTransport;
}

async function agent(hybrid: boolean): Promise<Agent> {
	const { secretKey, publicKey } = generateKeypair();
	const mlKem = hybrid ? generateMlKemKeyPair().secretKey : undefined;
	const transport = await NostrTransport.create({
		signer: localSigner(secretKey),
		relays: [url()],
		ws: WebSocket,
		...(mlKem ? { mlKem: { secretKey: mlKem } } : {}),
	});
	return { secretKey, publicKey, mlKem, transport };
}

async function client(a: Agent): Promise<AgxClient> {
	const c = new AgxClient({
		transport: a.transport,
		authorize: "accept-all",
		startCursor: Math.floor(Date.now() / 1000),
	});
	running.push(c);
	return c;
}

/** Every gift wrap on the relay addressed to `to`. */
function wrapsTo(to: Agent): NostrEvent[] {
	return relay
		.events()
		.map((e) => e as unknown as NostrEvent)
		.filter((e) => e.kind === 1059 && e.tags.some((t) => t[0] === "p" && t[1] === to.publicKey));
}

/** The seal content of every gift wrap on the relay addressed to `to`. */
function sealsTo(to: Agent): string[] {
	return wrapsTo(to)
		.map((wrap) => {
			const seal = JSON.parse(
				nip44.decrypt(wrap.content, nip44.getConversationKey(to.secretKey, wrap.pubkey)),
			) as NostrEvent;
			return seal.content;
		});
}

const isHybrid = (content: string) => content.startsWith(`${HYBRID_SCHEME}:`);

async function exchange(requesterHybrid: boolean, responderHybrid: boolean) {
	const requester = await agent(requesterHybrid);
	const responder = await agent(responderHybrid);
	const server = await client(responder);
	server.handle("echo.upper", (task) => ({
		upper: String((task.payload as { text: string }).text).toUpperCase(),
	}));
	await server.start({ pollIntervalMs: 200, advertise: true });
	const caller = await client(requester);
	await caller.start({ pollIntervalMs: 200, advertise: true });
	const result = await caller.request(responder.publicKey, "echo.upper", { text: "post-quantum" }, {
		timeoutMs: 20_000,
	});
	return { requester, responder, result };
}

describe("hybrid on a real relay", () => {
	it("two hybrid agents exchange a task and its result over nip44+mlkem768", async () => {
		const { requester, responder, result } = await exchange(true, true);
		expect(result).toEqual({ upper: "POST-QUANTUM" });
		const toResponder = sealsTo(responder);
		const toRequester = sealsTo(requester);
		expect(toResponder.length).toBeGreaterThan(0);
		expect(toRequester.length).toBeGreaterThan(0);
		// Every wrap between them, receipts included, carries the hybrid seal.
		expect(toResponder.every(isHybrid)).toBe(true);
		expect(toRequester.every(isHybrid)).toBe(true);
	}, 30_000);

	it("a hybrid requester and a legacy responder still talk, over nip44", async () => {
		const { requester, responder, result } = await exchange(true, false);
		expect(result).toEqual({ upper: "POST-QUANTUM" });
		expect(sealsTo(responder).some(isHybrid)).toBe(false);
		// The legacy agent has no ML-KEM key, so it sends nip44 to anyone.
		expect(sealsTo(requester).some(isHybrid)).toBe(false);
	}, 30_000);

	it("a legacy requester and a hybrid responder still talk, over nip44", async () => {
		const { requester, responder, result } = await exchange(false, true);
		expect(result).toEqual({ upper: "POST-QUANTUM" });
		expect(sealsTo(responder).some(isHybrid)).toBe(false);
		expect(sealsTo(requester).some(isHybrid)).toBe(false);
	}, 30_000);

	it("refuses, rather than falls back to nip44, once a peer seen with hybrid hides its card", async () => {
		const { requester, responder } = await exchange(true, true);
		// The relay now serves nothing about the responder (as a relay hiding
		// its card would), and the 10-minute card cache has run out: only the
		// clock moves, timers stay real.
		relay.clear();
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(Date.now() + 11 * 60 * 1000);

		// Fix round 3 (review N1): the requester learned the responder's key from
		// its hybrid result, so it still sends hybrid, sealed to that key. Never
		// nip44.
		const direct = await requester.transport.publishMessage(responder.publicKey, { text: "hello?" });
		expect(direct.ok).toBe(true);
		expect(sealsTo(responder).length).toBeGreaterThan(0);
		expect(sealsTo(responder).every(isHybrid)).toBe(true);

		// A requester that never heard from the responder has no key for it, and
		// refuses rather than falls back to nip44.
		const fresh = await agent(true);
		const before = sealsTo(responder).length;
		expect((await fresh.transport.publishMessage(responder.publicKey, { text: "first" })).ok).toBe(false);
		expect(sealsTo(responder).length).toBe(before);
		await fresh.transport.stop();
	}, 30_000);

	it("a hybrid requester that never published a card gets its result and receipt, both hybrid (review N1)", async () => {
		const requester = await agent(true);
		const responder = await agent(true);
		const server = await client(responder);
		server.handle("echo.upper", (task) => ({
			upper: String((task.payload as { text: string }).text).toUpperCase(),
		}));
		await server.start({ pollIntervalMs: 200, advertise: true });
		// The requester never publishes its card: the responder learns its key
		// only from the hybrid request.
		const caller = await client(requester);
		await caller.start({ pollIntervalMs: 200, advertise: false });
		const result = await caller.request(responder.publicKey, "echo.upper", { text: "x" }, {
			timeoutMs: 20_000,
		});
		expect(result).toEqual({ upper: "X" });
		// No card for the requester was ever on the relay.
		expect(
			relay
				.events()
				.some((e) => (e as unknown as NostrEvent).kind === 11337 && (e as unknown as NostrEvent).pubkey === requester.publicKey),
		).toBe(false);
		// Everything that went back, the result (kind 3838) and the receipt
		// (kind 3839), is hybrid and opens under the requester's own ML-KEM key;
		// nothing classical.
		const back = sealsTo(requester);
		expect(back.every(isHybrid)).toBe(true);
		const kinds = await Promise.all(
			wrapsTo(requester).map(async (wrap) => {
				const outcome = await unwrapRumorDetailed({
					signer: localSigner(requester.secretKey),
					event: wrap,
					mlKemSecretKeys: [requester.mlKem as Uint8Array],
				});
				return outcome.ok ? outcome.unwrapped.rumor.kind : -1;
			}),
		);
		expect(kinds).toContain(3838);
		expect(kinds).toContain(3839);
		expect(kinds).not.toContain(-1);
		expect(sealsTo(responder).every(isHybrid)).toBe(true);
	}, 30_000);

	it("a second process of the same profile refuses too: the record is in the profile (review M1)", async () => {
		const box = sandbox();
		try {
			expect((await agx("identity", "new")).code).toBe(0);
			expect((await agx("identity", "hybrid-key")).code).toBe(0);
			expect((await agx("config", "set", "relays", url())).code).toBe(0);
			const responder = await agent(true);
			const server = await client(responder);
			await server.start({ pollIntervalMs: 200, advertise: true });

			const first = await createTransport(effectiveProfile("default"), loadIdentity("default"), undefined, {
				profileName: "default",
			});
			expect((await first.publishMessage(responder.publicKey, { text: "one" })).ok).toBe(true);
			await first.stop();
			expect(
				Object.keys(JSON.parse(readFileSync(hybridSeenPath("default"), "utf8")).peers),
			).toEqual([responder.publicKey]);

			// The card is gone and the 10-minute card cache has run out.
			relay.clear();
			vi.useFakeTimers({ toFake: ["Date"] });
			vi.setSystemTime(Date.now() + 11 * 60 * 1000);
			const before = sealsTo(responder).length;
			const second = await createTransport(effectiveProfile("default"), loadIdentity("default"), undefined, {
				profileName: "default",
			});
			const res = await second.publishMessage(responder.publicKey, { text: "two" });
			await second.stop();
			expect(res).toMatchObject({ ok: false, code: "no_common_encryption" });
			expect(sealsTo(responder).length).toBe(before);
		} finally {
			box.restore();
		}
	}, 30_000);
});
