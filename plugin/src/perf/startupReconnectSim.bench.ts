import { describe, expect, it } from "vitest";
import { SyncSession } from "../sync/SyncSession";
import { DEFAULT_SYNC_PERF_FLAGS, mergeSyncPerfFlags } from "../syncPerfFlags";

function simulateDisconnects(session: SyncSession, flags: ReturnType<typeof mergeSyncPerfFlags>, count: number): {
	startup: number;
	catchup: number;
} {
	let startup = 0;
	let catchup = 0;
	for (let i = 0; i < count; i++) {
		const action = session.onTransportLost(flags);
		if (action === "startup") {
			startup++;
			session.recordStartupSyncBegin();
			session.recordStartupSyncSuccess();
		} else {
			catchup++;
		}
	}
	return { startup, catchup };
}

describe("perf: startupReconnectSim", () => {
	it("baseline — legacy resets session every disconnect", () => {
		const session = new SyncSession();
		session.recordStartupSyncBegin();
		session.recordStartupSyncSuccess();
		const flags = mergeSyncPerfFlags({ sessionReadyReconnect: false });
		const result = simulateDisconnects(session, flags, 5);
		expect(result.startup).toBe(5);
		expect(result.catchup).toBe(0);
	});

	it("E01 — sessionReady reconnect uses catch-up only", () => {
		const session = new SyncSession();
		session.recordStartupSyncBegin();
		session.recordStartupSyncSuccess();
		const flags = mergeSyncPerfFlags({ sessionReadyReconnect: true });
		const result = simulateDisconnects(session, flags, 5);
		expect(result.startup).toBe(0);
		expect(result.catchup).toBe(5);
		expect(session.isReady()).toBe(true);
	});

	it("guard — startup budget exceeded without user reset", () => {
		const session = new SyncSession();
		const flags = mergeSyncPerfFlags({ sessionReadyReconnect: false });
		simulateDisconnects(session, flags, 3);
		expect(session.exceededStartupBudget(2)).toBe(true);
	});
});
