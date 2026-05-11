import { Dexie } from 'dexie';
import { createPacketId } from 'sync/protocol';

export type OutboxRow = {
    id?: number;
    clientId: string;
    packetId: string;
    operation: "update";
    path: string;
    data: Uint8Array;
    createdAt: number;
    lastAttemptAt?: number;
}

export type InboxRow = OutboxRow;

export class yDb extends Dexie {
    outbox!: Dexie.Table<OutboxRow, number>;
    inbox!: Dexie.Table<InboxRow, number>;

    constructor() {
        super('obsidian-sync-engine');
        this.version(1).stores({
            updates: '++id, path'
        });
        this.version(2).stores({
            updates: null,
            outbox: "++id, path, operation, createdAt",
            inbox: "++id, path, operation, createdAt"
        });
        this.version(3).stores({
            outbox: "++id, packetId, clientId, path, operation, createdAt",
            inbox: "++id, packetId, clientId, path, operation, createdAt"
        });
    }

    async enqueueOutboxUpdate(clientId: string, path: string, data: Uint8Array){
        return await this.outbox.add({
            clientId,
            packetId: createPacketId(),
            operation: "update",
            path,
            data,
            createdAt: Date.now()
        });
    }
}
