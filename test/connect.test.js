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

function useConnectionContext() {
    const context = { pos: null, agent: null };

    beforeEach(() => {
        context.pos = new TransbankPOSWebSocket();
        context.pos.debugEnabled = false;
    });

    afterEach(async () => {
        await context.pos.disconnect();
        if (context.agent) {
            await closeAgent(context.agent);
            context.agent = null;
        }
    });

    return context;
}

describe("TransbankPOSWebSocket.connect when the agent accepts", () => {
    const context = useConnectionContext();

    it("resolves with true and emits socket_connected", async () => {
        context.agent = await startAgent();
        let connectedEvents = 0;
        context.pos.on("socket_connected", () => connectedEvents++);

        await expect(context.pos.connect(context.agent.url, fastRetries)).resolves.toBe(true);

        expect(context.pos.isConnected).toBe(true);
        expect(connectedEvents).toBe(1);
    });

    it("resolves with true when the agent frees a slot while the SDK retries", async () => {
        let attempts = 0;
        context.agent = await startAgent({
            allowRequest: (req, callback) => {
                attempts++;
                callback(null, attempts > 1);
            }
        });

        await expect(context.pos.connect(context.agent.url, fastRetries)).resolves.toBe(true);

        expect(attempts).toBeGreaterThan(1);
        expect(context.pos.isConnected).toBe(true);
    });
});

describe("TransbankPOSWebSocket.connect when the connection fails", () => {
    const context = useConnectionContext();

    it("rejects and emits socket_connection_failed when the agent refuses every retry", async () => {
        context.agent = await startAgent({ allowRequest: (req, callback) => callback("busy", false) });
        let failedEvents = 0;
        let errorEvents = 0;
        context.pos.on("socket_connection_failed", () => failedEvents++);
        context.pos.on("socket_connection_error", () => errorEvents++);

        await expect(context.pos.connect(context.agent.url, fastRetries)).rejects.toBeInstanceOf(Error);

        expect(failedEvents).toBe(1);
        expect(errorEvents).toBeGreaterThan(0);
        expect(context.pos.isConnected).toBe(false);
    });

    it("rejects immediately when the agent rejects without allowing retries", async () => {
        context.agent = await startAgent();
        context.agent.io.use((socket, next) => next(new Error("not allowed")));
        let failedEvents = 0;
        context.pos.on("socket_connection_failed", () => failedEvents++);

        await expect(context.pos.connect(context.agent.url, fastRetries)).rejects.toThrow("not allowed");

        expect(failedEvents).toBe(0);
        expect(context.pos.isConnected).toBe(false);
    });

    it("rejects when the agent is not running", async () => {
        const url = await unusedUrl();

        await expect(context.pos.connect(url, fastRetries)).rejects.toBeInstanceOf(Error);

        expect(context.pos.isConnected).toBe(false);
    });

    it("rejects when reconnection is disabled and the agent is not running", async () => {
        const url = await unusedUrl();

        await expect(context.pos.connect(url, { ...fastRetries, reconnection: false })).rejects.toBeInstanceOf(Error);
    });
});

describe("TransbankPOSWebSocket.connect called repeatedly", () => {
    const context = useConnectionContext();

    it("keeps a single open socket when connect is called twice without disconnect", async () => {
        context.agent = await startAgent();
        const serverSockets = [];
        context.agent.io.on("connection", (socket) => serverSockets.push(socket));

        await context.pos.connect(context.agent.url, fastRetries);
        const firstSocket = context.pos.getSocket();
        const firstServerSocketClosed = new Promise((resolve) => serverSockets[0].once("disconnect", resolve));
        await context.pos.connect(context.agent.url, fastRetries);
        await firstServerSocketClosed;

        expect(context.pos.getSocket()).not.toBe(firstSocket);
        expect(firstSocket.connected).toBe(false);
        expect(context.agent.io.of("/").sockets.size).toBe(1);
        expect(context.pos.isConnected).toBe(true);
    });

    it("resolves a superseded pending connect with the result of the latest connect", async () => {
        context.agent = await startAgent();

        const first = context.pos.connect(context.agent.url, fastRetries);
        const second = context.pos.connect(context.agent.url, fastRetries);

        await expect(first).resolves.toBe(true);
        await expect(second).resolves.toBe(true);
        expect(context.pos.isConnected).toBe(true);
    });

    it("rejects a superseded pending connect when the latest connect fails", async () => {
        context.agent = await startAgent();
        const url = await unusedUrl();

        const first = context.pos.connect(context.agent.url, fastRetries);
        const second = context.pos.connect(url, fastRetries);

        await expect(first).rejects.toBeInstanceOf(Error);
        await expect(second).rejects.toBeInstanceOf(Error);
    });

    it("rejects a pending connect when disconnect is called before the connection is established", async () => {
        context.agent = await startAgent({ allowRequest: (req, callback) => callback("busy", false) });
        const pending = context.pos.connect(context.agent.url, { ...fastRetries, reconnectionAttempts: 100 });

        await context.pos.disconnect();

        await expect(pending).rejects.toBeInstanceOf(Error);
    });
});

describe("TransbankPOSWebSocket.connect with connectTimeout", () => {
    const context = useConnectionContext();
    const manyRetries = { ...fastRetries, reconnectionAttempts: 1000 };

    it("rejects and closes the socket when the agent does not accept before the timeout", async () => {
        const url = await unusedUrl();
        const start = Date.now();

        await expect(context.pos.connect(url, { ...manyRetries, connectTimeout: 100 })).rejects.toThrow("100 ms");

        expect(Date.now() - start).toBeLessThan(1000);
        expect(context.pos.getSocket()).toBeNull();
        expect(context.pos.isConnected).toBe(false);
    });

    it("resolves with true when the agent accepts before the timeout", async () => {
        context.agent = await startAgent();

        await expect(context.pos.connect(context.agent.url, { ...fastRetries, connectTimeout: 1000 })).resolves.toBe(true);

        await new Promise((resolve) => setTimeout(resolve, 1100));
        expect(context.pos.isConnected).toBe(true);
    });

    it.each([0, -1, "1000", Number.NaN, Number.POSITIVE_INFINITY])("rejects with a TypeError when connectTimeout is %s", async (connectTimeout) => {
        await expect(context.pos.connect("http://127.0.0.1:1", { ...fastRetries, connectTimeout })).rejects.toBeInstanceOf(TypeError);

        expect(context.pos.getSocket()).toBeNull();
    });
});
