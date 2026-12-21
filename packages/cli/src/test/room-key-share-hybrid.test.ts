import { rmSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { encodeRoomKey, generateRoomKey } from "@nostr-agx/buzz";
import { HYBRID_SCHEME, type NostrEvent } from "@nostr-agx/nostr";
import { getProfile } from "../lib/config.js";
import { fileHybridSeenStore } from "../lib/hybrid-seen-file.js";
import { loadIdentity } from "../lib/identity.js";
import { mlKemKeyPath } from "../lib/paths.js";
import { createTransport } from "../lib/transport.js";
import { startRelay, type RunningRelay } from "../relay/server.js";
import { startMockBuzzRelay, type MockBuzzRelay } from "./mock-buzz-relay.js";
import { agx, sandbox, type CliRun } from "./helpers.js";

/**
 * Room key shares take the encryption a message to the same member would
 * (NOS-30 negotiation, NOS-31 hybrid and its no-downgrade rule):
 *  - a hybrid owner seals a share hybrid to a member whose card lists
 *    nip44+mlkem768 with a key, and plain nip44 to a member without a card;
 *  - a member it has seen with hybrid whose card is gone gets nothing (fixed
 *    text in `refused`), and the others still get theirs;
 *  - with hybrid off, a member whose card lists no scheme agx sends is
 *    refused, as a message to it would be;
 *  - `room receive` opens a hybrid share with the profile's ML-KEM key, counts
 *    the opened seal as a sighting of the sender, and reports a hybrid wrap it
 *    cannot open (no ML-KEM key) apart, without importing anything.
 *
 * In-process (`runCli`), against a real local relay for the 1:1 transport and
 * a mock Buzz relay for the room, like room-key-share.test.ts.
 */

let box: ReturnType<typeof sandbox>;
let relay: RunningRelay;
let buzz: MockBuzzRelay;
const npub: Record<string, string> = {};
const hex: Record<string, string> = {};
let hybridRoom: string;
let plainRoom: string;

const KEY = encodeRoomKey(generateRoomKey());
const PLAIN_KEY = encodeRoomKey(generateRoomKey());

async function newProfile(name: string, opts: { hybrid?: boolean } = {}): Promise<void> {
	expect((await agx("--profile", name, "identity", "new")).code).toBe(0);
	await agx("--profile", name, "config", "set", "relays", `ws://127.0.0.1:${relay.port}`);
	await agx("--profile", name, "config", "set", "roomRelay", buzz.url);
	if (opts.hybrid) {
		const made = await agx("--profile", name, "identity", "hybrid-key");
		expect(made.code, made.stderr).toBe(0);
	}
	const identity = loadIdentity(name);
	npub[name] = identity.npub;
	hex[name] = identity.publicKey;
}

/** Publish `name`'s Agent Card (with its hybrid key when it has one). */
async function publishCard(name: string, encryption?: string[]): Promise<void> {
	const transport = await createTransport(getProfile(name), loadIdentity(name), undefined, { profileName: name });
	try {
		const published = await transport.publishDiscovery({
			org: name,
			capabilities: [],
			payloadTypes: ["application/a2a+json"],
			...(encryption ? { encryption } : {}),
		});
		expect(published.ok).toBe(true);
	} finally {
		await transport.stop().catch(() => undefined);
	}
}

/** Every gift wrap on the 1:1 relay addressed to `name`. */
function wrapsTo(name: string): NostrEvent[] {
	return relay
		.events()
		.map((e) => e as unknown as NostrEvent)
		.filter((e) => e.kind === 1059 && e.tags.some((t) => t[0] === "p" && t[1] === hex[name]));
}

/** The seal content of a wrap addressed to `name`, opened with its own key. */
async function sealContent(name: string, wrap: NostrEvent): Promise<string> {
	const seal = JSON.parse(await loadIdentity(name).signer.nip44Decrypt(wrap.pubkey, wrap.content)) as NostrEvent;
	return seal.content;
}

const isHybrid = (content: string) => content.startsWith(`${HYBRID_SCHEME}:`);

function doc<T>(run: CliRun): T {
	return JSON.parse(run.stdout) as T;
}

type ShareDoc = { delivered: { to: string; wrapId: string }[]; refused: { to: string; reason: string }[] };

beforeAll(async () => {
	box = sandbox();
	relay = await startRelay({ port: 0 });
	buzz = await startMockBuzzRelay();
	await newProfile("hy-owner", { hybrid: true });
	await newProfile("hy-member", { hybrid: true });
	await newProfile("lg-member");
	await newProfile("gone");
	await newProfile("nokey-member", { hybrid: true });
	await newProfile("plain-owner");
	await newProfile("future-member");
	await publishCard("hy-member");
	await publishCard("nokey-member");
	await publishCard("future-member", ["x-future"]);

	await agx("--profile", "hy-owner", "config", "set", "roomKey", KEY);
	const created = await agx(
		"--profile", "hy-owner", "--json", "room", "create", "t-hybrid", "--topic", "pq",
		"--participant", npub["hy-member"]!, npub["lg-member"]!, npub.gone!, npub["nokey-member"]!,
	);
	expect(created.code, created.stderr).toBe(0);
	hybridRoom = doc<{ roomId: string }>(created).roomId;

	await agx("--profile", "plain-owner", "config", "set", "roomKey", PLAIN_KEY);
	const plain = await agx(
		"--profile", "plain-owner", "--json", "room", "create", "t-plain", "--topic", "classic",
		"--participant", npub["future-member"]!, npub["lg-member"]!,
	);
	expect(plain.code, plain.stderr).toBe(0);
	plainRoom = doc<{ roomId: string }>(plain).roomId;
}, 60_000);

afterAll(async () => {
	await relay?.close();
	await buzz?.close();
	box?.restore();
});

describe("room share negotiates the seal per member", () => {
	it("seals hybrid to a member whose card lists nip44+mlkem768, nip44 to one with no card", async () => {
		const run = await agx("--profile", "hy-owner", "--json", "room", "share", hybridRoom, npub["hy-member"]!, npub["lg-member"]!);
		expect(run.code, run.stderr).toBe(0);
		const shared = doc<ShareDoc>(run);
		expect(shared.delivered).toHaveLength(2);
		expect(shared.refused).toEqual([]);
		const toHybrid = wrapsTo("hy-member");
		expect(toHybrid).toHaveLength(1);
		expect(isHybrid(await sealContent("hy-member", toHybrid[0]!))).toBe(true);
		const toLegacy = wrapsTo("lg-member");
		expect(toLegacy).toHaveLength(1);
		expect(isHybrid(await sealContent("lg-member", toLegacy[0]!))).toBe(false);
		expect(`${run.stdout}${run.stderr}`).not.toContain(KEY);
	}, 30_000);

	it("refuses a member seen with hybrid whose card is gone, and still delivers to the others", async () => {
		// The owner saw `gone` advertise hybrid; `gone` has no card on the relay.
		expect(fileHybridSeenStore("hy-owner").record(hex.gone!, Math.floor(Date.now() / 1000))).toBe(true);
		const run = await agx("--profile", "hy-owner", "--json", "room", "share", hybridRoom, npub.gone!, npub["lg-member"]!);
		expect(run.code, run.stderr).toBe(0);
		const shared = doc<ShareDoc>(run);
		expect(shared.delivered.map((d) => d.to)).toEqual([npub["lg-member"]]);
		expect(shared.refused).toHaveLength(1);
		expect(shared.refused[0]?.to).toBe(npub.gone);
		expect(shared.refused[0]?.reason).toMatch(/^Encryption downgrade refused: /);
		// Nothing was published to it.
		expect(wrapsTo("gone")).toHaveLength(0);
		expect(`${run.stdout}${run.stderr}`).not.toContain(KEY);
		// Without --json, the terminal line names it with the same text.
		const human = await agx("--profile", "hy-owner", "room", "share", hybridRoom, npub.gone!, npub["lg-member"]!);
		expect(human.code, human.stderr).toBe(0);
		expect(`${human.stdout}${human.stderr}`).toContain(`not sent to ${npub.gone}: Encryption downgrade refused`);
		expect(wrapsTo("gone")).toHaveLength(0);
	}, 30_000);

	it("exits non-zero when the only member named is refused for encryption", async () => {
		const run = await agx("--profile", "hy-owner", "--json", "room", "share", hybridRoom, npub.gone!);
		// The same exit as any share no member received (today: 2).
		expect(run.code).toBe(2);
		expect(wrapsTo("gone")).toHaveLength(0);
	}, 30_000);

	it("room rotate refuses that member the same way", async () => {
		const before = wrapsTo("lg-member").length;
		const run = await agx("--profile", "hy-owner", "--json", "room", "rotate", hybridRoom, npub.gone!, npub["lg-member"]!);
		expect(run.code, run.stderr).toBe(0);
		const rotated = doc<{ delivered: string[]; refused: { to: string; reason: string }[] }>(run);
		expect(rotated.delivered).toEqual([npub["lg-member"]]);
		expect(rotated.refused[0]?.reason).toMatch(/^Encryption downgrade refused: /);
		expect(wrapsTo("gone")).toHaveLength(0);
		expect(wrapsTo("lg-member")).toHaveLength(before + 1);
	}, 30_000);

	it("with hybrid off, refuses a member whose card lists no scheme agx sends (NOS-30), and serves the others nip44", async () => {
		const before = wrapsTo("lg-member").length;
		const run = await agx("--profile", "plain-owner", "--json", "room", "share", plainRoom, npub["future-member"]!, npub["lg-member"]!);
		expect(run.code, run.stderr).toBe(0);
		const shared = doc<ShareDoc>(run);
		expect(shared.delivered.map((d) => d.to)).toEqual([npub["lg-member"]]);
		expect(shared.refused[0]?.to).toBe(npub["future-member"]);
		expect(shared.refused[0]?.reason).toMatch(/^No common encryption scheme: /);
		expect(wrapsTo("future-member")).toHaveLength(0);
		const toLegacy = wrapsTo("lg-member");
		expect(toLegacy).toHaveLength(before + 1);
		expect(isHybrid(await sealContent("lg-member", toLegacy.at(-1)!))).toBe(false);
	}, 30_000);
});

describe("room receive opens a hybrid share", () => {
	it("imports a hybrid-sealed share with the profile's ML-KEM key", async () => {
		await agx("--profile", "hy-member", "identity", "allow", npub["hy-owner"]!);
		const run = await agx("--profile", "hy-member", "--json", "room", "receive");
		expect(run.code, run.stderr).toBe(0);
		expect(doc<{ imported: string[] }>(run).imported).toContain(hybridRoom);
		expect(getProfile("hy-member").roomKeys[hybridRoom]).toBe(KEY);
		expect(`${run.stdout}${run.stderr}`).not.toContain(KEY);
	}, 30_000);

	it("counts the opened hybrid share as a sighting of its sender, like a message", async () => {
		// The owner never published a card. Having opened its hybrid share, the
		// member will not send it nip44.
		const transport = await createTransport(getProfile("hy-member"), loadIdentity("hy-member"), undefined, {
			profileName: "hy-member",
		});
		try {
			const sent = await transport.publishMessage(hex["hy-owner"]!, { text: "thanks" });
			expect(sent).toMatchObject({ ok: false, code: "no_common_encryption" });
		} finally {
			await transport.stop().catch(() => undefined);
		}
	}, 30_000);

	it("reports a hybrid share it cannot open (no ML-KEM key) apart, and imports nothing", async () => {
		const shared = await agx("--profile", "hy-owner", "--json", "room", "share", hybridRoom, npub["nokey-member"]!);
		expect(shared.code, shared.stderr).toBe(0);
		expect(isHybrid(await sealContent("nokey-member", wrapsTo("nokey-member")[0]!))).toBe(true);
		// The member loses its ML-KEM key: hybrid is off for it now.
		rmSync(mlKemKeyPath("nokey-member"));
		await agx("--profile", "nokey-member", "identity", "allow", npub["hy-owner"]!);
		const run = await agx("--profile", "nokey-member", "--json", "room", "receive");
		expect(run.code, run.stderr).toBe(0);
		const received = doc<{ imported: string[]; refused: unknown[]; unsupportedScheme?: number }>(run);
		expect(received.imported).toEqual([]);
		expect(received.refused).toEqual([]);
		expect(received.unsupportedScheme).toBe(1);
		expect(getProfile("nokey-member").roomKeys[hybridRoom]).toBeUndefined();
		// Not recorded as seen: a second run counts it again, and says so.
		const human = await agx("--profile", "nokey-member", "room", "receive");
		expect(human.code, human.stderr).toBe(0);
		expect(`${human.stdout}${human.stderr}`).toContain(
			"1 gift wrap is sealed with nip44+mlkem768 and this profile holds no ML-KEM key, so it was not opened (it may be a key share)",
		);
		expect(`${human.stdout}${human.stderr}`).not.toContain("no key shares in the window");
		expect(getProfile("nokey-member").roomKeys[hybridRoom]).toBeUndefined();
	}, 30_000);

	it("leaves the JSON as before when every wrap opened", async () => {
		const run = await agx("--profile", "lg-member", "--json", "room", "receive");
		expect(run.code, run.stderr).toBe(0);
		expect(Object.keys(doc<Record<string, unknown>>(run)).sort()).toEqual(["imported", "refused", "scanned"]);
	}, 30_000);
});
