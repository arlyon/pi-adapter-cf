import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ClientMessage, RunResult } from "./protocol.ts";

type Prompt = Extract<ClientMessage, { type: "prompt" }>;
type Record = { digest: string; result: RunResult };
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
		// A new DO cannot resume a prior incarnation's tool execution.
		if (record.result.status === "running" && this.active !== id)
			return { status: "interrupted" };
		return record.result;
	}

	async get(id: string): Promise<RunResult> {
		await this.admission;
		const record = await this.ctx.storage.get<Record>(key(requestId(id)));
		return record ? this.result(id, record) : { status: "not_found" };
	}

	submit(
		prompt: Prompt,
		busy: () => boolean,
		execute: () => Promise<AgentMessage[]>,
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
			const ids = (await storage.get<string[]>(indexKey)) ?? [];
			const result: RunResult = { status: "running" };
			await storage.put({
				[indexKey]: [...ids, id],
				[key(id)]: { digest, result },
			});
			this.active = id;
			this.ctx.waitUntil(this.finish(id, digest, execute));
			return result;
		});
		this.admission = task.then(
			() => undefined,
			() => undefined,
		);
		return task;
	}

	private async finish(
		id: string,
		digest: string,
		execute: () => Promise<AgentMessage[]>,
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
				const messages = await execute();
				const last = messages.at(-1);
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
			await storage.put(key(id), { digest, result });
		} finally {
			this.active = undefined;
		}
	}
}
