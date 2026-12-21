import type { ClientMessage, RunResult } from "./protocol.ts";
import {
	due,
	type Execute,
	queued,
	type Recovery,
	type Retry,
	reschedule,
	retryAt,
	versionCheck,
} from "./recovery.ts";

type Prompt = Extract<ClientMessage, { type: "prompt" }>;
type Record = { digest: string; result: RunResult; retry?: Retry };
const queueKey = "runs:pending";
const indexKey = "runs:index";
const key = (id: string) => `runs:request:${id}`;
const capacity = 64;

export class RunError extends Error {
	readonly code: "INVALID_REQUEST" | "CONFLICT" | "BUSY";
	constructor(code: RunError["code"]) {
		super(code);
		this.code = code;
	}
}

export function requestId(value: unknown): string {
	if (typeof value !== "string" || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(value)) {
		throw new RunError("INVALID_REQUEST");
	}
	return value;
}

async function fingerprint({ text, images = [] }: Prompt) {
	if (
		typeof text !== "string" ||
		!Array.isArray(images) ||
		images.some(
			(image) =>
				image?.type !== "image" ||
				typeof image.mimeType !== "string" ||
				typeof image.data !== "string",
		)
	) {
		throw new RunError("INVALID_REQUEST");
	}
	const input = JSON.stringify([text, images.map((i) => [i.mimeType, i.data])]);
	return Array.from(
		new Uint8Array(
			await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input)),
		),
	).join(".");
}

// Only the newly admitted HTTP request observes deltas. A duplicate still gets
// the ordinary keyed result, never another execution or a different run's events.
export class LiveRun {
	private controller?: ReadableStreamDefaultController<Uint8Array>;
	private readonly encoder = new TextEncoder();
	private readonly body = new ReadableStream<Uint8Array>(
		{
			start: (controller) => {
				this.controller = controller;
			},
			cancel: () => {
				this.controller = undefined;
			},
		},
		new ByteLengthQueuingStrategy({ highWaterMark: 65536 }),
	);
	private started = false;
	private write(value: unknown) {
		const controller = this.controller;
		if (!controller) return;
		if ((controller.desiredSize ?? 0) <= 0) {
			this.close();
			return;
		}
		controller.enqueue(this.encoder.encode(`${JSON.stringify(value)}\n`));
	}
	private close() {
		this.controller?.close();
		this.controller = undefined;
	}
	start(completion: Promise<void>, read: () => Promise<RunResult>) {
		this.started = true;
		this.write({ status: "running" });
		void completion
			.then(read)
			.then((result) => {
				if (result.status === "completed") {
					const content = result.messages.flatMap((message) =>
						message.role === "assistant"
							? message.content.flatMap((part) =>
									part.type === "text"
										? [{ type: "text", text: part.text }]
										: [],
								)
							: [],
					);
					this.write({
						status: "completed",
						messages: [{ role: "assistant", content }],
					});
				} else this.write(result);
			})
			.catch(() => this.write({ status: "interrupted" }))
			.finally(() => this.close());
	}
	step() {
		this.write({ step: "tool" });
	}
	delta(delta: string) {
		if (delta) this.write({ delta });
	}
	response(result: RunResult) {
		if (!this.started) {
			this.close();
			return Response.json(result);
		}
		return new Response(this.body, {
			headers: {
				"Content-Type": "application/x-ndjson",
				"Cache-Control": "no-store, no-transform",
			},
		});
	}
}

// One instance per session DO. Serialize admission, never the model call: a
// duplicate must be able to inspect a live run without waiting for completion.
export class Runs {
	private admission = Promise.resolve();
	private active?: string;
	private readonly ctx: DurableObjectState;
	constructor(ctx: DurableObjectState) {
		this.ctx = ctx;
	}

	get busy() {
		return this.active !== undefined;
	}

	private result(id: string, record: Record): RunResult {
		if (record.retry)
			return {
				status: "running",
				retryAfterMs: Math.max(1000, retryAt(record.retry) - Date.now()),
			};
		// A new DO cannot resume a prior incarnation's tool execution.
		if (record.result.status === "running" && this.active !== id)
			return { status: "interrupted" };
		return record.result;
	}

	async get(id: string, text?: string): Promise<RunResult> {
		await this.admission;
		const record = await this.ctx.storage.get<Record>(key(requestId(id)));
		if (
			record &&
			text !== undefined &&
			record.digest !== (await fingerprint({ type: "prompt", text }))
		)
			throw new RunError("CONFLICT");
		return record ? this.result(id, record) : { status: "not_found" };
	}

	submit(
		prompt: Prompt,
		busy: () => boolean,
		execute: Execute,
		live?: LiveRun,
		recovery?: Recovery,
	): Promise<RunResult> {
		const task = this.admission.then(async (): Promise<RunResult> => {
			const id = requestId(prompt.requestId);
			const digest = await fingerprint(prompt);
			const storage = this.ctx.storage;
			const existing = await storage.get<Record>(key(id));
			if (existing) {
				if (existing.digest !== digest) throw new RunError("CONFLICT");
				return this.result(id, existing);
			}
			if (this.busy || busy()) throw new RunError("BUSY");
			const retry =
				recovery && !prompt.images?.length
					? queued(prompt.text, recovery.reference)
					: undefined;
			if (
				retry &&
				(!recovery?.version ||
					recovery.version.length > 128 ||
					!retry.reference ||
					retry.reference.length > 2048 ||
					new TextEncoder().encode(prompt.text).length > 64000)
			)
				throw new RunError("INVALID_REQUEST");
			const queue = (await storage.get<string[]>(queueKey)) ?? [];
			if (queue.length && (!retry || queue.length >= capacity))
				throw new RunError("BUSY");
			const ids = (await storage.get<string[]>(indexKey)) ?? [];
			const result: RunResult = { status: "running" };
			if (queue.length) {
				const record = { digest, result, retry };
				await storage.put({
					[indexKey]: [...ids, id],
					[key(id)]: record,
					[queueKey]: [...queue, id],
				});
				return this.result(id, record);
			}
			await storage.put({
				[indexKey]: [...ids, id],
				[key(id)]: { digest, result },
			});
			this.active = id;
			const completion = this.finish(
				id,
				digest,
				execute,
				retry,
				recovery?.version,
			);
			live?.start(completion, () => this.get(id));
			this.ctx.waitUntil(completion);
			return result;
		});
		this.admission = task.then(
			() => undefined,
			() => undefined,
		);
		return task;
	}

	async wakeBefore(when: number) {
		const storage = this.ctx.storage;
		const alarm = await storage.getAlarm();
		if (alarm === null || alarm > when) await storage.setAlarm(when);
	}

	private async settle(id: string, record: Record) {
		const storage = this.ctx.storage;
		const queue = (await storage.get<string[]>(queueKey)) ?? [];
		if (queue[0] === id) queue.shift();
		if (record.retry) {
			queue.unshift(id);
			await this.wakeBefore(retryAt(record.retry));
		} else if (queue.length) await this.wakeBefore(Date.now() + 1);
		await storage.put({ [key(id)]: record, [queueKey]: queue });
	}

	async recover(
		version: string,
		busy: () => boolean,
		authorize: (
			ref: string,
			id: string,
			text: string,
		) => Promise<Execute | null>,
	) {
		const task = this.admission.then(async () => {
			const storage = this.ctx.storage;
			const [id] = (await storage.get<string[]>(queueKey)) ?? [];
			if (!id) return;
			const record = await storage.get<Record>(key(id));
			if (!record) throw new Error("Missing queued run");
			const { retry, digest } = record;
			if (this.busy || busy()) {
				await this.wakeBefore(Date.now() + 5000);
				return;
			}
			if (!retry || retry.expires <= Date.now()) {
				await this.settle(id, {
					digest,
					result: retry
						? { status: "failed", error: "Recovery expired" }
						: { status: "interrupted" },
				});
				return;
			}
			if (!due(retry, version)) {
				await this.wakeBefore(
					retry.versions.at(-1) === version
						? retryAt(retry)
						: Math.min(retry.expires, Date.now() + versionCheck),
				);
				return;
			}
			// Leave a watchdog before reauthorization. Once admitted, remove the
			// retry input atomically. A crash then means interrupted, not rerun.
			await this.wakeBefore(Math.min(retry.expires, Date.now() + versionCheck));
			let execute: Execute | null;
			try {
				execute = await authorize(retry.reference, id, retry.text);
			} catch {
				return;
			}
			if (!execute || retry.expires <= Date.now()) {
				await this.settle(id, {
					digest,
					result: { status: "failed", error: "Recovery refused" },
				});
				return;
			}
			await storage.put(key(id), { digest, result: { status: "running" } });
			this.active = id;
			return { completion: this.finish(id, digest, execute, retry, version) };
		});
		this.admission = task.then(
			() => undefined,
			() => undefined,
		);
		await (await task)?.completion;
	}

	private async finish(
		id: string,
		digest: string,
		execute: Execute,
		retry?: Retry,
		version?: string,
	) {
		try {
			const storage = this.ctx.storage;
			const ids = await storage.get<string[]>(indexKey);
			if (ids && ids.length > capacity) {
				await storage.delete(ids.slice(0, -capacity).map(key));
				await storage.put(indexKey, ids.slice(-capacity));
			}
			let result: RunResult;
			try {
				const attempt = { toolStarted: false };
				const messages = await execute(attempt);
				const last = messages.at(-1);
				if (retry && version && reschedule(last, attempt, retry, version)) {
					await this.settle(id, {
						digest,
						result: { status: "running" },
						retry,
					});
					return;
				}
				if (
					last?.role !== "assistant" ||
					last.stopReason === "error" ||
					last.stopReason === "aborted"
				) {
					result = { status: "failed", error: "Prompt failed" };
				} else {
					// Never cache tool results, reasoning, or user uploads for replay.
					const reply = {
						...last,
						content: last.content.filter((part) => part.type === "text"),
					};
					result = { status: "completed", messages: [reply] };
					if (
						new TextEncoder().encode(JSON.stringify(result)).length > 60_000
					) {
						result = { status: "failed", error: "Reply exceeds replay limit" };
					}
				}
			} catch {
				result = { status: "failed", error: "Prompt failed" };
			}
			await this.settle(id, { digest, result });
		} finally {
			this.active = undefined;
		}
	}
}
