import { App, TAbstractFile, TFile, TFolder } from "obsidian";
import * as Y from "yjs";
import { docStateFromContent } from "../../../shared/yjsSeed";
import { YjsStateStore } from "./YjsStateStore";
import { errorContext } from "../../../shared/logger";
import { log } from "../logger";

const BATCH_SIZE = 25;

function sleep(ms: number): Promise<void> {
    return new Promise(resolve => window.setTimeout(resolve, ms));
}

function exactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
    const hash = await crypto.subtle.digest("SHA-256", exactArrayBuffer(bytes));
    return [...new Uint8Array(hash)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

export class VaultYjsIndexer {
    private stopped = false;
    private scanPromise: Promise<void> | null = null;

    constructor(
        private readonly app: App,
        private readonly store: YjsStateStore,
        private readonly shouldIgnorePath: (path: string) => boolean,
    ) {}

    start(): void {
        this.stopped = false;
        log.info("Yjs indexer starting");
        this.scanPromise = this.scanVault().catch(error => {
            log.error("failed to index Yjs state", errorContext(error));
        });
    }

    /** Background scan: a few files per idle slice instead of blocking startup. */
    startLazy(): void {
        this.stopped = false;
        log.info("Yjs indexer starting (lazy)");
        this.scanPromise = this.scanVaultLazy().catch(error => {
            log.error("failed to lazy-index Yjs state", errorContext(error));
        });
    }

    stop(): void {
        this.stopped = true;
        log.info("Yjs indexer stopping");
    }

    async waitForInitialScan(): Promise<void> {
        await this.scanPromise;
    }

    async ensureFile(file: TAbstractFile): Promise<void> {
        if (!(file instanceof TFile) || file.extension !== "md" || this.shouldIgnorePath(file.path)) {
            return;
        }
        const content = await this.app.vault.read(file);
        const contentHash = await sha256Hex(new TextEncoder().encode(content));
        const cachedHash = await this.store.getContentHash(file.path);
        if (cachedHash === contentHash && await this.store.has(file.path)) {
            return;
        }
        await this.store.put(file.path, docStateFromContent(content, Y));
        await this.store.putContentHash(file.path, contentHash);
        log.debug("indexed Yjs state", { path: file.path, chars: content.length });
    }

    async delete(file: TAbstractFile): Promise<void> {
        await this.store.delete(file.path, file instanceof TFolder);
    }

    async rename(file: TAbstractFile, oldPath: string): Promise<void> {
        await this.store.rename(oldPath, file.path, file instanceof TFolder);
        await this.ensureFile(file);
    }

    private async scanVault(): Promise<void> {
        const files = this.app.vault.getMarkdownFiles()
            .filter(file => !this.shouldIgnorePath(file.path))
            .sort((a, b) => a.path.localeCompare(b.path));
        let processed = 0;
        log.info("Yjs vault scan started", { files: files.length });

        for (const file of files) {
            if (this.stopped) {
                log.warn("Yjs vault scan stopped early", { processed, files: files.length });
                return;
            }
            await this.ensureFile(file);
            processed++;
            if (processed % BATCH_SIZE === 0) {
                await sleep(0);
            }
        }
        log.info("Yjs vault scan complete", { processed });
    }

    private async scanVaultLazy(): Promise<void> {
        const files = this.app.vault.getMarkdownFiles()
            .filter(file => !this.shouldIgnorePath(file.path))
            .sort((a, b) => a.path.localeCompare(b.path));
        const SLICE = 5;
        let processed = 0;
        log.info("Yjs lazy vault scan started", { files: files.length });

        for (let offset = 0; offset < files.length; offset += SLICE) {
            if (this.stopped) {
                return;
            }
            const slice = files.slice(offset, offset + SLICE);
            for (const file of slice) {
                await this.ensureFile(file);
                processed++;
            }
            await sleep(16);
        }
        log.info("Yjs lazy vault scan complete", { processed });
    }

}
