import { unlinkSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mlKemKeyPath } from "../lib/paths.js";
import {
	daysAgo,
	keyFileBytes,
	makeKey,
	profileFiles,
	readKeyFile,
	type TestKey,
	writeKeyFile,
} from "../test/hybrid-key-fixtures.js";
import { agx, jsonDocuments, sandbox } from "../test/helpers.js";

// NOS-31 key lifecycle, senior review finding 2: the key file has no lock, so
// two commands that each read it, change it and write it back could undo each
// other: `revoke <A>` reads F0, `rotate` writes F1 (a new current key K1), then
// `revoke` writes "F0 without A" and K1 is gone; or a `rotate` that read A
// writes it back after a `revoke A` destroyed it.
//
// Now every command that changes a key file hashes the exact bytes it read (or
// notes "absent") and, just before the rename, reads the file again: if it
// changed, nothing is renamed, the command reads the file again and does its
// change once more, and if the file changed again it stops (exit 3) and says so.
//
// The other run is simulated: it changes the file at the moment this command is
// about to write, which is after its read and before its rename. Each "other
// run" in the queue is used by one write attempt.

const interleave = vi.hoisted(() => ({
	otherRuns: [] as (() => void)[],
	/** The real write, for the other run's own changes. */
	write: undefined as undefined | ((path: string, value: unknown) => unknown),
}));

vi.mock("../lib/paths.js", async (importActual) => {
	const actual = await importActual<typeof import("../lib/paths.js")>();
	interleave.write = (path, value) => actual.writePrivateJson(path, value);
	return {
		...actual,
		writePrivateJson: (...args: Parameters<typeof actual.writePrivateJson>) => {
			if (String(args[0]).endsWith("mlkem768.json")) {
				interleave.otherRuns.shift()?.();
			}
			return actual.writePrivateJson(...args);
		},
	};
});

let box: ReturnType<typeof sandbox>;
let k0: TestKey;
let a: TestKey;
let b: TestKey;

interface KeyFileObject {
	version: 1;
	scheme: "nip44+mlkem768";
	secretKey: string;
	createdAt: string;
	retired?: { secretKey: string; retiredAt: string }[];
}

function fileOf(current: TestKey, retired: { key: TestKey; retiredAt: string }[] = []): KeyFileObject {
	return {
		version: 1,
		scheme: "nip44+mlkem768",
		secretKey: current.secretKey,
		createdAt: daysAgo(1),
		...(retired.length > 0
			? { retired: retired.map((r) => ({ secretKey: r.key.secretKey, retiredAt: r.retiredAt })) }
			: {}),
	};
}

/** What another run does when it wins: writes this file. */
function otherRunWrites(file: KeyFileObject): () => void {
	return () => {
		interleave.write?.(mlKemKeyPath("default"), file);
	};
}

function retiredSecrets(): string[] {
	return (readKeyFile().retired ?? []).map((r) => r.secretKey);
}

beforeEach(async () => {
	box = sandbox();
	expect((await agx("identity", "new")).code).toBe(0);
	k0 = makeKey();
	a = makeKey();
	b = makeKey();
	writeKeyFile(k0, daysAgo(5), [
		{ key: a, retiredAt: daysAgo(3) },
		{ key: b, retiredAt: daysAgo(4) },
	]);
});

afterEach(() => {
	interleave.otherRuns = [];
	box.restore();
});

describe("a change to the key file while a command is about to write it is not undone", () => {
	it("revoke <A> while rotate writes a new current key: the new key stays", async () => {
		const k1 = makeKey();
		interleave.otherRuns = [
			otherRunWrites(
				fileOf(k1, [
					{ key: k0, retiredAt: daysAgo(0) },
					{ key: a, retiredAt: daysAgo(3) },
					{ key: b, retiredAt: daysAgo(4) },
				]),
			),
		];
		const run = await agx("identity", "hybrid-key", "revoke", a.fingerprint, "--json");
		expect(run.code).toBe(0);
		// Before: "F0 without A" was written, and K1 was gone.
		expect(readKeyFile().secretKey).toBe(k1.secretKey);
		expect(retiredSecrets()).toEqual([k0.secretKey, b.secretKey]);
		expect(keyFileBytes()).not.toContain(a.secretKey);
		// What it prints is what it wrote.
		expect(jsonDocuments(run.stdout).at(-1)).toEqual({
			revoked: a.fingerprint,
			current: k1.fingerprint,
			retired: [k0.fingerprint, b.fingerprint],
		});
		expect(profileFiles()).toEqual(["identity.json", "mlkem768.json"]);
	});

	it("rotate while revoke <A> destroys A: A is not written back", async () => {
		interleave.otherRuns = [otherRunWrites(fileOf(k0, [{ key: b, retiredAt: daysAgo(4) }]))];
		const run = await agx("identity", "hybrid-key", "rotate");
		expect(run.code).toBe(0);
		expect(keyFileBytes()).not.toContain(a.secretKey);
		expect(readKeyFile().secretKey).not.toBe(k0.secretKey);
		expect(retiredSecrets()).toEqual([k0.secretKey, b.secretKey]);
	});

	it("revoke --current while rotate writes a new key: it destroys the key that is current now", async () => {
		const k1 = makeKey();
		interleave.otherRuns = [
			otherRunWrites(
				fileOf(k1, [
					{ key: k0, retiredAt: daysAgo(0) },
					{ key: a, retiredAt: daysAgo(3) },
				]),
			),
		];
		const run = await agx("identity", "hybrid-key", "revoke", "--current", "--yes", "--json");
		expect(run.code).toBe(0);
		const file = readKeyFile();
		expect(file.secretKey).not.toBe(k0.secretKey);
		expect(file.secretKey).not.toBe(k1.secretKey);
		expect(keyFileBytes()).not.toContain(k1.secretKey);
		// What rotate kept stays kept.
		expect(retiredSecrets()).toEqual([k0.secretKey, a.secretKey]);
		expect((jsonDocuments(run.stdout).at(-1) as { revoked: string }).revoked).toBe(k1.fingerprint);
	});

	it("--force while another --force wrote: both older keys are kept", async () => {
		const k1 = makeKey();
		interleave.otherRuns = [
			otherRunWrites(
				fileOf(k1, [
					{ key: k0, retiredAt: daysAgo(0) },
					{ key: a, retiredAt: daysAgo(3) },
				]),
			),
		];
		const run = await agx("identity", "hybrid-key", "--force");
		expect(run.code).toBe(0);
		const file = readKeyFile();
		expect(file.secretKey).not.toBe(k1.secretKey);
		expect(retiredSecrets()).toEqual([k1.secretKey, k0.secretKey, a.secretKey]);
	});

	it("--force when there was no file, while a plain create wrote one: that key is kept, not replaced", async () => {
		unlinkSync(mlKemKeyPath("default"));
		const theirs = makeKey();
		interleave.otherRuns = [otherRunWrites(fileOf(theirs))];
		const run = await agx("identity", "hybrid-key", "--force");
		expect(run.code).toBe(0);
		expect(readKeyFile().secretKey).not.toBe(theirs.secretKey);
		expect(retiredSecrets()).toEqual([theirs.secretKey]);
	});

	it("re-checks what it was asked: revoke <A> after another run already destroyed A is an error, not a write", async () => {
		const theirs = fileOf(k0, [{ key: b, retiredAt: daysAgo(4) }]);
		interleave.otherRuns = [otherRunWrites(theirs)];
		const run = await agx("identity", "hybrid-key", "revoke", a.fingerprint);
		expect(run.code).toBe(2);
		expect(run.stderr).toMatch(/No key with fingerprint/);
		expect(readKeyFile()).toMatchObject({ secretKey: k0.secretKey });
		expect(retiredSecrets()).toEqual([b.secretKey]);
	});

	it("re-checks what it was asked: rotate after the key file was removed does not turn hybrid on", async () => {
		interleave.otherRuns = [() => unlinkSync(mlKemKeyPath("default"))];
		const run = await agx("identity", "hybrid-key", "rotate");
		expect(run.code).toBe(3);
		expect(run.stderr).toMatch(/no ML-KEM key/i);
		expect(profileFiles()).toEqual(["identity.json"]);
	});

	it("a rewrite that leaves the very same bytes is not a change", async () => {
		const before = keyFileBytes();
		interleave.otherRuns = [
			() => {
				interleave.write?.(mlKemKeyPath("default"), JSON.parse(before));
			},
		];
		const run = await agx("identity", "hybrid-key", "revoke", a.fingerprint);
		expect(run.code).toBe(0);
		expect(retiredSecrets()).toEqual([b.secretKey]);
	});
});

describe("a file that changes twice is not written at all", () => {
	const COMMANDS: [string, string[]][] = [
		["rotate", ["rotate"]],
		["revoke <fingerprint>", ["revoke", "FINGERPRINT_A"]],
		["revoke --current --yes", ["revoke", "--current", "--yes"]],
		["--force", ["--force"]],
	];

	it.each(COMMANDS)("%s stops with exit 3 and leaves the other run's file", async (_name, args) => {
		const k1 = makeKey();
		const k2 = makeKey();
		// Both changes keep A, so a revoke of A has something to do each time.
		const second = fileOf(k2, [
			{ key: k1, retiredAt: daysAgo(0) },
			{ key: a, retiredAt: daysAgo(3) },
		]);
		interleave.otherRuns = [
			otherRunWrites(
				fileOf(k1, [
					{ key: k0, retiredAt: daysAgo(0) },
					{ key: a, retiredAt: daysAgo(3) },
				]),
			),
			otherRunWrites(second),
		];
		const run = await agx(
			"identity",
			"hybrid-key",
			...args.map((x) => (x === "FINGERPRINT_A" ? a.fingerprint : x)),
		);
		expect(run.code).toBe(3);
		expect(run.stderr).toMatch(/changed while this ran/);
		expect(run.stderr).toMatch(/run it again/i);
		expect(readKeyFile().secretKey).toBe(k2.secretKey);
		expect(retiredSecrets()).toEqual([k1.secretKey, a.secretKey]);
		// No temp file is left behind.
		expect(profileFiles()).toEqual(["identity.json", "mlkem768.json"]);
	});

	it("says it changed nothing, so the next run starts clean", async () => {
		const k1 = makeKey();
		interleave.otherRuns = [otherRunWrites(fileOf(k1)), otherRunWrites(fileOf(makeKey()))];
		const stopped = await agx("identity", "hybrid-key", "rotate");
		expect(stopped.code).toBe(3);
		// The queue is empty now: the same command works.
		const again = await agx("identity", "hybrid-key", "rotate");
		expect(again.code).toBe(0);
	});
});
