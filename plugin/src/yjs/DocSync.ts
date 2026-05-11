import * as Y from "yjs";

// one stop shop for all the document syncing needs

type TextChange = {
    from: number;
    to: number;
    text: string;
}

export class DocSync {
    private ydoc = new Y.Doc();
    private ytext = this.ydoc.getText("markdown");
    private initialized = false;

    constructor(private onUpdate: (update: Uint8Array) => void) {
        this.ydoc.on("update", (update: Uint8Array, origin: unknown) => {
            if (origin === "obsidian") {
                this.onUpdate(update);
            }
        });
    }

    applyEditorChanges(previousText: string, changes: TextChange[]) {
        if (!this.initialized) {
            this.initialize(previousText);
        }

        this.ydoc.transact(() => {
            for (const change of changes.slice().reverse()) {
                const deleteLength = change.to - change.from;

                if (deleteLength > 0) {
                    this.ytext.delete(change.from, deleteLength);
                }

                if (change.text.length > 0) {
                    this.ytext.insert(change.from, change.text);
                }
            }
        }, "obsidian");
    }

    private initialize(text: string) {
        this.ydoc.transact(() => {
            this.ytext.insert(0, text);
        }, "initialize");
        this.initialized = true;
    }
}
