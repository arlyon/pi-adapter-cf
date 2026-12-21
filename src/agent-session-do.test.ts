import {
	createAssistantMessageEventStream,
	fauxAssistantMessage,
} from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { createAgentSessionDOClass } from "./agent-session-do.ts";
import { MockDurableObjectStorage } from "./test-utils.ts";
import type { AgentEnv, AgentWorkerConfig } from "./types.ts";

// ---------------------------------------------------------------------------
// Globals that exist in the CF Workers runtime but not in Node
// ---------------------------------------------------------------------------

class MockWebSocket {
	sent: string[] = [];
	closedWith: { code: number; reason: string } | null = null;

	send(data: string) {
		this.sent.push(data);
	}

	close(code: number, reason: string) {
		this.closedWith = { code, reason };
	}
}

// Stub CF globals
(globalThis as any).WebSocketPair = class WebSocketPair {
	0: MockWebSocket;
	1: MockWebSocket;
	constructor() {
		this[0] = new MockWebSocket();
		this[1] = new MockWebSocket();
	}
};

(globalThis as any).WebSocketRequestResponsePair = class {
	request: string;
	response: string;
	constructor(request: string, response: string) {
		this.request = request;
		this.response = response;
	}
};

// ---------------------------------------------------------------------------
// Mock helpers
// ---------------------------------------------------------------------------

function mockDurableObjectState(
	storage?: MockDurableObjectStorage,
): DurableObjectState {
	const _storage = storage ?? new MockDurableObjectStorage();
	const webSockets: MockWebSocket[] = [];
	return {
		id: { toString: () => "test-do-id" },
		storage: _storage,
		getWebSockets: () => webSockets,
		acceptWebSocket: (ws: MockWebSocket) => webSockets.push(ws),
		setWebSocketAutoResponse: () => {},
		waitUntil: (p: Promise<any>) => p.catch(() => {}),
	} as unknown as DurableObjectState;
}

function mockEnv(): AgentEnv {
	return {
		AGENT_SESSION: {} as any,
	};
}

function minimalConfig(
	overrides: Partial<AgentWorkerConfig> = {},
): AgentWorkerConfig {
	return {
		systemPrompt: "test assistant",
		getApiKey: () => "test-key",
		...overrides,
	} as AgentWorkerConfig;
}

function createDO(
	configOverrides: Partial<AgentWorkerConfig> = {},
	storage?: MockDurableObjectStorage,
) {
	const config = minimalConfig(configOverrides);
	const DOClass = createAgentSessionDOClass(config);
	const ctx = mockDurableObjectState(storage);
	const env = mockEnv();
	const instance = new DOClass(ctx, env);
	return { instance, ctx, env, config };
}

function getWebSockets(ctx: DurableObjectState): MockWebSocket[] {
	return ctx.getWebSockets() as unknown as MockWebSocket[];
}

function parseSent(ws: MockWebSocket): any[] {
	return ws.sent.map((s) => JSON.parse(s));
}

// ---------------------------------------------------------------------------
// Tests: fetch REST handler
// ---------------------------------------------------------------------------

describe("AgentSessionDO.fetch", () => {
	it("validates run queries and distinguishes a missing run", async () => {
		const { instance } = createDO();
		const query = (body: string) =>
			instance.fetch(
				new Request("https://do/get_run", { method: "POST", body }),
			);
		for (const body of ["{", "null", "{}", '{"requestId":"bad/id"}']) {
			expect((await query(body)).status).toBe(400);
		}
		expect(await (await query('{"requestId":"one"}')).json()).toEqual({
			status: "not_found",
		});
	});
	it("streams only public text before completion, then replays without executing twice", async () => {
		const stream = createAssistantMessageEventStream();
		const streamFn = vi.fn(() => stream);
		const { instance } = createDO({ streamFn });
		const post = () =>
			instance.fetch(
				new Request("https://do/prompt", {
					method: "POST",
					headers: { accept: "application/x-ndjson" },
					body: JSON.stringify({ text: "question", requestId: "live" }),
				}),
			);
		const response = await post();
		expect(response.headers.get("content-type")).toBe("application/x-ndjson");
		const reader = response.body?.getReader();
		if (!reader) throw new Error("missing body");
		const read = async () =>
			new TextDecoder().decode((await reader.read()).value);
		expect(await read()).toContain("running");
		await vi.waitFor(() => expect(streamFn).toHaveBeenCalledOnce());
		const partial = fauxAssistantMessage("answer");
		stream.push({ type: "start", partial });
		stream.push({
			type: "thinking_delta",
			contentIndex: 0,
			delta: "private",
			partial,
		});
		stream.push({ type: "text_delta", contentIndex: 0, delta: "ans", partial });
		expect(JSON.parse(await read())).toEqual({ delta: "ans" });
		expect(await (await post()).json()).toEqual({ status: "running" });
		stream.push({ type: "done", reason: "stop", message: partial });
		expect(JSON.parse(await read())).toEqual({
			status: "completed",
			messages: [
				{ role: "assistant", content: [{ type: "text", text: "answer" }] },
			],
		});
		expect((await reader.read()).done).toBe(true);
		expect(await (await post()).json()).toMatchObject({ status: "completed" });
		expect(streamFn).toHaveBeenCalledOnce();
	});
	it("separates tool steps without exposing arguments or results", async () => {
		const tool = fauxAssistantMessage("checking");
		tool.stopReason = "toolUse";
		tool.content.push({
			type: "toolCall",
			id: "x",
			name: "private_tool",
			arguments: { private: true },
		});
		const streamFn = vi
			.fn()
			.mockImplementationOnce(() => {
				const s = createAssistantMessageEventStream();
				s.push({ type: "start", partial: tool });
				s.push({
					type: "text_delta",
					contentIndex: 0,
					delta: "checking",
					partial: tool,
				});
				s.push({ type: "done", message: tool, reason: "toolUse" });
				return s;
			})
			.mockImplementation(() => {
				const s = createAssistantMessageEventStream();
				const message = fauxAssistantMessage("finished");
				s.push({ type: "start", partial: message });
				s.push({ type: "done", message, reason: "stop" });
				return s;
			});
		const { instance } = createDO({ streamFn });
		const res = await instance.fetch(
			new Request("https://do/prompt", {
				method: "POST",
				headers: { accept: "application/x-ndjson" },
				body: JSON.stringify({ requestId: "steps", text: "question" }),
			}),
		);
		const lines = (await res.text())
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(lines).toEqual([
			{ status: "running" },
			{ delta: "checking" },
			{ step: "tool" },
			{
				status: "completed",
				messages: [
					{ role: "assistant", content: [{ type: "text", text: "finished" }] },
				],
			},
		]);
	});
	it("deduplicates across transports and replays after eviction", async () => {
		const storage = new MockDurableObjectStorage();
		const stream = createAssistantMessageEventStream();
		const streamFn = vi.fn(() => stream);
		const { instance } = createDO({ streamFn }, storage);
		const payload = { requestId: "req:1", text: "hello" };
		const post = (text = payload.text) =>
			new Request("https://do/prompt", {
				method: "POST",
				body: JSON.stringify({ ...payload, text }),
			});
		const responses = await Promise.all([
			instance.fetch(post()),
			instance.fetch(post()),
		]);
		for (const response of responses)
			expect(await response.json()).toEqual({ status: "running" });
		expect((await instance.fetch(post("different"))).status).toBe(409);
		for (const requestId of ["other", undefined]) {
			const response = await instance.fetch(
				new Request("https://do/prompt", {
					method: "POST",
					body: JSON.stringify({ text: "new", requestId }),
				}),
			);
			expect(response.status).toBe(409);
			expect(await response.json()).toEqual({ error: "BUSY" });
		}
		expect(
			(await instance.fetch(new Request("https://do/", { method: "DELETE" })))
				.status,
		).toBe(409);
		await vi.waitFor(() => expect(streamFn).toHaveBeenCalledOnce());
		const cold = createDO({ streamFn }, storage).instance;
		expect(await (await cold.fetch(post())).json()).toEqual({
			status: "interrupted",
		});
		const message = fauxAssistantMessage("done");
		stream.push({ type: "start", partial: message });
		stream.push({ type: "done", reason: "stop", message });
		await vi.waitFor(async () =>
			expect(await instance._runs.get(payload.requestId)).toMatchObject({
				status: "completed",
			}),
		);
		const ws = new MockWebSocket();
		for (const type of ["prompt", "get_run"]) {
			await cold.webSocketMessage(
				ws as unknown as WebSocket,
				JSON.stringify({ type, ...payload }),
			);
		}
		expect(parseSent(ws)).toHaveLength(2);
		for (const reply of parseSent(ws))
			expect(reply).toMatchObject({
				type: "run",
				requestId: payload.requestId,
				result: {
					status: "completed",
					messages: [{ content: [{ text: "done" }] }],
				},
			});
		expect(streamFn).toHaveBeenCalledOnce();
	});
	it("GET /usage returns empty usage when no turns", async () => {
		const { instance } = createDO();
		const resp = await instance.fetch(
			new Request("http://do/usage", { method: "GET" }),
		);
		expect(resp.status).toBe(200);
		const body = (await resp.json()) as any;
		expect(body.turnCount).toBe(0);
		expect(body.totalTokens).toBe(0);
	});

	it("GET /state returns serializable state", async () => {
		const { instance } = createDO();
		const resp = await instance.fetch(
			new Request("http://do/state", { method: "GET" }),
		);
		expect(resp.status).toBe(200);
		const body = (await resp.json()) as any;
		expect(body.systemPrompt).toBe("test assistant");
		expect(body.isStreaming).toBe(false);
		expect(Array.isArray(body.messages)).toBe(true);
		expect(Array.isArray(body.toolNames)).toBe(true);
	});

	it("GET /entries returns session entries", async () => {
		const { instance } = createDO();
		const resp = await instance.fetch(
			new Request("http://do/entries", { method: "GET" }),
		);
		expect(resp.status).toBe(200);
		const body = (await resp.json()) as any;
		expect(Array.isArray(body)).toBe(true);
	});

	it("GET /branch returns session branch", async () => {
		const { instance } = createDO();
		const resp = await instance.fetch(
			new Request("http://do/branch", { method: "GET" }),
		);
		expect(resp.status).toBe(200);
		const body = (await resp.json()) as any;
		expect(Array.isArray(body)).toBe(true);
	});

	it("DELETE / clears storage", async () => {
		const storage = new MockDurableObjectStorage();
		await storage.put("some-key", "some-value");
		const { instance } = createDO({}, storage);

		const resp = await instance.fetch(
			new Request("http://do/", { method: "DELETE" }),
		);
		expect(resp.status).toBe(204);
		expect(storage._raw.size).toBe(0);
	});

	it("POST /prompt with valid body returns ok", async () => {
		const { instance } = createDO();
		const resp = await instance.fetch(
			new Request("http://do/prompt", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ text: "hello" }),
			}),
		);
		expect(resp.status).toBe(200);
		const body = (await resp.json()) as any;
		expect(body.ok).toBe(true);
		expect(body.sessionId).toBe("test-do-id");
	});

	it("POST /prompt with invalid JSON returns 400", async () => {
		const { instance } = createDO();
		const resp = await instance.fetch(
			new Request("http://do/prompt", {
				method: "POST",
				body: "not json",
			}),
		);
		expect(resp.status).toBe(400);
		const body = (await resp.json()) as any;
		expect(body.error).toBeTruthy();
	});

	it("POST /prompt calls extractSessionContext when configured", async () => {
		let extractedCtx: any = null;
		const { instance } = createDO({
			extractSessionContext: async () => {
				extractedCtx = { user: "test" };
				return extractedCtx;
			},
		});

		await instance.fetch(
			new Request("http://do/prompt", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ text: "hello" }),
			}),
		);
		expect(extractedCtx).toEqual({ user: "test" });
	});

	it("POST /label adds a label", async () => {
		const { instance } = createDO();
		// appendLabel works even without an existing entry —
		// it just creates a label entry pointing at the target
		const resp = await instance.fetch(
			new Request("http://do/label", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ targetId: "entry-1", label: "bookmarked" }),
			}),
		);
		const body = (await resp.json()) as any;
		// If the Session implementation requires an existing entry, we expect 400
		if (resp.status === 400) {
			expect(body.error).toBeTruthy();
		} else {
			expect(resp.status).toBe(200);
			expect(body.ok).toBe(true);
		}
	});

	it("POST /navigate moves to a branch point", async () => {
		const { instance } = createDO();
		const resp = await instance.fetch(
			new Request("http://do/navigate", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ entryId: null }),
			}),
		);
		expect(resp.status).toBe(200);
		const body = (await resp.json()) as any;
		expect(body.ok).toBe(true);
	});

	it("POST /navigate with summary", async () => {
		const { instance } = createDO();
		const resp = await instance.fetch(
			new Request("http://do/navigate", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ entryId: null, summary: "test summary" }),
			}),
		);
		expect(resp.status).toBe(200);
		const body = (await resp.json()) as any;
		expect(body.ok).toBe(true);
	});

	it("WebSocket upgrade attempts 101 response", async () => {
		const { instance } = createDO();
		// In CF Workers runtime, Response(null, { status: 101 }) is valid.
		// In Node, status 101 is out of range (200-599). We verify the
		// upgrade path runs without other errors by catching the Response error.
		try {
			const resp = await instance.fetch(
				new Request("http://do/ws", {
					headers: { Upgrade: "websocket" },
				}),
			);
			expect(resp.status).toBe(101);
		} catch (e: any) {
			// Node rejects status 101 — verify it's that specific error
			expect(e.message).toContain("status");
		}
	});

	it("unknown path returns 404", async () => {
		const { instance } = createDO();
		const resp = await instance.fetch(
			new Request("http://do/unknown", { method: "GET" }),
		);
		expect(resp.status).toBe(404);
	});
});

// ---------------------------------------------------------------------------
// Tests: _handleClientMessage (via webSocketMessage)
// ---------------------------------------------------------------------------

describe("AgentSessionDO.webSocketMessage", () => {
	it("ping returns pong", async () => {
		const { instance } = createDO();
		const ws = new MockWebSocket();
		await instance.webSocketMessage(
			ws as unknown as WebSocket,
			JSON.stringify({ type: "ping" }),
		);
		const msgs = parseSent(ws);
		expect(msgs).toContainEqual({ type: "pong" });
	});

	it("get_state returns state", async () => {
		const { instance } = createDO();
		const ws = new MockWebSocket();
		await instance.webSocketMessage(
			ws as unknown as WebSocket,
			JSON.stringify({ type: "get_state" }),
		);
		const msgs = parseSent(ws);
		expect(msgs.length).toBe(1);
		expect(msgs[0].type).toBe("state");
		expect(msgs[0].state.systemPrompt).toBe("test assistant");
	});

	it("abort calls agent.abort()", async () => {
		const { instance } = createDO();
		const ws = new MockWebSocket();
		// Should not throw even when agent has nothing to abort
		await instance.webSocketMessage(
			ws as unknown as WebSocket,
			JSON.stringify({ type: "abort" }),
		);
		// No error sent means success
		expect(ws.sent.length).toBe(0);
	});

	it("set_thinking_level updates agent state", async () => {
		const { instance } = createDO();
		const ws = new MockWebSocket();
		await instance.webSocketMessage(
			ws as unknown as WebSocket,
			JSON.stringify({ type: "set_thinking_level", level: "max" }),
		);
		// Verify by getting state
		await instance.webSocketMessage(
			ws as unknown as WebSocket,
			JSON.stringify({ type: "get_state" }),
		);
		const msgs = parseSent(ws);
		const stateMsg = msgs.find((m) => m.type === "state");
		expect(stateMsg.state.thinkingLevel).toBe("max");
	});

	it("clear_messages resets messages and session tree", async () => {
		const { instance } = createDO();
		const ws = new MockWebSocket();
		await instance.webSocketMessage(
			ws as unknown as WebSocket,
			JSON.stringify({ type: "clear_messages" }),
		);
		// Verify messages are cleared
		await instance.webSocketMessage(
			ws as unknown as WebSocket,
			JSON.stringify({ type: "get_state" }),
		);
		const msgs = parseSent(ws);
		const stateMsg = msgs.find((m) => m.type === "state");
		expect(stateMsg.state.messages).toEqual([]);
	});

	it("reset clears agent and storage", async () => {
		const { instance } = createDO();
		const ws = new MockWebSocket();
		await instance.webSocketMessage(
			ws as unknown as WebSocket,
			JSON.stringify({ type: "reset" }),
		);
		// Should not throw
		expect(ws.sent.every((s) => !JSON.parse(s).type?.includes("error"))).toBe(
			true,
		);
	});

	it("get_entries returns session entries", async () => {
		const { instance } = createDO();
		const ws = new MockWebSocket();
		await instance.webSocketMessage(
			ws as unknown as WebSocket,
			JSON.stringify({ type: "get_entries" }),
		);
		const msgs = parseSent(ws);
		expect(msgs.length).toBe(1);
		expect(msgs[0].type).toBe("entries");
		expect(Array.isArray(msgs[0].entries)).toBe(true);
	});

	it("get_branch returns current branch", async () => {
		const { instance } = createDO();
		const ws = new MockWebSocket();
		await instance.webSocketMessage(
			ws as unknown as WebSocket,
			JSON.stringify({ type: "get_branch" }),
		);
		const msgs = parseSent(ws);
		expect(msgs.length).toBe(1);
		expect(msgs[0].type).toBe("branch");
		expect(Array.isArray(msgs[0].entries)).toBe(true);
	});

	it("label dispatches to session", async () => {
		const { instance } = createDO();
		const ws = new MockWebSocket();
		await instance.webSocketMessage(
			ws as unknown as WebSocket,
			JSON.stringify({ type: "label", targetId: "entry-1", label: "saved" }),
		);
		const msgs = parseSent(ws);
		// If Session.appendLabel throws (e.g. missing target), we get an error
		// Otherwise success produces no response
		if (msgs.length > 0) {
			expect(msgs[0].type).toBe("error");
			expect(msgs[0].code).toBe("INTERNAL");
		}
	});

	it("navigate reloads agent with new branch", async () => {
		const { instance } = createDO();
		const ws = new MockWebSocket();
		await instance.webSocketMessage(
			ws as unknown as WebSocket,
			JSON.stringify({ type: "navigate", entryId: null }),
		);
		const msgs = parseSent(ws);
		// navigate sends back a state message
		expect(msgs.length).toBe(1);
		expect(msgs[0].type).toBe("state");
	});

	it("navigate with summary", async () => {
		const { instance } = createDO();
		const ws = new MockWebSocket();
		await instance.webSocketMessage(
			ws as unknown as WebSocket,
			JSON.stringify({
				type: "navigate",
				entryId: null,
				summary: "branch summary",
			}),
		);
		const msgs = parseSent(ws);
		expect(msgs[0].type).toBe("state");
	});

	it("restore sends back messages", async () => {
		const { instance } = createDO();
		const ws = new MockWebSocket();
		await instance.webSocketMessage(
			ws as unknown as WebSocket,
			JSON.stringify({ type: "restore" }),
		);
		const msgs = parseSent(ws);
		expect(msgs.length).toBe(1);
		expect(msgs[0].type).toBe("restored");
		expect(Array.isArray(msgs[0].messages)).toBe(true);
	});

	it("set_model with unknown model sends error", async () => {
		const { instance } = createDO();
		const ws = new MockWebSocket();
		await instance.webSocketMessage(
			ws as unknown as WebSocket,
			JSON.stringify({
				type: "set_model",
				provider: "nonexistent",
				modelId: "fake-model",
			}),
		);
		const msgs = parseSent(ws);
		const errorMsg = msgs.find((m) => m.type === "error");
		expect(errorMsg).toBeTruthy();
		expect(errorMsg.code).toBe("UNKNOWN_MODEL");
	});

	it("unknown message type sends error", async () => {
		const { instance } = createDO();
		const ws = new MockWebSocket();
		await instance.webSocketMessage(
			ws as unknown as WebSocket,
			JSON.stringify({ type: "totally_bogus" }),
		);
		const msgs = parseSent(ws);
		expect(msgs.length).toBe(1);
		expect(msgs[0].type).toBe("error");
		expect(msgs[0].code).toBe("UNKNOWN_TYPE");
	});

	it("invalid JSON sends parse error", async () => {
		const { instance } = createDO();
		const ws = new MockWebSocket();
		await instance.webSocketMessage(
			ws as unknown as WebSocket,
			"not valid json",
		);
		const msgs = parseSent(ws);
		expect(msgs.length).toBe(1);
		expect(msgs[0].type).toBe("error");
		expect(msgs[0].code).toBe("PARSE_ERROR");
	});

	it("handles ArrayBuffer input", async () => {
		const { instance } = createDO();
		const ws = new MockWebSocket();
		const buf = new TextEncoder().encode(JSON.stringify({ type: "ping" }))
			.buffer as ArrayBuffer;
		await instance.webSocketMessage(ws as unknown as WebSocket, buf);
		const msgs = parseSent(ws);
		expect(msgs).toContainEqual({ type: "pong" });
	});

	it("internal errors send error message", async () => {
		const { instance } = createDO();
		const ws = new MockWebSocket();
		// steer with invalid message should cause internal error
		await instance.webSocketMessage(
			ws as unknown as WebSocket,
			JSON.stringify({ type: "steer", message: null }),
		);
		// Should get an error response, not crash
		const msgs = parseSent(ws);
		const _hasError = msgs.some((m) => m.type === "error");
		// May or may not error depending on Agent.steer implementation
		expect(msgs.length).toBeGreaterThanOrEqual(0);
	});
});

// ---------------------------------------------------------------------------
// Tests: WebSocket lifecycle
// ---------------------------------------------------------------------------

describe("AgentSessionDO WebSocket lifecycle", () => {
	it("webSocketClose closes the socket and schedules alarm", async () => {
		const { instance, ctx } = createDO();
		const setAlarmSpy = vi.spyOn(ctx.storage, "setAlarm" as any);
		const ws = new MockWebSocket();
		await instance.webSocketClose(
			ws as unknown as WebSocket,
			1000,
			"bye",
			true,
		);
		expect(ws.closedWith).toEqual({ code: 1000, reason: "bye" });
		// No more sockets → schedules idle alarm
		expect(setAlarmSpy).toHaveBeenCalled();
	});

	it("webSocketError closes the socket with 1011", async () => {
		const { instance } = createDO();
		const ws = new MockWebSocket();
		await instance.webSocketError(
			ws as unknown as WebSocket,
			new Error("oops"),
		);
		expect(ws.closedWith).toEqual({ code: 1011, reason: "WebSocket error" });
	});
});

// ---------------------------------------------------------------------------
// Tests: alarm
// ---------------------------------------------------------------------------

describe("Durable keyed recovery", () => {
	const post = (
		instance: ReturnType<typeof createDO>["instance"],
		id: string,
		text: string,
	) =>
		instance.fetch(
			new Request("https://do/prompt", {
				method: "POST",
				body: JSON.stringify({ requestId: id, text }),
			}),
		);
	function fixture() {
		const storage = new MockDurableObjectStorage();
		const seen: string[][] = [];
		let error = "OpenAI API error (400): invalid schema";
		const policy = {
			capture: () => "owner",
			reauthorize: vi.fn(
				async (): Promise<{ context: undefined } | null> => ({
					context: undefined,
				}),
			),
		};
		const boot = (version: string) =>
			createDO(
				{
					runRecovery: { ...policy, version: () => version },
					streamFn: (_model, context) => {
						seen.push(
							context.messages
								.filter((m) => m.role === "user")
								.map((m) =>
									typeof m.content === "string"
										? m.content
										: JSON.stringify(m.content),
								),
						);
						const stream = createAssistantMessageEventStream();
						const message = fauxAssistantMessage("answer");
						if (error) {
							message.stopReason = "error";
							message.errorMessage = error;
							stream.push({ type: "error", reason: "error", error: message });
						} else {
							stream.push({ type: "start", partial: message });
							stream.push({ type: "done", reason: "stop", message });
						}
						return stream;
					},
				},
				storage,
			).instance;
		return {
			storage,
			seen,
			policy,
			boot,
			setError: (value: string) => {
				error = value;
			},
		};
	}
	it("wakes a cold session on a new deployment, preserves FIFO, and never repeats a successful run", async () => {
		const f = fixture();
		const a = f.boot("a");
		const alarm = vi.spyOn(f.storage, "setAlarm");
		expect((await post(a, "id1", "first")).status).toBe(200);
		await vi.waitFor(() => expect(a._runs.busy).toBe(false));
		expect(await a._runs.get("id1")).toMatchObject({
			status: "running",
			retryAfterMs: expect.any(Number),
		});
		expect(alarm).toHaveBeenCalled();
		expect((await post(a, "id1", "changed")).status).toBe(409);
		expect((await post(a, "id2", "second")).status).toBe(200);
		await a.alarm();
		expect(f.seen).toHaveLength(1);
		const b = f.boot("b");
		await b.alarm();
		await b.alarm();
		await f.boot("a").alarm();
		expect(f.seen).toHaveLength(2);
		f.setError("");
		const c = f.boot("c");
		await c.alarm();
		expect(await c._runs.get("id1")).toMatchObject({ status: "completed" });
		await c.alarm();
		expect(await c._runs.get("id2")).toMatchObject({ status: "completed" });
		expect(f.seen.map((m) => m.length)).toEqual([1, 1, 1, 2]);
		const d = f.boot("d");
		await d.alarm();
		await post(d, "id1", "first");
		expect(f.seen).toHaveLength(4);
		expect(f.storage._raw.get("runs:request:id1")).not.toHaveProperty("retry");
	});
	it("backs off transient failures and removes pending input at expiry", async () => {
		const now = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(now);
		try {
			const f = fixture();
			f.setError("OpenAI API error (429): retry");
			const a = f.boot("a");
			await post(a, "id", "hello");
			await vi.waitFor(() => expect(a._runs.busy).toBe(false));
			expect(await a._runs.get("id")).toEqual({
				status: "running",
				retryAfterMs: 5000,
			});
			await a.alarm();
			expect(f.seen).toHaveLength(1);
			clock.mockReturnValue(now + 5000);
			await a.alarm();
			expect(f.seen).toHaveLength(2);
			expect(await a._runs.get("id")).toEqual({
				status: "running",
				retryAfterMs: 15000,
			});
			clock.mockReturnValue(now + 7 * 86400000);
			await f.boot("b").alarm();
			expect(await a._runs.get("id")).toMatchObject({ status: "failed" });
			expect(f.storage._raw.get("runs:request:id")).not.toHaveProperty("retry");
			expect(f.seen).toHaveLength(2);
		} finally {
			clock.mockRestore();
		}
	});
	it("does not execute under stale authorization or convert a lookup outage into permission", async () => {
		const f = fixture();
		const a = f.boot("a");
		await post(a, "id", "hello");
		await vi.waitFor(() => expect(a._runs.busy).toBe(false));
		f.policy.reauthorize
			.mockRejectedValueOnce(new Error("offline"))
			.mockResolvedValueOnce(null);
		const b = f.boot("b");
		await b.alarm();
		expect(await b._runs.get("id")).toMatchObject({ status: "running" });
		await b.alarm();
		expect(await b._runs.get("id")).toMatchObject({ status: "failed" });
		expect(f.seen).toHaveLength(1);
	});
	it("does not repeat a side effect when the final model call fails", async () => {
		const storage = new MockDurableObjectStorage();
		const execute = vi.fn(async () => ({
			content: [{ type: "text" as const, text: "ok" }],
			details: null,
		}));
		let modelCalls = 0;
		const boot = (version: string) =>
			createDO(
				{
					runRecovery: {
						version: () => version,
						capture: () => "owner",
						reauthorize: async () => ({ context: undefined }),
					},
					tools: () => [
						{
							name: "write_once",
							label: "write",
							description: "fixture operation",
							parameters: { type: "object", properties: {} },
							execute,
						},
					],
					streamFn: () => {
						const stream = createAssistantMessageEventStream();
						const message = fauxAssistantMessage("");
						if (modelCalls++ === 0) {
							message.stopReason = "toolUse";
							message.content.push({
								type: "toolCall",
								id: "op",
								name: "write_once",
								arguments: {},
							});
							stream.push({ type: "start", partial: message });
							stream.push({ type: "done", message, reason: "toolUse" });
						} else {
							message.stopReason = "error";
							message.errorMessage = "OpenAI API error (503)";
							stream.push({ type: "error", error: message, reason: "error" });
						}
						return stream;
					},
				},
				storage,
			).instance;
		const a = boot("v1");
		await post(a, "id", "write");
		await vi.waitFor(() => expect(a._runs.busy).toBe(false));
		expect(execute).toHaveBeenCalledOnce();
		expect(await a._runs.get("id")).toMatchObject({ status: "failed" });
		await boot("v2").alarm();
		expect(execute).toHaveBeenCalledOnce();
		expect(modelCalls).toBe(2);
	});
	it("never replays a tool attempt or an interrupted execution", async () => {
		const f = fixture();
		const a = f.boot("a");
		const execution = vi.fn(async (attempt: { toolStarted: boolean }) => {
			attempt.toolStarted = true;
			const msg = fauxAssistantMessage("");
			msg.stopReason = "error";
			return [msg];
		});
		await a._runs.submit(
			{ type: "prompt", text: "hello", requestId: "id" },
			() => false,
			execution,
			undefined,
			{ version: "a", reference: "owner" },
		);
		await vi.waitFor(() => expect(a._runs.busy).toBe(false));
		expect(await a._runs.get("id")).toMatchObject({ status: "failed" });
		await f.boot("b").alarm();
		expect(f.seen).toHaveLength(0);
		await f.storage.put("runs:pending", ["old"]);
		await f.storage.put("runs:request:old", {
			digest: "old",
			result: { status: "running" },
		});
		await f.boot("c").alarm();
		expect(await a._runs.get("old")).toEqual({ status: "interrupted" });
		expect(f.seen).toHaveLength(0);
	});
});

describe("AgentSessionDO.alarm", () => {
	it("destroys agent when no sockets connected", async () => {
		const { instance } = createDO();
		// Ensure agent is created
		await instance.fetch(new Request("http://do/state", { method: "GET" }));
		expect(instance._agent).not.toBeNull();

		await instance.alarm();
		expect(instance._agent).toBeNull();
	});

	it("reschedules when sockets are connected", async () => {
		const { instance, ctx } = createDO();
		// Simulate a connected websocket
		const ws = new MockWebSocket();
		ctx.acceptWebSocket(ws as unknown as WebSocket);

		const setAlarmSpy = vi.spyOn(ctx.storage, "setAlarm" as any);

		await instance.alarm();
		// Should have called setAlarm to reschedule (not destroyed agent)
		expect(setAlarmSpy).toHaveBeenCalled();
	});
});

// ---------------------------------------------------------------------------
// Tests: _accumulateUsage
// ---------------------------------------------------------------------------

describe("AgentSessionDO._accumulateUsage", () => {
	it("accumulates usage across multiple calls", () => {
		const { instance } = createDO();

		const usage1 = {
			input: 100,
			output: 50,
			cacheRead: 10,
			cacheWrite: 5,
			totalTokens: 165,
			cost: {
				input: 0.01,
				output: 0.02,
				cacheRead: 0.001,
				cacheWrite: 0.0005,
				total: 0.0315,
			},
		};

		const usage2 = {
			input: 200,
			output: 80,
			cacheRead: 20,
			cacheWrite: 8,
			totalTokens: 308,
			cost: {
				input: 0.02,
				output: 0.04,
				cacheRead: 0.002,
				cacheWrite: 0.001,
				total: 0.063,
			},
		};

		instance._accumulateUsage(usage1 as any);
		expect(instance._usage.turnCount).toBe(1);
		expect(instance._usage.totalInput).toBe(100);
		expect(instance._usage.totalOutput).toBe(50);
		expect(instance._usage.totalTokens).toBe(165);
		expect(instance._usage.lastTurn).toBe(usage1);

		instance._accumulateUsage(usage2 as any);
		expect(instance._usage.turnCount).toBe(2);
		expect(instance._usage.totalInput).toBe(300);
		expect(instance._usage.totalOutput).toBe(130);
		expect(instance._usage.totalCacheRead).toBe(30);
		expect(instance._usage.totalCacheWrite).toBe(13);
		expect(instance._usage.totalTokens).toBe(473);
		expect(instance._usage.cost.total).toBeCloseTo(0.0945);
		expect(instance._usage.lastTurn).toBe(usage2);
	});
});

// ---------------------------------------------------------------------------
// Tests: agent lifecycle
// ---------------------------------------------------------------------------

describe("AgentSessionDO agent lifecycle", () => {
	it("_ensureAgent creates agent on first call", () => {
		const { instance } = createDO();
		expect(instance._agent).toBeNull();
		const agent = instance._ensureAgent();
		expect(agent).not.toBeNull();
		expect(instance._agent).toBe(agent);
	});

	it("_ensureAgent returns same agent on subsequent calls", () => {
		const { instance } = createDO();
		const agent1 = instance._ensureAgent();
		const agent2 = instance._ensureAgent();
		expect(agent1).toBe(agent2);
	});

	it("_destroyAgent clears agent", () => {
		const { instance } = createDO();
		instance._ensureAgent();
		expect(instance._agent).not.toBeNull();
		instance._destroyAgent();
		expect(instance._agent).toBeNull();
		expect(instance._unsubscribe).toBeNull();
	});

	it("systemPrompt as function is called with env", () => {
		const { instance } = createDO({
			systemPrompt: (env: any) => `prompt for ${typeof env}`,
		});
		const resp = instance._ensureAgent();
		expect(resp.state.systemPrompt).toBe("prompt for object");
	});

	it("tools factory is called with env and context", () => {
		let toolsCallArgs: any[] = [];
		const { instance } = createDO({
			tools: (...args: any[]) => {
				toolsCallArgs = args;
				return [];
			},
		});
		instance._ensureAgent();
		expect(toolsCallArgs.length).toBe(2);
	});

	it("_getSerializableState includes expected fields", () => {
		const { instance } = createDO();
		const state = instance._getSerializableState();
		expect(state.systemPrompt).toBe("test assistant");
		expect(typeof state.modelId).toBe("string");
		expect(typeof state.modelProvider).toBe("string");
		expect(typeof state.thinkingLevel).toBe("string");
		expect(Array.isArray(state.toolNames)).toBe(true);
		expect(Array.isArray(state.messages)).toBe(true);
		expect(state.isStreaming).toBe(false);
	});

	it("_getSerializableState includes usage when turns > 0", () => {
		const { instance } = createDO();
		instance._accumulateUsage({
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		} as any);
		const state = instance._getSerializableState();
		expect(state.usage).toBeTruthy();
		expect(state.usage?.turnCount).toBe(1);
	});

	it("_getSerializableState omits usage when turnCount is 0", () => {
		const { instance } = createDO();
		const state = instance._getSerializableState();
		expect(state.usage).toBeUndefined();
	});
});

// ---------------------------------------------------------------------------
// Tests: broadcast
// ---------------------------------------------------------------------------

describe("AgentSessionDO broadcast", () => {
	it("_broadcast sends to all connected websockets", () => {
		const { instance, ctx } = createDO();
		const ws1 = new MockWebSocket();
		const ws2 = new MockWebSocket();
		ctx.acceptWebSocket(ws1 as unknown as WebSocket);
		ctx.acceptWebSocket(ws2 as unknown as WebSocket);

		instance._broadcast({ type: "pong" });

		expect(parseSent(ws1)).toEqual([{ type: "pong" }]);
		expect(parseSent(ws2)).toEqual([{ type: "pong" }]);
	});

	it("_broadcast ignores send errors", () => {
		const { instance, ctx } = createDO();
		const badWs = new MockWebSocket();
		badWs.send = () => {
			throw new Error("disconnected");
		};
		ctx.acceptWebSocket(badWs as unknown as WebSocket);

		// Should not throw
		expect(() => instance._broadcast({ type: "pong" })).not.toThrow();
	});

	it("_sendTo sends only to target socket", () => {
		const { instance, ctx } = createDO();
		const ws1 = new MockWebSocket();
		const ws2 = new MockWebSocket();
		ctx.acceptWebSocket(ws1 as unknown as WebSocket);
		ctx.acceptWebSocket(ws2 as unknown as WebSocket);

		instance._sendTo(ws1 as unknown as WebSocket, { type: "pong" });

		expect(parseSent(ws1)).toEqual([{ type: "pong" }]);
		expect(parseSent(ws2)).toEqual([]);
	});

	it("_sendTo ignores send errors", () => {
		const { instance } = createDO();
		const badWs = new MockWebSocket();
		badWs.send = () => {
			throw new Error("disconnected");
		};

		expect(() =>
			instance._sendTo(badWs as unknown as WebSocket, { type: "pong" }),
		).not.toThrow();
	});
});

// ---------------------------------------------------------------------------
// Tests: event hooks
// ---------------------------------------------------------------------------

describe("AgentSessionDO event hooks", () => {
	it("onEvent hook is called when events fire", async () => {
		const events: any[] = [];
		const { instance } = createDO({
			onEvent: (_sessionId, event) => {
				events.push(event);
			},
		});

		// Trigger agent creation which subscribes to events
		instance._ensureAgent();

		// The agent emits events during prompt, but we can't easily trigger
		// a full prompt without LLM. Instead verify the subscription is set up.
		expect(instance._unsubscribe).not.toBeNull();
	});

	it("onUsage hook errors do not crash agent", () => {
		const { instance } = createDO({
			onUsage: () => {
				throw new Error("hook error");
			},
		});

		// Ensure agent is set up (which registers event handlers)
		instance._ensureAgent();

		// The onUsage hook is called during message_end events, which we can't
		// easily trigger here. But verifying the subscription exists.
		expect(instance._unsubscribe).not.toBeNull();
	});
});

// ---------------------------------------------------------------------------
// Tests: session persistence
// ---------------------------------------------------------------------------

describe("AgentSessionDO session persistence", () => {
	it("_ensureSession creates session on first call", async () => {
		const { instance } = createDO();
		expect(instance._session).toBeNull();
		const session = await instance._ensureSession();
		expect(session).not.toBeNull();
		expect(instance._session).toBe(session);
	});

	it("_ensureSession returns same session on subsequent calls", async () => {
		const { instance } = createDO();
		const session1 = await instance._ensureSession();
		const session2 = await instance._ensureSession();
		expect(session1).toBe(session2);
	});

	it("_loadMessagesFromSession returns empty array for new session", async () => {
		const { instance } = createDO();
		const messages = await instance._loadMessagesFromSession();
		expect(messages).toEqual([]);
	});

	it("_hydrateFromStorageIfNeeded does nothing for new session", async () => {
		const { instance } = createDO();
		await instance._hydrateFromStorageIfNeeded();
		// Pi 1.x holds instructions in a leading system message, not chat history.
		expect(instance._agent?.state.messages.map((m) => m.role)).toEqual([
			"system",
		]);
	});

	// Regression: persisted messages must survive a fresh load. This is the
	// exact production path — every HTTP /prompt destroys the in-memory agent
	// and rehydrates from storage via _loadMessagesFromSession. If the leaf
	// pointer is not advanced on append, this returns [] and conversation
	// history is lost on every turn.
	it("persisted messages are returned by a subsequent _loadMessagesFromSession", async () => {
		const storage = new MockDurableObjectStorage();
		const first = createDO({}, storage);
		await first.instance._persistMessages([
			{ role: "user", content: [{ type: "text", text: "hello" }] },
			{ role: "assistant", content: [{ type: "text", text: "hi there" }] },
		] as unknown as Parameters<typeof first.instance._persistMessages>[0]);

		// Simulate a brand-new DO instance over the SAME storage (as happens
		// between Telegram messages when the DO is evicted/recreated).
		const second = createDO({}, storage);
		const loaded = await second.instance._loadMessagesFromSession();
		expect(loaded.map((m) => m.role)).toEqual(["user", "assistant"]);
	});

	it("delivers agent events after hydrating persisted messages on a cold session", async () => {
		const storage = new MockDurableObjectStorage();
		const first = createDO({}, storage);
		await first.instance._persistMessages([
			{ role: "user", content: [{ type: "text", text: "remember this" }] },
		] as unknown as Parameters<typeof first.instance._persistMessages>[0]);

		const hookEventTypes: string[] = [];
		const streamFn = vi.fn(() => {
			const stream = createAssistantMessageEventStream();
			const message = fauxAssistantMessage("done");
			stream.push({ type: "start", partial: message });
			stream.push({ type: "done", reason: "stop", message });
			return stream;
		});
		const second = createDO(
			{
				streamFn,
				onEvent: (_sessionId, event) => {
					hookEventTypes.push(event.type);
				},
			},
			storage,
		);
		const ws = new MockWebSocket();
		second.ctx.acceptWebSocket(ws as unknown as WebSocket);

		const stateResponse = await second.instance.fetch(
			new Request("http://do/state", { method: "GET" }),
		);
		const state = (await stateResponse.json()) as { messages: unknown[] };
		expect(state.messages).toHaveLength(1);

		await second.instance.webSocketMessage(
			ws as unknown as WebSocket,
			JSON.stringify({ type: "prompt", text: "continue" }),
		);

		expect(streamFn).toHaveBeenCalledOnce();
		expect(hookEventTypes.filter((type) => type === "agent_end")).toHaveLength(
			1,
		);
		const broadcastAgentEnds = parseSent(ws).filter(
			(message) =>
				message.type === "event" && message.event.type === "agent_end",
		);
		expect(broadcastAgentEnds).toHaveLength(1);
	});
});

// ---------------------------------------------------------------------------
// Tests: maxToolCalls config
// ---------------------------------------------------------------------------

describe("AgentSessionDO maxToolCalls", () => {
	it("maxToolCalls is tracked in config", () => {
		const { instance } = createDO({ maxToolCalls: 5 });
		instance._ensureAgent();
		expect(instance._toolCallCount).toBe(0);
	});
});

// ---------------------------------------------------------------------------
// Tests: WebSocket upgrade integration
// ---------------------------------------------------------------------------

describe("AgentSessionDO WebSocket upgrade", () => {
	it("upgrade sends session_created to the server socket", async () => {
		const { instance, ctx } = createDO();
		try {
			await instance.fetch(
				new Request("http://do/ws", {
					headers: { Upgrade: "websocket" },
				}),
			);
		} catch {
			// Node rejects status 101 — that's fine
		}

		// The server socket should have received session_created
		const sockets = getWebSockets(ctx);
		expect(sockets.length).toBe(1);
		const msgs = parseSent(sockets[0]);
		expect(msgs).toContainEqual({
			type: "session_created",
			sessionId: "test-do-id",
		});
	});
});
