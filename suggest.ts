// Reads bb timeline rows into next-prompt-core's Message list. No bb or Node
// APIs, so tests import it directly.
import type { Message } from "./vendor/next-prompt-core.ts";

type Row = Record<string, unknown>;

function asRow(value: unknown): Row | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Row)
		: undefined;
}

function flattenRows(rows: readonly unknown[], out: Row[] = []): Row[] {
	for (const raw of rows) {
		const row = asRow(raw);
		if (!row) continue;
		out.push(row);
		if (Array.isArray(row.children)) flattenRows(row.children, out);
	}
	return out;
}

/** The entries of the comma-separated `automatedPrefixes` setting. */
export function parsePrefixes(setting: string): string[] {
	return setting.split(",").map((prefix) => prefix.trim()).filter(Boolean);
}

/**
 * The user and assistant text of one thread. Tool calls, commands and their
 * output are other row kinds, so they never reach the model. A message bb or
 * another agent sent takes the user's place, and is marked as automated. So is
 * one that opens with a prefix: bb gives a script's message the initiator "user".
 */
export function conversationMessages(rows: readonly unknown[], threadId: string, automatedPrefixes: readonly string[] = []): Message[] {
	const messages: Message[] = [];
	for (const row of flattenRows(rows)) {
		if (row.kind !== "conversation" || row.threadId !== threadId) continue;
		if (row.role !== "user" && row.role !== "assistant") continue;
		const message: Message = { role: row.role, text: typeof row.text === "string" ? row.text : "" };
		const isAutomated =
			row.initiator === "system" ||
			row.initiator === "agent" ||
			automatedPrefixes.some((prefix) => message.text.trimStart().startsWith(prefix));
		if (row.role === "user" && isAutomated) message.isAutomated = true;
		messages.push(message);
	}
	return messages;
}
