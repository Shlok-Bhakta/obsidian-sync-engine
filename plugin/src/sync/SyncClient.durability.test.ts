import { describe, expect, it } from "vitest";
import { SyncSession } from "./SyncSession";
import { mergeSyncPerfFlags } from "../syncPerfFlags";
import { MemoryOutboxStore, PERF_PATH, typingBurstChanges, tick } from "../perf/harnessMocks";
import { DocSync } from "../yjs/DocSync";
import { YjsStateWriteCoalescer } from "../yjs/YjsStateWriteCoalescer";
import { YjsStateStore } from "../yjs/YjsStateStore";
import { docStateFromContent } from "../../../shared/yjsSeed";
import * as Y from "yjs";

class CountingYjsStateStore {
	states = new Map<string, Uint8Array>();
	putCount = 0;
	async get(path: string) { return this.states.get(path) ?? null; }
	async put(path: string, state: Uint8Array) {
		this.putCount++;
		this.states.set(path, new Uint8Array(state));
	}
}

describe("durability: session reconnect", () => {
	it("preserves session across transport loss with sessionReadyReconnect", () => {
		const session = new SyncSession();
		const flags = mergeSyncPerfFlags({ sessionReadyReconnect: true });
		session.recordStartupSyncBegin();
		session.recordStartupSyncSuccess();
		expect(session.onTransportLost(flags)).toBe("catchup");
		expect(session.isReady()).toBe(true);
	});
});

describe("durability: debounced state + outbox", () => {
	it("outbox has rows before state flush completes", async () => {
		const outbox = new MemoryOutboxStore();
		const stateStore = new CountingYjsStateStore();
		const coalescer = new YjsStateWriteCoalescer(stateStore as unknown as YjsStateStore, 5000);
		const docSync = new DocSync(
			outbox,
			stateStore as unknown as YjsStateStore,
			PERF_PATH,
			docStateFromContent("", Y),
			coalescer,
		);
		const { changes } = typingBurstChanges(10);
		for (const change of changes) {
			await docSync.applyChanges(change, {
				mutationId: crypto.randomUUID(),
				operation: "YjsUpdate",
				path: PERF_PATH,
				data: new Uint8Array(),
				created: Date.now(),
			});
		}
		expect(outbox.rows.length).toBe(10);
		expect(stateStore.putCount).toBe(0);
		await coalescer.flushAll();
		await tick();
		expect(stateStore.putCount).toBe(1);
		expect(stateStore.states.has(PERF_PATH)).toBe(true);
	});
});
