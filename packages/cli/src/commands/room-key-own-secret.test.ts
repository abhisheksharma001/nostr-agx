import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	aesRoomCipher,
	BuzzClient,
	decodeRoomKey,
	encodeRoomKey,
	generateRoomKey,
	postStatus,
	roomSealAad,
	shareRoomKey,
} from "@nostr-agx/buzz";
import { hexToBytes, localSigner } from "@nostr-agx/nostr";
import kleur from "kleur";
import { type Event, nip19 } from "nostr-tools";
import WebSocket from "ws";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getProfile, updateProfile } from "../lib/config.js";
import { createIdentity, loadIdentity, saveIdentity } from "../lib/identity.js";
import { setStdinForTests } from "../lib/stdin.js";
import { createTransport } from "../lib/transport.js";
import { runCli } from "../program.js";
import { type RunningRelay, startRelay } from "../relay/server.js";
import { agx, sandbox } from "../test/helpers.js";
import { type MockBuzzRelay, startMockBuzzRelay } from "../test/mock-buzz-relay.js";

// A room key is shared with every member of the room. This profile's own secret key must never be one: a member
// holding it could sign as this profile and read its mail. So every place a room key comes in refuses it,
// without showing it, before anything is stored or sent.

vi.setConfig({ testTimeout: 45_000, hookTimeout: 45_000 });

const OTHER_ROOM = "99999999-2222-4333-8444-555555555555";
const GOOD_KEY = encodeRoomKey(generateRoomKey());

type Identity = ReturnType<typeof createIdentity>;

let box: ReturnType<typeof sandbox>;
let relay: RunningRelay;
let buzz: MockBuzzRelay;
let mine: Identity;
let friend: Identity;
let roomId: string;
let restoreStdin: (() => void) | undefined;

function stdin(value: string): void {
	restoreStdin = setStdinForTests(`${value}\n`);
}

/** The first 10-character stretch of this profile's secret key, in any of its forms, found in `shown`. */
function leakedPart(shown: string): string | null {
	const bytes = Buffer.from(mine.secretKeyHex, "hex");
	const forms: [string, number, boolean][] = [
		[mine.secretKeyHex, 0, true],
		[nip19.npubEncode(mine.secretKeyHex), 5, true],
		[nip19.nsecEncode(bytes), 5, true],
		[bytes.toString("base64"), 0, false],
		[bytes.toString("base64url"), 0, false],
	];
	for (const [form, from, anyCase] of forms) {
		const text = anyCase ? shown.toLowerCase() : shown;
		for (let i = from; i + 10 <= form.length; i++) {
			if (text.includes(form.slice(i, i + 10))) {
				return form.slice(i, i + 10);
			}
		}
	}
	return null;
}

/** Every file under `dir` and what it holds. */
function snapshot(dir: string, files: Record<string, string> = {}): Record<string, string> {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) {
			snapshot(path, files);
		} else {
			files[path] = readFileSync(path, "utf8");
		}
	}
	return files;
}

/** Everything this machine has sent to either relay, sign-ins included. */
function sent(): number[] {
	return [relay.events().length, buzz.storedEvents().length, buzz.authEvents().length];
}

async function setUp(): Promise<void> {
	box = sandbox();
	relay = await startRelay({ port: 0 });
	buzz = await startMockBuzzRelay();
	mine = createIdentity();
	friend = createIdentity();
	saveIdentity("default", mine);
	updateProfile("default", { relays: [`ws://127.0.0.1:${relay.port}`], roomRelay: buzz.url });
}

async function tearDown(): Promise<void> {
	restoreStdin?.();
	restoreStdin = undefined;
	process.exitCode = undefined;
	await buzz.close();
	await relay.close();
	box.restore();
}

/** `room create` with no room key set, so later commands have a room to act on. */
async function createRoom(profile: string, ...participants: string[]): Promise<string> {
	const run = await agx("--profile", profile, "--json", "room", "create", "t", "--participant", ...participants);
	expect(run.code, run.stderr).toBe(0);
	return (JSON.parse(run.stdout) as { roomId: string }).roomId;
}

/** Each place a room key comes in: what to set up, and the command to run, for the key given. */
const PATHS: [string, (key: string) => string[]][] = [
	["room share --key-stdin", (key) => {
		stdin(key);
		return ["room", "share", roomId, friend.npub, "--key-stdin"];
	}],
	["room rotate --key-stdin", (key) => {
		updateProfile("default", { roomKeys: { [roomId]: GOOD_KEY } });
		stdin(key);
		return ["room", "rotate", roomId, friend.npub, "--key-stdin"];
	}],
	["room share with AGX_ROOM_KEY", (key) => {
		process.env.AGX_ROOM_KEY = key;
		return ["room", "share", roomId, friend.npub];
	}],
	["room share with the profile's roomKey", (key) => {
		updateProfile("default", { roomKey: key });
		return ["room", "share", roomId, friend.npub];
	}],
	["room share with the room's roomKeys entry", (key) => {
		updateProfile("default", { roomKeys: { [roomId]: key } });
		return ["room", "share", roomId, friend.npub];
	}],
	["room rotate with AGX_ROOM_KEY as the outgoing key", (key) => {
		process.env.AGX_ROOM_KEY = key;
		return ["room", "rotate", roomId, friend.npub];
	}],
	["room rotate with the profile's roomKey as the outgoing key", (key) => {
		updateProfile("default", { roomKey: key });
		return ["room", "rotate", roomId, friend.npub];
	}],
	["room rotate with the roomKeys entry as the outgoing key", (key) => {
		updateProfile("default", { roomKeys: { [roomId]: key } });
		return ["room", "rotate", roomId, friend.npub];
	}],
	["config set roomKey", (key) => ["config", "set", "roomKey", key]],
	["config set roomKey --stdin", (key) => {
		stdin(key);
		return ["config", "set", "roomKey", "--stdin"];
	}],
	["config set roomKeys", (key) => ["config", "set", "roomKeys", JSON.stringify({ [roomId]: key })]],
	["config set roomKeysRetired", (key) => ["config", "set", "roomKeysRetired", JSON.stringify({ [roomId]: [key] })]],
	["room post --room-key", (key) => ["room", "post", roomId, "hello", "--room-key", key]],
	["room post --room-key in a room not recorded here yet", (key) => ["room", "post", OTHER_ROOM, "hello", "--room-key", key]],
	["room post with AGX_ROOM_KEY", (key) => {
		process.env.AGX_ROOM_KEY = key;
		return ["room", "post", roomId, "hello"];
	}],
	["room post with the profile's roomKey", (key) => {
		updateProfile("default", { roomKey: key });
		return ["room", "post", roomId, "hello"];
	}],
	["room post with another room's roomKeys entry", (key) => {
		updateProfile("default", { roomKeys: { [OTHER_ROOM]: key } });
		return ["room", "post", roomId, "hello"];
	}],
	["room create with AGX_ROOM_KEY", (key) => {
		process.env.AGX_ROOM_KEY = key;
		return ["room", "create", "t2"];
	}],
	["room staff with AGX_ROOM_KEY", (key) => {
		process.env.AGX_ROOM_KEY = key;
		return ["room", "staff", roomId, friend.npub];
	}],
	["room close with the profile's roomKey", (key) => {
		updateProfile("default", { roomKey: key });
		return ["room", "close", roomId];
	}],
	["serve --room-key", (key) => ["serve", "--once", "--no-reply", "--no-tasks", "--room-key", key]],
	["serve --room --room-key", (key) => ["serve", "--once", "--no-reply", "--no-tasks", "--room", roomId, "--room-key", key]],
	["serve with AGX_ROOM_KEY", (key) => {
		process.env.AGX_ROOM_KEY = key;
		return ["serve", "--once", "--no-reply", "--no-tasks"];
	}],
	["serve with a roomKeys entry", (key) => {
		updateProfile("default", { roomKeys: { [roomId]: key } });
		return ["serve", "--once", "--no-reply", "--no-tasks"];
	}],
];

/** `request` waits for an answer nobody gives here, so it has no successful control run. */
const REQUEST: [string, (key: string) => string[]] = [
	"request --room auto with AGX_ROOM_KEY",
	(key) => {
		process.env.AGX_ROOM_KEY = key;
		return ["request", friend.npub, "agx.ping", "--room", "auto", "--timeout", "500"];
	},
];

/** The ways one 32-byte key can be written and still be read as a room key. */
const FORMS: [string, () => string][] = [
	["hex", () => mine.secretKeyHex],
	["upper-case hex, padded", () => `  ${mine.secretKeyHex.toUpperCase()}  `],
	["base64", () => Buffer.from(mine.secretKeyHex, "hex").toString("base64")],
	["base64 without padding", () => Buffer.from(mine.secretKeyHex, "hex").toString("base64").replace(/=+$/, "")],
	["base64url", () => Buffer.from(mine.secretKeyHex, "hex").toString("base64url")],
];

async function expectRefused(args: string[]): Promise<void> {
	const disk = snapshot(box.home);
	const before = sent();
	const run = await agx(...args);
	expect(run.code, run.stderr).toBe(2);
	expect(run.stderr).toContain("is this profile's own secret key, not a room key");
	expect(run.stderr).toContain("agx room keygen");
	expect(run.stderr).toContain("never your identity key");
	expect(leakedPart(run.stdout)).toBeNull();
	expect(leakedPart(run.stderr)).toBeNull();
	expect(snapshot(box.home)).toEqual(disk);
	expect(sent()).toEqual(before);
}

describe("this profile's own secret key as a room key", () => {
	beforeEach(async () => {
		await setUp();
		roomId = await createRoom("default", friend.npub);
	});
	afterEach(tearDown);

	it.each([...PATHS, REQUEST])("is refused: %s", async (_name, argsFor) => {
		await expectRefused(argsFor(mine.secretKeyHex));
	});

	// The control: the same command with a fresh key succeeds, so the refusal above is not a setup error.
	it.each(PATHS)("control, a fresh key: %s", async (_name, argsFor) => {
		const run = await agx(...argsFor(GOOD_KEY));
		expect(run.code, run.stderr).toBe(0);
	});

	it.each(FORMS)("is refused by share --key-stdin written as %s", async (_form, key) => {
		stdin(key());
		await expectRefused(["room", "share", roomId, friend.npub, "--key-stdin"]);
	});

	it.each(FORMS)("is refused by config set written as %s", async (_form, key) => {
		await expectRefused(["config", "set", "roomKey", key()]);
	});

	it("is compared with the current profile only: another profile's secret key passes", async () => {
		const other = createIdentity();
		saveIdentity("other", other);
		const run = await agx("config", "set", "roomKey", other.secretKeyHex);
		expect(run.code, run.stderr).toBe(0);
	});
});

// ------------------------------------------------------------------ receiving

/** A logger the sender's transport can hold; nothing should reach it. */
function silentLogger(): Parameters<typeof createTransport>[2] {
	return { debug: () => {}, log: () => {}, warn: () => {}, error: () => {} } as unknown as Parameters<typeof createTransport>[2];
}

/** The library's own share, as another agent would send it: `key` for `room`, to this profile. */
async function shareToMe(sender: Identity, room: string, key: string): Promise<void> {
	const transport = await createTransport(getProfile("sender"), loadIdentity("sender"), silentLogger(), { profileName: "sender" });
	try {
		const result = await shareRoomKey({
			signer: localSigner(hexToBytes(sender.secretKeyHex)),
			room,
			key,
			recipients: [mine.npub],
			allowlist: [mine.publicKey],
			publish: (wrap, recipient) => transport.publishGiftWrap(recipient, wrap),
		});
		expect(result.delivered).toHaveLength(1);
	} finally {
		await transport.stop().catch(() => undefined);
	}
}

function newSender(): Identity {
	const sender = createIdentity();
	saveIdentity("sender", sender);
	updateProfile("sender", { relays: [`ws://127.0.0.1:${relay.port}`], roomRelay: buzz.url });
	updateProfile("default", { allow: [sender.npub] });
	return sender;
}

describe("room receive of a share that carries this profile's own secret key", () => {
	beforeEach(setUp);
	afterEach(tearDown);

	it.each([
		["from the room's key admin", async () => OTHER_ROOM, true],
		["from an allowed peer who is not the room's admin", async () => createRoom("default", friend.npub), true],
		["from a sender who is not on the allowlist", async () => OTHER_ROOM, false],
	])("is dropped with a loud warning, %s", async (_who, room, allowed) => {
		const roomForShare = await room();
		const sender = newSender();
		if (!allowed) {
			updateProfile("default", { allow: [] });
		}
		await shareToMe(sender, roomForShare, mine.secretKeyHex);

		const run = await agx("--json", "room", "receive");
		expect(run.code, run.stderr).toBe(0);
		const doc = JSON.parse(run.stdout) as { imported: string[]; refused: { reason: string }[] };
		expect(doc.imported).toEqual([]);
		expect(doc.refused).toHaveLength(1);
		expect(doc.refused[0]?.reason).toContain("own secret key");
		expect(run.stderr).toContain("YOUR IDENTITY KEY IS EXPOSED");
		expect(run.stderr).toContain("agx identity new");
		expect(leakedPart(run.stdout)).toBeNull();
		expect(leakedPart(run.stderr)).toBeNull();
		expect(getProfile("default").roomKeys).toEqual({});
		expect(getProfile("default").roomKeyAdmin).toEqual({});
		// The key is in the two profiles' identity files (this profile's is the only one that had it).
		const holding = Object.entries(snapshot(box.home)).filter(([, text]) => leakedPart(text) !== null);
		expect(holding.map(([path]) => path.endsWith("identity.json"))).toEqual([true]);
	});

	it("control: a share of a fresh key is imported, with no warning", async () => {
		const sender = newSender();
		await shareToMe(sender, OTHER_ROOM, GOOD_KEY);
		const run = await agx("--json", "room", "receive");
		expect(run.code, run.stderr).toBe(0);
		expect(run.stderr).not.toContain("EXPOSED");
		expect(getProfile("default").roomKeys).toEqual({ [OTHER_ROOM]: GOOD_KEY });
	});
});

// --------------------------------------------------- receiving while serving

describe("serve receives a share that carries this profile's own secret key", () => {
	const WAIT = { timeout: 20_000 };
	let person: BuzzClient;
	let output: string[];
	let stopServe: (() => Promise<void>) | undefined;

	beforeAll(() => {
		kleur.enabled = false;
	});

	beforeEach(async () => {
		await setUp();
		person = new BuzzClient({
			url: buzz.url,
			signer: localSigner(hexToBytes(createIdentity().secretKeyHex)),
			wsImpl: WebSocket,
		});
		await person.connect();
		output = [];
		const record = (...args: unknown[]) => {
			output.push(args.map(String).join(" "));
		};
		vi.spyOn(console, "log").mockImplementation(record);
		vi.spyOn(console, "error").mockImplementation(record);
	});

	afterEach(async () => {
		await stopServe?.();
		stopServe = undefined;
		vi.restoreAllMocks();
		person.close();
		await tearDown();
	});

	/** The serve's replies to `text` that open under `key`. */
	function repliesUnder(text: string, key: string): number {
		return buzz
			.storedEvents()
			.filter((e: Event) => e.kind === 9 && e.pubkey === mine.publicKey)
			.filter((e: Event) => {
				const tag = (name: string): string | null => e.tags.find((t) => t[0] === name)?.[1] ?? null;
				try {
					return aesRoomCipher(decodeRoomKey(key))
						.decrypt(e.content, roomSealAad({ h: tag("h") ?? "", kind: e.kind, pubkey: e.pubkey, to: tag("to"), status: tag("status") }))
						.includes(`answer to ${text}`);
				} catch {
					return false;
				}
			}).length;
	}

	async function startServe(room: string): Promise<void> {
		const handler = join(box.home, "handler.mjs");
		writeFileSync(handler, 'export default { "room.message": (message) => `answer to ${message.text}` };\n');
		const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as unknown as typeof process.exit);
		const before = { SIGINT: process.listeners("SIGINT"), SIGTERM: process.listeners("SIGTERM") };
		const added = (signal: "SIGINT" | "SIGTERM") =>
			process.listeners(signal).filter((listener) => !before[signal].includes(listener));
		const done = runCli(["serve", "--handler", handler, "--room", room, "--room-relay", buzz.url, "--room-listen", "--poll-interval", "100"]);
		await vi.waitFor(() => {
			expect(buzz.subscriptionCount(), output.join("\n")).toBe(1);
			expect(added("SIGTERM"), output.join("\n")).toHaveLength(1);
		}, WAIT);
		stopServe = async () => {
			added("SIGTERM")[0]?.("SIGTERM");
			await done;
			await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0), { timeout: 20_000 });
			for (const signal of ["SIGINT", "SIGTERM"] as const) {
				for (const listener of added(signal)) {
					process.removeListener(signal, listener);
				}
			}
		};
	}

	it("warns loudly, and neither stores it nor seals the room with it", async () => {
		const sender = newSender();
		updateProfile("sender", { roomKey: GOOD_KEY });
		expect(await runCli(["--profile", "sender", "room", "create", "t", "--participant", mine.npub])).toBe(0);
		const room = buzz.storedEvents().find((e) => e.kind === 9007)!.tags.find((t) => t[0] === "h")![1];
		await startServe(room);
		expect(await runCli(["--profile", "sender", "room", "share", room, mine.npub])).toBe(0);
		await vi.waitFor(() => expect(output.join("\n")).toContain("imported for room"), WAIT);

		await shareToMe(sender, room, mine.secretKeyHex);
		await vi.waitFor(() => expect(output.join("\n")).toContain("YOUR IDENTITY KEY IS EXPOSED"), WAIT);

		expect((await postStatus(person, { h: room, text: "after" })).ok).toBe(true);
		await vi.waitFor(() => expect(repliesUnder("after", GOOD_KEY) + repliesUnder("after", mine.secretKeyHex), output.join("\n")).toBe(1), WAIT);
		expect(repliesUnder("after", mine.secretKeyHex), output.join("\n")).toBe(0);
		expect(getProfile("default").roomKeys).toEqual({ [room]: GOOD_KEY });
		expect(getProfile("default").roomKeysRetired[room] ?? []).toEqual([]);
		expect(leakedPart(output.join("\n"))).toBeNull();
	});
});
