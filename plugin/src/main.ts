import { editorInfoField, Plugin } from 'obsidian';
import { EditorView, ViewUpdate } from '@codemirror/view';
import { DEFAULT_SETTINGS, SyncEngineSettings, SyncEngineSettingTab } from './settings';
import { yDb } from 'db/db';
import { DocSync } from 'yjs/DocSync';
import { OutboxFlusher } from 'sync/OutboxFlusher';
import { SyncStatusBar } from 'sync/SyncStatusBar';
import { createPacketId } from 'sync/protocol';

export default class SyncEngine extends Plugin {
	settings: SyncEngineSettings;
	db: yDb;
	private docs = new Map<string, DocSync>();
	private flusher: OutboxFlusher;
	private statusBar: SyncStatusBar;

	async onload() {
		await this.loadSettings();

		this.db = new yDb();
		await this.db.open();

		this.flusher = new OutboxFlusher(this.db, this.settings.clientId, () => this.settings.backendUrl);
		this.statusBar = new SyncStatusBar(this.addStatusBarItem(), () => this.flusher.retryNow());
		this.flusher.onStatusChange((status) => this.statusBar.setStatus(status));
		this.flusher.start();

		this.addCommand({
			id: 'retry-sync',
			name: 'Retry sync',
			callback: () => {
				this.flusher.retryNow();
			}
		});

		this.addSettingTab(new SyncEngineSettingTab(this.app, this));
		this.registerEditorExtension(this.createEditorSyncExtension());
	}

	onunload() {
		this.flusher?.stop();
		this.db.close();
	}

	async loadSettings() {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData() as Partial<SyncEngineSettings>);

		if (!this.settings.clientId) {
			this.settings.clientId = createClientId();
			await this.saveSettings();
		}
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}

	private createEditorSyncExtension() {
		return EditorView.updateListener.of((update: ViewUpdate) => {
			if (!update.docChanged) {
				return;
			}

			const info = update.state.field(editorInfoField, false);
			const file = info?.file;

			if (!file) {
				return;
			}

			const docSync = this.getDocSync(file.path);
			const changes: Array<{ from: number; to: number; text: string }> = [];

			update.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
				changes.push({
					from: fromA,
					to: toA,
					text: inserted.toString()
				});
			});

			docSync.applyEditorChanges(update.startState.doc.toString(), changes);
		});
	}

	private getDocSync(path: string) {
		let docSync = this.docs.get(path);

		if (!docSync) {
			docSync = new DocSync((update: Uint8Array) => {
				void this.db.enqueueOutboxUpdate(this.settings.clientId, path, update).then(() => {
					this.flusher?.wake();
				});
			});
			this.docs.set(path, docSync);
		}

		return docSync;
	}
}

function createClientId() {
	return createPacketId();
}
