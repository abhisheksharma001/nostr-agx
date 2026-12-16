import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agx, sandbox } from "../test/helpers.js";
import { effectiveProfile } from "./config.js";
import { loadIdentity } from "./identity.js";
import { hybridSeenPath } from "./paths.js";
import { createTransport } from "./transport.js";

// NOS-31 part B: every transport the CLI makes for a profile turns hybrid on
// exactly when the profile holds an ML-KEM key. Only the config handed to
// NostrTransport.create is looked at; nothing connects anywhere.

const create = vi.hoisted(() => vi.fn(async (config: unknown) => config));

vi.mock("@nostr-agx/nostr", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@nostr-agx/nostr")>();
	return { ...actual, NostrTransport: { create } };
});

let box: ReturnType<typeof sandbox>;

beforeEach(async () => {
	box = sandbox();
	create.mockClear();
	expect((await agx("identity", "new")).code).toBe(0);
	expect((await agx("config", "set", "relays", "ws://127.0.0.1:9")).code).toBe(0);
});

afterEach(() => box.restore());

async function configFor(): Promise<{ mlKem?: { secretKey: Uint8Array } }> {
	await createTransport(effectiveProfile("default"), loadIdentity("default"), undefined, {
		profileName: "default",
	});
	return create.mock.calls[0]?.[0] as { mlKem?: { secretKey: Uint8Array } };
}

describe("createTransport and the profile's ML-KEM key", () => {
	it("leaves hybrid off without a key", async () => {
		expect((await configFor()).mlKem).toBeUndefined();
	});

	it("hands the key to the transport when the profile has one", async () => {
		expect((await agx("identity", "hybrid-key")).code).toBe(0);
		const key = loadIdentity("default").mlKemSecretKey;
		expect((await configFor()).mlKem?.secretKey).toEqual(key);
	});

	it("hands over the retired keys and the profile's sighting file (review m4, M1)", async () => {
		await agx("identity", "hybrid-key");
		await agx("identity", "hybrid-key", "--force");
		const identity = loadIdentity("default");
		const config = (await configFor()) as {
			mlKem?: {
				retiredSecretKeys?: Uint8Array[];
				seenStore?: { record(peer: string, t: number): boolean };
			};
		};
		expect(config.mlKem?.retiredSecretKeys).toEqual(identity.mlKemRetiredSecretKeys);
		expect(config.mlKem?.retiredSecretKeys).toHaveLength(1);
		config.mlKem?.seenStore?.record("d".repeat(64), 42);
		expect(JSON.parse(readFileSync(hybridSeenPath("default"), "utf8")).peers).toEqual({
			["d".repeat(64)]: 42,
		});
	});

	it("needs the profile name when hybrid is on, rather than share the default profile's record", async () => {
		await agx("identity", "hybrid-key");
		await expect(
			Promise.resolve().then(() =>
				createTransport(effectiveProfile("default"), loadIdentity("default")),
			),
		).rejects.toThrow(/profileName/);
	});

	it("refuses an unreadable sighting file before anything starts", async () => {
		await agx("identity", "hybrid-key");
		mkdirSync(dirname(hybridSeenPath("default")), { recursive: true });
		writeFileSync(hybridSeenPath("default"), "{broken", { mode: 0o600 });
		await expect(Promise.resolve().then(() => configFor())).rejects.toThrow(
			/not a valid agx hybrid-seen file/,
		);
		expect(create).not.toHaveBeenCalled();
	});
});
