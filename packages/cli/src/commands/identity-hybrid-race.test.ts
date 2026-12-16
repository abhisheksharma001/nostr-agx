import { readdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { generateMlKemKeyPair } from "@nostr-agx/nostr";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mlKemKeyPath, writePrivateJson } from "../lib/paths.js";
import { agx, sandbox } from "../test/helpers.js";

// NOS-31 key lifecycle, step 1: `agx identity hybrid-key` used to check "is
// there a key?" and then write, so two runs that both saw "no key" both wrote,
// and the second silently took the first one's place. A key that was only just
// handed out (and maybe already published) was gone with no message.
//
// The other run is simulated: it writes its key file while this run is making
// its own, which is after this run's check and before its write.

const interleave = vi.hoisted(() => ({ otherRun: undefined as undefined | (() => void) }));

vi.mock("../lib/identity.js", async (importActual) => {
	const actual = await importActual<typeof import("../lib/identity.js")>();
	return {
		...actual,
		createMlKemKeyFile: (...args: Parameters<typeof actual.createMlKemKeyFile>) => {
			const file = actual.createMlKemKeyFile(...args);
			const run = interleave.otherRun;
			interleave.otherRun = undefined;
			run?.();
			return file;
		},
	};
});

let box: ReturnType<typeof sandbox>;

beforeEach(async () => {
	box = sandbox();
	expect((await agx("identity", "new")).code).toBe(0);
});

afterEach(() => {
	interleave.otherRun = undefined;
	box.restore();
});

describe("agx identity hybrid-key: two runs at once", () => {
	it("does not replace a key another run wrote after this run's check", async () => {
		const path = mlKemKeyPath("default");
		const theirs = {
			version: 1,
			scheme: "nip44+mlkem768",
			secretKey: Buffer.from(generateMlKemKeyPair().secretKey).toString("base64"),
			createdAt: new Date().toISOString(),
		};
		interleave.otherRun = () => writePrivateJson(path, theirs);

		const run = await agx("identity", "hybrid-key");

		// Same refusal as when the key was there from the start.
		expect(run.code).toBe(3);
		expect(run.stderr).toMatch(/already has an ML-KEM key/);
		expect(run.stderr).toMatch(/--force/);
		// Their key is still the key, and no temp file was left in the folder.
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(theirs);
		expect(readdirSync(dirname(path)).sort()).toEqual(["identity.json", "mlkem768.json"]);
	});

	it("still replaces the key with --force (the rename path)", async () => {
		expect((await agx("identity", "hybrid-key")).code).toBe(0);
		const first = JSON.parse(readFileSync(mlKemKeyPath("default"), "utf8")).secretKey;
		const run = await agx("identity", "hybrid-key", "--force");
		expect(run.code).toBe(0);
		expect(JSON.parse(readFileSync(mlKemKeyPath("default"), "utf8")).secretKey).not.toBe(first);
	});
});
