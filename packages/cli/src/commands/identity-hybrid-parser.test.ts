import { bytesToHex } from "@nostr-agx/nostr";
import { generateSecretKey } from "nostr-tools";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type CliRun, agx, sandbox } from "../test/helpers.js";

// `agx identity hybrid-key` has its own action AND subcommands (list, rotate,
// revoke), like `gateway`. Commander reports a mistyped subcommand word there
// as "too many arguments for 'hybrid-key'", quoting every extra word. A hex
// SECRET key typed there (after forgetting `identity import`) must not come
// back, the same rule `gateway` follows (see parser-hex-secret.test.ts, which
// walks every command with subcommands and caught this on the first gates run).
//
// Assertions compare small summaries, never the printed text itself, so a
// failing run cannot dump a key into a log.

let box: ReturnType<typeof sandbox>;
const SECRET = bytesToHex(generateSecretKey());

/** What is printed instead, pinned exactly (the same text `gateway` prints). */
const REPLACED_HEX =
	"error: a long hex string that may be a secret key sits where a command or option name belongs, so the error that quotes it is not shown. Check the arguments with `agx --help`.\n";

function summarize(run: CliRun) {
	return {
		code: run.code,
		stdout: run.stdout === "" ? "" : "(something was printed)",
		stderr: run.stderr === REPLACED_HEX ? "(the fixed replacement)" : "(something else)",
		leaked: (run.stdout + run.stderr).toLowerCase().includes(SECRET.slice(8, 24)),
	};
}

beforeEach(() => {
	box = sandbox();
});

afterEach(() => {
	box.restore();
});

describe("a hex secret key typed after `agx identity hybrid-key`", () => {
	describe.each([
		["lower case", SECRET],
		["UPPER CASE", SECRET.toUpperCase()],
	])("%s", (_label, hex) => {
		describe.each([
			["text", [] as string[]],
			["--json", ["--json"]],
		])("%s", (_mode, flags) => {
			it.each([
				["hybrid-key <hex>", (h: string) => ["identity", "hybrid-key", h]],
				["hybrid-key --force <hex>", (h: string) => ["identity", "hybrid-key", "--force", h]],
				["hybrid-key foo <hex>", (h: string) => ["identity", "hybrid-key", "foo", h]],
				["hybrid-key <hex> foo", (h: string) => ["identity", "hybrid-key", h, "foo"]],
				["hybrid-key --<hex>", (h: string) => ["identity", "hybrid-key", `--${h}`]],
			])("%s: says why and prints none of it", async (_name, make) => {
				const run = await agx(...flags, ...make(hex));
				expect(summarize(run)).toEqual({
					code: 1,
					stdout: "",
					stderr: "(the fixed replacement)",
					leaked: false,
				});
			});
		});
	});

	it("keeps the normal 'too many arguments' error for a word that is not a key", async () => {
		const run = await agx("identity", "hybrid-key", "foo");
		expect(run.code).toBe(1);
		expect(run.stdout).toBe("");
		expect(run.stderr).toBe("error: too many arguments for 'hybrid-key'. Expected 0 arguments but got 1: foo.\n");
	});

	it("is not echoed when it is pasted where a fingerprint goes", async () => {
		await agx("identity", "new");
		await agx("identity", "hybrid-key");
		const run = await agx("identity", "hybrid-key", "revoke", SECRET);
		expect(run.code).toBe(2);
		expect((run.stdout + run.stderr).toLowerCase()).not.toContain(SECRET.slice(8, 24));
	});
});
