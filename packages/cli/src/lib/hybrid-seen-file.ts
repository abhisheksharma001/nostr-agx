import { existsSync, readFileSync } from "node:fs";
import {
	HYBRID_SEEN_MAX_PEERS,
	type HybridSeenStore,
	isSightingTime,
} from "@nostr-agx/nostr";
import { z } from "zod";
import { configError } from "./errors.js";
import { hybridSeenPath, writePrivateJson } from "./paths.js";

/**
 * The no-downgrade record for `nip44+mlkem768` (see `HybridSeenStore` in
 * `@nostr-agx/nostr`), kept in `profiles/<name>/hybrid-seen.json` so that it
 * outlives the process: each `agx send` is a process of its own.
 *
 * File: `{ "version": 1, "peers": { "<hex pubkey>": <unix seconds> } }`,
 * written like the other private files (0600, 0700 folder, atomic rename).
 *
 * Every read goes to the file, and every write first reads it again and
 * merges, keeping the larger time per peer, so a second process writing at
 * the same time cannot lower a time it read. Two writes that interleave
 * between one's read and the other's rename can still lose the NEW peer of
 * one of them; a write is therefore read back and redone (up to three times)
 * when its own entry is missing. A peer lost that way is seen again on its
 * next card read or hybrid message.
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
});

const WRITE_ATTEMPTS = 3;

export function fileHybridSeenStore(
	profile: string,
	options?: { maxPeers?: number },
): HybridSeenStore {
	const path = hybridSeenPath(profile);
	const maxPeers = options?.maxPeers ?? HYBRID_SEEN_MAX_PEERS;

	const read = (): Record<string, number> => {
		if (!existsSync(path)) {
			return {};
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
		return parsed.data.peers;
	};

	const write = (peers: Record<string, number>): void => {
		writePrivateJson(path, { version: 1, peers });
	};

	return {
		get: (peer) => read()[peer],
		record(peer, createdAt) {
			if (!isSightingTime(createdAt)) {
				return false;
			}
			for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
				const peers = read();
				const current = peers[peer];
				if (current === undefined && Object.keys(peers).length >= maxPeers) {
					return false;
				}
				if (current !== undefined && current >= createdAt) {
					return true;
				}
				write({ ...peers, [peer]: createdAt });
				if ((read()[peer] ?? -1) >= createdAt) {
					return true;
				}
			}
			throw new Error("the hybrid-seen file kept changing under this write");
		},
		forget(peer, newerThan) {
			const peers = read();
			const current = peers[peer];
			if (current !== undefined && newerThan > current) {
				const { [peer]: _dropped, ...rest } = peers;
				write(rest);
			}
		},
	};
}
