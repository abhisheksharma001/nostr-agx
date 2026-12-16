/**
 * The no-downgrade record for `nip44+mlkem768` (NOS-31): for each peer, the
 * newest time this agent saw evidence that the peer uses hybrid. Evidence is
 * either the peer's signed Agent Card listing hybrid with a well-formed key
 * (the card's `created_at`), or a hybrid seal from the peer that this agent
 * opened (the rumor's `created_at`, or now if that is earlier). A hybrid
 * sender refuses `nip44` to a peer in the record unless a card NEWER than the
 * record drops hybrid (see `allowedAfterHybridSeen`).
 *
 * The store holds only peers this agent sends to: card sightings, and an
 * inbound sighting once this agent sends to (or replies to) that peer. Other
 * inbound sightings stay in a bounded list in memory
 * ({@link createRecentSightings}), so strangers cannot fill the store.
 *
 * A host that starts a new process per send (the CLI's `agx send`) supplies a
 * store that persists; the library default lives in memory for the life of
 * the process.
 *
 * Contract every store keeps:
 *  - `record` never lowers a peer's time (max-merge), so a relay serving an
 *    older card cannot roll the record back;
 *  - `forget` removes a peer only when the withdrawing card is newer than the
 *    record;
 *  - a full store refuses a NEW peer (returns false) and never evicts one:
 *    forgetting a peer is exactly the downgrade the record exists to stop.
 */
export interface HybridSeenStore {
	/** The newest sighting time for `peer` (hex pubkey), or undefined. */
	get(peer: string): number | undefined;
	/** Raise `peer`'s time to at least `createdAt`. False when it was not
	 * recorded (the store is full and `peer` is new, or the time is invalid).
	 *
	 * `answered`: the sighting is saved only because this agent answered the
	 * peer's hybrid message (review m-f). Such peers go in their own capped
	 * tier that drops the oldest when full, so answering strangers cannot fill
	 * the store: dropping one only puts that peer back to first-contact
	 * protection. Card sightings are kept and never evicted; a peer whose card
	 * is seen moves to the kept tier. A store without tiers may ignore it. */
	record(peer: string, createdAt: number, options?: { answered?: boolean }): boolean;
	/** Drop `peer` if its time is older than `newerThan` (the `created_at` of a
	 * signed card that no longer lists hybrid), and its learned key if that is
	 * older too. */
	forget(peer: string, newerThan: number): void;
	/** The newest ML-KEM-768 key `peer` sent in a hybrid message we answered,
	 * with that message's time (NOS-31 review N1). Optional: a store without
	 * it keeps no keys, and replies then need the peer's card. */
	getKey?(peer: string): LearnedKey | undefined;
	/** Keep `key` for `peer` if `at` is newer than the key it has. Keys may be
	 * dropped (oldest first) when the store is full: losing one is never a
	 * downgrade, only a reply that needs the card again. */
	recordKey?(peer: string, key: Uint8Array, at: number): void;
}

/** A peer's ML-KEM-768 key learned from its hybrid message, and the message's
 * time (the rumor's `created_at`, never later than when we opened it). */
export interface LearnedKey {
	key: Uint8Array;
	at: number;
}

/** Default cap on learned keys in a sighting store. A key is 1,184 bytes, so
 * this keeps the CLI's file near 2 MB. Past it the oldest key is dropped. */
export const HYBRID_SEEN_MAX_KEYS = 1_000;

/** Default cap on peers in a sighting store. One entry is a pubkey and a
 * number, so this is well under a megabyte on disk. Past it, NEW peers are not
 * recorded (and get the first-contact behaviour); none is ever evicted. */
export const HYBRID_SEEN_MAX_PEERS = 10_000;

/** Whether `t` can be a sighting time: a whole number of seconds, not negative. */
export function isSightingTime(t: number): boolean {
	return Number.isSafeInteger(t) && t >= 0;
}

/** A sighting store kept in memory (the library default). */
export function createMemoryHybridSeenStore(options?: {
	maxPeers?: number;
	maxAnsweredPeers?: number;
	maxKeys?: number;
}): HybridSeenStore {
	const maxPeers = options?.maxPeers ?? HYBRID_SEEN_MAX_PEERS;
	const maxAnswered = options?.maxAnsweredPeers ?? HYBRID_SEEN_MAX_ANSWERED_PEERS;
	const maxKeys = options?.maxKeys ?? HYBRID_SEEN_MAX_KEYS;
	const tiers: SightingTiers = { peers: {}, answered: {} };
	const keys = new Map<string, LearnedKey>();
	return {
		getKey: (peer) => keys.get(peer),
		recordKey(peer, key, at) {
			if (!isSightingTime(at) || (keys.get(peer)?.at ?? -1) >= at) {
				return;
			}
			keys.set(peer, { key, at });
			dropOldestKeys(keys, maxKeys);
		},
		get: (peer) => sightingInTiers(tiers, peer),
		record: (peer, createdAt, opts) =>
			recordInTiers(tiers, peer, createdAt, opts?.answered === true, maxPeers, maxAnswered),
		forget(peer, newerThan) {
			forgetInTiers(tiers, peer, newerThan);
			const key = keys.get(peer);
			if (key !== undefined && newerThan > key.at) {
				keys.delete(peer);
			}
		},
	};
}

/** Default cap on the answered tier (see {@link HybridSeenStore.record}). */
export const HYBRID_SEEN_MAX_ANSWERED_PEERS = 10_000;

/** A store's sightings in two tiers: `peers` (card sightings and peers moved
 * there by a card; never evicted) and `answered` (saved only because this
 * agent answered them; oldest dropped when full). A peer is in one tier. */
export interface SightingTiers {
	peers: Record<string, number>;
	answered: Record<string, number>;
}

/** The newest sighting of `peer` in either tier. */
export function sightingInTiers(tiers: SightingTiers, peer: string): number | undefined {
	return tiers.peers[peer] ?? tiers.answered[peer];
}

/** The tiered `record` every store shares (max-merge; see
 * {@link HybridSeenStore.record}). Mutates `tiers`. */
export function recordInTiers(
	tiers: SightingTiers,
	peer: string,
	createdAt: number,
	answered: boolean,
	maxPeers: number,
	maxAnswered: number,
): boolean {
	if (!isSightingTime(createdAt)) {
		return false;
	}
	const kept = tiers.peers[peer];
	const inAnswered = tiers.answered[peer];
	if (!answered || kept !== undefined) {
		if (kept === undefined && Object.keys(tiers.peers).length >= maxPeers) {
			return false;
		}
		tiers.peers[peer] = Math.max(kept ?? 0, inAnswered ?? 0, createdAt);
		delete tiers.answered[peer];
		return true;
	}
	tiers.answered[peer] = Math.max(inAnswered ?? 0, createdAt);
	let entries = Object.entries(tiers.answered);
	while (entries.length > maxAnswered) {
		let oldest = entries[0] as [string, number];
		for (const entry of entries) {
			if (entry[1] < oldest[1]) {
				oldest = entry;
			}
		}
		delete tiers.answered[oldest[0]];
		entries = Object.entries(tiers.answered);
	}
	return true;
}

/** Drop `peer` from either tier if its time is older than `newerThan`. True
 * when something was dropped. Mutates `tiers`. */
export function forgetInTiers(tiers: SightingTiers, peer: string, newerThan: number): boolean {
	let dropped = false;
	for (const tier of [tiers.peers, tiers.answered]) {
		const current = tier[peer];
		if (current !== undefined && newerThan > current) {
			delete tier[peer];
			dropped = true;
		}
	}
	return dropped;
}

/** Drop the keys with the oldest time until at most `max` are left. */
export function dropOldestKeys(keys: Map<string, LearnedKey>, max: number): void {
	while (keys.size > max) {
		let oldest: string | undefined;
		let oldestAt = Number.POSITIVE_INFINITY;
		for (const [peer, { at }] of keys) {
			if (at < oldestAt) {
				oldest = peer;
				oldestAt = at;
			}
		}
		if (oldest === undefined) {
			return;
		}
		keys.delete(oldest);
	}
}

/** How many inbound sightings (peers whose hybrid seal this agent opened but
 * has not sent to) are kept in memory. Past it, the oldest is dropped. */
export const HYBRID_INBOUND_SEEN_MAX = 4_096;

/**
 * Sightings kept in memory with a size limit. Max-merge like a store, but when
 * full the least recently recorded peer is dropped to make room. For sightings
 * that may be lost without harm to the persistent record: inbound sightings of
 * strangers, and the in-process copy kept in front of the store.
 */
export function createRecentSightings(max: number) {
	const seen = new Map<string, number>();
	return {
		get: (peer: string): number | undefined => seen.get(peer),
		record(peer: string, createdAt: number): void {
			if (!isSightingTime(createdAt)) {
				return;
			}
			const current = seen.get(peer);
			seen.delete(peer);
			seen.set(peer, Math.max(current ?? 0, createdAt));
			if (seen.size > max) {
				const oldest = seen.keys().next().value;
				if (oldest !== undefined) {
					seen.delete(oldest);
				}
			}
		},
		forget(peer: string, newerThan: number): void {
			const current = seen.get(peer);
			if (current !== undefined && newerThan > current) {
				seen.delete(peer);
			}
		},
	};
}

export type RecentSightings = ReturnType<typeof createRecentSightings>;

/**
 * Learned keys kept in memory with a size limit: replaced only by a key from a
 * newer message, and when full the least recently recorded peer is dropped.
 * For keys from strangers' messages, and the in-process copy of saved keys.
 */
export function createRecentKeys(max: number) {
	const keys = new Map<string, LearnedKey>();
	return {
		get: (peer: string): LearnedKey | undefined => keys.get(peer),
		record(peer: string, key: Uint8Array, at: number): void {
			const current = keys.get(peer);
			if (!isSightingTime(at) || (current !== undefined && current.at >= at)) {
				return;
			}
			keys.delete(peer);
			keys.set(peer, { key, at });
			if (keys.size > max) {
				const oldest = keys.keys().next().value;
				if (oldest !== undefined) {
					keys.delete(oldest);
				}
			}
		},
		forget(peer: string, newerThan: number): void {
			const current = keys.get(peer);
			if (current !== undefined && newerThan > current.at) {
				keys.delete(peer);
			}
		},
	};
}

export type RecentKeys = ReturnType<typeof createRecentKeys>;
