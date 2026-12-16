import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writePrivateJson } from "./paths.js";

// NOS-31 key lifecycle, step 1: making a NEW private file must never replace
// one that is already there. A rename always replaces, so two runs that both
// found "no file" could both write, and one key silently took the place of the
// other. A hard link to the finished temp file fails when the name is taken.

let dir: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "agx-paths-new-"));
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

describe("writePrivateJson with onlyIfAbsent", () => {
	it("creates a missing file, private, and leaves no temp file behind", () => {
		const path = join(dir, "key.json");
		expect(writePrivateJson(path, { n: 1 }, { onlyIfAbsent: true })).toBe(true);
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ n: 1 });
		expect(statSync(path).mode & 0o777).toBe(0o600);
		expect(readdirSync(dir)).toEqual(["key.json"]);
	});

	it("leaves a file that is already there exactly as it was, and says so", () => {
		const path = join(dir, "key.json");
		writeFileSync(path, '{"n":"first"}\n', { mode: 0o644 });
		expect(writePrivateJson(path, { n: "second" }, { onlyIfAbsent: true })).toBe(false);
		expect(readFileSync(path, "utf8")).toBe('{"n":"first"}\n');
		expect(statSync(path).mode & 0o777).toBe(0o644);
		expect(readdirSync(dir)).toEqual(["key.json"]);
	});

	it("the first of two creations wins and the second changes nothing", () => {
		const path = join(dir, "key.json");
		expect(writePrivateJson(path, { n: "ours" }, { onlyIfAbsent: true })).toBe(true);
		expect(writePrivateJson(path, { n: "theirs" }, { onlyIfAbsent: true })).toBe(false);
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ n: "ours" });
	});

	it("still replaces the file when the option is not given (the --force path)", () => {
		const path = join(dir, "key.json");
		writePrivateJson(path, { n: "first" });
		writePrivateJson(path, { n: "second" });
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ n: "second" });
		expect(readdirSync(dir)).toEqual(["key.json"]);
	});
});
