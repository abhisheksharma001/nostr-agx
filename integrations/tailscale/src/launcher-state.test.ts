import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startBundledTailscale } from "./launcher";

// What the launcher does when the caller names no `stateDir`: reuse the directory this package used
// before it gave each node its own (`<home>/.nostr-agx/tailscale`) when that holds a saved node, and
// otherwise use a private temporary directory and an ephemeral node.
//
// The launcher here is a stand-in script. It repeats the two start-up rules of the Go launcher that
// matter for this (`stateDirectory` and the "no auth key and no existing state" refusal in
// `launcher/main.go`) and one rule of a tailnet's control server: an auth key that was used to enrol a
// node is spent, and tsnet ignores a key when its state directory already holds a node. It was not
// run against tsnet or a real tailnet.

const posix = process.platform !== "win32";

const STAND_IN = `#!/bin/sh
printf '%s\\n' "$@" > "$HOME/launcher-args.$$"
state=
while [ $# -gt 0 ]; do
	case "$1" in
		--state-dir) state="$2"; shift ;;
	esac
	shift
done
[ -n "$state" ] || state="$HOME/.nostr-agx/tailscale"
if [ ! -e "$state/tailscaled.state" ]; then
	if [ -z "$TS_AUTHKEY" ]; then
		echo "no auth key and no existing state; pass --auth-key or set TS_AUTHKEY" >&2
		exit 1
	fi
	if grep -qx -- "$TS_AUTHKEY" "$HOME/spent-keys" 2>/dev/null; then
		echo "the auth key was already used" >&2
		exit 1
	fi
	echo "$TS_AUTHKEY" >> "$HOME/spent-keys"
	mkdir -p "$state" && : > "$state/tailscaled.state"
fi
echo socks5://agx:secret@127.0.0.1:43240
exec cat >/dev/null
`;

let home: string;
let previousHome: string | undefined;
let binary: string;

beforeEach(async () => {
	home = await mkdtemp(join(tmpdir(), "agx-launcher-home-"));
	previousHome = process.env.HOME;
	process.env.HOME = home;
	binary = join(home, "stand-in-launcher");
	await writeFile(binary, STAND_IN, { mode: 0o755 });
	await chmod(binary, 0o755);
});

afterEach(async () => {
	if (previousHome === undefined) delete process.env.HOME;
	else process.env.HOME = previousHome;
	await rm(home, { recursive: true, force: true });
});

/** The directory this package used before: where a node saved by an earlier run is. */
const oldDirectory = () => join(home, ".nostr-agx", "tailscale");

async function saveNodeInOldDirectory(): Promise<void> {
	await mkdir(oldDirectory(), { recursive: true });
	await writeFile(join(oldDirectory(), "tailscaled.state"), "{}");
}

/** The arguments the one launch got. */
async function launchArguments(): Promise<string[]> {
	const names = (await readdir(home)).filter((name) => name.startsWith("launcher-args."));
	expect(names).toHaveLength(1);
	return (await readFile(join(home, names[0]!), "utf8")).split("\n").filter(Boolean);
}

function stateDirectoryOf(args: string[]): string {
	const flag = args.indexOf("--state-dir");
	expect(flag, `no --state-dir in ${JSON.stringify(args)}`).toBeGreaterThanOrEqual(0);
	return args[flag + 1]!;
}

describe("the state directory when the caller names none", () => {
	it.skipIf(!posix)("resumes the node saved in the old directory when no auth key is given", async () => {
		await saveNodeInOldDirectory();
		const proxy = await startBundledTailscale({ binary, timeoutMs: 5_000 });
		try {
			const args = await launchArguments();
			expect(stateDirectoryOf(args)).toBe(oldDirectory());
			expect(args).not.toContain("--ephemeral");
		} finally {
			await proxy.stop();
		}
		// It is the user's saved node: stopping does not delete it.
		expect(existsSync(join(oldDirectory(), "tailscaled.state"))).toBe(true);
	});

	it.skipIf(!posix)("keeps using the old directory when a single-use key was spent there", async () => {
		await saveNodeInOldDirectory();
		await writeFile(join(home, "spent-keys"), "tskey-auth-single-use-key\n");
		const proxy = await startBundledTailscale({
			binary,
			authKey: "tskey-auth-single-use-key",
			timeoutMs: 5_000,
		});
		try {
			expect(stateDirectoryOf(await launchArguments())).toBe(oldDirectory());
		} finally {
			await proxy.stop();
		}
	});

	it.skipIf(!posix)("does not make a node in the old directory ephemeral, unless asked", async () => {
		await saveNodeInOldDirectory();
		const proxy = await startBundledTailscale({ binary, ephemeral: true, timeoutMs: 5_000 });
		try {
			const args = await launchArguments();
			expect(stateDirectoryOf(args)).toBe(oldDirectory());
			expect(args).toContain("--ephemeral");
		} finally {
			await proxy.stop();
		}
	});

	it.skipIf(!posix)("uses a private temporary directory and an ephemeral node when nothing is saved", async () => {
		const proxy = await startBundledTailscale({ binary, authKey: "tskey-auth-first", timeoutMs: 5_000 });
		let directory = "";
		try {
			const args = await launchArguments();
			directory = stateDirectoryOf(args);
			expect(directory).not.toBe(oldDirectory());
			expect(directory.startsWith(tmpdir())).toBe(true);
			expect(args).toContain("--ephemeral");
		} finally {
			await proxy.stop();
		}
		expect(existsSync(directory)).toBe(false);
		expect(existsSync(oldDirectory())).toBe(false);
	});

	it.skipIf(!posix)("lets the caller turn ephemeral off for a temporary directory", async () => {
		const proxy = await startBundledTailscale({
			binary,
			authKey: "tskey-auth-second",
			ephemeral: false,
			timeoutMs: 5_000,
		});
		try {
			const args = await launchArguments();
			expect(stateDirectoryOf(args).startsWith(tmpdir())).toBe(true);
			expect(args).not.toContain("--ephemeral");
		} finally {
			await proxy.stop();
		}
	});

	it.skipIf(!posix)("does not count an old directory that holds no saved node", async () => {
		await mkdir(oldDirectory(), { recursive: true });
		await writeFile(join(oldDirectory(), "tailscaled.log.conf"), "{}");
		const proxy = await startBundledTailscale({ binary, authKey: "tskey-auth-third", timeoutMs: 5_000 });
		try {
			const args = await launchArguments();
			expect(stateDirectoryOf(args)).not.toBe(oldDirectory());
			expect(args).toContain("--ephemeral");
		} finally {
			await proxy.stop();
		}
		// What the old directory held is left alone.
		expect(existsSync(join(oldDirectory(), "tailscaled.log.conf"))).toBe(true);
	});

	it.skipIf(!posix)("still needs an auth key when nothing is saved", async () => {
		await expect(startBundledTailscale({ binary, timeoutMs: 5_000 })).rejects.toThrow(
			/exited before reporting/,
		);
	});

	it.skipIf(!posix)("does not look in the current directory when HOME is empty", async () => {
		// os.homedir() answers "" for an empty HOME, and a path built from "" is relative to the
		// current directory: a node saved in some other folder's ./.nostr-agx must not be picked up.
		await saveNodeInOldDirectory();
		const log = join(home, "args-empty-home");
		const fixedLog = join(home, "stand-in-fixed-log");
		await writeFile(
			fixedLog,
			`#!/bin/sh\nprintf '%s\\n' "$@" > '${log}'\necho socks5://agx:secret@127.0.0.1:43240\nexec cat >/dev/null\n`,
			{ mode: 0o755 },
		);
		await chmod(fixedLog, 0o755);
		const before = process.cwd();
		process.chdir(home);
		process.env.HOME = "";
		try {
			const proxy = await startBundledTailscale({
				binary: fixedLog,
				authKey: "tskey-auth-empty-home",
				timeoutMs: 5_000,
			});
			try {
				const dir = stateDirectoryOf((await readFile(log, "utf8")).split("\n").filter(Boolean));
				expect(isAbsolute(dir), `state directory was ${dir}`).toBe(true);
			} finally {
				await proxy.stop();
			}
		} finally {
			process.chdir(before);
		}
		// What the folder held is left alone.
		expect(existsSync(join(oldDirectory(), "tailscaled.state"))).toBe(true);
	});

	it.skipIf(!posix)("uses a directory the caller names as it is, and the node is not ephemeral", async () => {
		await saveNodeInOldDirectory();
		const named = join(home, "named-state");
		const proxy = await startBundledTailscale({
			binary,
			authKey: "tskey-auth-fourth",
			stateDir: named,
			timeoutMs: 5_000,
		});
		try {
			const args = await launchArguments();
			expect(stateDirectoryOf(args)).toBe(named);
			expect(args).not.toContain("--ephemeral");
		} finally {
			await proxy.stop();
		}
		expect(existsSync(join(named, "tailscaled.state"))).toBe(true);
	});
});
