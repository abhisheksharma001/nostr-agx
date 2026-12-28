import { type AgxIncomingMessage, type AgxIncomingReceipt, type AgxLogger, type AgxTransport, TASK_CONTENT_TYPE } from "@nostr-agx/core";
import kleur from "kleur";
import { MAX_WRAP_BACKDATE_SEC } from "@nostr-agx/nostr";
import { effectiveProfile } from "./config.js";
import { neutralizeControls } from "./inbound-lines.js";
import { shortNpub } from "./output.js";
import { toDisplayNpub, toHexPubkey } from "./peer.js";
import type { MessageStore, OwedReadReceipt } from "./store/message-store.js";
import type { HoldResult, StoredMessage } from "./store/types.js";
import { renderMessageLines } from "./threads.js";

export const INBOX_SCHEMA = "agx.inbox/1";
export const INBOX_SUMMARY_SCHEMA = "agx.inbox.summary/1";

export interface InboxRelay {
	url: string;
	status: "ok" | "unreachable";
}

export interface InboxReceipt {
	from: string;
	ref: string;
	status: string;
	at: string;
}

export interface InboxHeld {
	from: string;
	count: number;
	firstSeenAt: string;
}

export interface InboxReport {
	schema: typeof INBOX_SCHEMA;
	fetchedAt: string;
	npub: string;
	relays: InboxRelay[];
	messages: StoredMessage[];
	held: InboxHeld[];
	receipts: InboxReceipt[];
	truncated: boolean;
	/** Present for `agx wait`; ordinary one-shot inbox output is unchanged. */
	timedOut?: boolean;
}

export interface InboxSummary {
	schema: typeof INBOX_SUMMARY_SCHEMA;
	/** Arrived in this pull. */
	new: number;
	/** Inbound messages not yet marked read, whenever they arrived. */
	unread: number;
	held: number;
	relays: { ok: number; unreachable: number };
	/** Present for `agx wait`; ordinary one-shot inbox output is unchanged. */
	timedOut?: boolean;
	/** Present, and `true`, only when another process held the profile lock: nothing was pulled. */
	pullHeldByAnotherProcess?: true;
}

/** ISO time for a unix-seconds value, or `fallback` when the value is not a time `Date` can hold. */
function isoFromSeconds(seconds: number, fallback: Date): string {
	const date = new Date(seconds * 1000);
	return Number.isNaN(date.getTime()) ? fallback.toISOString() : date.toISOString();
}

/** Slack for clock differences between sender and receiver. */
const CLOCK_SKEW_SEC = 120;

/**
 * The time to show. The sender's own claim is used only when it is a plausible
 * send time: the wrap is backdated by at most `MAX_WRAP_BACKDATE_SEC`, so the real
 * time lies shortly after the wrap's time and never in the future. Anything else
 * (a far-past or far-future claim) would reorder history or break the date, so the
 * transport time is used.
 */
function messageTime(msg: Pick<AgxIncomingMessage, "createdAt" | "sentAt">, now: Date): string {
	const claimed = msg.sentAt;
	const nowSec = Math.floor(now.getTime() / 1000);
	const plausible =
		claimed !== undefined &&
		Number.isInteger(claimed) &&
		claimed >= msg.createdAt - CLOCK_SKEW_SEC &&
		claimed <= Math.min(nowSec + CLOCK_SKEW_SEC, msg.createdAt + MAX_WRAP_BACKDATE_SEC + CLOCK_SKEW_SEC);
	return isoFromSeconds(plausible ? claimed : msg.createdAt, now);
}

/**
 * Tells the sender of a plain message that it arrived, if this profile opted in
 * with `readReceipts`. The setting is read at send time, so turning it off stops
 * a process that is already running, and a profile that cannot be read sends
 * nothing. Task traffic is left to the task path, which has its own receipt.
 * Best effort: the message is already stored, so a failure is not raised.
 */
export function deliveredReceiptSender(
	profileName: string,
	transport: Pick<AgxTransport, "publishReceipt">,
): (msg: AgxIncomingMessage) => Promise<void> {
	return async (msg) => {
		try {
			if (msg.contentType === TASK_CONTENT_TYPE || !effectiveProfile(profileName).readReceipts) {
				return;
			}
			await transport.publishReceipt(msg.from, {
				refEventId: msg.eventId,
				contextId: msg.contextId,
				status: "delivered",
			});
		} catch {
			// Nothing to undo; the sender's copy stays at `sent`.
		}
	};
}

/** When the peer was last seen, going by this receipt: its own send time, or the
 * earlier `readAt` a `read` receipt may carry (it can be sent some time later). */
function receiptSeenTime(incoming: AgxIncomingReceipt, now: Date): string {
	const sent = messageTime(incoming, now);
	const { status, readAt } = incoming.receipt;
	if (status !== "read" || readAt === undefined) {
		return sent;
	}
	const read = Date.parse(readAt);
	return read <= Date.parse(sent) + CLOCK_SKEW_SEC * 1000 ? new Date(read).toISOString() : sent;
}

/** Failed sends after which a queued `read` receipt is dropped. */
const MAX_RECEIPT_ATTEMPTS = 3;
/** Longest one call spends sending, so a relay that does not answer cannot hold up the poll. */
const RECEIPT_SEND_BUDGET_MS = 2_000;

/**
 * Starts `publish` and waits at most `ms` for it. `ok` is undefined when it is
 * still running; `sent` settles with how it ended.
 */
async function publishWithin(publish: () => Promise<{ ok: boolean }>, ms: number) {
	let timer: NodeJS.Timeout | undefined;
	const timedOut = new Promise<undefined>((resolve) => {
		timer = setTimeout(resolve, ms, undefined);
	});
	const sent = Promise.resolve()
		.then(publish)
		.then(
			(result) => result.ok,
			() => false,
		);
	try {
		return { ok: await Promise.race([sent, timedOut]), sent };
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Sends the queued `read` receipts. For the process that holds the profile lock
 * and has a connected transport. The setting and the allowlist are checked now,
 * not only when the message was marked: an entry that no longer passes is
 * dropped for good.
 *
 * Each entry leaves the queue, on disk, before it is published, so a crash loses
 * a receipt rather than sending it twice. A publish that fails puts it back,
 * until {@link MAX_RECEIPT_ATTEMPTS}; a slow one finishes in the background and
 * counts only if it then fails. A peer that will not parse is dropped at once.
 * What the time budget does not reach stays for the next run.
 */
export async function sendOwedReadReceipts(options: {
	profileName: string;
	store: MessageStore;
	transport: Pick<AgxTransport, "publishReceipt">;
	/** Hex pubkeys on the allowlist. */
	allowed: ReadonlySet<string>;
	logger?: AgxLogger;
}): Promise<void> {
	const { store, transport, allowed, logger } = options;
	const queued = store.owedReadReceipts();
	if (queued.length === 0) {
		return;
	}
	let on: boolean;
	try {
		on = effectiveProfile(options.profileName).readReceipts;
	} catch {
		return;
	}
	const deadline = Date.now() + RECEIPT_SEND_BUDGET_MS;
	for (const owed of queued) {
		if (Date.now() >= deadline) {
			return;
		}
		if (!store.takeReadReceipt(owed.id)) {
			continue;
		}
		store.flush();
		if (!on) {
			continue;
		}
		let to: string;
		try {
			to = toHexPubkey(owed.peer, "peer");
		} catch {
			logger?.debug?.(`read receipt for ${owed.id} dropped: unreadable peer`);
			continue;
		}
		if (!allowed.has(to)) {
			continue;
		}
		const { ok, sent } = await publishWithin(
			() =>
				transport.publishReceipt(to, {
					refEventId: owed.id,
					contextId: owed.contextId,
					status: "read",
					readAt: owed.readAt,
				}),
			deadline - Date.now(),
		);
		/** After a send that really failed: back in the queue, or given up. */
		const retry = (requeue: (next: OwedReadReceipt) => void) => {
			const attempts = (owed.attempts ?? 0) + 1;
			if (attempts >= MAX_RECEIPT_ATTEMPTS) {
				logger?.debug?.(`read receipt for ${owed.id} dropped after ${attempts} failed sends`);
				return;
			}
			requeue({ ...owed, attempts });
		};
		if (ok === false) {
			retry((next) => {
				store.oweReadReceipt(next);
				store.flush();
			});
		} else if (ok === undefined) {
			// Still running, and out of the queue until it ends, so never sent twice at once.
			void sent.then((late) => {
				if (late) {
					return;
				}
				try {
					retry((next) => store.requeueReadReceipt(next));
				} catch {
					// The receipt is lost; nothing else depends on it.
				}
			});
		}
	}
}

/**
 * Sorts what a poll delivers into the store. Nothing here replies or runs a
 * task: a sender on the allowlist is stored, anyone else is held with their text.
 */
export function createCollector(options: {
	store: MessageStore;
	/** Hex pubkeys on the profile allowlist. */
	allowed: ReadonlySet<string>;
	now?: () => Date;
	/** See {@link deliveredReceiptSender}. Used only by `acknowledge`. */
	sendDelivered?: (msg: AgxIncomingMessage) => Promise<void>;
	/** Called when a message could not be stored; the error is then rethrown so the core retries it. */
	onError?: (error: unknown, msg: AgxIncomingMessage) => void;
}) {
	const now = options.now ?? (() => new Date());
	const stored: StoredMessage[] = [];
	const heldNow = new Set<string>();
	const receipts: InboxReceipt[] = [];
	/** Stored by this run and not acknowledged yet. Held senders never get in. */
	const unacknowledged = new WeakSet<AgxIncomingMessage>();

	function sort(msg: AgxIncomingMessage): HoldResult | "stored" {
		const peer = toDisplayNpub(msg.from);
		const input = {
			id: msg.eventId,
			peer,
			subject: msg.subject ?? null,
			contextId: msg.contextId ?? null,
			text: msg.text,
			at: messageTime(msg, now()),
		};
		if (options.allowed.has(msg.from)) {
			if (options.store.addInbound(input)) {
				unacknowledged.add(msg);
				if (msg.contentType === TASK_CONTENT_TYPE) {
					options.store.noteTaskMessage(input.id);
				}
				const saved = options.store.listMessages().find((m) => m.id === msg.eventId);
				if (saved) {
					stored.push(saved);
				}
			}
			return "stored";
		}
		const result = options.store.hold(peer, input);
		if (result === "kept" || result === "capped") {
			heldNow.add(peer);
		}
		if (result === "kept" && msg.contentType === TASK_CONTENT_TYPE) {
			options.store.noteTaskMessage(input.id);
		}
		return result;
	}

	return {
		/** What became of the message: stored, or the outcome of holding it. */
		onMessage(msg: AgxIncomingMessage): HoldResult | "stored" {
			try {
				return sort(msg);
			} catch (error) {
				options.onError?.(error, msg);
				throw error;
			}
		},
		/**
		 * Call after `onMessage`. Sends a `delivered` receipt only if that call
		 * newly stored the message, so never for a held sender or a repeat.
		 */
		async acknowledge(msg: AgxIncomingMessage): Promise<void> {
			if (unacknowledged.delete(msg)) {
				await options.sendDelivered?.(msg);
			}
		},
		/**
		 * A receipt counts only from the peer the message was sent to (anyone who knows an
		 * event id could otherwise mark it delivered), or from an allowed sender. Returns
		 * whether it counted, so a caller that prints receipts can print only those.
		 */
		onReceipt(receipt: AgxIncomingReceipt): boolean {
			const from = toDisplayNpub(receipt.from);
			const ref = receipt.receipt.refEventId;
			const matched = options.store.setDeliveryStatus(ref, receipt.receipt.status, from);
			if (!matched && !options.allowed.has(receipt.from)) {
				return false;
			}
			options.store.recordSeen(from, receiptSeenTime(receipt, now()));
			receipts.push({
				from,
				ref,
				status: receipt.receipt.status,
				at: isoFromSeconds(receipt.createdAt, now()),
			});
			return true;
		},
		/** Messages stored by this run, oldest first. */
		get messages(): StoredMessage[] {
			return stored;
		},
		/** Senders that were held (or counted past the cap) by this run. */
		get heldNow(): ReadonlySet<string> {
			return heldNow;
		},
		get receipts(): InboxReceipt[] {
			return receipts;
		},
	};
}

export function heldList(store: MessageStore): InboxHeld[] {
	return store.listHeld().map((h) => ({ from: h.npub, count: h.count, firstSeenAt: h.firstSeenAt }));
}

export function summarize(report: InboxReport, newCount: number, unreadCount: number): InboxSummary {
	return {
		schema: INBOX_SUMMARY_SCHEMA,
		new: newCount,
		unread: unreadCount,
		held: report.held.length,
		relays: {
			ok: report.relays.filter((r) => r.status === "ok").length,
			unreachable: report.relays.filter((r) => r.status === "unreachable").length,
		},
		...(report.timedOut === undefined ? {} : { timedOut: report.timedOut }),
	};
}

/**
 * What `agx inbox --summary` prints while another process holds the profile lock
 * and so does the pulling: the counts already in the store, nothing new, and no
 * relay contacted (so none is counted as reachable or not).
 */
export function storeSummary(store: MessageStore): InboxSummary {
	return {
		schema: INBOX_SUMMARY_SCHEMA,
		new: 0,
		unread: store.listMessages({ direction: "in", unreadOnly: true }).length,
		held: store.listHeld().length,
		relays: { ok: 0, unreachable: 0 },
		pullHeldByAnotherProcess: true,
	};
}

/** `3 new · 5 unread · 1 held`, with `· 1 relay unreachable` when some relays failed. */
export function summaryLine(summary: InboxSummary): string {
	const parts = [`${summary.new} new`, `${summary.unread} unread`, `${summary.held} held`];
	const down = summary.relays.unreachable;
	if (down > 0) {
		parts.push(`${down} ${down === 1 ? "relay" : "relays"} unreachable`);
	}
	if (summary.pullHeldByAnotherProcess === true) {
		parts.push("pull held by another process");
	}
	if (summary.timedOut === true) {
		parts.push("timed out");
	}
	return parts.join(" · ");
}

/** Human output: the `serve` line formats, then the summary. */
export function renderInboxLines(
	report: InboxReport,
	options: { fullIds: boolean; heldNow: ReadonlySet<string>; newCount: number; unreadCount: number },
): string[] {
	const lines: string[] = [];
	for (const m of report.messages) {
		lines.push("");
		lines.push(...renderMessageLines(m, options.fullIds));
	}
	for (const h of report.held) {
		if (!options.heldNow.has(h.from)) {
			continue;
		}
		lines.push("");
		lines.push(
			`${kleur.yellow("HOLD ")} from ${options.fullIds ? h.from : shortNpub(h.from)} — not on the allowlist; ${h.count} message${h.count === 1 ? "" : "s"} kept for your decision (text not shown here)`,
		);
		lines.push(kleur.dim(`       decide: agx held allow ${h.from}  |  agx held ignore ${h.from}  |  agx held block ${h.from}`));
	}
	for (const r of report.receipts) {
		lines.push(
			`${kleur.green("ACK  ")} from ${options.fullIds ? r.from : shortNpub(r.from)}  ${kleur.dim(`ref ${neutralizeControls(r.ref.slice(0, 8))}  ${neutralizeControls(r.status)}`)}`,
		);
	}
	lines.push("");
	lines.push(summaryLine(summarize(report, options.newCount, options.unreadCount)));
	return lines;
}
