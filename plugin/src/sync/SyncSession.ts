import type { SyncPerfFlags } from "../syncPerfFlags";

export type TransportLossAction = "startup" | "catchup";

/**
 * Separates "session ready" (vault sync session established) from WS transport.
 * Used by SyncClient and perf harness startupReconnectSim.
 */
export class SyncSession {
	private ready = false;
	startupSyncInvocations = 0;
	catchUpInvocations = 0;

	isReady(): boolean {
		return this.ready;
	}

	markReady(): void {
		this.ready = true;
	}

	resetSession(): void {
		this.ready = false;
	}

	onTransportLost(flags: SyncPerfFlags): TransportLossAction {
		if (flags.sessionReadyReconnect && this.ready) {
			this.catchUpInvocations++;
			return "catchup";
		}
		this.ready = false;
		this.startupSyncInvocations++;
		return "startup";
	}

	recordStartupSyncBegin(): void {
		this.startupSyncInvocations++;
	}

	recordStartupSyncSuccess(): void {
		this.ready = true;
	}

	/** Guard: repeated startup without user reset. */
	exceededStartupBudget(maxPerSession: number): boolean {
		return this.startupSyncInvocations > maxPerSession;
	}
}
