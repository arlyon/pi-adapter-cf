# pi-adapter-cf

> Fork of [@funtuantw/pi-agent-cf](https://github.com/funtuan/pi-agent-cf) — updated to use [@earendil-works](https://github.com/nickarellano/earendil-works) packages.

Deploy [pi-mono](https://github.com/badlogic/pi-mono) AI agents on **Cloudflare Workers** with **Durable Objects**.

Dependency-injection friendly SDK — inject your own tools, LLM providers, API keys, and storage in a few lines.

## Features

- **WebSocket streaming** — real-time bidirectional communication via Durable Objects Hibernation API
- **REST API** — create sessions, query state, send prompts over HTTP
- **Session persistence** — messages auto-saved to DO storage, survives restarts
- **Dependency injection** — factory function accepts tools, API keys, system prompt, event hooks, auth middleware
- **Multi-client** — multiple WebSocket clients can share the same agent session
- **Idle cleanup** — configurable alarm auto-evicts unused sessions from memory
- **Session context** — extract per-request context and pass it to tools and event hooks
- **Tool call limits** — configurable max tool calls per prompt with gradual steering

## Quick Start

### 1. Install

```bash
npm install pi-adapter-cf @earendil-works/pi-agent-core @earendil-works/pi-ai
```

### 2. Create your worker

```typescript
// src/index.ts
import { createAgentWorker, type AgentEnv, type AgentTool } from 'pi-adapter-cf';
import { Type } from '@sinclair/typebox';

interface Env extends AgentEnv {
  GOOGLE_API_KEY?: string;
}

// Define a custom tool
const GetTime: AgentTool<typeof Type.Object({})> = {
  name: 'get_time',
  label: 'Get Time',
  description: 'Returns the current UTC time.',
  parameters: Type.Object({}),
  execute: async () => ({
    content: [{ type: 'text', text: new Date().toISOString() }],
    details: null,
  }),
};

// Create the worker with DI config
const worker = createAgentWorker<Env>({
  systemPrompt: 'You are a helpful assistant.',
  tools: () => [GetTime],
  getApiKey: (provider, env) => {
    if (provider === 'google') return env.GOOGLE_API_KEY;
  },
});

export const AgentSessionDO = worker.AgentSessionDO;
export default worker.handler;
```

### 3. Configure wrangler.toml

```toml
name = "my-agent"
main = "src/index.ts"
compatibility_date = "2025-01-01"
compatibility_flags = ["nodejs_compat"]

[durable_objects]
bindings = [
  { name = "AGENT_SESSION", class_name = "AgentSessionDO" }
]

[[migrations]]
tag = "v1"
new_classes = ["AgentSessionDO"]

# Required: AJV uses new Function() which is forbidden in CF Workers.
# This stub disables schema validation; pi-ai falls back to trusting LLM output.
[alias]
"ajv" = "node_modules/pi-adapter-cf/stubs/ajv.js"
```

### 4. Set secrets & deploy

```bash
wrangler secret put GOOGLE_API_KEY
wrangler deploy
```

## API

### REST Endpoints

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/sessions` | Create a new session |
| `GET` | `/sessions/:id/ws` | WebSocket upgrade |
| `GET` | `/sessions/:id/state` | Get current agent state (includes usage) |
| `POST` | `/sessions/:id/prompt` | Send a prompt; include `requestId` for durable admission |
| `POST` | `/sessions/:id/get_run` | Look up a keyed run by `requestId` |
| `GET` | `/sessions/:id/usage` | Cumulative token usage and costs |
| `GET` | `/sessions/:id/entries` | All session tree entries |
| `GET` | `/sessions/:id/branch` | Current branch path |
| `POST` | `/sessions/:id/label` | Add/remove label on an entry |
| `POST` | `/sessions/:id/navigate` | Move to a different branch point |
| `DELETE` | `/sessions/:id` | Delete session & data |
| `GET` | `/health` | Health check |

### WebSocket Protocol

For keyed prompts, send `{"requestId":"job-1","text":"Hello"}` to the HTTP prompt endpoint, then `{"requestId":"job-1"}` to `get_run`. On WebSocket add `"type":"prompt"` or `"type":"get_run"`; a `run` response contains `requestId` and `result`. HTTP returns the result directly. Authorize access to each session before accepting either operation.

For live HTTP text, set `Accept: application/x-ndjson` on a keyed prompt. A new run returns a `running` line, `{ "delta": "…" }` lines for public assistant text, `{ "step": "tool" }` boundaries after tool-use messages, then the durable terminal result. Inspect the response content type: a duplicate returns ordinary JSON. The completed message contains the full final text, not another delta. Disconnecting does not cancel the run. After interruption use `get_run`; optionally include the original `text` for a text-only request to reject a mismatched key with HTTP 409. Reasoning and tool payloads are not streamed.

### Deployment recovery for keyed text (0.3.1)

Set `runRecovery.version` to read your Worker version metadata binding (`env.WORKER_VERSION.id`). `capture(context)` returns an application-owned non-secret reference, or `null` to decline recovery. On an alarm, `reauthorize(env, reference, requestId)` must reconstruct a fresh `{ context }` with current permissions, return `null` for permanent denial or throw on a temporary outage. A changed reference fails closed. Never store an access token in the reference.

An explicit assistant error before any tool starts retains the original text for at most seven days. Rate limits, timeouts and server failures get backoff (5, 15, 45 and 135 seconds); other errors and exhausted retries await a new version. The object checks every five minutes, even without clients. A previous version does not become new again on rollback. Recovery is FIFO; up to 64 keyed turns can wait. Pending results are `{ "status": "running", "retryAfterMs": 300000 }`; retrieve the original ID with `get_run`. The caller owns delivery and reply expiry. Unkeyed requests, uploads, aborted calls, uncertain interruptions and failures after tool execution starts are not automatically replayed. Prior releases retained only a digest so their failed requests cannot be recovered.

The last 64 keyed admissions per session are retained. Identical retries return the existing result; changed input with the same key conflicts. A different prompt while a keyed run is active returns `BUSY`. Poll while `running`. A `completed` result contains the final assistant's text, not tool results or reasoning. Oversized results (over 60,000 serialized UTF-8 bytes) and execution failures return `failed`. `interrupted` means execution may have started before the object restarted. `not_found` may mean the key expired. Neither is proof that repeating an external side effect is safe. Omitting the ID retains fire-and-forget behaviour.

Connect to `/sessions/:id/ws` and send JSON messages:

**Client -> Server:**

```jsonc
{ "type": "prompt", "text": "Hello!" }           // Start a conversation
{ "type": "steer", "message": { ... } }           // Inject mid-turn
{ "type": "follow_up", "message": { ... } }       // Queue post-turn
{ "type": "abort" }                                // Stop generation
{ "type": "get_state" }                            // Query state
{ "type": "set_model", "provider": "anthropic", "modelId": "claude-sonnet-4-20250514" }
{ "type": "set_thinking_level", "level": "medium" }
{ "type": "clear_messages" }                       // Clear history
{ "type": "reset" }                                // Full reset
{ "type": "restore" }                              // Restore from storage
{ "type": "get_entries" }                          // Get session tree entries
{ "type": "get_branch" }                           // Get current branch
{ "type": "label", "targetId": "...", "label": "..." }  // Add label
{ "type": "navigate", "entryId": "..." }           // Move to branch point
{ "type": "ping" }
```

**Server -> Client:**

```jsonc
{ "type": "event", "event": { "type": "message_update", ... } }  // AgentEvent stream
{ "type": "state", "state": { ... } }              // State response
{ "type": "usage_update", "usage": { ... } }       // After each assistant turn
{ "type": "restored", "messages": [...] }           // Restored messages
{ "type": "entries", "entries": [...] }             // Session tree entries
{ "type": "branch", "entries": [...] }              // Current branch path
{ "type": "error", "message": "...", "code": "..." }
{ "type": "session_created", "sessionId": "..." }
{ "type": "pong" }
```

## Configuration (`AgentWorkerConfig`)

| Property | Type | Description |
|----------|------|-------------|
| `systemPrompt` | `string \| (env) => string` | **Required.** System prompt for the agent |
| `getApiKey` | `(provider, env) => string?` | **Required.** Resolve API keys from env secrets |
| `tools` | `(env, ctx) => AgentTool[]` | Custom tools (receive CF env and session context) |
| `model` | `Model` | Default LLM model |
| `streamFn` | `StreamFn` | Custom stream function (e.g. AI Gateway routing) |
| `transformContext` | `fn` | Transform context before LLM call (e.g. RAG injection) |
| `convertToLlm` | `fn` | Custom message format conversion |
| `thinkingLevel` | `ThinkingLevel` | Default thinking level |
| `onEvent` | `(sessionId, event, env, ctx) => void` | Global event hook for logging/analytics |
| `authenticate` | `(request, env) => boolean` | Auth middleware |
| `extractSessionContext` | `(request, env) => Ctx` | Extract per-session context from requests |
| `maxSessionIdleMs` | `number` | Idle timeout before memory cleanup (default: 5min) |
| `maxPersistedMessages` | `number` | Max messages to persist (default: 200) |
| `maxToolCalls` | `number` | Max tool calls per prompt (default: unlimited) |
| `onUsage` | `(sessionId, usage, env, ctx) => void` | Called after each turn with cumulative usage |

## Architecture

```
Client (Browser/App)
    <-> WebSocket / REST
CF Worker (Router)
    <-> Durable Object stub
AgentSession DO (one per session)
    |-- Agent instance (pi-agent-core)
    |-- StreamFn -> LLM Provider (pi-ai fetch)
    |-- Custom Tools (injected via config)
    +-- DO Storage (persistent messages)
```

## Compatibility

> **Important:** `pi-ai` depends on AJV for JSON-schema validation, which uses `new Function()` internally — forbidden in Cloudflare Workers. The SDK ships a stub at `stubs/ajv.js` that disables AJV so `pi-ai` falls back to trusting the LLM output directly. **You must add the `[alias]` section to your `wrangler.toml`** (see step 3 above).
>
> Also, if you use `undici` >= 7 (pulled by `pi-ai`), add `"undici": "^6.21.0"` to your `overrides` in `package.json` to avoid `node:sqlite` bundling issues.

The SDK uses only `pi-agent-core` (zero Node.js deps) and `pi-ai` (uses `fetch()` for LLM calls). The following providers work out of the box on CF Workers:

- Google (Gemini)
- Anthropic (Claude)
- OpenAI (GPT, o-series)
- Azure OpenAI
- OpenAI-compatible (Groq, OpenRouter, etc.)

## License

MIT
