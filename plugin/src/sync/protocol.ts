import type { OutboxRow } from "db/db";

export type SyncStatus = "synced" | "not-synced" | "connecting" | "offline";

export type ServerAck = {
    type: "ack";
    clientId: string;
    packetId: string;
}

export type ServerPong = {
    type: "pong";
    id: string;
}

export type ServerMessage = ServerAck | ServerPong;

export type ClientPacket = {
    type: "packet";
    clientId: string;
    packetId: string;
    operation: OutboxRow["operation"];
    path: string;
    data: string;
    createdAt: number;
}

export type ClientPing = {
    type: "ping";
    id: string;
}

export function toWebSocketUrl(backendUrl: string, path: string) {
    const url = new URL(path, ensureTrailingSlash(backendUrl));
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    return url.toString();
}

export function uint8ToBase64(data: Uint8Array) {
    let binary = "";
    const chunkSize = 0x8000;

    for (let offset = 0; offset < data.length; offset += chunkSize) {
        const chunk = data.subarray(offset, offset + chunkSize);
        binary += String.fromCharCode(...chunk);
    }

    return btoa(binary);
}

export function createPacketId() {
    if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
        return crypto.randomUUID();
    }

    return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function ensureTrailingSlash(url: string) {
    return url.endsWith("/") ? url : `${url}/`;
}
