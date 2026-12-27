import { bodyLines, neutralizeControls, renderInboundLines } from "./inbound-lines.js";
import { shortNpub } from "./output.js";
import type { StoredMessage, ThreadSummary } from "./store/types.js";

export const HELD_SCHEMA = "agx.held/1";
export const THREADS_SCHEMA = "agx.threads/1";
export const THREAD_SCHEMA = "agx.thread/1";

export interface ThreadReport {
	schema: typeof THREAD_SCHEMA;
	contextId: string | null;
	contextIdWithheld: boolean;
	peer: string;
	subject: string | null;
	messages: StoredMessage[];
	/** Present once a receipt from `peer` has arrived: the time of the newest one. */
	lastSeenAt?: string;
}

export function buildThreadReport(
	contextId: string,
	messages: StoredMessage[],
	lastSeenAt: (peer: string) => string | null = () => null,
): ThreadReport {
	const first = messages[0];
	const seen = lastSeenAt(first?.peer ?? "");
	return {
		schema: THREAD_SCHEMA,
		contextId,
		contextIdWithheld: messages.some((m) => m.contextIdWithheld),
		peer: first?.peer ?? "",
		subject: messages.find((m) => m.subject !== null)?.subject ?? null,
		messages,
		...(seen === null ? {} : { lastSeenAt: seen }),
	};
}

/** Rows for `agx threads`: peer, subject, messages, unread, last, thread id. */
export function threadRows(threads: ThreadSummary[], fullIds: boolean): string[][] {
	return threads.map((t) => [
		fullIds ? t.peer : shortNpub(t.peer),
		t.subject === null ? "—" : neutralizeControls(t.subject),
		String(t.messages),
		String(t.unread),
		t.lastMessageAt,
		t.contextId ?? (t.contextIdWithheld ? "(withheld)" : "—"),
	]);
}

/** One message as `serve` prints it: RECV for what arrived, SENT for what went out. */
export function renderMessageLines(m: StoredMessage, fullIds: boolean): string[] {
	if (m.direction === "in") {
		return renderInboundLines({
			fromNpub: m.peer,
			allowed: true,
			subject: m.subject,
			contextId: m.contextId,
			text: m.text,
			allowedOnly: false,
			fullIds,
		});
	}
	const to = fullIds ? m.peer : shortNpub(m.peer);
	return [`SENT  to ${to}  ${m.deliveryStatus ?? ""}`.trimEnd(), ...bodyLines(m.text)];
}

/** A thread as `serve` prints it. */
export function renderThreadLines(report: ThreadReport, fullIds: boolean): string[] {
	const lines = report.messages.flatMap((m) => ["", ...renderMessageLines(m, fullIds)]);
	return report.lastSeenAt === undefined ? lines : [...lines, "", `last seen ${report.lastSeenAt}`];
}
