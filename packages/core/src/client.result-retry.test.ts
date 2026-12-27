import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgxClient, type TaskHandler } from "./client";
import {
	encodeTaskEnvelope,
	parseTaskEnvelope,
	type TaskEnvelope,
} from "./task";
import type { AgxIncomingMessage, AgxTransport } from "./transport";
import { TASK_CONTENT_TYPE } from "./wire";

// NOS-9 (S-N9-2). A task ran, but its result did not publish. The result used
// to be dropped: `sendResult`'s answer was ignored, so the requester waited
// until its own timeout for an answer that had already been worked out. Now the
// transport hands back a way to send the SAME signed message again, and the
// client uses it with back-off (1 s, 4 s, 16 s). It never asks the transport to
// sign a new one: a new signature is a new event id (the peer's seen store
// could not drop the copy) and, on Nostr, new proof of work.

const WORKER = "worker";
const CALLER = "caller";

type PublishResult = Awaited<ReturnType<AgxTransport["publishMessage"]>>;

function harness(opts: {
	/** What a publish of each status answers, before any resend. */
	firstPublish: (status: string) => PublishResult;
}) {
	const published: TaskEnvelope[] = [];
	let listener: ((msg: AgxIncomingMessage) => void | Promise<void>) | undefined;
	const log = {
		debug: vi.fn(),
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
	};
	const transport: AgxTransport = {
		whoami: () => WORKER,
		publishMessage: vi.fn(async (_to, message) => {
			const envelope = parseTaskEnvelope(message.text);
			if (envelope) published.push(envelope);
			const status = envelope?.t === "res" ? envelope.status : "other";
			return opts.firstPublish(status);
		}),
		publishReceipt: async () => ({ ok: true }),
		poll: async () => ({ messages: [], receipts: [], complete: true }),
		resolvePeer: async () => ({ relays: [], card: null }),
		onMessage: (handler) => {
			listener = handler;
		},
	};
	const client = new AgxClient({
		transport,
		authorize: "accept-all",
		logger: log,
	});
	const run = async (handler: TaskHandler, supportsWorking = false) => {
		client.handle("job", handler);
		await client.start({ pollIntervalMs: 0, advertise: false });
		void listener?.({
			from: CALLER,
			text: encodeTaskEnvelope({
				t: "req",
				taskId: "task-1",
				capability: "job",
				payload: {},
				...(supportsWorking ? { supportsWorking: true } : {}),
			}),
			contextId: "task-1",
			eventId: "in-1",
			messageId: "in-1",
			createdAt: Math.floor(Date.now() / 1000),
			subject: null,
			autoDepth: null,
			contentType: TASK_CONTENT_TYPE,
		});
		await vi.advanceTimersByTimeAsync(0);
	};
	const resultPublishes = () =>
		published.filter(
			(e) =>
				e.t === "res" && (e.status === "completed" || e.status === "failed"),
		).length;
	const notDeliveredLogs = () =>
		[...log.warn.mock.calls, ...log.error.mock.calls].filter(([message]) =>
			String(message).includes("ran but not delivered"),
		).length;
	return { client, run, published, resultPublishes, notDeliveredLogs };
}

/** A publish that failed after the message was signed: the transport offers
 * `republish`, which sends those same signed bytes again. */
function failedWithHandle(republish: () => Promise<{ ok: boolean }>): PublishResult {
	return { ok: false, eventId: "rumor-1", contextId: "task-1", republish };
}

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
});

describe("AgxClient resends a result that did not publish (NOS-9)", () => {
	it("resends the same signed result after 1 s and 4 s, and stops once it goes through", async () => {
		const republish = vi
			.fn<() => Promise<{ ok: boolean }>>()
			.mockResolvedValueOnce({ ok: false })
			.mockResolvedValueOnce({ ok: true });
		const h = harness({
			firstPublish: (status) =>
				status === "completed"
					? failedWithHandle(republish)
					: { ok: true, eventId: "x", contextId: "task-1" },
		});

		await h.run(async () => "done");
		expect(h.resultPublishes()).toBe(1);
		expect(republish).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(999);
		expect(republish).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(republish).toHaveBeenCalledTimes(1);

		await vi.advanceTimersByTimeAsync(4000);
		expect(republish).toHaveBeenCalledTimes(2);

		// It went through: no third resend, and nothing logged as lost.
		await vi.advanceTimersByTimeAsync(60_000);
		expect(republish).toHaveBeenCalledTimes(2);
		expect(h.notDeliveredLogs()).toBe(0);
		// Never a second signed result: the resends are the transport's handle.
		expect(h.resultPublishes()).toBe(1);
		await h.client.stop();
	});

	it("resends a failed result too, not only a completed one", async () => {
		const republish = vi.fn(async () => ({ ok: true }));
		const h = harness({
			firstPublish: (status) =>
				status === "failed"
					? failedWithHandle(republish)
					: { ok: true, eventId: "x", contextId: "task-1" },
		});

		await h.run(async () => {
			throw new Error("boom");
		});
		await vi.advanceTimersByTimeAsync(1000);

		expect(republish).toHaveBeenCalledTimes(1);
		expect(h.resultPublishes()).toBe(1);
		await h.client.stop();
	});

	it("gives up after three resends and logs 'ran but not delivered' once", async () => {
		const republish = vi.fn(async () => ({ ok: false }));
		const h = harness({
			firstPublish: (status) =>
				status === "completed"
					? failedWithHandle(republish)
					: { ok: true, eventId: "x", contextId: "task-1" },
		});

		await h.run(async () => "done");
		await vi.advanceTimersByTimeAsync(1000 + 4000 + 16_000);
		expect(republish).toHaveBeenCalledTimes(3);
		expect(h.notDeliveredLogs()).toBe(1);

		await vi.advanceTimersByTimeAsync(120_000);
		expect(republish).toHaveBeenCalledTimes(3);
		expect(h.notDeliveredLogs()).toBe(1);
		expect(h.resultPublishes()).toBe(1);
		await h.client.stop();
	});

	it("waits exactly 1 s, then 4 s, then 16 s before each resend", async () => {
		const republish = vi.fn(async () => ({ ok: false }));
		const h = harness({
			firstPublish: (status) =>
				status === "completed"
					? failedWithHandle(republish)
					: { ok: true, eventId: "x", contextId: "task-1" },
		});

		await h.run(async () => "done");

		for (const [index, wait] of [1000, 4000, 16_000].entries()) {
			await vi.advanceTimersByTimeAsync(wait - 1);
			expect(republish).toHaveBeenCalledTimes(index);
			await vi.advanceTimersByTimeAsync(1);
			expect(republish).toHaveBeenCalledTimes(index + 1);
		}
		await h.client.stop();
	});

	it("counts a resend that throws as a failed try", async () => {
		const republish = vi.fn(async (): Promise<{ ok: boolean }> => {
			throw new Error("socket closed");
		});
		const h = harness({
			firstPublish: (status) =>
				status === "completed"
					? failedWithHandle(republish)
					: { ok: true, eventId: "x", contextId: "task-1" },
		});

		await h.run(async () => "done");
		await vi.advanceTimersByTimeAsync(21_000);

		expect(republish).toHaveBeenCalledTimes(3);
		expect(h.notDeliveredLogs()).toBe(1);
		await h.client.stop();
	});

	it("logs 'ran but not delivered' at once when the transport offers no resend", async () => {
		const h = harness({
			firstPublish: (status) =>
				status === "completed"
					? { ok: false, eventId: "", contextId: "task-1" }
					: { ok: true, eventId: "x", contextId: "task-1" },
		});

		await h.run(async () => "done");

		expect(h.notDeliveredLogs()).toBe(1);
		expect(h.resultPublishes()).toBe(1);
		await h.client.stop();
	});

	it("never resends a `working` update", async () => {
		const workingRepublish = vi.fn(async () => ({ ok: false }));
		const h = harness({
			firstPublish: (status) =>
				status === "working"
					? failedWithHandle(workingRepublish)
					: { ok: true, eventId: "x", contextId: "task-1" },
		});

		await h.run(async (_task, ctx) => {
			await ctx.report("halfway");
			return "done";
		}, true);
		await vi.advanceTimersByTimeAsync(60_000);

		expect(h.published.some((e) => e.t === "res" && e.status === "working")).toBe(
			true,
		);
		expect(workingRepublish).not.toHaveBeenCalled();
		await h.client.stop();
	});

	it("stops resending when the client stops", async () => {
		const republish = vi.fn(async () => ({ ok: false }));
		const h = harness({
			firstPublish: (status) =>
				status === "completed"
					? failedWithHandle(republish)
					: { ok: true, eventId: "x", contextId: "task-1" },
		});

		await h.run(async () => "done");
		await vi.advanceTimersByTimeAsync(1000);
		expect(republish).toHaveBeenCalledTimes(1);

		await h.client.stop();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(republish).toHaveBeenCalledTimes(1);
	});
});
