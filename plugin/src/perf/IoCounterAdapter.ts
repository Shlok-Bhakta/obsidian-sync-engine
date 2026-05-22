import type { DataWriteOptions, Stat } from "obsidian";

export type IoCounterSnapshot = {
	read: number;
	write: number;
	readBinary: number;
	writeBinary: number;
	list: number;
	exists: number;
	remove: number;
	rename: number;
};

export class IoCounterAdapter {
	private counts: IoCounterSnapshot = {
		read: 0,
		write: 0,
		readBinary: 0,
		writeBinary: 0,
		list: 0,
		exists: 0,
		remove: 0,
		rename: 0,
	};

	constructor(private readonly inner: {
		read(path: string): Promise<string>;
		write(path: string, data: string, options?: DataWriteOptions): Promise<void>;
		readBinary(path: string): Promise<ArrayBuffer>;
		writeBinary(path: string, data: ArrayBuffer, options?: DataWriteOptions): Promise<void>;
		list(path: string): Promise<{ files: string[]; folders: string[] }>;
		exists(path: string): Promise<boolean>;
		remove(path: string): Promise<void>;
		rename(path: string, pathTo: string): Promise<void>;
	}) {}

	snapshot(): IoCounterSnapshot {
		return { ...this.counts };
	}

	reset(): void {
		this.counts = {
			read: 0,
			write: 0,
			readBinary: 0,
			writeBinary: 0,
			list: 0,
			exists: 0,
			remove: 0,
			rename: 0,
		};
	}

	async read(path: string): Promise<string> {
		this.counts.read++;
		return this.inner.read(path);
	}

	async write(path: string, data: string, options?: DataWriteOptions): Promise<void> {
		this.counts.write++;
		return this.inner.write(path, data, options);
	}

	async readBinary(path: string): Promise<ArrayBuffer> {
		this.counts.readBinary++;
		return this.inner.readBinary(path);
	}

	async writeBinary(path: string, data: ArrayBuffer, options?: DataWriteOptions): Promise<void> {
		this.counts.writeBinary++;
		return this.inner.writeBinary(path, data, options);
	}

	async list(path: string): Promise<{ files: string[]; folders: string[] }> {
		this.counts.list++;
		return this.inner.list(path);
	}

	async exists(path: string): Promise<boolean> {
		this.counts.exists++;
		return this.inner.exists(path);
	}

	async remove(path: string): Promise<void> {
		this.counts.remove++;
		return this.inner.remove(path);
	}

	async rename(path: string, pathTo: string): Promise<void> {
		this.counts.rename++;
		return this.inner.rename(path, pathTo);
	}
}
