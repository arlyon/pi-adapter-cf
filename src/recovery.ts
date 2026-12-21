import type { AgentMessage } from "@earendil-works/pi-agent-core";

export type Recovery = { version: string; reference: string };
export type Attempt = { toolStarted: boolean };
export type Execute = (attempt: Attempt) => Promise<AgentMessage[]>;
export type Retry = {
	text: string;
	reference: string;
	expires: number;
	next: number;
	versions: string[];
	transient: number;
};
export const versionCheck = 300000;
const retention = 7 * 86400000;
const backoff = [5000, 15000, 45000, 135000];
export function queued(text: string, reference: string): Retry {
	return {
		text,
		reference,
		expires: Date.now() + retention,
		next: 0,
		versions: [],
		transient: 0,
	};
}
export function due(retry: Retry, version: string) {
	if (!version || version.length > 128) return false;
	if (!retry.versions.includes(version)) return true;
	return (
		retry.versions.at(-1) === version &&
		retry.next > 0 &&
		retry.next <= Date.now()
	);
}
export function retryAt(retry: Retry) {
	return Math.min(
		retry.expires,
		Date.now() + versionCheck,
		retry.next || Infinity,
	);
}

// Only an explicit model error before any tool started proves the attempt
// safe to repeat. Exceptions, cancellation and uncertain interruption do not.
export function reschedule(
	last: AgentMessage | undefined,
	attempt: Attempt,
	retry: Retry,
	version: string,
): boolean {
	if (
		attempt.toolStarted ||
		last?.role !== "assistant" ||
		last.stopReason !== "error" ||
		retry.expires <= Date.now()
	)
		return false;
	if (!retry.versions.includes(version)) {
		if (retry.versions.length >= 128) return false;
		retry.versions.push(version);
		retry.transient = 0;
	}
	const detail = last.errorMessage ?? "";
	const status = /API error \(([45]\d\d)\)/i.exec(detail);
	const transient = status
		? status[1] === "429" || status[1].startsWith("5")
		: /rate.limit|timed? ?out|connection error|fetch failed/i.test(detail);
	const delay = transient ? backoff[retry.transient++] : undefined;
	retry.next = delay === undefined ? 0 : Date.now() + delay;
	return true;
}
