import { yDb, OutboxRow } from "db/db";
import { createPacketId, ServerMessage, SyncStatus, toWebSocketUrl, uint8ToBase64 } from "sync/protocol";

type InFlightPacket = {
    rowId: number;
    packetId: string;
}

type StatusListener = (status: SyncStatus) => void;

export class OutboxFlusher {
    private socket: WebSocket | null = null;
    private stopped = false;
    private flushing = false;
    private inFlight: InFlightPacket | null = null;
    private reconnectTimer: number | null = null;
    private heartbeatTimer: number | null = null;
    private pollTimer: number | null = null;
    private lastServerSeenAt = 0;
    private status: SyncStatus = "connecting";
    private statusListener: StatusListener | null = null;

    constructor(
        private db: yDb,
        private clientId: string,
        private getBackendUrl: () => string
    ) {}

    start() {
        this.stopped = false;
        this.setStatus("connecting");
        this.connect();
        this.pollTimer = window.setInterval(() => this.wake(), 10_000);
    }

    stop() {
        this.stopped = true;
        this.clearTimer(this.reconnectTimer);
        this.clearTimer(this.heartbeatTimer);
        this.clearTimer(this.pollTimer);
        this.socket?.close();
        this.socket = null;
        this.setStatus("offline");
    }

    wake() {
        if (this.stopped) {
            return;
        }

        if (!this.isSocketReady()) {
            this.connect();
            return;
        }

        void this.flushNext();
    }

    retryNow() {
        if (this.stopped) {
            return;
        }

        this.clearTimer(this.reconnectTimer);
        this.reconnectTimer = null;

        if (this.socket?.readyState === WebSocket.CLOSING || this.socket?.readyState === WebSocket.CLOSED) {
            this.socket = null;
        }

        if (!this.socket) {
            this.setStatus("connecting");
            this.connect();
            return;
        }

        this.wake();
    }

    onStatusChange(listener: StatusListener) {
        this.statusListener = listener;
        listener(this.status);
    }

    private connect() {
        if (this.stopped || this.socket?.readyState === WebSocket.OPEN || this.socket?.readyState === WebSocket.CONNECTING) {
            return;
        }

        const url = toWebSocketUrl(this.getBackendUrl(), "/sync");
        this.socket = new WebSocket(url);
        this.setStatus("connecting");

        this.socket.onopen = () => {
            this.lastServerSeenAt = Date.now();
            this.startHeartbeat();
            this.wake();
        };

        this.socket.onmessage = (event: MessageEvent<string>) => {
            this.lastServerSeenAt = Date.now();
            this.handleMessage(event.data);
        };

        this.socket.onclose = () => {
            this.socket = null;
            this.inFlight = null;
            this.setStatus("offline");
            this.scheduleReconnect();
        };

        this.socket.onerror = () => {
            this.socket?.close();
        };
    }

    private async flushNext() {
        if (this.flushing || this.inFlight || !this.isSocketReady()) {
            return;
        }

        this.flushing = true;

        try {
            const row = await this.db.outbox.orderBy("createdAt").first();

            if (!row || row.id === undefined) {
                this.setStatus("synced");
                return;
            }

            const rowToSend = this.ensurePacketIdentity({
                ...row,
                id: row.id
            });

            await this.db.outbox.update(row.id, {
                clientId: rowToSend.clientId,
                packetId: rowToSend.packetId,
                lastAttemptAt: Date.now()
            });
            this.setStatus("not-synced");
            this.sendRow(rowToSend);
        } finally {
            this.flushing = false;
        }
    }

    private ensurePacketIdentity(row: OutboxRow & { id: number }) {
        return {
            ...row,
            clientId: row.clientId || this.clientId,
            packetId: row.packetId || createPacketId()
        };
    }

    private sendRow(row: OutboxRow & { id: number }) {
        if (!this.socket || !this.isSocketReady()) {
            return;
        }

        this.inFlight = {
            rowId: row.id,
            packetId: row.packetId
        };

        this.socket.send(JSON.stringify({
            type: "packet",
            clientId: row.clientId,
            packetId: row.packetId,
            operation: row.operation,
            path: row.path,
            data: uint8ToBase64(row.data),
            createdAt: row.createdAt
        }));
    }

    private handleMessage(data: string) {
        let message: ServerMessage;

        try {
            message = JSON.parse(data) as ServerMessage;
        } catch (error) {
            console.error("sync: received invalid server message", error);
            return;
        }

        if (message.type === "pong") {
            return;
        }

        if (message.type !== "ack" || message.clientId !== this.clientId) {
            return;
        }

        if (!this.inFlight || this.inFlight.packetId !== message.packetId) {
            this.wake();
            return;
        }

        const rowId = this.inFlight.rowId;
        this.inFlight = null;

        void this.db.outbox.delete(rowId).then(() => {
            this.wake();
        });
    }

    private startHeartbeat() {
        this.clearTimer(this.heartbeatTimer);
        this.heartbeatTimer = window.setInterval(() => {
            if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
                return;
            }

            const staleForMs = Date.now() - this.lastServerSeenAt;

            if (staleForMs > 30_000) {
                this.setStatus("offline");
                this.socket.close();
                return;
            }

            this.socket.send(JSON.stringify({
                type: "ping",
                id: createPacketId()
            }));
        }, 10_000);
    }

    private scheduleReconnect() {
        if (this.stopped || this.reconnectTimer !== null) {
            return;
        }

        this.reconnectTimer = window.setTimeout(() => {
            this.reconnectTimer = null;
            this.connect();
        }, 1_000);
    }

    private isSocketReady() {
        return this.socket?.readyState === WebSocket.OPEN;
    }

    private clearTimer(timer: number | null) {
        if (timer !== null) {
            window.clearTimeout(timer);
            window.clearInterval(timer);
        }
    }

    private setStatus(status: SyncStatus) {
        if (this.status === status) {
            return;
        }

        this.status = status;
        this.statusListener?.(status);
    }
}
