import { YjsStateStore } from "./YjsStateStore";
import * as Y from "yjs";
import { errorContext } from "../../../shared/logger";
import { log } from "../logger";

type PendingWrite = {
	path: string;
	encode: () => Uint8Array;
};

export class YjsStateWriteCoalescer {
	private timers = new Map<string, ReturnType<typeof setTimeout>>();
	private pending = new Map<string, PendingWrite>();
	private flushing: Promise<void> = Promise.resolve();

	constructor(
		private readonly store: YjsStateStore,
		private readonly debounceMs: number,
	) {}

	schedule(path: string, encode: () => Uint8Array): void {
		this.pending.set(path, { path, encode });
		const existing = this.timers.get(path);
		if (existing !== undefined) {
			clearTimeout(existing);
		}
		this.timers.set(path, setTimeout(() => {
			this.timers.delete(path);
			void this.flushPath(path);
		}, this.debounceMs));
	}

	flushPath(path: string): Promise<void> {
		const timer = this.timers.get(path);
		if (timer !== undefined) {
			clearTimeout(timer);
			this.timers.delete(path);
		}
		const entry = this.pending.get(path);
		if (!entry) {
			return Promise.resolve();
		}
		this.pending.delete(path);
		const run = async () => {
			try {
				await this.store.put(path, entry.encode());
			} catch (error) {
				log.error("failed to persist coalesced Yjs state", { path, ...errorContext(error) });
				throw error;
			}
		};
		this.flushing = this.flushing.then(run, run);
		return this.flushing;
	}

	flushAll(): Promise<void> {
		const paths = [...new Set([...this.timers.keys(), ...this.pending.keys()])];
		return Promise.all(paths.map(path => this.flushPath(path))).then(() => undefined);
	}

	/** Immediate persist (debounceMs <= 0 or explicit flush). */
	async persistNow(path: string, ydoc: Y.Doc): Promise<void> {
		this.cancel(path);
		await this.store.put(path, Y.encodeStateAsUpdateV2(ydoc));
	}

	cancel(path: string): void {
		const timer = this.timers.get(path);
		if (timer !== undefined) {
			clearTimeout(timer);
			this.timers.delete(path);
		}
		this.pending.delete(path);
	}
}
