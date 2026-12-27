import { randomBytes } from "node:crypto";
import {
	closeSync,
	existsSync,
	linkSync,
	openSync,
	readFileSync,
	renameSync,
	statSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { dirname } from "node:path";
import {
	dropOldestKeys,
	forgetInTiers,
	HYBRID_SEEN_MAX_ANSWERED_PEERS,
	HYBRID_SEEN_MAX_KEYS,
	HYBRID_SEEN_MAX_PEERS,
	type HybridSeenStore,
	isSightingTime,
	type LearnedKey,
	mlKemPublicKeyToBase64,
	parseMlKemPublicKeyBase64,
	recordInTiers,
	type SightingTiers,
	sightingInTiers,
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
 * "answered"?: { "<hex pubkey>": <unix seconds> }, "keys"?: { "<hex pubkey>":
 * { "ek": <base64 ML-KEM-768 key>, "at": <unix seconds> } } }`, written like
 * the other private files (0600, 0700 folder, atomic rename). `answered` holds
 * peers saved only because this agent answered them (review m-f): capped at
 * {@link HYBRID_SEEN_MAX_ANSWERED_PEERS}, oldest dropped first, and a peer
 * moves to `peers` once its card is seen. `keys` holds the newest key each peer sent in a hybrid
 * message this agent answered (review N1), each checked like a card key on
 * every read; capped at {@link HYBRID_SEEN_MAX_KEYS}, oldest dropped first.
 *
 * Every read goes to the file. Every write holds a lock file
 * (`hybrid-seen.json.lock`, made with O_EXCL) while it reads the file again,
 * merges (keeping the larger time per peer) and writes it, so two processes
 * cannot lose each other's entries, and `forget` cannot drop a peer another
 * process just recorded. A process waits for a held lock up to a timeout, then
 * fails (the transport logs it and keeps the sighting in memory). The wait
 * blocks the process (`agx serve` included) for at most that timeout. The lock
 * holds a random token: it is released only while it still holds ours, and a
 * lock older than {@link LOCK_STALE_MS} (left by a process that died) is taken
 * over by renaming it aside and checking it is the one seen (review m-g).
 * A holder that stalls past that age can overlap with the next writer, whose
 * file can replace ours, or whose lock takeover leaves our file stale. Every
 * writer therefore checks just before its rename that the lock still holds its
 * token (else it does not rename and tries again under a fresh lock), and
 * `record` also reads the file again after the rename, writing once more if
 * the sighting is gone (see `tryTwice`). Two writers can still race those
 * checks.
 *
 * Like the key file, a file other users can read is refused: it lists who this
 * agent talks to.
 *
 * `peers` is capped at {@link HYBRID_SEEN_MAX_PEERS}: past it, NEW peers are
 * refused (`record` returns false and the transport warns) and none is evicted,
 * since forgetting a peer is a downgrade. A file that cannot be read is an error
 * (in words that do not quote it), never an empty record.
 */
const fileSchema = z.object({
	version: z.literal(1),
	peers: z.record(
		z.string().regex(/^[0-9a-f]{64}$/),
		z.number().refine(isSightingTime),
	),
	answered: z
		.record(z.string().regex(/^[0-9a-f]{64}$/), z.number().refine(isSightingTime))
		.optional(),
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

/**
 * Remove the lock at `lockPath` only if it holds `token`. The lock is renamed
 * aside first (atomic), so only one process can move a given lock; if what was
 * moved is not the lock expected (another process took over or re-created it),
 * it is put back with `link`, which never replaces a lock made since. True when
 * the expected lock was removed. Never throws: a lock already gone is fine.
 */
function takeOverStale(lockPath: string, token: string): boolean {
	const aside = `${lockPath}.${randomBytes(8).toString("hex")}`;
	try {
		renameSync(lockPath, aside);
	} catch {
		return false; // gone already, or moved by another process
	}
	let moved: string | undefined;
	try {
		moved = readFileSync(aside, "utf8");
	} catch {
		moved = undefined;
	}
	if (moved !== token) {
		try {
			linkSync(aside, lockPath);
		} catch {
			// a new lock was made meanwhile: that one stands
		}
	}
	try {
		unlinkSync(aside);
	} catch {
		// nothing left to clean
	}
	return moved === token;
}

/** Run `fn` holding `lockPath` (O_EXCL create with a random token; released
 * only while it still holds that token). `fn` is given `held`, which says
 * whether the lock file still holds this token: false once another process
 * took the lock over (it looked stale) or removed it. */
function withLock<T>(lockPath: string, timeoutMs: number, fn: (held: () => boolean) => T): T {
	ensureDir(dirname(lockPath));
	const deadline = Date.now() + timeoutMs;
	const token = randomBytes(16).toString("hex");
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
				writeSync(fd, token);
			} finally {
				closeSync(fd);
			}
			const held = (): boolean => {
				try {
					return readFileSync(lockPath, "utf8") === token;
				} catch {
					return false;
				}
			};
			try {
				return fn(held);
			} finally {
				// A lock that is gone or taken over must not turn a good write
				// into a failure, nor be removed from its new holder.
				takeOverStale(lockPath, token);
			}
		}
		// Checked on every pass, before any `continue` below (B-145).
		if (Date.now() >= deadline) {
			throw new Error("the hybrid-seen file is locked by another agx process");
		}
		let seen: string;
		let age: number;
		try {
			seen = readFileSync(lockPath, "utf8");
			age = Date.now() - statSync(lockPath).mtimeMs;
		} catch {
			continue; // released in the meantime
		}
		if (age > LOCK_STALE_MS) {
			takeOverStale(lockPath, seen);
			continue;
		}
		sleepSync(LOCK_POLL_MS);
	}
}

export function fileHybridSeenStore(
	profile: string,
	options?: {
		maxPeers?: number;
		maxAnsweredPeers?: number;
		maxKeys?: number;
		lockTimeoutMs?: number;
	},
): HybridSeenStore & { check(): void } {
	const path = hybridSeenPath(profile);
	const lockPath = `${path}.lock`;
	const maxPeers = options?.maxPeers ?? HYBRID_SEEN_MAX_PEERS;
	const maxAnswered = options?.maxAnsweredPeers ?? HYBRID_SEEN_MAX_ANSWERED_PEERS;
	const maxKeys = options?.maxKeys ?? HYBRID_SEEN_MAX_KEYS;
	const lockTimeoutMs = options?.lockTimeoutMs ?? LOCK_TIMEOUT_MS;

	const read = (): { tiers: SightingTiers; keys: Map<string, LearnedKey> } => {
		if (!existsSync(path)) {
			return { tiers: { peers: {}, answered: {} }, keys: new Map() };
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
		return { tiers: { peers: parsed.data.peers, answered: parsed.data.answered ?? {} }, keys };
	};

	/** True when the file was written; false when `beforeRename` gave it up. */
	const write = (
		tiers: SightingTiers,
		keys: Map<string, LearnedKey>,
		beforeRename?: () => boolean,
	): boolean => {
		const keyEntries = [...keys].map(
			([peer, { key, at }]) => [peer, { ek: mlKemPublicKeyToBase64(key), at }] as const,
		);
		return writePrivateJson(
			path,
			{
				version: 1,
				peers: tiers.peers,
				...(Object.keys(tiers.answered).length > 0 ? { answered: tiers.answered } : {}),
				...(keyEntries.length > 0 ? { keys: Object.fromEntries(keyEntries) } : {}),
			},
			beforeRename ? { beforeRename } : undefined,
		);
	};

	/** What a try returns to ask for another one. */
	const AGAIN = Symbol("again");

	/**
	 * Run `attempt` under the lock, and again under a new lock if it returns
	 * {@link AGAIN}: at most two tries in all, then the same throw for every
	 * writer (the transport logs it and keeps the sighting in memory). A holder
	 * that stalled past LOCK_STALE_MS can overlap with the next writer, and
	 * renaming its whole stale file over the newer one would lose that writer's
	 * entries. So a try that wrote hands `write` the `held` it was given, which
	 * checks just before the rename that the lock file still holds this try's
	 * token; if not, nothing is renamed and the next try reads again and applies
	 * its change to what is on disk now. Two writers can still race between that
	 * check and the rename.
	 */
	const tryTwice = <T>(attempt: (held: () => boolean) => T | typeof AGAIN): T => {
		for (let tries = 0; tries < 2; tries++) {
			const outcome = withLock(lockPath, lockTimeoutMs, attempt);
			if (outcome !== AGAIN) {
				return outcome;
			}
		}
		throw new Error("the hybrid-seen file was overwritten by another agx process");
	};

	return {
		/** Throws when the file exists and cannot be used. */
		check: () => {
			read();
		},
		get: (peer) => sightingInTiers(read().tiers, peer),
		getKey: (peer) => read().keys.get(peer),
		record(peer, createdAt, opts) {
			if (!isSightingTime(createdAt)) {
				return false;
			}
			const answered = opts?.answered === true;
			return tryTwice((held) => {
				const { tiers, keys } = read();
				const before = JSON.stringify(tiers);
				if (!recordInTiers(tiers, peer, createdAt, answered, maxPeers, maxAnswered)) {
					return false;
				}
				if (JSON.stringify(tiers) === before) {
					return true;
				}
				if (!write(tiers, keys, held)) {
					return AGAIN;
				}
				// A second guard, for an overwrite that lands after our rename: the
				// file is read again, still under the lock, and the sighting must be
				// there (the same or a newer time: a sighting is never weakened);
				// if another writer's file replaced ours, the next try merges and
				// writes again. The re-read cannot see an entry this writer never
				// read. Nothing to check when this write itself dropped the peer
				// (an answered tier at its cap).
				const saved = sightingInTiers(tiers, peer);
				return saved === undefined || (sightingInTiers(read().tiers, peer) ?? -1) >= saved
					? true
					: AGAIN;
			});
		},
		recordKey(peer, key, at) {
			if (!isSightingTime(at) || !/^[0-9a-f]{64}$/.test(peer)) {
				return;
			}
			tryTwice((held) => {
				const { tiers, keys } = read();
				if ((keys.get(peer)?.at ?? -1) >= at) {
					return;
				}
				keys.set(peer, { key, at });
				dropOldestKeys(keys, maxKeys);
				return write(tiers, keys, held) ? undefined : AGAIN;
			});
		},
		forget(peer, newerThan) {
			tryTwice((held) => {
				const { tiers, keys } = read();
				const key = keys.get(peer);
				const dropKey = key !== undefined && newerThan > key.at;
				const dropPeer = forgetInTiers(tiers, peer, newerThan);
				if (!dropPeer && !dropKey) {
					return;
				}
				if (dropKey) {
					keys.delete(peer);
				}
				return write(tiers, keys, held) ? undefined : AGAIN;
			});
		},
	};
}

/** Internal, for tests only. */
export const __lockForTests = { withLock, takeOverStale };
