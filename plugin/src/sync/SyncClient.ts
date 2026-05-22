import { App, Notice, Platform, TFile, TFolder, normalizePath } from "obsidian";
import * as Y from "yjs";
import { OutboxSegment, OutboxStore } from "db/db";
import { BootstrapStatus, DocSyncResult, opType, ServerChange, SyncMutation, wsPacket } from "../../../shared/types";
import { decodePacket, encodePacket, encodeUpdateBatchJsonl, PROTOCOL_VERSION } from "../../../shared/protocol";
import { docStateFromContent, MARKDOWN_FIELD } from "../../../shared/yjsSeed";
import { buildUploadFromSyncedDoc, shouldApplyDocSyncCatchUp } from "../../../shared/yjsUpload";
import { shouldSyncPath, shouldUseYjs } from "../../../shared/pathPolicy";
import { SyncEngineSettings } from "../settings";
import { DocSync } from "../yjs/DocSync";
import { YjsStateStore } from "../yjs/YjsStateStore";
import { BlobClient } from "./BlobClient";
import { BootstrapUploader } from "./BootstrapUploader";
import { exactArrayBuffer, VaultMutator } from "./VaultMutator";
import { YjsApplicator } from "./YjsApplicator";
import { errorContext, Logger } from "../../../shared/logger";
import { log as rootLog } from "../logger";
import { readSocketMessage, waitForPacket, withTimeout } from "./SocketRequest";
import { SyncSession } from "./SyncSession";
import { mergeSyncPerfFlags, type SyncPerfFlags } from "../syncPerfFlags";
import { bytesToBase64 } from "../../../shared/protocol";

const FLUSH_DELAY_MS = 25;
const SNAPSHOT_PAGE_SIZE = 75;
const EMPTY_BACKOFF_MS = 25;
const ERROR_BACKOFF_MS = 2000;
const IDLE_EMPTY_SEGMENTS = 40;
const CONNECT_BACKOFF_INITIAL_MS = 5000;
const CONNECT_BACKOFF_MAX_MS = 60000;
const WS_WAIT_TIMEOUT_MS = 60_000;
const INLINE_BYTES_LIMIT = 64 * 1024;
const FAILURE_NOTICE_THROTTLE_MS = 60_000;
const REVISION_SAVE_DEBOUNCE_MS = 1000;

function sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function toWebSocketUrl(backendUrl: string): string {
    const url = new URL(backendUrl);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.pathname = "/worker";
    url.search = "";
    url.hash = "";
    return url.toString();
}

function asError(error: unknown): Error {
    return error instanceof Error ? error : new Error(String(error));
}

function shortErrorMessage(error: unknown): string {
    return asError(error).message;
}

function summarizeMutations(mutations: SyncMutation[]): Record<string, number> {
    return mutations.reduce<Record<string, number>>((summary, mutation) => {
        summary[mutation.operation] = (summary[mutation.operation] ?? 0) + 1;
        return summary;
    }, {});
}

function summarizeServerChanges(changes: ServerChange[]): Record<string, number> {
    return changes.reduce<Record<string, number>>((summary, change) => {
        summary[change.operation] = (summary[change.operation] ?? 0) + 1;
        return summary;
    }, {});
}

function remoteChangePaths(change: ServerChange): string[] {
    return change.toPath ? [change.path, change.toPath] : [change.path];
}

type SnapshotPath = {
    path: string;
    isFolder: boolean;
};

async function sha256Hex(bytes: Uint8Array): Promise<string> {
    const hash = await crypto.subtle.digest("SHA-256", exactArrayBuffer(bytes));
    return [...new Uint8Array(hash)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

export class SyncClient {
    private ws: WebSocket | null = null;
    private serverUrl: string;
    private clientId: string;
    private clientKey: string;
    private clientName: string;
    private lastPulledRevision: string;
    private lastUploadedRevisionHint: string;
    private draining = false;
    private stopped = false;
    private flushTimer: number | null = null;
    private pollInterval: number | null = null;
    private authenticated = false;
    private authPromise: Promise<WebSocket> | null = null;
    private startupSyncPromise: Promise<void> | null = null;
    private readonly session = new SyncSession();
    private perfFlags: SyncPerfFlags = mergeSyncPerfFlags();
    private syncDirty = true;
    private backgroundPaused = false;
    private startupSyncCountThisLoad = 0;
    private docSyncVectorCache = new Map<string, { localVectorB64: string; result: DocSyncResult }>();
    private snapshotCheckpoint: { targetRevision: string; cursor: number } | null = null;
    private applyingRemote = false;
    private failedConnectAttempts = 0;
    private nextConnectAt = 0;
    private blobClient: BlobClient;
    private readonly log: Logger;
    private livePushPromise: Promise<void> = Promise.resolve();
    private livePushBacklog: Extract<wsPacket, { type: opType.ChangeBatch | opType.SnapshotReset | opType.SnapshotPage }>[] = [];
    private refreshAuthPromise: Promise<string> | null = null;
    private catchUpPromise: Promise<void> | null = null;
    private pendingPullResponses = 0;
    private lastFailureNoticeAt = 0;
    private pendingLastPulledRevision: string | null = null;
    private revisionFlushTimer: number | null = null;
    private readonly vaultMutator: VaultMutator;
    private readonly yjsApplicator: YjsApplicator;
    private readonly bootstrapUploader: BootstrapUploader;
    private skippedInitialSnapshotPaths = new Set<string>();

    constructor(
        private readonly app: App,
        private readonly outbox: OutboxStore,
        private readonly stateStore: YjsStateStore,
        settings: SyncEngineSettings,
        private readonly onClientKeyRotated: (clientKey: string) => Promise<void> = async () => {},
        private readonly onLastPulledRevisionChanged: (revision: string) => Promise<void> = async () => {},
        private readonly getDocSync: (path: string) => DocSync | undefined = () => undefined,
        private readonly onBootstrapStatus: (status: BootstrapStatus) => void = () => {},
        private readonly onStartupSynced: () => void = () => {},
        private readonly onRemoteConfigApplied: (path: string, bytes: Uint8Array) => void = () => {},
        private readonly onOpenYjsContent: (path: string, content: string) => Promise<boolean> = async () => false,
        private readonly flushOpenYjsChanges: (path: string) => Promise<void> = async () => {},
        private readonly pluginId = "obsidian-sync-engine",
    ) {
        this.perfFlags = mergeSyncPerfFlags(settings.perfFlags, Platform.isMobile);
        this.serverUrl = toWebSocketUrl(settings.backendUrl);
        this.clientId = settings.clientId;
        this.clientKey = settings.clientKey;
        this.clientName = settings.clientName;
        this.lastPulledRevision = settings.lastPulledRevision;
        this.lastUploadedRevisionHint = settings.lastPulledRevision;
        this.blobClient = new BlobClient(settings.backendUrl, settings.clientKey, () => this.refreshBlobAuth());
        this.vaultMutator = new VaultMutator(app, stateStore);
        this.yjsApplicator = new YjsApplicator({
            stateStore,
            vaultMutator: this.vaultMutator,
            readVaultContent: path => this.readVaultContent(path),
            getDocSync,
            onOpenYjsContent,
            flushOpenYjsChanges,
        });
        this.log = rootLog.child({
            clientId: this.clientId.slice(0, 18),
            clientName: this.clientName,
        });
        this.bootstrapUploader = new BootstrapUploader(
            app,
            stateStore,
            settings,
            () => this.ensureAuthenticatedSocket(),
            this.log,
            this.onBootstrapStatus,
            pluginId,
        );
    }

    isApplyingRemoteChanges(path?: string): boolean {
        if (path) {
            return this.vaultMutator.isApplyingRemoteChanges(path);
        }
        return this.applyingRemote || this.vaultMutator.isApplyingRemoteChanges();
    }

    private isSyncableConfigPath(path: string): boolean {
        const configDir = this.app.vault.configDir.replace(/^\/+|\/+$/g, "");
        const normalized = normalizePath(path);
        return (
            (normalized === configDir || normalized.startsWith(`${configDir}/`))
            && shouldSyncPath(normalized, this.app.vault.configDir, this.pluginId)
            && !shouldUseYjs(normalized, this.app.vault.configDir)
        );
    }

    start(): void {
        this.stopped = false;
        this.recordConnectionSuccess();
        this.log.info("sync client starting", {
            serverUrl: this.serverUrl,
            lastPulledRevision: this.lastPulledRevision,
            perfProfile: this.perfFlags,
            deferStartupSyncMs: this.perfFlags.deferStartupSyncMs,
        });
        const deferMs = this.perfFlags.deferStartupSyncMs;
        if (deferMs > 0) {
            this.log.info("deferring startup sync", { deferMs });
            window.setTimeout(() => {
                if (!this.stopped) {
                    this.connectSoon();
                }
            }, deferMs);
        } else {
            this.connectSoon();
        }
        this.pollInterval = window.setInterval(() => {
            if (this.backgroundPaused) {
                return;
            }
            if (this.session.isReady()) {
                if (this.perfFlags.pollOnlyWhenDirty && !this.syncDirty) {
                    return;
                }
                void this.catchUpToServer().catch(error => {
                    this.log.warn("periodic sync catch-up failed", errorContext(error));
                    void this.reconnectCatchUp().catch(inner => {
                        this.log.warn("reconnect catch-up failed after periodic error", errorContext(inner));
                    });
                });
                return;
            }
            this.connectSoon();
        }, this.perfFlags.pollIntervalMs);
    }

    pauseBackgroundWork(): void {
        this.backgroundPaused = true;
        if (this.flushTimer !== null) {
            window.clearTimeout(this.flushTimer);
            this.flushTimer = null;
        }
    }

    resumeBackgroundWork(): void {
        if (!this.backgroundPaused) {
            return;
        }
        this.backgroundPaused = false;
        this.syncDirty = true;
        if (this.session.isReady()) {
            void this.reconnectCatchUp();
        } else {
            this.connectSoon();
        }
    }

    private getFlushDelayMs(): number {
        return this.perfFlags.flushDelayMs;
    }

    private isSessionReady(): boolean {
        return this.session.isReady();
    }

    /** @deprecated Tests and legacy callers — prefer session.isReady() */
    get startupSynced(): boolean {
        return this.session.isReady();
    }

    set startupSynced(value: boolean) {
        if (value) {
            this.session.markReady();
        } else {
            this.session.resetSession();
        }
    }

    stop(): void {
        this.stopped = true;
        this.log.info("sync client stopping");
        if (this.flushTimer !== null) {
            window.clearTimeout(this.flushTimer);
            this.flushTimer = null;
        }
        if (this.pollInterval !== null) {
            window.clearInterval(this.pollInterval);
            this.pollInterval = null;
        }
        if (this.revisionFlushTimer !== null) {
            globalThis.clearTimeout(this.revisionFlushTimer);
            this.revisionFlushTimer = null;
        }
        void this.flushPendingLastPulledRevision().catch(error => {
            this.log.error("failed to flush last pulled revision on stop", errorContext(error));
        });
        this.closeSocket();
    }

    updateSettings(settings: SyncEngineSettings): void {
        const nextUrl = toWebSocketUrl(settings.backendUrl);
        const authChanged =
            settings.clientId !== this.clientId ||
            settings.clientKey !== this.clientKey ||
            settings.clientName !== this.clientName;
        this.clientId = settings.clientId;
        this.clientKey = settings.clientKey;
        this.clientName = settings.clientName;
        this.lastPulledRevision = settings.lastPulledRevision;
        this.lastUploadedRevisionHint = settings.lastPulledRevision;
        this.blobClient.update(settings.backendUrl, settings.clientKey);
        this.bootstrapUploader.update(settings);
        if (nextUrl !== this.serverUrl || authChanged) {
            this.log.info("sync settings changed; reconnecting", {
                backendChanged: nextUrl !== this.serverUrl,
                authChanged,
                nextUrl,
            });
            this.serverUrl = nextUrl;
            this.startupSyncPromise = null;
            this.session.resetSession();
            this.recordConnectionSuccess();
            this.closeSocket({ resetSession: true });
        }
        this.perfFlags = mergeSyncPerfFlags(settings.perfFlags, Platform.isMobile);
        this.connectSoon();
    }

    async uploadBlob(path: string, bytes: Uint8Array): Promise<{ byteSize: number; contentSha256: string }> {
        await this.ensureAuthenticatedSocket();
        const contentSha256 = await sha256Hex(bytes);
        this.log.debug("uploading blob", { path, byteSize: bytes.byteLength, contentSha256 });
        await this.blobClient.upload(path, bytes, contentSha256);
        return { byteSize: bytes.byteLength, contentSha256 };
    }

    async generateBootstrapLink(vaultName: string, configDir: string, pluginId: string): Promise<void> {
        await this.ensureStartupSynced();
        const openWs = await this.ensureAuthenticatedSocket();
        const backendUrl = this.httpBackendUrl();
        this.log.info("creating bootstrap link", { vaultName, configDir, pluginId, backendUrl });
        openWs.send(encodePacket({
            type: opType.BootstrapCreate,
            vaultName,
            backendUrl,
            configDir,
            pluginId,
        }));
    }

    connectSoon(): void {
        if (this.stopped || this.startupSyncPromise) {
            return;
        }
        if (this.session.isReady()) {
            void this.reconnectCatchUp();
            return;
        }
        if (Date.now() < this.nextConnectAt) {
            return;
        }

        this.startupSyncPromise = this.runStartupSync()
            .catch(error => {
                this.recordConnectionFailure(error);
                this.closeSocket({ resetSession: true });
            })
            .finally(() => {
                this.startupSyncPromise = null;
                if (this.session.isReady()) {
                    this.wakeSoon();
                }
            });
    }

    private async reconnectCatchUp(): Promise<void> {
        if (this.stopped || this.startupSyncPromise || !this.session.isReady()) {
            return;
        }
        if (Date.now() < this.nextConnectAt) {
            return;
        }
        try {
            await this.catchUpToServer();
            this.recordConnectionSuccess();
            this.wakeSoon();
        } catch (error) {
            this.recordConnectionFailure(error);
            this.closeSocket();
            const action = this.session.onTransportLost(this.perfFlags);
            if (action === "startup") {
                this.connectSoon();
            }
        }
    }

    wakeSoon(): void {
        this.syncDirty = true;
        if (this.stopped || this.startupSyncPromise || !this.session.isReady() || this.backgroundPaused) {
            return;
        }
        if (this.flushTimer !== null) {
            window.clearTimeout(this.flushTimer);
        }

        this.flushTimer = window.setTimeout(() => {
            this.flushTimer = null;
            void this.drainOutbox();
        }, this.getFlushDelayMs());
    }

    async drainOutbox(): Promise<void> {
        if (this.draining || this.stopped || this.startupSyncPromise || !this.session.isReady() || this.backgroundPaused) {
            return;
        }

        this.draining = true;
        this.log.debug("outbox drain starting");
        try {
            let emptyCount = 0;
            while (!this.stopped && this.session.isReady() && !this.backgroundPaused) {
                let segment: OutboxSegment | null = null;
                try {
                    await this.livePushPromise.catch(() => {});
                    if (this.stopped || !this.session.isReady()) {
                        return;
                    }
                    segment = await this.outbox.claimNextSegment(true);
                    if (!segment) {
                        emptyCount++;
                        if (emptyCount >= IDLE_EMPTY_SEGMENTS) {
                            if (!(await this.outbox.hasPendingChanges())) {
                                this.syncDirty = false;
                            }
                            return;
                        }
                        await sleep(EMPTY_BACKOFF_MS);
                        if (this.stopped || !this.session.isReady()) {
                            return;
                        }
                        continue;
                    }

                    emptyCount = 0;
                    this.log.debug("claimed outbox segment", { segmentId: segment.id, segmentPath: segment.path });
                    await this.sendSegment(segment);
                    await this.outbox.completeSegment(segment);
                    this.log.debug("completed outbox segment", { segmentId: segment.id });
                    await sleep(0);
                } catch (error) {
                    this.log.error("failed to drain outbox", {
                        segmentId: segment?.id,
                        ...errorContext(error),
                    });
                    this.showFailureNotice(`Sync upload failed; retrying: ${shortErrorMessage(error)}`);
                    if (segment) {
                        await this.outbox.releaseSegment(segment);
                        this.log.warn("released outbox segment after failure", { segmentId: segment.id });
                    }
                    this.closeSocket();
                    await sleep(ERROR_BACKOFF_MS);
                    if (!this.session.isReady()) {
                        return;
                    }
                    void this.reconnectCatchUp();
                }
            }
        } finally {
            this.draining = false;
            this.log.debug("outbox drain stopped");
        }
    }

    private async ensureStartupSynced(): Promise<void> {
        if (this.session.isReady()) {
            return;
        }
        if (this.startupSyncPromise) {
            await this.startupSyncPromise;
            if (this.session.isReady()) {
                return;
            }
        }
        await this.runStartupSync();
    }

    private async runStartupSync(): Promise<void> {
        this.startupSyncCountThisLoad++;
        if (this.session.exceededStartupBudget(2)) {
            this.log.error("startup sync invoked too many times this session", {
                count: this.startupSyncCountThisLoad,
            });
            new Notice("Sync keeps restarting; check connection or use Reset sync in settings.");
        }
        this.session.recordStartupSyncBegin();
        this.log.info("startup sync beginning", { lastPulledRevision: this.lastPulledRevision });
        const openWs = await this.ensureAuthenticatedSocket();
        await this.flushPendingOutboxForStartup();
        const pullResponse = await this.pullSince(openWs, this.lastPulledRevision);
        await this.consumePullResponse(openWs, pullResponse);
        await this.catchUpToServer(openWs);
        this.session.markReady();
        this.docSyncVectorCache.clear();
        this.recordConnectionSuccess();
        this.drainLivePushBacklog();
        await this.livePushPromise.catch(() => {});
        await this.catchUpToServer(openWs);
        await this.flushPendingLastPulledRevision();
        this.log.info("startup sync complete", { lastPulledRevision: this.lastPulledRevision });
        this.onStartupSynced();
    }

    private async flushPendingOutboxForStartup(): Promise<void> {
        if (!(await this.outbox.hasPendingChanges())) {
            return;
        }
        this.log.info("flushing pending outbox before startup pull");
        while (!this.stopped && await this.outbox.hasPendingChanges()) {
            const segment = await this.outbox.claimNextSegment(true);
            if (!segment) {
                return;
            }
            try {
                await this.sendSegment(segment);
                await this.outbox.completeSegment(segment);
            } catch (error) {
                await this.outbox.releaseSegment(segment);
                throw error;
            }
        }
    }

    private async catchUpToServer(openWs?: WebSocket): Promise<void> {
        if (!openWs && this.catchUpPromise) {
            return this.catchUpPromise;
        }
        const work = this.runCatchUpToServer(openWs);
        if (!openWs) {
            this.catchUpPromise = work.finally(() => {
                this.catchUpPromise = null;
            });
            return this.catchUpPromise;
        }
        return work;
    }

    private async runCatchUpToServer(openWs?: WebSocket): Promise<void> {
        if (this.stopped) {
            return;
        }
        let ws = openWs ?? await this.ensureAuthenticatedSocket();
        for (let attempt = 0; attempt < 20; attempt++) {
            const before = this.lastPulledRevision;
            const packet = await this.pullSince(ws, before);
            if (packet.type === opType.InitRequired) {
                await this.uploadInitialSnapshot(ws);
            } else if (packet.type === opType.ChangeBatch) {
                if (packet.changes.length === 0) {
                    return;
                }
                await this.applyChangeBatch(packet);
            } else if (packet.type === opType.SnapshotReset || packet.type === opType.SnapshotPage) {
                await this.applySnapshotFromPull(ws, before, packet);
            } else {
                throw new Error(`Unexpected pull response: ${packet.type}`);
            }
            if (this.lastPulledRevision === before) {
                return;
            }
            ws = await this.ensureAuthenticatedSocket();
        }
        throw new Error("Sync catch-up did not converge");
    }

    private recordConnectionFailure(error: unknown): void {
        this.failedConnectAttempts++;
        const exponent = Math.min(this.failedConnectAttempts - 1, 6);
        const delay = Math.min(CONNECT_BACKOFF_INITIAL_MS * (2 ** exponent), CONNECT_BACKOFF_MAX_MS);
        this.nextConnectAt = Date.now() + delay;
        this.log.warn("sync client connection failed; retrying", {
            retryInMs: delay,
            failedConnectAttempts: this.failedConnectAttempts,
            ...errorContext(error),
        });
        this.showFailureNotice(
            `Sync startup failed; retrying in ${Math.ceil(delay / 1000)}s: ${shortErrorMessage(error)}`,
        );
    }

    private recordConnectionSuccess(): void {
        this.failedConnectAttempts = 0;
        this.nextConnectAt = 0;
    }

    private async sendSegment(segment: OutboxSegment): Promise<void> {
        let openWs = await this.ensureAuthenticatedSocket();
        const jsonl = await this.prepareSegmentJsonl(openWs, segment);
        openWs = await this.ensureAuthenticatedSocket();
        const packet: wsPacket = {
            type: opType.UpdateBatch,
            segmentId: segment.id,
            jsonl,
        };
        const ack = withTimeout(
            this.waitForBatchAck(openWs, segment.id),
            WS_WAIT_TIMEOUT_MS,
            `Timed out waiting for batch ack (${segment.id})`,
        );
        this.log.debug("sending outbox segment", {
            segmentId: segment.id,
            bytes: jsonl.length,
        });
        openWs.send(encodePacket(packet));
        const revision = await ack;
        this.recordUploadAckRevision(revision);
        this.log.info("outbox segment acknowledged", { segmentId: segment.id, revision });
    }

    private async uploadInitialSnapshot(ws: WebSocket): Promise<string> {
        const packet: wsPacket = {
            type: opType.InitUploadBatch,
            segmentId: `init-${Date.now()}`,
            changes: await this.readVaultSnapshot(),
        };
        this.log.info("uploading initial snapshot", {
            segmentId: packet.segmentId,
            changes: packet.changes.length,
            operations: summarizeMutations(packet.changes),
        });
        ws = await this.ensureAuthenticatedSocket();
        const ack = withTimeout(
            this.waitForBatchAck(ws, packet.segmentId),
            WS_WAIT_TIMEOUT_MS,
            `Timed out waiting for init upload ack (${packet.segmentId})`,
        );
        ws.send(encodePacket(packet));
        const revision = await ack;
        this.recordUploadAckRevision(revision);
        this.log.info("initial snapshot acknowledged", { segmentId: packet.segmentId, revision });
        return revision;
    }

    private async readVaultSnapshot(): Promise<SyncMutation[]> {
        const created = Date.now();
        const changes: SyncMutation[] = [];
        this.skippedInitialSnapshotPaths.clear();
        const paths = await this.listSnapshotPaths();
        this.log.debug("reading vault snapshot", { paths: paths.length });

        for (const entry of paths) {
            if (entry.isFolder) {
                changes.push({
                    mutationId: crypto.randomUUID(),
                    operation: "CreateFolder",
                    path: entry.path,
                    isFolder: true,
                    created,
                });
            }
        }

        for (const entry of paths) {
            if (!entry.isFolder) {
                const isYjs = shouldUseYjs(entry.path, this.app.vault.configDir);
                if (isYjs) {
                    const loaded = this.app.vault.getAbstractFileByPath(entry.path);
                    const content = loaded instanceof TFile
                        ? await this.app.vault.read(loaded)
                        : await this.app.vault.adapter.read(entry.path);
                    let yjsState = await this.stateStore.get(entry.path);
                    if (!yjsState) {
                        yjsState = docStateFromContent(content, Y);
                        await this.stateStore.put(entry.path, yjsState);
                    }
                    await this.stateStore.putContentHash(entry.path, await sha256Hex(new TextEncoder().encode(content)));
                    changes.push({
                        mutationId: crypto.randomUUID(),
                        operation: "UpsertFile",
                        path: entry.path,
                        content,
                        yjsState,
                        isFolder: false,
                        isYjs: true,
                        storageKind: "text",
                        created,
                    });
                    continue;
                }

                const contentBytes = new Uint8Array(await this.app.vault.adapter.readBinary(entry.path));
                const base: SyncMutation = {
                    mutationId: crypto.randomUUID(),
                    operation: "UpsertFile",
                    path: entry.path,
                    isFolder: false,
                    isYjs: false,
                    byteSize: contentBytes.byteLength,
                    contentSha256: await sha256Hex(contentBytes),
                    created,
                };
                if (contentBytes.byteLength > INLINE_BYTES_LIMIT) {
                    try {
                        await this.blobClient.upload(entry.path, contentBytes, base.contentSha256!);
                    } catch (error) {
                        this.skippedInitialSnapshotPaths.add(normalizePath(entry.path));
                        this.log.error("skipping large file during initial snapshot after blob upload failure", {
                            path: entry.path,
                            byteSize: contentBytes.byteLength,
                            ...errorContext(error),
                        });
                        this.showFailureNotice(
                            `Sync skipped a large file during initial upload: ${entry.path} (${shortErrorMessage(error)})`,
                        );
                        continue;
                    }
                    changes.push({
                        ...base,
                        storageKind: "lo",
                    });
                } else {
                    changes.push({
                        ...base,
                        storageKind: "bytea",
                        contentBytes,
                    });
                }
            }
        }

        return changes;
    }

    private async shouldUploadFirstSyncOverSnapshot(packet: Extract<wsPacket, { type: opType.SnapshotReset }>): Promise<boolean> {
        const snapshotPaths = new Set(packet.files.map(file => normalizePath(file.path)));
        return this.shouldUploadFirstSyncOverSnapshotPaths(snapshotPaths);
    }

    private async shouldUploadFirstSyncOverSnapshotPaths(snapshotPaths: Set<string>): Promise<boolean> {
        if (this.lastPulledRevision !== "0") {
            return false;
        }
        const localPaths = await this.listSnapshotPaths();
        return localPaths.some(entry => {
            const path = normalizePath(entry.path);
            return !this.skippedInitialSnapshotPaths.has(path) && !snapshotPaths.has(path);
        });
    }

    private async listSnapshotPaths(): Promise<SnapshotPath[]> {
        const byPath = new Map<string, SnapshotPath>();
        for (const file of this.app.vault.getAllLoadedFiles()) {
            if (!shouldSyncPath(file.path, this.app.vault.configDir, this.pluginId)) {
                continue;
            }
            byPath.set(file.path, {
                path: file.path,
                isFolder: file instanceof TFolder,
            });
        }
        await this.addAdapterPaths("", byPath);
        await this.addAdapterPaths(this.app.vault.configDir, byPath);
        return [...byPath.values()].sort((a, b) => {
            if (a.isFolder !== b.isFolder) {
                return a.isFolder ? -1 : 1;
            }
            return a.path.localeCompare(b.path);
        });
    }

    private async addAdapterPaths(dir: string, byPath: Map<string, SnapshotPath>): Promise<void> {
        if (dir && !(await this.app.vault.adapter.exists(dir))) {
            return;
        }
        const listed = await this.app.vault.adapter.list(dir);
        for (const folder of listed.folders) {
            if (shouldSyncPath(folder, this.app.vault.configDir, this.pluginId)) {
                byPath.set(folder, { path: folder, isFolder: true });
                await this.addAdapterPaths(folder, byPath);
            }
        }
        for (const file of listed.files) {
            if (shouldSyncPath(file, this.app.vault.configDir, this.pluginId)) {
                byPath.set(file, { path: file, isFolder: false });
            }
        }
    }

    private async applyChangeBatch(packet: Extract<wsPacket, { type: opType.ChangeBatch }>): Promise<void> {
        this.log.info("applying change batch", {
            fromRevision: packet.fromRevision,
            serverRevision: packet.serverRevision,
            changes: packet.changes.length,
            operations: summarizeServerChanges(packet.changes),
        });
        const unappliedChanges = packet.changes.filter(change => BigInt(change.revision) > BigInt(this.lastPulledRevision));
        if (unappliedChanges.length === 0) {
            this.log.debug("change batch contained no unapplied changes", {
                fromRevision: packet.fromRevision,
                serverRevision: packet.serverRevision,
                lastPulledRevision: this.lastPulledRevision,
            });
            return;
        }
        await this.applyServerChanges(unappliedChanges);
        const appliedRevision = unappliedChanges.reduce((max, change) => {
            return BigInt(change.revision) > BigInt(max) ? change.revision : max;
        }, packet.fromRevision);
        await this.persistLastPulledRevision(appliedRevision);
    }

    private async consumePullResponse(ws: WebSocket, pullResponse: wsPacket): Promise<void> {
        if (pullResponse.type === opType.InitRequired) {
            if (Platform.isMobile && this.perfFlags.skipFirstSyncBootstrapUpload) {
                this.log.warn("mobile skipping empty-server bootstrap upload", {
                    serverRevision: pullResponse.serverRevision,
                });
                new Notice("Sync server is empty. Open this vault on desktop once to seed sync, then reopen on mobile.");
                throw new Error("Mobile deferred empty-server bootstrap (use desktop to seed)");
            }
            this.log.info("server requires bootstrap upload", { serverRevision: pullResponse.serverRevision });
            const revision = await this.bootstrapUploader.uploadAuthoritativeSnapshot();
            await this.persistLastPulledRevision(revision);
            return;
        }
        if (pullResponse.type === opType.ChangeBatch) {
            this.log.info("startup pull returned change batch", {
                fromRevision: pullResponse.fromRevision,
                serverRevision: pullResponse.serverRevision,
                changes: pullResponse.changes.length,
                operations: summarizeServerChanges(pullResponse.changes),
            });
            await this.applyChangeBatch(pullResponse);
            return;
        }
        if (pullResponse.type === opType.SnapshotReset || pullResponse.type === opType.SnapshotPage) {
            if (pullResponse.type === opType.SnapshotReset) {
                if (BigInt(pullResponse.targetRevision) <= BigInt(this.lastPulledRevision)) {
                    this.log.info("startup pull snapshot already applied", {
                        targetRevision: pullResponse.targetRevision,
                        lastPulledRevision: this.lastPulledRevision,
                    });
                    return;
                }
                this.log.warn("startup pull returned snapshot reset", {
                    targetRevision: pullResponse.targetRevision,
                    files: pullResponse.files.length,
                });
                if (await this.shouldUploadFirstSyncOverSnapshot(pullResponse)) {
                    await this.uploadFirstSyncBootstrap(pullResponse);
                } else {
                    await this.applySnapshotReset(pullResponse);
                }
                return;
            }
            if (this.perfFlags.skipFirstSyncBootstrapUpload) {
                await this.applySnapshotFromPull(ws, this.lastPulledRevision, pullResponse);
                return;
            }
            const { targetRevision, fileCount, snapshotPaths } = await this.collectSnapshotPageMeta(
                ws,
                this.lastPulledRevision,
                pullResponse,
            );
            if (BigInt(targetRevision) <= BigInt(this.lastPulledRevision)) {
                this.log.info("startup pull snapshot already applied", {
                    targetRevision,
                    lastPulledRevision: this.lastPulledRevision,
                });
                return;
            }
            this.log.warn("startup pull returned snapshot pages", {
                targetRevision,
                files: fileCount,
            });
            if (await this.shouldUploadFirstSyncOverSnapshotPaths(snapshotPaths)) {
                await this.uploadFirstSyncBootstrap({ type: opType.SnapshotReset, targetRevision, files: [] });
            } else {
                await this.applySnapshotFromPull(ws, this.lastPulledRevision, pullResponse);
            }
            return;
        }
        throw new Error(`Unexpected pull response: ${pullResponse.type}`);
    }

    private async collectSnapshotPageMeta(
        ws: WebSocket,
        revision: string,
        first: Extract<wsPacket, { type: opType.SnapshotPage }>,
    ): Promise<{ targetRevision: string; fileCount: number; snapshotPaths: Set<string> }> {
        const snapshotPaths = new Set<string>();
        let fileCount = 0;
        let targetRevision = first.targetRevision;
        let cursor = first.cursor;
        let page: Extract<wsPacket, { type: opType.SnapshotPage }> = first;
        while (true) {
            for (const file of page.files) {
                snapshotPaths.add(normalizePath(file.path));
            }
            fileCount += page.files.length;
            if (!page.hasMore) {
                this.snapshotCheckpoint = null;
                break;
            }
            this.snapshotCheckpoint = { targetRevision, cursor };
            const next = await this.pullSince(ws, revision, cursor);
            if (next.type !== opType.SnapshotPage) {
                throw new Error(`Expected SnapshotPage, got ${next.type}`);
            }
            page = next;
            targetRevision = page.targetRevision;
            cursor = page.cursor;
        }
        return { targetRevision, fileCount, snapshotPaths };
    }

    /** Apply snapshot pages as they arrive instead of holding the full vault in memory. */
    private async applySnapshotFromPull(
        ws: WebSocket,
        revision: string,
        first: Extract<wsPacket, { type: opType.SnapshotReset | opType.SnapshotPage }>,
    ): Promise<void> {
        if (first.type === opType.SnapshotReset) {
            await this.applySnapshotReset(first);
            return;
        }
        if (BigInt(first.targetRevision) <= BigInt(this.lastPulledRevision)) {
            return;
        }
        const snapshotPaths = new Set<string>();
        let targetRevision = first.targetRevision;
        let cursor = first.cursor;
        let page: Extract<wsPacket, { type: opType.SnapshotPage }> = first;
        let applied = 0;
        while (true) {
            for (const file of page.files) {
                snapshotPaths.add(normalizePath(file.path));
            }
            await this.applyServerChanges(page.files);
            applied += page.files.length;
            if (!page.hasMore) {
                this.snapshotCheckpoint = null;
                targetRevision = page.targetRevision;
                break;
            }
            this.snapshotCheckpoint = { targetRevision, cursor };
            const next = await this.pullSince(ws, revision, cursor);
            if (next.type !== opType.SnapshotPage) {
                throw new Error(`Expected SnapshotPage, got ${next.type}`);
            }
            page = next;
            targetRevision = page.targetRevision;
            cursor = page.cursor;
        }
        await this.finalizeSnapshotReset(snapshotPaths, targetRevision, applied);
    }

    private async finalizeSnapshotReset(
        snapshotPaths: Set<string>,
        targetRevision: string,
        appliedFiles: number,
    ): Promise<void> {
        if (BigInt(targetRevision) <= BigInt(this.lastPulledRevision)) {
            return;
        }
        const toDelete = [...this.app.vault.getFiles()]
            .filter(file => shouldSyncPath(file.path, this.app.vault.configDir, this.pluginId) && !snapshotPaths.has(normalizePath(file.path)));
        const hasPendingChanges = await this.outbox.hasPendingChanges();
        const isFirstSync = this.lastPulledRevision === "0";
        this.log.warn("finalizing snapshot reset", {
            targetRevision,
            appliedFiles,
            localFilesMissingFromSnapshot: toDelete.length,
            hasPendingChanges,
        });
        if (toDelete.length > 0 && (hasPendingChanges || isFirstSync)) {
            const reason = isFirstSync ? "during first sync" : "while pending changes upload";
            new Notice(`Sync snapshot reset: preserving ${toDelete.length} local file(s) ${reason}`);
            this.log.warn("preserved local files missing from snapshot", {
                targetRevision,
                files: toDelete.length,
                reason,
            });
        } else if (toDelete.length > 0) {
            new Notice(`Sync snapshot reset: removing ${toDelete.length} local file(s) not on server`);
            await this.deletePathsMissingFromSnapshot(snapshotPaths);
        }
        await this.persistLastPulledRevision(targetRevision);
    }

    private async uploadFirstSyncBootstrap(
        snapshot: Extract<wsPacket, { type: opType.SnapshotReset }>,
    ): Promise<void> {
        if (this.perfFlags.skipFirstSyncBootstrapUpload) {
            this.log.warn("skipping full-vault bootstrap upload; applying server snapshot instead", {
                targetRevision: snapshot.targetRevision,
                files: snapshot.files.length,
            });
            if (snapshot.files.length > 0) {
                await this.applySnapshotReset(snapshot);
            } else {
                new Notice("Sync: local-only files kept; upload from desktop to replace server snapshot if needed.");
            }
            return;
        }
        this.log.warn("first sync snapshot is missing local files; replacing server with bootstrap snapshot", {
            targetRevision: snapshot.targetRevision,
            files: snapshot.files.length,
        });
        const revision = await this.bootstrapUploader.uploadAuthoritativeSnapshot();
        await this.persistLastPulledRevision(revision);
        new Notice("Sync completed first sync by uploading this vault snapshot");
    }

    private async applySnapshotReset(packet: Extract<wsPacket, { type: opType.SnapshotReset }>): Promise<void> {
        if (BigInt(packet.targetRevision) <= BigInt(this.lastPulledRevision)) {
            this.log.debug("skipping snapshot reset; revision already current", {
                targetRevision: packet.targetRevision,
                lastPulledRevision: this.lastPulledRevision,
            });
            return;
        }
        const snapshotPaths = new Set(packet.files.map(file => normalizePath(file.path)));
        await this.applyServerChanges(packet.files);
        await this.finalizeSnapshotReset(snapshotPaths, packet.targetRevision, packet.files.length);
    }

    private async applyServerChanges(changes: ServerChange[]): Promise<void> {
        this.applyingRemote = true;
        const yieldEvery = this.perfFlags.mobileApplyYieldEvery;
        try {
            let applied = 0;
            for (const change of changes) {
                if (
                    !shouldSyncPath(change.path, this.app.vault.configDir, this.pluginId) ||
                    (change.toPath && !shouldSyncPath(change.toPath, this.app.vault.configDir, this.pluginId))
                ) {
                    this.log.warn("skipping ignored remote change", {
                        revision: change.revision,
                        operation: change.operation,
                        path: change.path,
                        toPath: change.toPath,
                    });
                    continue;
                }
                this.log.debug("applying remote change", {
                    revision: change.revision,
                    operation: change.operation,
                    path: change.path,
                    toPath: change.toPath,
                    clientId: change.clientId,
                    storageKind: change.storageKind,
                    byteSize: change.byteSize,
                });
                if (change.clientId === this.clientId) {
                    this.log.debug("skipping echoed local change", {
                        revision: change.revision,
                        operation: change.operation,
                        path: change.path,
                    });
                    continue;
                }
                await this.vaultMutator.runRemoteMutation(remoteChangePaths(change), async () => {
                    if (change.operation === "CreateFolder") {
                        await this.vaultMutator.ensureFolder(change.path);
                    } else if (change.operation === "UpsertFile") {
                        let appliedBytes: Uint8Array | null = null;
                        if (change.storageKind === "lo") {
                            appliedBytes = await this.blobClient.download(change.path);
                            await this.vaultMutator.upsertBinaryFile(change.path, appliedBytes);
                        } else if (change.contentBytes) {
                            appliedBytes = change.contentBytes;
                            await this.vaultMutator.upsertBinaryFile(change.path, change.contentBytes);
                        } else if (change.isYjs) {
                            const state = change.yjsState ?? docStateFromContent(change.content ?? "", Y);
                            await this.yjsApplicator.applyState(change.path, state);
                        } else {
                            const content = change.content ?? "";
                            appliedBytes = new TextEncoder().encode(content);
                            await this.vaultMutator.upsertTextFile(change.path, content);
                        }
                        if (appliedBytes && this.isSyncableConfigPath(change.path)) {
                            this.onRemoteConfigApplied(change.path, appliedBytes);
                        }
                    } else if (change.operation === "Delete") {
                        await this.vaultMutator.deletePath(change.path);
                    } else if (change.operation === "Rename" && change.toPath) {
                        await this.vaultMutator.renamePath(change.path, change.toPath);
                    } else if (change.operation === "YjsUpdate") {
                        if (change.yjsState) {
                            await this.yjsApplicator.applyState(change.path, change.yjsState);
                        } else if (change.data) {
                            await this.yjsApplicator.applyUpdate(change.path, change.data);
                        }
                    }
                });
                applied++;
                if (yieldEvery > 0 && applied % yieldEvery === 0) {
                    await sleep(0);
                }
            }
        } finally {
            this.applyingRemote = false;
        }
    }

    private async deletePathsMissingFromSnapshot(paths: Set<string>): Promise<void> {
        const files = [...this.app.vault.getFiles()]
            .filter(file => shouldSyncPath(file.path, this.app.vault.configDir, this.pluginId) && !paths.has(normalizePath(file.path)))
            .sort((a, b) => b.path.length - a.path.length);
        await this.vaultMutator.runRemoteMutation(files.map(file => file.path), async () => {
            for (const file of files) {
                await this.app.fileManager.trashFile(file);
                await this.stateStore.delete(file.path);
            }
        });
    }

    private async readVaultContent(path: string): Promise<string> {
        const existing = this.app.vault.getAbstractFileByPath(path);
        return existing instanceof TFile ? this.app.vault.read(existing) : "";
    }

    private async prepareSegmentJsonl(ws: WebSocket, segment: OutboxSegment): Promise<string> {
        const inputRows = await this.outbox.readSegment(segment);
        const rows = inputRows.filter(row => {
            const shouldKeep = shouldSyncPath(row.path, this.app.vault.configDir, this.pluginId) &&
                (!row.toPath || shouldSyncPath(row.toPath, this.app.vault.configDir, this.pluginId));
            if (!shouldKeep) {
                this.log.warn("dropping ignored outbox row", {
                    segmentId: segment.id,
                    operation: row.operation,
                    path: row.path,
                    toPath: row.toPath,
                });
            }
            return shouldKeep;
        });
        this.log.debug("preparing outbox segment", {
            segmentId: segment.id,
            rows: inputRows.length,
            filteredRows: rows.length,
            operations: summarizeMutations(rows),
        });
        const yjsPaths = [...new Set(
            rows
                .filter(row => row.operation === "YjsUpdate")
                .map(row => row.path),
        )];

        const coalesced = new Map<string, SyncMutation>();
        if (yjsPaths.length > 0) {
            this.log.debug("coalescing Yjs updates before upload", {
                segmentId: segment.id,
                paths: yjsPaths,
            });
            const resolved: {
                path: string;
                doc: Y.Doc;
                destroy: () => void;
                stateVector: Uint8Array;
                created: number;
                openDoc?: DocSync;
            }[] = [];

            for (const path of yjsPaths) {
                const pathRows = rows.filter(row => row.operation === "YjsUpdate" && row.path === path);
                const { doc, destroy } = await this.yjsApplicator.resolveYdoc(path);
                resolved.push({
                    path,
                    doc,
                    destroy,
                    stateVector: Y.encodeStateVector(doc),
                    created: Math.max(...pathRows.map(row => row.created)),
                    openDoc: this.getDocSync(path),
                });
            }

            try {
                const cachedByPath = new Map<string, DocSyncResult>();
                const needDocSync: typeof resolved = [];
                for (const entry of resolved) {
                    const vectorB64 = bytesToBase64(entry.stateVector);
                    const cached = this.perfFlags.docSyncCache
                        ? this.docSyncVectorCache.get(entry.path)
                        : undefined;
                    if (cached && cached.localVectorB64 === vectorB64) {
                        cachedByPath.set(entry.path, cached.result);
                        continue;
                    }
                    needDocSync.push(entry);
                }
                if (needDocSync.length > 0) {
                    const ack = await this.requestDocSync(
                        ws,
                        needDocSync.map(entry => ({
                            path: entry.path,
                            stateVector: entry.stateVector,
                            content: entry.doc.getText(MARKDOWN_FIELD).toJSON(),
                        })),
                    );
                    this.log.debug("received DocSync ack", {
                        segmentId: segment.id,
                        paths: ack.paths.map(path => path.path),
                    });
                    for (const syncResult of ack.paths) {
                        const entry = needDocSync.find(item => item.path === syncResult.path);
                        if (!entry) {
                            continue;
                        }
                        if (this.perfFlags.docSyncCache) {
                            this.docSyncVectorCache.set(syncResult.path, {
                                localVectorB64: bytesToBase64(entry.stateVector),
                                result: syncResult,
                            });
                        }
                        cachedByPath.set(syncResult.path, syncResult);
                    }
                }
                for (const entry of resolved) {
                    const syncResult = cachedByPath.get(entry.path);
                    if (!syncResult) {
                        throw new Error(`DocSyncAck missing path ${entry.path}`);
                    }
                    let target = entry.doc.getText(MARKDOWN_FIELD).toJSON();
                    if (shouldApplyDocSyncCatchUp(target, syncResult.yjsState, syncResult.data)) {
                        Y.applyUpdateV2(entry.doc, syncResult.data);
                        target = entry.doc.getText(MARKDOWN_FIELD).toJSON();
                    }
                    const { upload, state } = buildUploadFromSyncedDoc(
                        entry.doc,
                        syncResult.stateVector,
                        syncResult.yjsState,
                        target,
                    );
                    if (entry.openDoc) {
                        const replaceRevision = entry.openDoc.getLocalRevision();
                        if (!(await entry.openDoc.replaceStateIfRevision(state, replaceRevision))) {
                            this.log.debug("skipped stale open-doc state replacement after DocSync", {
                                segmentId: segment.id,
                                path: entry.path,
                            });
                        }
                    } else {
                        await this.stateStore.put(entry.path, state);
                    }
                    coalesced.set(entry.path, {
                        mutationId: crypto.randomUUID(),
                        operation: "YjsUpdate",
                        path: entry.path,
                        data: upload,
                        created: entry.created,
                    });
                }
            } finally {
                for (const entry of resolved) {
                    entry.destroy();
                }
            }
        }

        const pathsUploaded = new Set<string>();
        const output: SyncMutation[] = [];
        for (const row of rows) {
            if (row.operation !== "YjsUpdate") {
                let contentBytes = row.contentBytes;
                let storageKind = row.storageKind;
                let contentSha256 = row.contentSha256;
                let byteSize = row.byteSize;
                if (row.operation === "UpsertFile" && contentBytes && contentBytes.byteLength > INLINE_BYTES_LIMIT) {
                    contentSha256 = contentSha256 ?? await sha256Hex(contentBytes);
                    await this.blobClient.upload(row.path, contentBytes, contentSha256);
                    byteSize = contentBytes.byteLength;
                    contentBytes = undefined;
                    storageKind = "lo";
                }
                output.push({
                    mutationId: row.mutationId,
                    operation: row.operation,
                    path: row.path,
                    toPath: row.toPath,
                    content: row.content,
                    contentBytes,
                    data: row.data,
                    isFolder: row.isFolder,
                    isYjs: row.isYjs,
                    storageKind,
                    byteSize,
                    contentSha256,
                    created: row.created,
                });
                continue;
            }
            if (pathsUploaded.has(row.path)) {
                continue;
            }
            pathsUploaded.add(row.path);
            const merged = coalesced.get(row.path);
            if (merged) {
                output.push(merged);
            }
        }

        this.log.debug("prepared outbox segment payload", {
            segmentId: segment.id,
            inputRows: rows.length,
            outputRows: output.length,
            operations: summarizeMutations(output),
        });
        return encodeUpdateBatchJsonl(output);
    }

    private requestDocSync(
        ws: WebSocket,
        paths: { path: string; stateVector: Uint8Array; content?: string }[],
    ): Promise<Extract<wsPacket, { type: opType.DocSyncAck }>> {
        const response = withTimeout(
            waitForPacket(ws, {
                accept: packet => packet.type === opType.DocSyncAck ? packet : undefined,
                closeMessage: "WebSocket closed before DocSync ack",
                errorMessage: "WebSocket errored before DocSync ack",
            }),
            WS_WAIT_TIMEOUT_MS,
            "Timed out waiting for DocSync ack",
        );
        this.log.debug("requesting DocSync", { paths: paths.map(path => path.path) });
        ws.send(encodePacket({ type: opType.DocSync, paths }));
        return response;
    }

    private async persistLastPulledRevision(revision: string): Promise<void> {
        if (BigInt(revision) <= BigInt(this.lastPulledRevision)) {
            this.log.debug("skipping stale revision persist", {
                revision,
                lastPulledRevision: this.lastPulledRevision,
            });
            return;
        }
        this.lastPulledRevision = revision;
        this.pendingLastPulledRevision = revision;
        if (this.revisionFlushTimer !== null) {
            return;
        }
        this.revisionFlushTimer = globalThis.setTimeout(() => {
            this.revisionFlushTimer = null;
            void this.flushPendingLastPulledRevision().catch(error => {
                this.log.error("failed to persist last pulled revision", errorContext(error));
            });
        }, REVISION_SAVE_DEBOUNCE_MS) as unknown as number;
    }

    private async flushPendingLastPulledRevision(): Promise<void> {
        if (this.revisionFlushTimer !== null) {
            globalThis.clearTimeout(this.revisionFlushTimer);
            this.revisionFlushTimer = null;
        }
        const revision = this.pendingLastPulledRevision;
        if (!revision) {
            return;
        }
        this.pendingLastPulledRevision = null;
        await this.onLastPulledRevisionChanged(revision);
    }

    private recordUploadAckRevision(revision: string): void {
        if (BigInt(revision) <= BigInt(this.lastUploadedRevisionHint)) {
            return;
        }
        this.lastUploadedRevisionHint = revision;
    }

    private showFailureNotice(message: string): void {
        const now = Date.now();
        if (now - this.lastFailureNoticeAt < FAILURE_NOTICE_THROTTLE_MS) {
            return;
        }
        this.lastFailureNoticeAt = now;
        new Notice(message);
    }

    private async ensureAuthenticatedSocket(): Promise<WebSocket> {
        if (this.authPromise) {
            return this.authPromise;
        }

        this.authPromise = this.authenticateSocket();
        try {
            return await this.authPromise;
        } finally {
            this.authPromise = null;
        }
    }

    private async authenticateSocket(): Promise<WebSocket> {
        const openWs = await this.ensureSocket();
        if (this.authenticated) {
            return openWs;
        }

        this.log.debug("authenticating websocket", { lastPulledRevision: this.lastPulledRevision });
        const authPacket: wsPacket = {
            type: opType.Auth,
            clientId: this.clientId,
            clientKey: this.clientKey,
            clientName: this.clientName,
            protocolVersion: PROTOCOL_VERSION,
            lastPulledRevision: this.lastPulledRevision,
        };
        const ack = withTimeout(
            this.waitForAuthAck(openWs),
            WS_WAIT_TIMEOUT_MS,
            "Timed out waiting for auth ack",
        );
        openWs.send(encodePacket(authPacket));
        const packet = await ack;
        if (!packet || packet.type !== opType.AuthAck) {
            throw new Error("Backend did not acknowledge authentication");
        }

        if (!packet.newClientKey.startsWith("obs_sync_")) {
            throw new Error("Backend returned an invalid client key");
        }
        if (packet.newClientKey !== this.clientKey) {
            await this.onClientKeyRotated(packet.newClientKey);
            this.clientKey = packet.newClientKey;
            this.blobClient.update(this.httpBackendUrl(), this.clientKey);
            this.bootstrapUploader.updateClientKey(this.clientKey);
            this.log.info("client key rotated");
        }

        this.authenticated = true;
        this.log.info("websocket authenticated", { serverRevision: packet.serverRevision });
        return openWs;
    }

    private async refreshBlobAuth(): Promise<string> {
        if (this.refreshAuthPromise) {
            return this.refreshAuthPromise;
        }
        this.refreshAuthPromise = (async () => {
            this.log.warn("refreshing blob auth after unauthorized response");
            const wasReady = this.session.isReady();
            const inStartupSync = this.startupSyncPromise !== null;
            if (inStartupSync) {
                if (this.authenticated) {
                    return this.clientKey;
                }
                await this.reauthenticateOpenSocket();
            } else {
                this.closeSocket();
                await this.ensureAuthenticatedSocket();
                await this.catchUpToServer();
            }
            if (wasReady) {
                this.session.markReady();
            }
            return this.clientKey;
        })().finally(() => {
            this.refreshAuthPromise = null;
        });
        return this.refreshAuthPromise;
    }

    private async reauthenticateOpenSocket(): Promise<void> {
        const openWs = this.ws;
        if (!openWs || openWs.readyState !== WebSocket.OPEN) {
            await this.ensureAuthenticatedSocket();
            return;
        }
        this.authenticated = false;
        await this.authenticateSocket();
    }

    private httpBackendUrl(): string {
        const url = new URL(this.serverUrl);
        url.protocol = url.protocol === "wss:" ? "https:" : "http:";
        url.pathname = "";
        url.search = "";
        url.hash = "";
        return url.toString().replace(/\/$/, "");
    }

    private async pullSince(ws: WebSocket, revision: string, snapshotCursor?: number): Promise<wsPacket> {
        this.pendingPullResponses++;
        try {
            const response = withTimeout(
                this.waitForPullResponse(ws),
                WS_WAIT_TIMEOUT_MS,
                "Timed out waiting for pull response",
            );
            ws.send(encodePacket({
                type: opType.PullSince,
                revision,
                ...(snapshotCursor !== undefined ? { snapshotCursor } : {}),
            }));
            return await response;
        } finally {
            this.pendingPullResponses--;
        }
    }

    private async ensureSocket(): Promise<WebSocket> {
        if (this.ws?.readyState === WebSocket.OPEN) {
            return this.ws;
        }

        if (this.ws?.readyState === WebSocket.CONNECTING) {
            await this.waitForOpen(this.ws);
            return this.ws;
        }

        this.closeSocket();
        this.log.debug("opening websocket", { serverUrl: this.serverUrl });
        const nextWs = new WebSocket(this.serverUrl);
        this.ws = nextWs;
        nextWs.addEventListener("close", () => {
            if (this.ws === nextWs) {
                this.ws = null;
                this.authenticated = false;
                const action = this.session.onTransportLost(this.perfFlags);
                if (action === "catchup") {
                    void this.reconnectCatchUp();
                } else {
                    this.connectSoon();
                }
            }
            this.log.debug("websocket closed");
        });
        nextWs.addEventListener("message", event => {
            try {
                const msg = decodePacket(readSocketMessage(event));
                if (msg.type === opType.BootstrapStatus) {
                    this.onBootstrapStatus(msg);
                    return;
                }
                if (msg.type === opType.ChangeBatch || msg.type === opType.SnapshotReset || msg.type === opType.SnapshotPage) {
                    if (this.pendingPullResponses > 0) {
                        return;
                    }
                    this.handleLivePush(msg);
                }
            } catch {
                // Request-specific listeners surface protocol errors.
            }
        });

        await this.waitForOpen(nextWs);
        this.log.debug("websocket opened");
        return nextWs;
    }

    private handleLivePush(packet: Extract<wsPacket, { type: opType.ChangeBatch | opType.SnapshotReset | opType.SnapshotPage }>): void {
        if (this.stopped) {
            return;
        }
        if (!this.session.isReady()) {
            this.livePushBacklog.push(packet);
            if (this.livePushBacklog.length > 100) {
                this.livePushBacklog.shift();
            }
            return;
        }

        this.livePushPromise = this.livePushPromise
            .catch(() => {})
            .then(async () => {
                if (!this.session.isReady() || this.stopped) {
                    return;
                }
                if (packet.type === opType.ChangeBatch) {
                    if (packet.changes.length === 0) {
                        return;
                    }
                    await this.applyChangeBatch(packet);
                    this.log.info("applied live change batch", {
                        fromRevision: packet.fromRevision,
                        serverRevision: packet.serverRevision,
                        changes: packet.changes.length,
                    });
                    return;
                }

                if (packet.type === opType.SnapshotReset || packet.type === opType.SnapshotPage) {
                    const ws = await this.ensureAuthenticatedSocket();
                    await this.applySnapshotFromPull(ws, this.lastPulledRevision, packet);
                    this.log.info("applied live snapshot", { type: packet.type });
                }
            })
            .catch(error => {
                this.log.error("failed to apply live server push", errorContext(error));
                void this.reconnectCatchUp();
            });
    }

    private drainLivePushBacklog(): void {
        const backlog = this.livePushBacklog;
        this.livePushBacklog = [];
        for (const packet of backlog) {
            this.handleLivePush(packet);
        }
    }

    private waitForOpen(ws: WebSocket): Promise<void> {
        if (ws.readyState === WebSocket.OPEN) {
            return Promise.resolve();
        }

        return new Promise((resolve, reject) => {
            const onOpen = () => {
                cleanup();
                resolve();
            };
            const onError = () => {
                cleanup();
                reject(new Error("WebSocket failed to connect"));
            };
            const onClose = () => {
                cleanup();
                reject(new Error("WebSocket closed before opening"));
            };
            const cleanup = () => {
                ws.removeEventListener("open", onOpen);
                ws.removeEventListener("error", onError);
                ws.removeEventListener("close", onClose);
            };

            ws.addEventListener("open", onOpen, { once: true });
            ws.addEventListener("error", onError, { once: true });
            ws.addEventListener("close", onClose, { once: true });
        });
    }

    private waitForBatchAck(ws: WebSocket, segmentId: string): Promise<string> {
        return waitForPacket(ws, {
            accept: packet => packet.type === opType.BatchAck && packet.segmentId === segmentId
                ? packet.revision
                : undefined,
            closeMessage: "WebSocket closed before batch ack",
            errorMessage: "WebSocket errored before batch ack",
        });
    }

    private waitForPullResponse(ws: WebSocket): Promise<wsPacket> {
        return waitForPacket(ws, {
            accept: packet => (
                packet.type === opType.InitRequired ||
                packet.type === opType.ChangeBatch ||
                packet.type === opType.SnapshotReset ||
                packet.type === opType.SnapshotPage
            ) ? packet : undefined,
            closeMessage: "WebSocket closed before pull response",
            errorMessage: "WebSocket errored before pull response",
        });
    }

    private waitForAuthAck(ws: WebSocket): Promise<wsPacket | null> {
        return waitForPacket(ws, {
            accept: packet => packet.type === opType.AuthAck ? packet : undefined,
            closeMessage: "WebSocket closed before auth ack",
            errorMessage: "WebSocket errored before auth ack",
            denyReturnsNull: true,
        });
    }

    private closeSocket(options?: { resetSession?: boolean }): void {
        const resetSession = options?.resetSession
            ?? (!this.perfFlags.sessionReadyReconnect || !this.session.isReady());
        if (resetSession) {
            this.session.resetSession();
        }
        this.authenticated = false;
        this.authPromise = null;
        if (this.ws && this.ws.readyState !== WebSocket.CLOSED) {
            this.log.debug("closing websocket", { readyState: this.ws.readyState });
            this.ws.close();
        }
        this.ws = null;
    }
}
