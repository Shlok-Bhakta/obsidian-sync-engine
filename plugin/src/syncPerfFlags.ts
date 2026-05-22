/** Dev/perf toggles — safe defaults favor measured winners from perf harness. */
export type SyncPerfFlags = {
	sessionReadyReconnect: boolean;
	debounceEditorMs: number;
	debounceStateMs: number;
	flushDelayMs: number;
	skipIndexerWhenDocOpen: boolean;
	skipIndexerOnSyncTouchMs: number;
	pollOnlyWhenDirty: boolean;
	pollIntervalMs: number;
	pauseWhenHidden: boolean;
	mobileSegmentRows: number;
	mobileSegmentBytes: number;
	docSyncCache: boolean;
	deferBootConfigCapture: boolean;
	mobileConfigEventsOnly: boolean;
	lazyDesktopIndexer: boolean;
	/** Delay WS connect / startup pull so Obsidian can finish vault init (0 = immediate). */
	deferStartupSyncMs: number;
	/** Yield to the event loop every N files while applying remote snapshot pages (0 = off). */
	mobileApplyYieldEvery: number;
	/** On first sync, apply server snapshot instead of uploading the whole vault as bootstrap. */
	skipFirstSyncBootstrapUpload: boolean;
};

const DESKTOP_DEFAULTS: SyncPerfFlags = {
	sessionReadyReconnect: true,
	debounceEditorMs: 300,
	debounceStateMs: 3000,
	flushDelayMs: 100,
	skipIndexerWhenDocOpen: true,
	skipIndexerOnSyncTouchMs: 5000,
	pollOnlyWhenDirty: true,
	pollIntervalMs: 15_000,
	pauseWhenHidden: true,
	mobileSegmentRows: 200,
	mobileSegmentBytes: 512 * 1024,
	docSyncCache: true,
	deferBootConfigCapture: true,
	mobileConfigEventsOnly: true,
	lazyDesktopIndexer: true,
	deferStartupSyncMs: 0,
	mobileApplyYieldEvery: 0,
	skipFirstSyncBootstrapUpload: false,
};

const MOBILE_DEFAULTS: SyncPerfFlags = {
	...DESKTOP_DEFAULTS,
	flushDelayMs: 300,
	pollIntervalMs: 30_000,
	mobileSegmentBytes: 128 * 1024,
	deferStartupSyncMs: 12_000,
	mobileApplyYieldEvery: 3,
	skipFirstSyncBootstrapUpload: true,
};

export function defaultSyncPerfFlags(isMobile = false): SyncPerfFlags {
	return { ...(isMobile ? MOBILE_DEFAULTS : DESKTOP_DEFAULTS) };
}

export const DEFAULT_SYNC_PERF_FLAGS: SyncPerfFlags = defaultSyncPerfFlags(false);

export function mergeSyncPerfFlags(partial?: Partial<SyncPerfFlags>, isMobile?: boolean): SyncPerfFlags {
	const base = isMobile === undefined
		? DEFAULT_SYNC_PERF_FLAGS
		: defaultSyncPerfFlags(isMobile);
	return { ...base, ...partial };
}

export function activeOutboxSegmentLimits(flags: SyncPerfFlags, isMobile = false): { maxRecords: number; maxBytes: number } {
	if (isMobile) {
		return { maxRecords: flags.mobileSegmentRows, maxBytes: flags.mobileSegmentBytes };
	}
	return { maxRecords: 100, maxBytes: 256 * 1024 };
}
