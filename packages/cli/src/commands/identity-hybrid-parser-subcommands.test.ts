import { bytesToHex } from "@nostr-agx/nostr";
import { generateSecretKey } from "nostr-tools";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type CliRun, agx, sandbox } from "../test/helpers.js";

// NOS-31 key lifecycle, senior review finding 3: the subcommands of
// `agx identity hybrid-key` (list, rotate, revoke) did not inherit the rule that
// keeps a hex SECRET key out of commander's "too many arguments" error, because
// that rule was set on `hybrid-key` after they were created, and a command
// created earlier keeps the root's output settings. A key pasted after one of
// them came back in full. identity-hybrid-parser.test.ts covers `hybrid-key
// <hex>` itself.
//
// Each case is written as the command line a person types, and split on spaces
// the way a shell does, so the order of words is exactly what it looks like.
// Assertions compare small summaries, never the printed text, so a failing run
// cannot dump a key into a log.

let box: ReturnType<typeof sandbox>;
const SECRET = bytesToHex(generateSecretKey());
const FINGERPRINT = "0123456789abcdef";

/** The fixed text printed instead (the same as for `hybrid-key <hex>` and `gateway`). */
const REPLACED_HEX =
	"error: a long hex string that may be a secret key sits where a command or option name belongs, so the error that quotes it is not shown. Check the arguments with `agx --help`.\n";

/** A command line as a shell splits it (no quoting is used here), without the leading `agx`. */
function argv(line: string): string[] {
	const words = line.split(" ").filter((word) => word !== "");
	expect(words[0]).toBe("agx");
	return words.slice(1);
}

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

describe("a hex secret key typed after a `agx identity hybrid-key` subcommand", () => {
	describe.each([
		["lower case", SECRET],
		["UPPER CASE", SECRET.toUpperCase()],
	])("%s", (_label, hex) => {
		it.each([
			["list <hex>", `agx identity hybrid-key list ${hex}`],
			["rotate <hex>", `agx identity hybrid-key rotate ${hex}`],
			["revoke <fingerprint> <hex>", `agx identity hybrid-key revoke ${FINGERPRINT} ${hex}`],
			["revoke --current <hex> x", `agx identity hybrid-key revoke --current ${hex} x`],
			["--json rotate <hex>", `agx --json identity hybrid-key rotate ${hex}`],
			["rotate --json <hex>", `agx identity hybrid-key rotate --json ${hex}`],
			["--json list <hex>", `agx --json identity hybrid-key list ${hex}`],
			["--json revoke <fingerprint> <hex>", `agx --json identity hybrid-key revoke ${FINGERPRINT} ${hex}`],
			["list --<hex>", `agx identity hybrid-key list --${hex}`],
			["rotate --<hex>", `agx identity hybrid-key rotate --${hex}`],
			["revoke --<hex>", `agx identity hybrid-key revoke --${hex}`],
		])("%s: says why and prints none of it", async (_name, line) => {
			const run = await agx(...argv(line));
			expect(summarize(run)).toEqual({
				code: 1,
				stdout: "",
				stderr: "(the fixed replacement)",
				leaked: false,
			});
		});
	});

	it("keeps the normal 'too many arguments' error for a word that is not a key", async () => {
		const run = await agx(...argv("agx identity hybrid-key rotate foo"));
		expect(run.code).toBe(1);
		expect(run.stdout).toBe("");
		expect(run.stderr).toBe("error: too many arguments for 'rotate'. Expected 0 arguments but got 1: foo.\n");
	});

	it("keeps the normal error for a fingerprint and a word that is not a key", async () => {
		const run = await agx(...argv(`agx identity hybrid-key revoke ${FINGERPRINT} foo`));
		expect(run.code).toBe(1);
		expect(run.stdout).toBe("");
		expect(run.stderr).toBe(
			`error: too many arguments for 'revoke'. Expected 1 argument but got 2: ${FINGERPRINT}, foo.\n`,
		);
	});
});
