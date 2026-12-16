import { chmodSync, statSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { updateProfile } from "../lib/config.js";
import { hybridSeenPath, mlKemKeyPath } from "../lib/paths.js";
import { agx, fakeClock, jsonDocuments, sandbox, useClock } from "../test/helpers.js";
import { type MockIndexServer, startMockIndexServer } from "../test/mock-index-server.js";

// Review m4(d): `agx doctor` checks, and --fix-perms repairs, the two files
// hybrid adds to a profile: the ML-KEM secret key and the sighting record.

let box: ReturnType<typeof sandbox>;
let restoreClock: () => void;
let mock: MockIndexServer;

beforeEach(async () => {
	box = sandbox();
	const clock = fakeClock();
	restoreClock = useClock(clock);
	mock = await startMockIndexServer({ now: clock.now });
	// No relays: doctor would otherwise probe a local relay.
	updateProfile("default", { apiBaseUrl: mock.origin, relays: [] });
	expect((await agx("identity", "new")).code).toBe(0);
	expect((await agx("identity", "hybrid-key")).code).toBe(0);
	writeFileSync(hybridSeenPath("default"), JSON.stringify({ version: 1, peers: {} }), { mode: 0o600 });
});

afterEach(async () => {
	await mock.close();
	restoreClock();
	box.restore();
});

type Check = { name: string; verdict: string; detail: string };

async function permissions(...extra: string[]): Promise<Check | undefined> {
	const run = await agx("doctor", "--json", ...extra);
	const doc = jsonDocuments(run.stdout)[0] as { checks: Check[] };
	return doc.checks.find((c) => c.name === "file permissions");
}

describe("agx doctor and the hybrid files", () => {
	for (const [name, path] of [
		["the ML-KEM key", () => mlKemKeyPath("default")],
		["the sighting record", () => hybridSeenPath("default")],
	] as const) {
		it(`reports ${name} when others can read it, and --fix-perms repairs it`, async () => {
			chmodSync(path(), 0o644);
			const before = await permissions();
			expect(before?.verdict).toBe("fail");
			expect(before?.detail).toContain(path());
			expect((await permissions("--fix-perms"))?.verdict).toBe("pass");
			expect(statSync(path()).mode & 0o777).toBe(0o600);
		});
	}
});
