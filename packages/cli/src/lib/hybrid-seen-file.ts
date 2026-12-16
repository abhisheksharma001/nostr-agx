import {
	closeSync,
	existsSync,
	openSync,
	readFileSync,
	statSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { dirname } from "node:path";
import {
	dropOldestKeys,
	HYBRID_SEEN_MAX_KEYS,
	HYBRID_SEEN_MAX_PEERS,
	type HybridSeenStore,
	isSightingTime,
	type LearnedKey,
	mlKemPublicKeyToBase64,
	parseMlKemPublicKeyBase64,
} from "@nostr-agx/nostr";
import { z } from "zod";
import { AgxCliError, configError, EXIT } from "./errors.js";
import { ensureDir, hybridSeenPath, isTooPermissive, writePrivateJson } from "./paths.js";

/**
 * The no-downgrade record for `nip44+mlkem768` (see `HybridSeenStore` in
 * `@nostr-agx/nostr`), kept in `profiles/<name>/hybrid-seen.json` so that it
 * outlives the process: each `agx send` is a process of its own.
 *
 * File: `{ "version": 1, "peers": { "<hex pubkey>": <unix seconds> },
 * "keys"?: { "<hex pubkey>": { "ek": <base64 ML-KEM-768 key>, "at": <unix
 * seconds> } } }`, written like the other private files (0600, 0700 folder,
 * atomic rename). `keys` holds the newest key each peer sent in a hybrid
 * message this agent answered (review N1), each checked like a card key on
 * every read; capped at {@link HYBRID_SEEN_MAX_KEYS}, oldest dropped first.
 *
 * Every read goes to the file. Every write holds a lock file
 * (`hybrid-seen.json.lock`, made with O_EXCL) while it reads the file again,
 * merges (keeping the larger time per peer) and writes it, so two processes
 * cannot lose each other's entries, and `forget` cannot drop a peer another
 * process just recorded. A process waits for a held lock up to a timeout, then
 * fails (the transport logs it and keeps the sighting in memory). A lock older
 * than {@link LOCK_STALE_MS} was left by a process that died, and is taken over.
 *
 * Like the key file, a file other users can read is refused: it lists who this
 * agent talks to.
 *
 * Capped at {@link HYBRID_SEEN_MAX_PEERS}: past it, NEW peers are refused
 * (`record` returns false and the transport warns) and none is evicted, since
 * forgetting a peer is a downgrade. A file that cannot be read is an error
 * (in words that do not quote it), never an empty record.
 */
const fileSchema = z.object({
	version: z.literal(1),
	peers: z.record(
		z.string().regex(/^[0-9a-f]{64}$/),
		z.number().refine(isSightingTime),
	),
	keys: z
		.record(
			z.string().regex(/^[0-9a-f]{64}$/),
			z.object({ ek: z.string().max(1_580), at: z.number().refine(isSightingTime) }).strict(),
		)
		.optional(),
});

/** A lock file older than this was left by a process that died. A write
 * under the lock takes milliseconds. */
const LOCK_STALE_MS = 10_000;
const LOCK_TIMEOUT_MS = 2_000;
const LOCK_POLL_MS = 10;

function sleepSync(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Run `fn` holding `lockPath` (O_EXCL create; removed after). */
function withLock<T>(lockPath: string, timeoutMs: number, fn: () => T): T {
	ensureDir(dirname(lockPath));
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		let fd: number | undefined;
		try {
			fd = openSync(lockPath, "wx", 0o600);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
				throw err;
			}
		}
		if (fd !== undefined) {
			try {
				writeSync(fd, String(process.pid));
			} finally {
				closeSync(fd);
			}
			try {
				return fn();
			} finally {
				unlinkSync(lockPath);
			}
		}
		let age: number | undefined;
		try {
			age = Date.now() - statSync(lockPath).mtimeMs;
		} catch {
			continue; // released in the meantime
		}
		if (age > LOCK_STALE_MS) {
			try {
				unlinkSync(lockPath);
			} catch {
				// another process took it over first
			}
			continue;
		}
		if (Date.now() >= deadline) {
			throw new Error("the hybrid-seen file is locked by another agx process");
		}
		sleepSync(LOCK_POLL_MS);
	}
}

export function fileHybridSeenStore(
	profile: string,
	options?: { maxPeers?: number; maxKeys?: number; lockTimeoutMs?: number },
): HybridSeenStore & { check(): void } {
	const path = hybridSeenPath(profile);
	const lockPath = `${path}.lock`;
	const maxPeers = options?.maxPeers ?? HYBRID_SEEN_MAX_PEERS;
	const maxKeys = options?.maxKeys ?? HYBRID_SEEN_MAX_KEYS;
	const lockTimeoutMs = options?.lockTimeoutMs ?? LOCK_TIMEOUT_MS;

	const read = (): { peers: Record<string, number>; keys: Map<string, LearnedKey> } => {
		if (!existsSync(path)) {
			return { peers: {}, keys: new Map() };
		}
		if (isTooPermissive(path)) {
			throw new AgxCliError(
				`${path} is readable by other users and lists the peers this agent talks to.`,
				{ exitCode: EXIT.config, remediation: `chmod 600 ${path}\n  (or run: agx doctor --fix-perms)` },
			);
		}
		const invalid = () =>
			configError(
				`${path} is not a valid agx hybrid-seen file.`,
				`It records which peers use nip44+mlkem768. Moving it aside drops that record (sends to those peers can then fall back to nip44 when their card is hidden): mv ${path} ${path}.bak`,
			);
		let raw: unknown;
		try {
			raw = JSON.parse(readFileSync(path, "utf8"));
		} catch {
			throw invalid();
		}
		const parsed = fileSchema.safeParse(raw);
		if (!parsed.success) {
			throw invalid();
		}
		// Each key passes the same checks as one read from a message.
		const keys = new Map<string, LearnedKey>();
		for (const [peer, { ek, at }] of Object.entries(parsed.data.keys ?? {})) {
			const key = parseMlKemPublicKeyBase64(ek);
			if (!key) {
				throw invalid();
			}
			keys.set(peer, { key, at });
		}
		return { peers: parsed.data.peers, keys };
	};

	const write = (peers: Record<string, number>, keys: Map<string, LearnedKey>): void => {
		const keyEntries = [...keys].map(
			([peer, { key, at }]) => [peer, { ek: mlKemPublicKeyToBase64(key), at }] as const,
		);
		writePrivateJson(path, {
			version: 1,
			peers,
			...(keyEntries.length > 0 ? { keys: Object.fromEntries(keyEntries) } : {}),
		});
	};

	return {
		/** Throws when the file exists and cannot be used. */
		check: () => {
			read();
		},
		get: (peer) => read().peers[peer],
		getKey: (peer) => read().keys.get(peer),
		record(peer, createdAt) {
			if (!isSightingTime(createdAt)) {
				return false;
			}
			return withLock(lockPath, lockTimeoutMs, () => {
				const { peers, keys } = read();
				const current = peers[peer];
				if (current === undefined && Object.keys(peers).length >= maxPeers) {
					return false;
				}
				if (current === undefined || current < createdAt) {
					write({ ...peers, [peer]: createdAt }, keys);
				}
				return true;
			});
		},
		recordKey(peer, key, at) {
			if (!isSightingTime(at) || !/^[0-9a-f]{64}$/.test(peer)) {
				return;
			}
			withLock(lockPath, lockTimeoutMs, () => {
				const { peers, keys } = read();
				if ((keys.get(peer)?.at ?? -1) >= at) {
					return;
				}
				keys.set(peer, { key, at });
				dropOldestKeys(keys, maxKeys);
				write(peers, keys);
			});
		},
		forget(peer, newerThan) {
			withLock(lockPath, lockTimeoutMs, () => {
				const { peers, keys } = read();
				const current = peers[peer];
				const key = keys.get(peer);
				const dropPeer = current !== undefined && newerThan > current;
				const dropKey = key !== undefined && newerThan > key.at;
				if (!dropPeer && !dropKey) {
					return;
				}
				const { [peer]: _dropped, ...rest } = peers;
				if (dropKey) {
					keys.delete(peer);
				}
				write(dropPeer ? rest : peers, keys);
			});
		},
	};
}
