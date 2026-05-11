import type { SyncStatus } from "sync/protocol";

export class SyncStatusBar {
    private status: SyncStatus = "connecting";

    constructor(
        private container: HTMLElement,
        private onRetry: () => void
    ) {
        this.container.addClass("sync-engine-status");
        this.render();
    }

    setStatus(status: SyncStatus) {
        this.status = status;
        this.render();
    }

    private render() {
        this.container.empty();
        this.container.removeClass("is-synced", "is-not-synced", "is-connecting", "is-offline");
        this.container.addClass(`is-${this.status}`);

        const label = this.container.createSpan({
            cls: "sync-engine-status-label",
            text: this.getLabel()
        });

        if (this.status === "synced") {
            label.setAttr("aria-live", "polite");
            return;
        }

        const button = this.container.createEl("button", {
            cls: "sync-engine-status-retry",
            text: "Retry"
        });
        button.type = "button";
        button.onclick = () => this.onRetry();
    }

    private getLabel() {
        switch (this.status) {
            case "synced":
                return "SYNCED";
            case "connecting":
                return "CONNECTING";
            case "offline":
                return "NOT SYNCED";
            case "not-synced":
                return "NOT SYNCED";
        }
    }
}
