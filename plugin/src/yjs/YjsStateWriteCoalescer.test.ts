import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { docStateFromContent, MARKDOWN_FIELD } from "../../../shared/yjsSeed";
import { YjsStateWriteCoalescer } from "./YjsStateWriteCoalescer";

describe("YjsStateWriteCoalescer", () => {
	it("debounces multiple schedules into one put", async () => {
		const puts: string[] = [];
		const store = {
			put: vi.fn(async (path: string, _state: Uint8Array) => {
				puts.push(path);
			}),
		};
		const coalescer = new YjsStateWriteCoalescer(store as never, 50);
		const doc = new Y.Doc();
		doc.getText(MARKDOWN_FIELD).insert(0, "hello");

		coalescer.schedule("a.md", () => Y.encodeStateAsUpdateV2(doc));
		coalescer.schedule("a.md", () => Y.encodeStateAsUpdateV2(doc));
		coalescer.schedule("a.md", () => Y.encodeStateAsUpdateV2(doc));
		await new Promise(resolve => setTimeout(resolve, 80));
		await coalescer.flushAll();

		expect(puts).toEqual(["a.md"]);
		doc.destroy();
	});

	it("flushAll persists latest encoded state", async () => {
		let stored = "";
		const store = {
			put: vi.fn(async (_path: string, state: Uint8Array) => {
				const d = new Y.Doc();
				Y.applyUpdateV2(d, state);
				stored = d.getText(MARKDOWN_FIELD).toString();
				d.destroy();
			}),
		};
		const coalescer = new YjsStateWriteCoalescer(store as never, 10_000);
		const doc = new Y.Doc();
		doc.getText(MARKDOWN_FIELD).insert(0, "v1");
		coalescer.schedule("b.md", () => Y.encodeStateAsUpdateV2(doc));
		doc.getText(MARKDOWN_FIELD).insert(3, "!");
		await coalescer.flushAll();
		expect(stored).toBe("v1!");
		doc.destroy();
	});
});
