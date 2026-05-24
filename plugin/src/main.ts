import { MarkdownView, Notice, Platform, Plugin, TAbstractFile, TFile, TFolder } from 'obsidian';
import * as Y from 'yjs';
import {DEFAULT_SETTINGS, SyncEngineSettings, SyncEngineSettingTab} from "./settings";
import { JsonlOutboxStore, OutboxStore } from 'db/db';
import { EditorView, ViewUpdate } from "@codemirror/view";
import { EditorSelection } from "@codemirror/state";
import { BootstrapStatus, EditorPresence, outboxData, Path } from "../../shared/types";
import { DocSync } from 'yjs/DocSync';
import { SyncClient } from 'sync/SyncClient';
import { editorViewFor, fileForEditorView } from 'utils/editorFile';
import { YjsStateStore } from 'yjs/YjsStateStore';
import { VaultYjsIndexer } from 'yjs/VaultYjsIndexer';
import { docStateFromContent } from "../../shared/yjsSeed";
import { isPluginInternalPath, shouldSyncPath, shouldUseYjs } from "../../shared/pathPolicy";
import { errorContext } from "../../shared/logger";
import { log } from "./logger";

const INLINE_BYTES_LIMIT = 16 * 1024;
const CONFIG_DIR_POLL_MS = Platform.isMobile ? 30_000 : 2000;
type ConfigDirScanMode = "baseline" | "enqueue";
type RemoteEditorPresence = EditorPresence & {
	updatedAt: number;
};

function generateClientId(): string {
	return "obs_client_" + crypto.randomUUID();
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function exactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
	return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

function changedRange(before: string, after: string): { from: number; to: number; insert: string } | null {
	if (before === after) {
		return null;
	}
	let prefix = 0;
	while (prefix < before.length && prefix < after.length && before.charCodeAt(prefix) === after.charCodeAt(prefix)) {
		prefix++;
	}
	let beforeSuffix = before.length;
	let afterSuffix = after.length;
	while (
		beforeSuffix > prefix &&
		afterSuffix > prefix &&
		before.charCodeAt(beforeSuffix - 1) === after.charCodeAt(afterSuffix - 1)
	) {
		beforeSuffix--;
		afterSuffix--;
	}
	return {
		from: prefix,
		to: beforeSuffix,
		insert: after.slice(prefix, afterSuffix),
	};
}

function mapPositionThroughReplacement(position: number, from: number, to: number, insertLength: number): number {
	if (position <= from) {
		return position;
	}
	if (position >= to) {
		return position + insertLength - (to - from);
	}
	return from + insertLength;
}

function parseRgb(value: string): { r: number; g: number; b: number } | null {
	const hex = value.trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
	if (hex) {
		const raw = hex[1] ?? "";
		const full = raw.length === 3 ? raw.split("").map(char => char + char).join("") : raw;
		return {
			r: Number.parseInt(full.slice(0, 2), 16),
			g: Number.parseInt(full.slice(2, 4), 16),
			b: Number.parseInt(full.slice(4, 6), 16),
		};
	}
	const rgb = value.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i);
	if (!rgb) {
		return null;
	}
	return {
		r: Math.max(0, Math.min(255, Number(rgb[1]))),
		g: Math.max(0, Math.min(255, Number(rgb[2]))),
		b: Math.max(0, Math.min(255, Number(rgb[3]))),
	};
}

function resolveCssColor(value: string): { r: number; g: number; b: number } | null {
	if (typeof document === "undefined") {
		return null;
	}
	const probe = document.createElement("span");
	probe.style.color = value;
	document.body.appendChild(probe);
	const resolved = getComputedStyle(probe).color;
	probe.remove();
	return parseRgb(resolved);
}

function rgbToHsl({ r, g, b }: { r: number; g: number; b: number }): { h: number; s: number; l: number } {
	const red = r / 255;
	const green = g / 255;
	const blue = b / 255;
	const max = Math.max(red, green, blue);
	const min = Math.min(red, green, blue);
	const l = (max + min) / 2;
	if (max === min) {
		return { h: 0, s: 0, l };
	}
	const delta = max - min;
	const s = l > 0.5 ? delta / (2 - max - min) : delta / (max + min);
	const h = max === red
		? (green - blue) / delta + (green < blue ? 6 : 0)
		: max === green
			? (blue - red) / delta + 2
			: (red - green) / delta + 4;
	return { h: h * 60, s, l };
}

function hslToRgb(h: number, s: number, l: number): { r: number; g: number; b: number } {
	const chroma = (1 - Math.abs(2 * l - 1)) * s;
	const x = chroma * (1 - Math.abs((h / 60) % 2 - 1));
	const m = l - chroma / 2;
	const [red, green, blue] =
		h < 60 ? [chroma, x, 0] :
		h < 120 ? [x, chroma, 0] :
		h < 180 ? [0, chroma, x] :
		h < 240 ? [0, x, chroma] :
		h < 300 ? [x, 0, chroma] :
		[chroma, 0, x];
	return {
		r: Math.round((red + m) * 255),
		g: Math.round((green + m) * 255),
		b: Math.round((blue + m) * 255),
	};
}

function rgbToHex({ r, g, b }: { r: number; g: number; b: number }): string {
	return `#${[r, g, b].map(channel => channel.toString(16).padStart(2, "0")).join("")}`;
}

function pickPresenceColor(): string {
	const accentValue = getComputedStyle(document.body).getPropertyValue("--interactive-accent").trim();
	const accent = resolveCssColor(accentValue || "rgb(124, 58, 237)") ?? { r: 124, g: 58, b: 237 };
	const base = rgbToHsl(accent);
	const color = hslToRgb(Math.floor(Math.random() * 360), Math.max(0.55, base.s), Math.max(0.38, Math.min(0.68, base.l)));
	return rgbToHex(color);
}

function textColorForBackground(color: string): string {
	const rgb = parseRgb(color) ?? resolveCssColor(color) ?? { r: 0, g: 0, b: 0 };
	const linear = [rgb.r, rgb.g, rgb.b].map(channel => {
		const value = channel / 255;
		return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
	}) as [number, number, number];
	const luminance = 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
	return luminance > 0.48 ? "#000000" : "#ffffff";
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
	const hash = await crypto.subtle.digest("SHA-256", exactArrayBuffer(bytes));
	return [...new Uint8Array(hash)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

export default class SyncEngine extends Plugin {
	settings: SyncEngineSettings;
	db: OutboxStore;
	docs: Map<Path, DocSync>;
	pendingDocs: Map<Path, Promise<DocSync>>;
	editorChangeQueues: Map<Path, Promise<void>>;
	pruningDocs: Set<Path>;
	yjsStateStore: YjsStateStore;
	yjsIndexer: VaultYjsIndexer;
	syncClient: SyncClient;
	bootstrapStatus: BootstrapStatus | null = null;
	private bootstrapStatusBarEl: HTMLElement | null = null;
	private bootstrapStatusListeners: Set<() => void> = new Set();
	private pendingFileTimers: Map<Path, number> = new Map();
	private configDirStats: Map<Path, string> = new Map();
	private remoteEditorDispatches: Set<EditorView> = new Set();
	private configDirPollerStarted = false;
	private yjsIndexerStarted = false;
	/** Content hashes of syncable config files on disk before the first startup pull. */
	private bootConfigSha = new Map<Path, string>();
	/** Last config file bytes applied from the server during startup/live pull. */
	private serverConfigBytes = new Map<Path, Uint8Array>();
	private serverConfigSha = new Map<Path, string>();
	private readonly remoteEditorPresences = new Map<string, RemoteEditorPresence>();
	private readonly remotePresenceEls = new Map<string, HTMLElement>();
	private localPresenceColor = "#7c3aed";
	async onload() {
		await this.loadSettings();
		log.info("plugin loading", {
			vaultName: this.app.vault.getName(),
			configDir: this.app.vault.configDir,
			clientId: this.settings.clientId.slice(0, 18),
			clientName: this.settings.clientName,
			lastPulledRevision: this.settings.lastPulledRevision,
		});
		this.db = new JsonlOutboxStore(this.app, this.manifest);
		this.yjsStateStore = new YjsStateStore(this.app, this.manifest);
		this.docs = new Map<Path, DocSync>();
		this.pendingDocs = new Map<Path, Promise<DocSync>>();
		this.editorChangeQueues = new Map<Path, Promise<void>>();
		this.pruningDocs = new Set<Path>();
		this.localPresenceColor = pickPresenceColor();
		await this.db.open();
		await this.yjsStateStore.open();
		this.bootstrapStatusBarEl = this.addStatusBarItem();
		this.bootstrapStatusBarEl.addClass("sync-engine-bootstrap-statusbar");
		this.renderBootstrapStatusBar();
		if (this.settings.syncConfigDir) {
			void this.captureBootConfigShas();
		}
		this.yjsIndexer = new VaultYjsIndexer(
			this.app,
			this.yjsStateStore,
			(path) => !shouldUseYjs(path, this.app.vault.configDir) || this.isPluginInternalPath(path),
			async (change) => {
				await this.queueIndexedMarkdownChange(change.path, change.content, change.yjsState);
			},
		);
		this.syncClient = new SyncClient(
			this.app,
			this.db,
			this.yjsStateStore,
			this.settings,
			async (clientKey) => {
				this.settings = {
					...this.settings,
					clientKey,
				};
				await this.saveSettings();
			},
			async (revision) => {
				this.settings = {
					...this.settings,
					lastPulledRevision: revision,
				};
				await this.saveSettings();
			},
			(path) => this.docs.get(path),
			(status) => this.setBootstrapStatus(status),
			() => {
				if (this.settings.syncConfigDir) {
					this.startConfigDirPoller();
				}
				if (!Platform.isMobile) {
					this.startYjsIndexer();
				}
			},
			(path, bytes) => {
				void this.recordRemoteConfigApplied(path, bytes);
			},
			(path, content) => this.applyRemoteYjsContentToOpenEditors(path, content),
			(path) => this.flushEditorChangeQueue(path),
			(presence) => this.setRemoteEditorPresence(presence),
			(clientId) => this.removeRemoteEditorPresence(clientId),
			() => this.clearRemoteEditorPresences(),
			this.manifest.id,
		);
		this.app.workspace.onLayoutReady(() => {
			log.info("workspace ready; starting sync client");
			this.syncClient.start();
		});

		this.registerEvent(this.app.workspace.on("layout-change", () => {
			void this.pruneClosedDocs();
		}));
		this.registerEvent(this.app.vault.on("create", file => {
			log.debug("vault create event", { path: file.path, type: file instanceof TFolder ? "folder" : "file" });
			void this.enqueueLocalCreate(file).catch(error => {
				log.error("failed to enqueue local create", { path: file.path, ...errorContext(error) });
				new Notice(`Sync outbox write failed: ${errorMessage(error)}`);
			});
		}));
		this.registerEvent(this.app.vault.on("modify", file => {
			log.debug("vault modify event", { path: file.path, type: file instanceof TFolder ? "folder" : "file" });
			void this.queueExternalMarkdownChange(file).catch(error => {
				log.error("failed to enqueue markdown modify", { path: file.path, ...errorContext(error) });
				new Notice(`Sync outbox write failed: ${errorMessage(error)}`);
			});
			void this.queueNonMarkdownUpsert(file);
		}));
		this.registerEvent(this.app.vault.on("delete", file => {
			log.info("vault delete event", { path: file.path, type: file instanceof TFolder ? "folder" : "file" });
			void this.enqueueLocalDelete(file).catch(error => {
				log.error("failed to enqueue local delete", { path: file.path, ...errorContext(error) });
				new Notice(`Sync outbox write failed: ${errorMessage(error)}`);
			});
			void this.yjsIndexer.delete(file);
		}));
		this.registerEvent(this.app.vault.on("rename", (file, oldPath) => {
			log.info("vault rename event", { oldPath, path: file.path, type: file instanceof TFolder ? "folder" : "file" });
			void this.enqueueLocalRename(file, oldPath).catch(error => {
				log.error("failed to enqueue local rename", { oldPath, path: file.path, ...errorContext(error) });
				new Notice(`Sync outbox write failed: ${errorMessage(error)}`);
			});
			void this.yjsIndexer.rename(file, oldPath);
		}));

		this.addSettingTab(new SyncEngineSettingTab(this.app, this));
		this.registerEditorExtension(this.makeEditorOutboxExtension());
		this.registerEditorExtension(this.makeEditorPresenceSenderExtension());
		this.registerDomEvent(window, "scroll", () => this.renderRemoteEditorPresences(), true);
		this.registerDomEvent(window, "resize", () => this.renderRemoteEditorPresences());
	}

	private makeEditorOutboxExtension(){
		return EditorView.updateListener.of((update: ViewUpdate) => {
			if (this.remoteEditorDispatches.has(update.view)) {
				return;
			}
			if (!update.docChanged) {
				return;
			}
			const file = fileForEditorView(this.app, update.view);
			if (!file) {
				return;
			}
			const pathID = file.path;
			if (!shouldUseYjs(pathID, this.app.vault.configDir)) {
				return;
			}
			this.queueEditorChange(update, pathID);
		});
	}

	private makeEditorPresenceSenderExtension() {
		return EditorView.updateListener.of((update: ViewUpdate) => {
			if (this.remoteEditorDispatches.has(update.view)) {
				return;
			}
			if (!update.selectionSet && !update.docChanged) {
				return;
			}
			this.sendActiveEditorPresence();
		});
	}

	private sendActiveEditorPresence(): void {
		const view = this.app.workspace.getActiveViewOfType(MarkdownView);
		if (!view?.file) {
			return;
		}
		const cursor = view.editor.getCursor();
		this.syncClient.sendEditorPresence(view.file.path, cursor.line, cursor.ch, this.localPresenceColor);
	}

	private setRemoteEditorPresence(presence: EditorPresence): void {
		this.remoteEditorPresences.set(presence.clientId, {
			...presence,
			updatedAt: Date.now(),
		});
		this.renderRemoteEditorPresences();
	}

	private removeRemoteEditorPresence(clientId: string): void {
		if (!this.remoteEditorPresences.delete(clientId)) {
			return;
		}
		this.remotePresenceEls.get(clientId)?.remove();
		this.remotePresenceEls.delete(clientId);
	}

	private clearRemoteEditorPresences(): void {
		if (this.remoteEditorPresences.size === 0) {
			return;
		}
		this.remoteEditorPresences.clear();
		for (const el of this.remotePresenceEls.values()) {
			el.remove();
		}
		this.remotePresenceEls.clear();
	}

	private renderRemoteEditorPresences(): void {
		const view = this.app.workspace.getActiveViewOfType(MarkdownView);
		const editorView = view ? editorViewFor(view.editor) : null;
		const activePath = view?.file?.path;
		for (const [clientId, presence] of this.remoteEditorPresences) {
			const el = this.getRemotePresenceEl(presence);
			if (!editorView || presence.path !== activePath) {
				el.hide();
				continue;
			}
			const pos = this.editorOffsetForCursor(editorView, presence.line, presence.ch);
			const coords = editorView.coordsAtPos(pos);
			if (!coords) {
				el.hide();
				continue;
			}
			el.show();
			el.style.left = `${coords.left}px`;
			el.style.top = `${coords.top}px`;
		}
		for (const clientId of [...this.remotePresenceEls.keys()]) {
			if (!this.remoteEditorPresences.has(clientId)) {
				this.remotePresenceEls.get(clientId)?.remove();
				this.remotePresenceEls.delete(clientId);
			}
		}
	}

	private getRemotePresenceEl(presence: RemoteEditorPresence): HTMLElement {
		const existing = this.remotePresenceEls.get(presence.clientId);
		if (existing) {
			existing.style.setProperty("--sync-engine-presence-color", presence.color);
			existing.style.setProperty("--sync-engine-presence-foreground", textColorForBackground(presence.color));
			const tag = existing.querySelector(".sync-engine-remote-cursor__tag");
			if (tag) {
				tag.textContent = presence.clientName || "Peer";
			}
			return existing;
		}
		const el = document.createElement("div");
		el.addClass("sync-engine-remote-cursor");
		el.style.setProperty("--sync-engine-presence-color", presence.color);
		el.style.setProperty("--sync-engine-presence-foreground", textColorForBackground(presence.color));
		const tag = document.createElement("div");
		tag.addClass("sync-engine-remote-cursor__tag");
		tag.textContent = presence.clientName || "Peer";
		el.appendChild(tag);
		document.body.appendChild(el);
		this.remotePresenceEls.set(presence.clientId, el);
		return el;
	}

	private editorOffsetForCursor(editorView: EditorView, line: number, ch: number): number {
		const lineInfo = editorView.state.doc.line(Math.min(editorView.state.doc.lines, line + 1));
		return Math.min(lineInfo.to, lineInfo.from + ch);
	}

	private queueEditorChange(update: ViewUpdate, pathID: Path): void {
		const previous = this.editorChangeQueues.get(pathID) ?? Promise.resolve();
		const next = previous
			.catch(() => {})
			.then(() => this.handleEditorChange(update, pathID))
			.catch(error => {
				log.error("failed to process editor change", { path: pathID, ...errorContext(error) });
				new Notice(`Sync outbox write failed: ${errorMessage(error)}`);
			})
			.finally(() => {
				if (this.editorChangeQueues.get(pathID) === next) {
					this.editorChangeQueues.delete(pathID);
				}
			});
		this.editorChangeQueues.set(pathID, next);
	}

	private async handleEditorChange(update: ViewUpdate, pathID: Path): Promise<void> {
		const doc = await this.getOrCreateDoc(pathID, update.startState.doc.toString());
		const row: outboxData = {
			mutationId: crypto.randomUUID(),
			operation: "YjsUpdate",
			path: pathID,
			data: new Uint8Array(),
			created: Date.now(),
		};
		await doc.applyChanges(update.changes, row, (error) => {
			log.error("failed to enqueue editor Yjs update", { path: pathID, mutationId: row.mutationId, ...errorContext(error) });
			new Notice(`Sync outbox write failed: ${error.message}`);
		}, update.startState.doc.toString(), update.state.doc.toString());
		log.debug("queued editor Yjs update", { path: pathID, mutationId: row.mutationId });
		this.syncClient.wakeSoon();
	}

	private async flushEditorChangeQueue(pathID: Path): Promise<void> {
		await (this.editorChangeQueues.get(pathID) ?? Promise.resolve());
	}

	private getOrCreateDoc(pathID: Path, initialContent: string): Promise<DocSync> {
		const existing = this.docs.get(pathID);
		if (existing) {
			return Promise.resolve(existing);
		}
		const pending = this.pendingDocs.get(pathID);
		if (pending) {
			return pending;
		}
		const created = this.newDoc(pathID, initialContent).finally(() => {
			this.pendingDocs.delete(pathID);
		});
		this.pendingDocs.set(pathID, created);
		return created;
	}

	private async newDoc(pathID: Path, initialContent: string): Promise<DocSync> {
		const contentHash = await sha256Hex(new TextEncoder().encode(initialContent));
		const cachedHash = await this.yjsStateStore.getContentHash(pathID);
		let initialState = await this.yjsStateStore.get(pathID);
		if (!initialState || cachedHash !== contentHash) {
			initialState = docStateFromContent(initialContent, Y);
			await this.yjsStateStore.putWithContentHash(
				pathID,
				initialState,
				contentHash,
			);
			log.debug("seeded Yjs state for open document", { path: pathID, chars: initialContent.length });
		}
		const dsync = new DocSync(this.db, this.yjsStateStore, pathID, initialState);
		this.docs.set(pathID, dsync);
		log.debug("created DocSync", { path: pathID });
		return dsync;
	}

	private async enqueueLocalDelete(file: TAbstractFile): Promise<void> {
		this.cancelPendingPathUpserts(file.path, file instanceof TFolder);
		if (this.syncClient?.isApplyingRemoteChanges(file.path) || !this.shouldSyncLocalPath(file.path)) {
			return;
		}
		await this.db.putInOutbox({
			mutationId: crypto.randomUUID(),
			operation: "Delete",
			path: file.path,
			isFolder: file instanceof TFolder,
			created: Date.now(),
		});
		log.info("queued local delete", { path: file.path, isFolder: file instanceof TFolder });
		this.syncClient.wakeSoon();
	}

	private async enqueueLocalRename(file: TAbstractFile, oldPath: string): Promise<void> {
		this.cancelPendingPathUpserts(oldPath, file instanceof TFolder);
		this.cancelPendingPathUpserts(file.path, file instanceof TFolder);
		if (
			(this.syncClient?.isApplyingRemoteChanges(oldPath) || this.syncClient?.isApplyingRemoteChanges(file.path)) ||
			!this.shouldSyncLocalPath(oldPath) ||
			!this.shouldSyncLocalPath(file.path)
		) {
			return;
		}
		await this.db.putInOutbox({
			mutationId: crypto.randomUUID(),
			operation: "Rename",
			path: oldPath,
			toPath: file.path,
			isFolder: file instanceof TFolder,
			created: Date.now(),
		});
		log.info("queued local rename", { oldPath, path: file.path, isFolder: file instanceof TFolder });
		this.syncClient.wakeSoon();
	}

	private async enqueueLocalCreate(file: TAbstractFile): Promise<void> {
		if (this.syncClient?.isApplyingRemoteChanges(file.path) || !this.shouldSyncLocalPath(file.path)) {
			return;
		}
		if (file instanceof TFolder) {
			await this.db.putInOutbox({
				mutationId: crypto.randomUUID(),
				operation: "CreateFolder",
				path: file.path,
				isFolder: true,
				created: Date.now(),
			});
			log.info("queued local folder create", { path: file.path });
			this.syncClient.wakeSoon();
			return;
		}
		if (!(file instanceof TFile)) {
			return;
		}
		if (shouldUseYjs(file.path, this.app.vault.configDir)) {
			const content = await this.app.vault.read(file);
			const yjsState = docStateFromContent(content, Y);
			await this.yjsStateStore.putWithContentHash(
				file.path,
				yjsState,
				await sha256Hex(new TextEncoder().encode(content)),
			);
			await this.db.putInOutbox({
				mutationId: crypto.randomUUID(),
				operation: "UpsertFile",
				path: file.path,
				content,
				yjsState,
				isFolder: false,
				isYjs: true,
				storageKind: "text",
				created: Date.now(),
			});
			log.info("queued local markdown create", { path: file.path, chars: content.length });
			this.syncClient.wakeSoon();
			return;
		}
		this.queuePathUpsertDebounced(file.path);
	}

	private startConfigDirPoller(): void {
		if (this.configDirPollerStarted) {
			return;
		}
		this.configDirPollerStarted = true;
		void this.scanConfigDirForChanges("baseline");
		this.registerInterval(window.setInterval(() => {
			void this.scanConfigDirForChanges("enqueue");
		}, CONFIG_DIR_POLL_MS));
	}

	private async scanConfigDirForChanges(mode: ConfigDirScanMode): Promise<void> {
		if (typeof document !== "undefined" && document.visibilityState === "hidden") {
			return;
		}
		if (this.syncClient?.isApplyingRemoteChanges()) {
			return;
		}
		const seen = new Set<string>();
		for (const path of await this.listConfigDirFiles(this.app.vault.configDir)) {
			if (!this.shouldSyncLocalPath(path) || shouldUseYjs(path, this.app.vault.configDir)) {
				continue;
			}
			const stat = await this.app.vault.adapter.stat(path);
			if (!stat || stat.type !== "file") {
				continue;
			}
			seen.add(path);
			const fingerprint = `${stat.mtime}:${stat.size}`;
			if (this.configDirStats.get(path) === fingerprint) {
				continue;
			}
			this.configDirStats.set(path, fingerprint);
			if (mode === "enqueue") {
				this.queuePathUpsertDebounced(path);
			}
		}

		for (const path of [...this.configDirStats.keys()]) {
			if (seen.has(path)) {
				continue;
			}
			this.configDirStats.delete(path);
			if (mode === "enqueue" && this.shouldSyncLocalPath(path)) {
				void this.enqueueLocalPathDelete(path).catch(error => {
					log.error("failed to enqueue config dir delete", { path, ...errorContext(error) });
					new Notice(`Sync outbox write failed: ${errorMessage(error)}`);
				});
			}
		}
	}

	private async listConfigDirFiles(dir: string): Promise<string[]> {
		if (!(await this.app.vault.adapter.exists(dir))) {
			return [];
		}
		const listed = await this.app.vault.adapter.list(dir);
		const files = [...listed.files];
		for (const folder of listed.folders) {
			files.push(...await this.listConfigDirFiles(folder));
		}
		return files;
	}

	private startYjsIndexer(): void {
		if (this.yjsIndexerStarted) {
			return;
		}
		this.yjsIndexerStarted = true;
		this.yjsIndexer.start();
	}

	private async queueExternalMarkdownChange(file: TAbstractFile): Promise<void> {
		if (!(file instanceof TFile) || file.extension !== "md") {
			return;
		}
		if (this.docs.has(file.path) || this.pendingDocs.has(file.path)) {
			return;
		}
		if (this.syncClient?.isApplyingRemoteChanges(file.path) || !this.shouldSyncLocalPath(file.path)) {
			return;
		}
		const previousState = await this.yjsStateStore.get(file.path);
		const content = await this.app.vault.read(file);
		const contentHash = await sha256Hex(new TextEncoder().encode(content));
		if (previousState && await this.yjsStateStore.getContentHash(file.path) === contentHash) {
			return;
		}
		const nextState = docStateFromContent(content, Y);
		await this.yjsStateStore.putWithContentHash(
			file.path,
			nextState,
			contentHash,
		);
		await this.queueIndexedMarkdownChange(file.path, content, nextState, previousState);
	}

	private async queueIndexedMarkdownChange(
		path: string,
		content: string,
		yjsState: Uint8Array,
		previousState: Uint8Array | null = null,
	): Promise<void> {
		if (this.syncClient?.isApplyingRemoteChanges(path) || !this.shouldSyncLocalPath(path)) {
			return;
		}
		if (this.docs.has(path) || this.pendingDocs.has(path)) {
			return;
		}
		if (previousState) {
			const data = Y.diffUpdateV2(yjsState, Y.encodeStateVectorFromUpdateV2(previousState));
			if (data.byteLength === 0) {
				return;
			}
			await this.db.putInOutbox({
				mutationId: crypto.randomUUID(),
				operation: "YjsUpdate",
				path,
				data,
				created: Date.now(),
			});
			log.info("queued closed markdown Yjs update", { path, bytes: data.byteLength });
		} else {
			await this.db.putInOutbox({
				mutationId: crypto.randomUUID(),
				operation: "UpsertFile",
				path,
				content,
				yjsState,
				isFolder: false,
				isYjs: true,
				storageKind: "text",
				created: Date.now(),
			});
			log.info("queued closed markdown upsert", { path, chars: content.length });
		}
		this.syncClient.wakeSoon();
	}

	private async enqueueLocalPathDelete(path: string): Promise<void> {
		if (this.syncClient?.isApplyingRemoteChanges(path) || !this.shouldSyncLocalPath(path)) {
			return;
		}
		await this.db.putInOutbox({
			mutationId: crypto.randomUUID(),
			operation: "Delete",
			path,
			isFolder: false,
			created: Date.now(),
		});
		log.info("queued local path delete", { path });
		this.syncClient.wakeSoon();
	}

	private async pruneClosedDocs(): Promise<void> {
		const openPaths = new Set<string>();
		const pruned: Promise<void>[] = [];
		for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
			const view = leaf.view;
			if (view instanceof MarkdownView && view.file) {
				openPaths.add(view.file.path);
			}
		}
		for (const [path, doc] of this.docs) {
			if (!openPaths.has(path) && !this.pruningDocs.has(path)) {
				this.pruningDocs.add(path);
				pruned.push(this.pruneClosedDoc(path, doc).finally(() => {
					this.pruningDocs.delete(path);
				}));
			}
		}
		await Promise.all(pruned);
	}

	private async pruneClosedDoc(path: Path, doc: DocSync): Promise<void> {
		try {
			await doc.persistState();
		} catch (error) {
			log.error("failed to persist closed Yjs doc", { path, ...errorContext(error) });
			return;
		}
		if (this.docs.get(path) !== doc || this.isMarkdownPathOpen(path)) {
			return;
		}
		doc.destroy();
		this.docs.delete(path);
		log.debug("pruned closed DocSync", { path });
	}

	private isMarkdownPathOpen(path: Path): boolean {
		for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
			const view = leaf.view;
			if (view instanceof MarkdownView && view.file?.path === path) {
				return true;
			}
		}
		return false;
	}

	private async applyRemoteYjsContentToOpenEditors(path: Path, content: string): Promise<boolean> {
		let applied = false;
		for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
			const view = leaf.view;
			if (!(view instanceof MarkdownView) || view.file?.path !== path) {
				continue;
			}
			applied = true;
			const editorView = editorViewFor(view.editor);
			if (!editorView) {
				if (view.editor.getValue() !== content) {
					view.editor.setValue(content);
				}
				continue;
			}
			const before = editorView.state.doc.toString();
			const change = changedRange(before, content);
			if (!change) {
				continue;
			}
			const selection = editorView.state.selection.ranges.map(range => ({
				anchor: mapPositionThroughReplacement(range.anchor, change.from, change.to, change.insert.length),
				head: mapPositionThroughReplacement(range.head, change.from, change.to, change.insert.length),
			}));
			this.remoteEditorDispatches.add(editorView);
			try {
				editorView.dispatch({
					changes: change,
					selection: EditorSelection.create(selection.map(range => EditorSelection.range(range.anchor, range.head))),
				});
			} finally {
				this.remoteEditorDispatches.delete(editorView);
			}
		}
		return applied;
	}

	private queueNonMarkdownUpsert(file: TAbstractFile): void {
		if (
			this.syncClient?.isApplyingRemoteChanges(file.path) ||
			!(file instanceof TFile) ||
			this.isConfigDirPath(file.path) ||
			shouldUseYjs(file.path, this.app.vault.configDir) ||
			!this.shouldSyncLocalPath(file.path)
		) {
			return;
		}
		this.queuePathUpsertDebounced(file.path);
	}

	private queuePathUpsertDebounced(path: string): void {
		const existing = this.pendingFileTimers.get(path);
		if (existing !== undefined) {
			window.clearTimeout(existing);
		}
		const timer = window.setTimeout(() => {
			this.pendingFileTimers.delete(path);
			void this.queuePathUpsert(path).catch(error => {
				log.error("failed to enqueue file upsert", { path, ...errorContext(error) });
				new Notice(`Sync outbox write failed: ${errorMessage(error)}`);
			});
		}, 500);
		this.pendingFileTimers.set(path, timer);
	}

	private cancelPendingPathUpserts(path: string, includeDescendants = false): void {
		const prefix = `${path}/`;
		for (const [pendingPath, timer] of this.pendingFileTimers) {
			if (pendingPath === path || (includeDescendants && pendingPath.startsWith(prefix))) {
				window.clearTimeout(timer);
				this.pendingFileTimers.delete(pendingPath);
			}
		}
	}

	private async captureBootConfigShas(): Promise<void> {
		if (!this.settings.syncConfigDir) {
			return;
		}
		for (const path of await this.listConfigDirFiles(this.app.vault.configDir)) {
			if (!this.isSyncableConfigPath(path)) {
				continue;
			}
			try {
				const bytes = new Uint8Array(await this.app.vault.adapter.readBinary(path));
				this.bootConfigSha.set(path, await sha256Hex(bytes));
			} catch (error) {
				log.debug("failed to capture boot config hash", { path, ...errorContext(error) });
			}
		}
	}

	private async recordRemoteConfigApplied(path: string, bytes: Uint8Array): Promise<void> {
		if (!this.isSyncableConfigPath(path)) {
			return;
		}
		const snapshot = new Uint8Array(bytes);
		this.serverConfigBytes.set(path, snapshot);
		this.serverConfigSha.set(path, await sha256Hex(snapshot));
		const stat = await this.app.vault.adapter.stat(path);
		if (stat?.type === "file") {
			this.configDirStats.set(path, `${stat.mtime}:${stat.size}`);
		}
	}

	private async restoreServerConfig(path: string): Promise<boolean> {
		const bytes = this.serverConfigBytes.get(path);
		if (!bytes) {
			return false;
		}
		await this.app.vault.adapter.writeBinary(path, exactArrayBuffer(bytes));
		const stat = await this.app.vault.adapter.stat(path);
		if (stat?.type === "file") {
			this.configDirStats.set(path, `${stat.mtime}:${stat.size}`);
		}
		log.info("restored config file from last server version", { path });
		return true;
	}

	private isSyncableConfigPath(path: string): boolean {
		return this.isConfigDirPath(path)
			&& this.settings.syncConfigDir
			&& shouldSyncPath(path, this.app.vault.configDir, this.manifest.id)
			&& !shouldUseYjs(path, this.app.vault.configDir);
	}

	private async queuePathUpsert(path: string): Promise<void> {
		if (this.syncClient?.isApplyingRemoteChanges(path) || !this.shouldSyncLocalPath(path)) {
			return;
		}
		const bytes = new Uint8Array(await this.app.vault.adapter.readBinary(path));
		let localSha: string | undefined;
		if (this.isSyncableConfigPath(path)) {
			localSha = await sha256Hex(bytes);
			const serverSha = this.serverConfigSha.get(path);
			if (serverSha && localSha === serverSha) {
				log.debug("skip config upsert; matches last server version", { path });
				return;
			}
			const bootSha = this.bootConfigSha.get(path);
			if (serverSha && bootSha && localSha === bootSha && localSha !== serverSha) {
				if (await this.restoreServerConfig(path)) {
					log.warn("ignored obsidian config rewrite that reverted a synced change", { path });
					return;
				}
			}
		}
		if (bytes.byteLength > INLINE_BYTES_LIMIT) {
			const metadata = await this.syncClient.uploadBlob(path, bytes);
			await this.db.putInOutbox({
				mutationId: crypto.randomUUID(),
				operation: "UpsertFile",
				path,
				isFolder: false,
				isYjs: false,
				storageKind: "lo",
				blobUploadId: metadata.blobUploadId,
				byteSize: metadata.byteSize,
				contentSha256: metadata.contentSha256,
				created: Date.now(),
			});
			log.info("queued large file upsert", { path, byteSize: metadata.byteSize, contentSha256: metadata.contentSha256 });
			this.syncClient.wakeSoon();
			return;
		}
		await this.db.putInOutbox({
			mutationId: crypto.randomUUID(),
			operation: "UpsertFile",
			path,
			contentBytes: bytes,
			isFolder: false,
			isYjs: false,
			storageKind: "bytea",
			byteSize: bytes.byteLength,
			created: Date.now(),
		});
		log.info("queued file upsert", { path, byteSize: bytes.byteLength });
		if (this.isSyncableConfigPath(path)) {
			const appliedSha = localSha ?? await sha256Hex(bytes);
			this.bootConfigSha.set(path, appliedSha);
			this.serverConfigSha.set(path, appliedSha);
			this.serverConfigBytes.set(path, new Uint8Array(bytes));
		}
		this.syncClient.wakeSoon();
	}

	private isPluginInternalPath(path: string): boolean {
		return isPluginInternalPath(path, this.app.vault.configDir, this.manifest.id);
	}

	private isConfigDirPath(path: string): boolean {
		const configDir = this.app.vault.configDir.replace(/^\/+|\/+$/g, "");
		return path === configDir || path.startsWith(`${configDir}/`);
	}

	private shouldSyncLocalPath(path: string): boolean {
		return shouldSyncPath(path, this.app.vault.configDir, this.manifest.id)
			&& (this.settings.syncConfigDir || !this.isConfigDirPath(path));
	}

	onunload() {
		log.info("plugin unloading");
		for (const timer of this.pendingFileTimers.values()) {
			window.clearTimeout(timer);
		}
		this.pendingFileTimers.clear();
		for (const [path, doc] of this.docs) {
			void doc.persistState().catch(error => {
				log.error("failed to persist open Yjs doc on unload", { path, ...errorContext(error) });
			});
		}
		this.syncClient?.stop();
		this.yjsIndexer?.stop();
		this.clearRemoteEditorPresences();
		void this.db.close().catch(error => {
			log.error("failed to close outbox store", errorContext(error));
		});
	}

	async loadSettings() {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData() as Partial<SyncEngineSettings>);
		if (!this.settings.clientId.trim()) {
			this.settings = {
				...this.settings,
				clientId: generateClientId(),
			};
			await this.saveSettings();
		}
		if (!this.settings.lastPulledRevision.trim()) {
			this.settings = {
				...this.settings,
				lastPulledRevision: "0",
			};
			await this.saveSettings();
		}
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}

	updateSyncSettings() {
		this.syncClient?.updateSettings(this.settings);
	}

	subscribeBootstrapStatus(listener: () => void): () => void {
		this.bootstrapStatusListeners.add(listener);
		return () => this.bootstrapStatusListeners.delete(listener);
	}

	private setBootstrapStatus(status: BootstrapStatus): void {
		this.bootstrapStatus = status;
		this.renderBootstrapStatusBar();
		for (const listener of this.bootstrapStatusListeners) {
			listener();
		}
	}

	private renderBootstrapStatusBar(): void {
		if (!this.bootstrapStatusBarEl) {
			return;
		}
		const status = this.bootstrapStatus;
		if (!status || !["building", "uploading", "complete", "failed"].includes(status.status)) {
			this.bootstrapStatusBarEl.setText("");
			this.bootstrapStatusBarEl.hide();
			return;
		}
		this.bootstrapStatusBarEl.show();
		if (status.status === "failed") {
			this.bootstrapStatusBarEl.setText(`Sync bootstrap failed: ${status.message ?? "Unknown error"}`);
			return;
		}
		if (status.status === "complete") {
			this.bootstrapStatusBarEl.setText("Sync bootstrap complete");
			return;
		}
		const total = status.progressTotal ?? 0;
		const current = status.progressCurrent ?? 0;
		const percent = total > 0 ? Math.min(100, Math.floor((current / total) * 100)) : 0;
		this.bootstrapStatusBarEl.setText(`Sync bootstrap ${percent}%`);
	}

	async generateVaultLink(): Promise<void> {
		await this.syncClient.generateBootstrapLink(
			this.app.vault.getName(),
			this.app.vault.configDir,
			this.manifest.id,
		);
	}
}
