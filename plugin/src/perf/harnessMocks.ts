import { EditorState, ChangeSet } from "@codemirror/state";
import { OutboxSegment, OutboxStore } from "../db/db";
import { outboxData } from "../../../shared/types";
import { YjsStateStore } from "../yjs/YjsStateStore";

export const PERF_PATH = "notes/perf-typing.md";

export class MemoryOutboxStore implements OutboxStore {
	rows: outboxData[] = [];

	async open(): Promise<void> {}
	async close(): Promise<void> {}

	async putInOutbox(row: outboxData): Promise<number> {
		const id = this.rows.length + 1;
		this.rows.push({ ...row, id, data: row.data ? new Uint8Array(row.data) : undefined });
		return id;
	}

	async hasPendingChanges(): Promise<boolean> {
		return this.rows.length > 0;
	}

	async claimNextSegment(_sealActive: boolean): Promise<OutboxSegment | null> {
		return null;
	}

	async readSegmentJsonl(_segment: OutboxSegment): Promise<string> {
		return "";
	}

	async readSegment(_segment: OutboxSegment): Promise<outboxData[]> {
		return [];
	}

	async completeSegment(_segment: OutboxSegment): Promise<void> {}
	async releaseSegment(_segment: OutboxSegment): Promise<void> {}
}

export class CountingYjsStateStore {
	states = new Map<string, Uint8Array>();
	putCount = 0;

	async get(path: string): Promise<Uint8Array | null> {
		return this.states.get(path) ?? null;
	}

	async put(path: string, state: Uint8Array): Promise<void> {
		this.putCount++;
		this.states.set(path, new Uint8Array(state));
	}

	async getContentHash(_path: string): Promise<string | null> {
		return null;
	}

	async putContentHash(_path: string, _hash: string): Promise<void> {}
}

export function editorInsert(doc: string, insert: string): ChangeSet {
	return EditorState.create({ doc }).update({
		changes: { from: doc.length, insert },
	}).changes;
}

export function typingBurstChanges(charCount: number, seed = "x".repeat(10_000)): {
	changes: ChangeSet[];
	finalDoc: string;
} {
	const changes: ChangeSet[] = [];
	let editorDoc = seed;
	for (let i = 0; i < charCount; i++) {
		const update = EditorState.create({ doc: editorDoc }).update({
			changes: { from: editorDoc.length, insert: "a" },
		});
		changes.push(update.changes);
		editorDoc = update.state.doc.toString();
	}
	return { changes, finalDoc: editorDoc };
}

export type TypingBurstMetrics = {
	charCount: number;
	outboxRows: number;
	stateWrites: number;
	wallMs: number;
	yjsEncodeBytes: number;
};

export async function tick(): Promise<void> {
	await Promise.resolve();
	await Promise.resolve();
}
