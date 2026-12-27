import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { buildExchangePayload, buildReceiptPayload } from "@nostr-agx/core";
import {
	type Event,
	finalizeEvent,
	generateSecretKey,
	getPublicKey,
	nip44,
} from "nostr-tools";
import {
	__loadNodeSha256ForTests,
	__mineWrapForTests,
	AGX_POW_BITS,
} from "../../giftwrap";
import {
	GIFT_WRAP_KIND,
	MESSAGE_KIND,
	RECEIPT_KIND,
	SEAL_KIND,
} from "../../kinds";

/**
 * One gift wrap per receive rule. Each invalid vector is valid in every way but
 * one: whatever is changed is changed BEFORE the ids, signatures and NIP-44
 * layers above it are computed, so only the named rule has a reason to refuse
 * it. All keys are made when the tests run.
 */

export const meSecret = generateSecretKey();
export const ME = getPublicKey(meSecret);
const senderSecret = generateSecretKey();
const SENDER = getPublicKey(senderSecret);
const OTHER = getPublicKey(generateSecretKey());

export const NOW = Math.floor(Date.now() / 1000);
const DAY = 24 * 60 * 60;
/** The poll cursor the vectors are written against. Older than the live
 * listener's accept window, so the two age rules can be broken separately. */
export const POLL_SINCE = NOW - 4 * DAY;

interface Rumor {
	id: string;
	pubkey: string;
	created_at: number;
	kind: number;
	tags: unknown[][];
	content: string;
}

interface Breaks {
	rumor?: Partial<Omit<Rumor, "id">>;
	/** Replace the rumor's id after it was hashed. */
	rumorId?: string;
	sealKind?: number;
	sealSig?: boolean;
	wrapKind?: number;
	wrapCreatedAt?: number;
	wrapTo?: string;
	expiration?: number;
	wrapSig?: boolean;
	/** Mine the wrap to this many bits and no more than the floor allows. */
	underFloorBits?: number;
}

/** NIP-01 id, computed here so that even a badly shaped rumor has a correct one
 * (`getEventHash` refuses to hash it). */
function hashOf(r: Omit<Rumor, "id">): string {
	const serialized = JSON.stringify([
		0,
		r.pubkey,
		r.created_at,
		r.kind,
		r.tags,
		r.content,
	]);
	return bytesToHex(sha256(new TextEncoder().encode(serialized)));
}

/** As it comes off the wire: plain JSON, so nothing carries the "already
 * verified" mark `finalizeEvent` leaves on its result. */
function plain(event: Event): Event {
	return JSON.parse(JSON.stringify(event)) as Event;
}

function badSignature(event: Event): Event {
	const first = event.sig[0] === "0" ? "1" : "0";
	return { ...event, sig: first + event.sig.slice(1) };
}

function messageContent(): string {
	return JSON.stringify(
		buildExchangePayload({
			text: "hello",
			subject: null,
			contextId: "ctx",
			messageId: "msg",
			role: "user",
		}),
	);
}

/** Node's native SHA-256, as `wrapRumor` uses, so that mining stays quick. */
const newHash = (await __loadNodeSha256ForTests()) ?? undefined;

/** Whether a hex id starts with at least `bits` zero bits. */
function meetsBits(id: string, bits: number): boolean {
	return BigInt(`0x${id}`) >> BigInt(256 - bits) === 0n;
}

export function buildWrap(breaks: Breaks = {}): Event {
	const unsigned = {
		pubkey: SENDER,
		created_at: NOW,
		kind: MESSAGE_KIND,
		tags: [["p", ME]] as unknown[][],
		content: messageContent(),
		...breaks.rumor,
	};
	const rumor: Rumor = { ...unsigned, id: breaks.rumorId ?? hashOf(unsigned) };

	let seal = plain(
		finalizeEvent(
			{
				kind: breaks.sealKind ?? SEAL_KIND,
				created_at: NOW - 60,
				tags: [],
				content: nip44.encrypt(
					JSON.stringify(rumor),
					nip44.getConversationKey(senderSecret, ME),
				),
			},
			senderSecret,
		),
	);
	if (breaks.sealSig) {
		seal = badSignature(seal);
	}

	const ephemeral = generateSecretKey();
	const createdAt = breaks.wrapCreatedAt ?? NOW - 60;
	const template = {
		kind: breaks.wrapKind ?? GIFT_WRAP_KIND,
		created_at: createdAt,
		tags: [
			["p", breaks.wrapTo ?? ME],
			["expiration", String(breaks.expiration ?? NOW + 3600)],
		],
		content: nip44.encrypt(
			JSON.stringify(seal),
			nip44.getConversationKey(ephemeral, ME),
		),
	};
	// Every wrap carries the proof of work a real sender owes, so that only the
	// named rule has a reason to refuse it.
	const bits = breaks.underFloorBits ?? AGX_POW_BITS;
	let wrap: Event;
	do {
		const { pubkey: _, ...mined } = __mineWrapForTests(
			template,
			getPublicKey(ephemeral),
			bits,
			newHash,
		);
		wrap = plain(finalizeEvent(mined, ephemeral));
		// Mining to 11 bits lands on 12 or more half the time. Mining is
		// deterministic, so change the template before trying again.
		template.created_at -= 1;
	} while (breaks.underFloorBits && meetsBits(wrap.id, AGX_POW_BITS));
	return breaks.wrapSig ? badSignature(wrap) : wrap;
}

function receiptContent(): string {
	return JSON.stringify(
		buildReceiptPayload({
			refEventId: "0".repeat(64),
			contextId: "ctx",
			status: "delivered",
		}),
	);
}

const receiptRumor = (content: string) => ({
	kind: RECEIPT_KIND,
	tags: [
		["p", ME],
		["e", "0".repeat(64)],
	],
	content,
});

/**
 * What one path must do with a vector:
 *  - "deliver": handed to the host exactly once;
 *  - "discard": not delivered, and reported as discarded (the host records it
 *    as seen), which is the designed end for a wrap that will never be accepted;
 *  - "ignore": not delivered and NOT reported, so nothing reaches the seen store;
 *  - `na`: the rule does not exist on this path, so there is nothing to assert;
 *  - `gap`: the rule applies to this path but the path does not enforce it
 *    itself. The test asserts what happens TODAY (delivered), so it fails, and
 *    this cell must be updated, when the check is added.
 */
export type Expected =
	| "deliver"
	| "discard"
	| "ignore"
	| { na: string }
	| { gap: string };

export interface Vector {
	name: string;
	build: () => Event;
	direct: Expected;
	poll: Expected;
	listen: Expected;
	/** The genuine wrap that shares the forged vector's id. */
	twin?: "before" | "after";
}

const NO_WRAP_SIG = {
	na: "unwrapRumor takes the wrap signature as already checked by the relay pool",
};
const NO_EXPIRY = { na: "unwrapRumor does not read the expiration" };
const NO_ROUTING = { na: "unwrapRumor does not route or parse the payload" };

/** A forged wrap and the genuine one it copies the id of. */
export function forgedPair(forge: (genuine: Event) => Event): {
	forged: Event;
	genuine: Event;
} {
	const genuine = buildWrap();
	return { forged: forge(genuine), genuine };
}

export const forgeSignature = badSignature;
/** Same id and signature, other content: caught only by re-hashing. */
export const forgeContent = (genuine: Event): Event => ({
	...genuine,
	content: buildWrap().content,
});

/** Same id and signature as the genuine wrap, but claiming to have expired and
 * carrying content that does not decrypt. A path that judges expiry or content
 * before the signature would record the genuine wrap's id as seen (#166). */
export const forgeExpired = (genuine: Event): Event => ({
	...genuine,
	tags: [
		["p", ME],
		["expiration", String(NOW - 1)],
	],
	content: buildWrap().content,
});

function all(expected: Expected) {
	return { direct: expected, poll: expected, listen: expected };
}

export const VECTORS: Vector[] = [
	{ name: "valid message", build: () => buildWrap(), ...all("deliver") },
	{
		name: "valid receipt",
		build: () => buildWrap({ rumor: receiptRumor(receiptContent()) }),
		...all("deliver"),
	},
	{
		name: "R1 wrap kind is not 1059",
		build: () => buildWrap({ wrapKind: 1 }),
		direct: "discard",
		// pollInbox drops it before the transport sees it.
		poll: "ignore",
		listen: "discard",
	},
	{
		name: "R2 wrap p tag names someone else",
		build: () => buildWrap({ wrapTo: OTHER }),
		direct: { na: "unwrapRumor does not read the wrap's tags" },
		poll: "ignore",
		listen: {
			gap: "listenEvents has no wrap p-tag check of its own; it relies on nostr-tools' matchFilters",
		},
	},
	{
		name: "R3 seal kind is not 13",
		build: () => buildWrap({ sealKind: 14 }),
		...all("discard"),
	},
	{
		name: "R4 seal signature is wrong",
		build: () => buildWrap({ sealSig: true }),
		...all("discard"),
	},
	{
		name: "R6 rumor tag holds a number",
		build: () => buildWrap({ rumor: { tags: [["p", ME], ["x", 5]] } }),
		...all("discard"),
	},
	{
		name: "R7 rumor pubkey is not the seal pubkey",
		build: () => buildWrap({ rumor: { pubkey: OTHER } }),
		...all("discard"),
	},
	{
		name: "R8 rumor id is not its hash",
		build: () => buildWrap({ rumorId: "1".repeat(64) }),
		...all("discard"),
	},
	{
		name: "R9 rumor p tag names someone else",
		build: () => buildWrap({ rumor: { tags: [["p", OTHER]] } }),
		...all("discard"),
	},
	{
		name: "R10 wrap expiration is past",
		build: () => buildWrap({ expiration: NOW - 1 }),
		direct: NO_EXPIRY,
		poll: "discard",
		listen: "discard",
	},
	{
		name: "R-PoW: below floor is dropped",
		build: () => buildWrap({ underFloorBits: AGX_POW_BITS - 1 }),
		direct: {
			na: "unwrapRumor does not count proof of work; the pool and transport do",
		},
		poll: { gap: "no receiver proof-of-work floor until S-N12-1 merges" },
		listen: { gap: "no receiver proof-of-work floor until S-N12-1 merges" },
	},
	{
		name: "S1 wrap is older than the poll cursor",
		build: () => buildWrap({ wrapCreatedAt: POLL_SINCE - DAY }),
		direct: { na: "unwrapRumor does not judge age" },
		poll: "ignore",
		listen: { na: "the live accept window covers it; see A1" },
	},
	{
		name: "A1 wrap is older than the live accept window",
		build: () => buildWrap({ wrapCreatedAt: NOW - 3 * DAY }),
		direct: { na: "unwrapRumor does not judge age" },
		poll: { na: "the poll's window is the caller's cursor; see S1" },
		listen: "ignore",
	},
	{
		name: "P1 message payload under another rumor kind",
		build: () => buildWrap({ rumor: { kind: 1 } }),
		direct: NO_ROUTING,
		poll: "discard",
		listen: "discard",
	},
	{
		name: "P1 receipt payload under another rumor kind",
		build: () =>
			buildWrap({ rumor: { ...receiptRumor(receiptContent()), kind: 1 } }),
		direct: NO_ROUTING,
		poll: "discard",
		listen: "discard",
	},
	{
		name: "P2 message payload does not parse",
		build: () => buildWrap({ rumor: { content: "{}" } }),
		direct: NO_ROUTING,
		poll: "discard",
		listen: "discard",
	},
	{
		name: "P3 receipt payload does not parse",
		build: () => buildWrap({ rumor: receiptRumor("{}") }),
		direct: NO_ROUTING,
		poll: "discard",
		listen: "discard",
	},
];

/** Forged copies of a genuine wrap's id: the seen store must not hear of them,
 * or the genuine wrap is skipped for good (#166). */
export const FORGERIES: {
	name: string;
	forge: (genuine: Event) => Event;
	order: "forged first" | "genuine first";
	direct: { na: string };
}[] = [
	{
		name: "R0 wrap signature is wrong",
		forge: forgeSignature,
		order: "forged first",
		direct: NO_WRAP_SIG,
	},
	{
		name: "R0 spoofed past expiration under a genuine id",
		forge: forgeExpired,
		order: "forged first",
		direct: NO_WRAP_SIG,
	},
	{
		name: "R0b content changed under an id already verified",
		forge: forgeContent,
		order: "genuine first",
		direct: NO_WRAP_SIG,
	},
];
