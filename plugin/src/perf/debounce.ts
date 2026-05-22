/** Per-key trailing debounce; returns a promise resolved when the coalesced fn finishes. */
export class KeyedDebounce<TKey extends string> {
	private timers = new Map<TKey, ReturnType<typeof setTimeout>>();
	private chains = new Map<TKey, Promise<void>>();

	constructor(
		private readonly delayMs: number,
		private readonly run: (key: TKey) => Promise<void>,
	) {}

	schedule(key: TKey): Promise<void> {
		const previous = this.chains.get(key) ?? Promise.resolve();
		let resolve!: () => void;
		let reject!: (error: unknown) => void;
		const next = new Promise<void>((res, rej) => {
			resolve = res;
			reject = rej;
		});
		const chained = previous
			.catch(() => {})
			.then(() => next)
			.finally(() => {
				if (this.chains.get(key) === chained) {
					this.chains.delete(key);
				}
			});
		this.chains.set(key, chained);

		const existing = this.timers.get(key);
		if (existing !== undefined) {
			clearTimeout(existing);
		}
		this.timers.set(key, setTimeout(() => {
			this.timers.delete(key);
			void this.run(key).then(resolve, reject);
		}, this.delayMs));

		return chained;
	}

	flush(key: TKey): Promise<void> {
		const timer = this.timers.get(key);
		if (timer !== undefined) {
			clearTimeout(timer);
			this.timers.delete(key);
			return this.run(key).then(
				() => (this.chains.get(key) ?? Promise.resolve()),
				() => (this.chains.get(key) ?? Promise.resolve()),
			);
		}
		return this.chains.get(key) ?? Promise.resolve();
	}

	flushAll(): Promise<void> {
		const keys = [...new Set([...this.timers.keys(), ...this.chains.keys()])];
		return Promise.all(keys.map(key => this.flush(key))).then(() => undefined);
	}

	cancel(key: TKey): void {
		const timer = this.timers.get(key);
		if (timer !== undefined) {
			clearTimeout(timer);
			this.timers.delete(key);
		}
	}
}
