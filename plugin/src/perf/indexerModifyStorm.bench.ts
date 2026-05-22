import { describe, expect, it } from "vitest";
import { CountingYjsStateStore } from "./harnessMocks";

class IndexerStateStore extends CountingYjsStateStore {
	hashes = new Map<string, string>();
	async getContentHash(path: string): Promise<string | null> {
		return this.hashes.get(path) ?? null;
	}
	async putContentHash(path: string, hash: string): Promise<void> {
		this.hashes.set(path, hash);
	}
}

/** Simulates VaultYjsIndexer.ensureFile read+hash path without Obsidian App. */
class IndexerSim {
	vaultReads = 0;
	constructor(
		private readonly store: CountingYjsStateStore,
		private readonly skipWhenDocOpen: boolean,
	) {}

	async ensureFile(path: string, content: string, openPaths: Set<string>): Promise<void> {
		if (this.skipWhenDocOpen && openPaths.has(path)) {
			return;
		}
		this.vaultReads++;
		const contentHash = await fakeSha256(content);
		const cachedHash = await this.store.getContentHash(path);
		if (cachedHash === contentHash && await this.store.get(path)) {
			return;
		}
		await this.store.put(path, new Uint8Array([1, 2, 3]));
		await this.store.putContentHash(path, contentHash);
	}
}

async function fakeSha256(_content: string): Promise<string> {
	return "abc123";
}

describe("perf: indexerModifyStorm", () => {
	const path = "notes/open.md";
	const content = "hello world";
	const open = new Set([path]);

	it("baseline — reads vault on every modify even when editor open", async () => {
		const store = new IndexerStateStore();
		await store.put(path, new Uint8Array([1]));
		store.hashes.set(path, await fakeSha256(content));
		const indexer = new IndexerSim(store, false);
		for (let i = 0; i < 20; i++) {
			await indexer.ensureFile(path, content, open);
		}
		expect(indexer.vaultReads).toBe(20);
		expect(store.putCount).toBe(1);
	});

	it("E02 — skip indexer when doc open", async () => {
		const store = new IndexerStateStore();
		await store.put(path, new Uint8Array([1]));
		store.hashes.set(path, await fakeSha256(content));
		const indexer = new IndexerSim(store, true);
		for (let i = 0; i < 20; i++) {
			await indexer.ensureFile(path, content, open);
		}
		expect(indexer.vaultReads).toBe(0);
		expect(store.putCount).toBe(1);
	});
});
