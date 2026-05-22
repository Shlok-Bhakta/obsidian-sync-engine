import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { docStateFromContent } from "../../../shared/yjsSeed";
import { DocSync } from "../yjs/DocSync";
import { YjsStateStore } from "../yjs/YjsStateStore";
import { YjsStateWriteCoalescer } from "../yjs/YjsStateWriteCoalescer";
import {
	CountingYjsStateStore,
	MemoryOutboxStore,
	PERF_PATH,
	tick,
	typingBurstChanges,
	type TypingBurstMetrics,
} from "./harnessMocks";
import { DEFAULT_SYNC_PERF_FLAGS } from "../syncPerfFlags";

const CHAR_COUNT = 1000;

async function runTypingBurst(options: {
	debounceEditorMs: number;
	debounceStateMs: number;
}): Promise<TypingBurstMetrics> {
	const outbox = new MemoryOutboxStore();
	const stateStore = new CountingYjsStateStore();
	const initialState = docStateFromContent("x".repeat(10_000), Y);
	const coalescer = options.debounceStateMs > 0
		? new YjsStateWriteCoalescer(stateStore as unknown as YjsStateStore, options.debounceStateMs)
		: undefined;
	const docSync = new DocSync(
		outbox,
		stateStore as unknown as YjsStateStore,
		PERF_PATH,
		initialState,
		coalescer,
	);
	const { changes, finalDoc } = typingBurstChanges(CHAR_COUNT);
	let yjsEncodeBytes = 0;

	const start = performance.now();
	if (options.debounceEditorMs > 0) {
		const row = {
			mutationId: crypto.randomUUID(),
			operation: "YjsUpdate" as const,
			path: PERF_PATH,
			data: new Uint8Array(),
			created: Date.now(),
		};
		const burst = changes[changes.length - 1]!;
		await docSync.applyChanges(burst, row);
		if (row.data) {
			yjsEncodeBytes += row.data.byteLength;
		}
	} else {
		for (const change of changes) {
			const row = {
				mutationId: crypto.randomUUID(),
				operation: "YjsUpdate" as const,
				path: PERF_PATH,
				data: new Uint8Array(),
				created: Date.now(),
			};
			await docSync.applyChanges(change, row);
			if (row.data) {
				yjsEncodeBytes += row.data.byteLength;
			}
		}
	}
	if (coalescer) {
		await coalescer.flushAll();
	}
	await tick();
	const wallMs = performance.now() - start;

	expect(docSync.getYdoc().getText("markdown").toString().length).toBeGreaterThan(10_000);
	expect(finalDoc.length).toBe(10_000 + CHAR_COUNT);

	return {
		charCount: CHAR_COUNT,
		outboxRows: outbox.rows.length,
		stateWrites: stateStore.putCount,
		wallMs,
		yjsEncodeBytes,
	};
}

describe("perf: typingBurst", () => {
	it("baseline — per-keystroke outbox + state (flags off)", async () => {
		const metrics = await runTypingBurst({ debounceEditorMs: 0, debounceStateMs: 0 });
		expect(metrics.outboxRows).toBe(CHAR_COUNT);
		expect(metrics.stateWrites).toBe(CHAR_COUNT);
	});

	it("E03+E04 defaults — debounced editor and state", async () => {
		const metrics = await runTypingBurst({
			debounceEditorMs: DEFAULT_SYNC_PERF_FLAGS.debounceEditorMs,
			debounceStateMs: DEFAULT_SYNC_PERF_FLAGS.debounceStateMs,
		});
		expect(metrics.outboxRows).toBeLessThan(50);
		expect(metrics.stateWrites).toBeLessThanOrEqual(2);
	});
});
