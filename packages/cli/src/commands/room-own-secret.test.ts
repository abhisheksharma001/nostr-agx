import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { nip19 } from "nostr-tools";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectiveProfile, updateProfile } from "../lib/config.js";
import { createIdentity, saveIdentity } from "../lib/identity.js";
import { profileDir } from "../lib/paths.js";
import { RoomStore } from "../lib/store/room-store.js";
import { agx, sandbox } from "../test/helpers.js";

// Every `agx room` command that takes a peer must refuse this profile's own secret key, as `agx send` and the
// rest do (peer-own-secret.test.ts): without showing it, and before anything is stored or sent.

const mocks = vi.hoisted(() => ({
	createTransport: vi.fn(),
	publishGiftWrap: vi.fn(async () => undefined),
	connectRoomRelay: vi.fn(),
	createRoom: vi.fn(),
	staffRoom: vi.fn(),
}));

vi.mock("../lib/transport.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../lib/transport.js")>()),
	createTransport: mocks.createTransport,
	makeLogger: () => undefined,
}));

vi.mock("../lib/room-relay.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../lib/room-relay.js")>()),
	resolveRoomSocket: async () => ({ stop: async () => undefined }),
	connectRoomRelay: mocks.connectRoomRelay,
}));

vi.mock("@nostr-agx/buzz", async (importOriginal) => ({
	...(await importOriginal<typeof import("@nostr-agx/buzz")>()),
	createRoom: mocks.createRoom,
	staffRoom: mocks.staffRoom,
}));

const ROOM = "11111111-2222-4333-8444-555555555555";
const OLD_KEY = "0f".repeat(32);

let box: ReturnType<typeof sandbox>;
const mine = createIdentity();
const friend = createIdentity();

/** The first 10-character stretch of the key (as hex, or the data of its npub or nsec) in `shown`; null if none. */
function leakedPart(shown: string): string | null {
	const text = shown.toLowerCase();
	const hex = mine.secretKeyHex;
	for (const [form, from] of [
		[hex, 0],
		[nip19.npubEncode(hex), 5],
		[nip19.nsecEncode(Buffer.from(hex, "hex")), 5],
	] as const) {
		for (let i = from; i + 10 <= form.length; i++) {
			if (text.includes(form.slice(i, i + 10))) {
				return form.slice(i, i + 10);
			}
		}
	}
	return null;
}

/** The same, over every file under `dir` except the identity file. */
function leakedOnDisk(dir: string): string | null {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		const found = entry.isDirectory()
			? leakedOnDisk(path)
			: entry.name === "identity.json"
				? null
				: leakedPart(readFileSync(path, "utf8"));
		if (found !== null) {
			return found;
		}
	}
	return null;
}

beforeEach(() => {
	box = sandbox();
	vi.clearAllMocks();
	mocks.createTransport.mockResolvedValue({ publishGiftWrap: mocks.publishGiftWrap, stop: async () => undefined });
	mocks.connectRoomRelay.mockResolvedValue({ client: { close: () => undefined }, relayUrl: "ws://relay.invalid" });
	mocks.createRoom.mockResolvedValue({ ok: true, h: ROOM, eventId: "a".repeat(64), message: "" });
	mocks.staffRoom.mockImplementation(async (_client: unknown, { participants }: { participants: string[] }) => ({
		ok: true,
		message: "",
		report: { added: participants, updated: [], alreadyMember: [], rejected: [] },
	}));
	saveIdentity("default", mine);
	updateProfile("default", { roomKeys: { [ROOM]: OLD_KEY } });
	const store = new RoomStore(profileDir("default"));
	store.upsert({
		channelId: ROOM,
		name: "task:t:general",
		taskId: "t",
		topic: "general",
		requester: mine.publicKey,
		participants: [friend.publicKey],
		taskState: null,
		relay: "ws://relay.invalid",
	});
	store.flush();
});

afterEach(() => {
	process.exitCode = undefined;
	box.restore();
});

describe.each([
	["agx room create --participant", (...peers: string[]) => ["room", "create", "t2", "--participant", ...peers]],
	["agx room staff", (...peers: string[]) => ["room", "staff", ROOM, ...peers]],
	["agx room share", (...peers: string[]) => ["room", "share", ROOM, ...peers]],
	["agx room rotate", (...peers: string[]) => ["room", "rotate", ROOM, ...peers]],
])("%s", (_name, argsFor) => {
	it.each([
		["as hex", () => [mine.secretKeyHex]],
		["in upper case and padded", () => [`  ${mine.secretKeyHex.toUpperCase()}  `]],
		["as the npub of the same bytes", () => [nip19.npubEncode(mine.secretKeyHex)]],
		["after a valid member", () => [friend.publicKey, mine.secretKeyHex]],
	])("refuses this profile's own secret key %s, showing, storing and sending none of it", async (_form, peers) => {
		const run = await agx(...argsFor(...peers()));
		expect(run.code).toBe(2);
		expect(run.stderr).toMatch(/own secret key/i);
		expect(leakedPart(run.stdout)).toBeNull();
		expect(leakedPart(run.stderr)).toBeNull();
		expect(mocks.connectRoomRelay).not.toHaveBeenCalled();
		expect(mocks.createTransport).not.toHaveBeenCalled();
		expect(mocks.publishGiftWrap).not.toHaveBeenCalled();
		expect(leakedOnDisk(box.home)).toBeNull();
		expect(effectiveProfile("default").roomKeys).toEqual({ [ROOM]: OLD_KEY });
	});

	// The control: with a valid peer the same command succeeds under these mocks, so the refusal above is not a
	// setup error.
	it("still works for a valid peer", async () => {
		const run = await agx(...argsFor(friend.npub));
		expect(run.code, run.stderr).toBe(0);
	});
});
