import { createServer } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Server } from "socket.io";
import { TransbankPOSWebSocket } from "../src/pos.js";

const fastRetries = {
    reconnection: true,
    reconnectionAttempts: 2,
    reconnectionDelay: 10,
    reconnectionDelayMax: 20,
    autoConnect: true
};

function startAgent(serverOptions = {}) {
    return new Promise((resolve) => {
        const httpServer = createServer();
        const io = new Server(httpServer, serverOptions);
        httpServer.listen(0, "127.0.0.1", () => {
            const { port } = httpServer.address();
            resolve({ io, url: `http://127.0.0.1:${port}` });
        });
    });
}

function closeAgent(agent) {
    return new Promise((resolve) => agent.io.close(() => resolve()));
}

function unusedUrl() {
    return new Promise((resolve) => {
        const server = createServer();
        server.listen(0, "127.0.0.1", () => {
            const { port } = server.address();
            server.close(() => resolve(`http://127.0.0.1:${port}`));
        });
    });
}

async function waitFor(condition, timeoutMs = 2000) {
    const start = Date.now();
    while (!condition()) {
        if (Date.now() - start > timeoutMs) {
            throw new Error("Condition not met in time");
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
}

describe("TransbankPOSWebSocket.connect", () => {
    let pos;
    let agent;

    beforeEach(() => {
        pos = new TransbankPOSWebSocket();
        pos.debugEnabled = false;
    });

    afterEach(async () => {
        await pos.disconnect().catch(() => {});
        if (agent) {
            await closeAgent(agent);
            agent = null;
        }
    });

    it("resolves with true and emits socket_connected when the agent accepts", async () => {
        agent = await startAgent();
        let connectedEvents = 0;
        pos.on("socket_connected", () => connectedEvents++);

        await expect(pos.connect(agent.url, fastRetries)).resolves.toBe(true);

        expect(pos.isConnected).toBe(true);
        expect(connectedEvents).toBe(1);
    });

    it("rejects and emits socket_connection_failed when the agent refuses every retry", async () => {
        agent = await startAgent({ allowRequest: (req, callback) => callback("busy", false) });
        let failedEvents = 0;
        let errorEvents = 0;
        pos.on("socket_connection_failed", () => failedEvents++);
        pos.on("socket_connection_error", () => errorEvents++);

        await expect(pos.connect(agent.url, fastRetries)).rejects.toBeInstanceOf(Error);

        expect(failedEvents).toBe(1);
        expect(errorEvents).toBeGreaterThan(0);
        expect(pos.isConnected).toBe(false);
    });

    it("resolves with true when the agent frees a slot while the SDK retries", async () => {
        let attempts = 0;
        agent = await startAgent({
            allowRequest: (req, callback) => {
                attempts++;
                callback(null, attempts > 1);
            }
        });

        await expect(pos.connect(agent.url, fastRetries)).resolves.toBe(true);

        expect(attempts).toBeGreaterThan(1);
        expect(pos.isConnected).toBe(true);
    });

    it("rejects immediately when the agent rejects the connection without allowing retries", async () => {
        agent = await startAgent();
        agent.io.use((socket, next) => next(new Error("not allowed")));
        let failedEvents = 0;
        pos.on("socket_connection_failed", () => failedEvents++);

        await expect(pos.connect(agent.url, fastRetries)).rejects.toThrow("not allowed");

        expect(failedEvents).toBe(0);
        expect(pos.isConnected).toBe(false);
    });

    it("rejects when the agent is not running", async () => {
        const url = await unusedUrl();

        await expect(pos.connect(url, fastRetries)).rejects.toBeInstanceOf(Error);

        expect(pos.isConnected).toBe(false);
    });

    it("rejects when reconnection is disabled and the agent is not running", async () => {
        const url = await unusedUrl();

        await expect(pos.connect(url, { ...fastRetries, reconnection: false })).rejects.toBeInstanceOf(Error);
    });

    it("keeps a single open socket when connect is called twice without disconnect", async () => {
        agent = await startAgent();

        await pos.connect(agent.url, fastRetries);
        const firstSocket = pos.getSocket();
        await pos.connect(agent.url, fastRetries);

        expect(pos.getSocket()).not.toBe(firstSocket);
        expect(firstSocket.connected).toBe(false);
        await waitFor(() => agent.io.of("/").sockets.size === 1);
        expect(pos.isConnected).toBe(true);
    });

    it("rejects a pending connect when disconnect is called before the connection is established", async () => {
        agent = await startAgent({ allowRequest: (req, callback) => callback("busy", false) });
        const pending = pos.connect(agent.url, { ...fastRetries, reconnectionAttempts: 100 });

        await pos.disconnect();

        await expect(pending).rejects.toBeInstanceOf(Error);
    });
});
