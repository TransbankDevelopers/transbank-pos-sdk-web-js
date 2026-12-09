const EventEmitter = require('events');

import { io } from "socket.io-client";

export class TransbankPOSWebSocket extends EventEmitter {

    defaultConnectionOptions = {
        reconnection: true,
        reconnectionAttempts: 10,
        reconnectionDelay: 1000,
        reconnectionDelayMax: 5000,
        autoConnect: true
    }

    constructor() {
        super()
        this.isConnected = false
        this.debugEnabled = true
        this.timeout = 120000
        this.socket = null
        this.pendingConnection = null
    }

    debug(...args) {
        if (this.debugEnabled) {
            console.log(...args)
        }
    }

    getSocket() {
        return this.socket;
    }

    async connect(socketIoUrl = "http://localhost:8090", options = this.defaultConnectionOptions) {
        const { connectTimeout, ...socketOptions } = options

        if (connectTimeout !== undefined && !(Number.isFinite(connectTimeout) && connectTimeout > 0)) {
            throw new TypeError("connectTimeout debe ser un número mayor a 0")
        }

        const superseded = this.pendingConnection
        if (superseded) {
            superseded.settle()
        }
        this.closeSocket()

        const socket = io(socketIoUrl, socketOptions)
        this.socket = socket

        const connection = this.waitForConnection(socket, connectTimeout)
        this.bindSocketEvents(socket)

        if (superseded) {
            connection.then(superseded.resolve, superseded.reject)
        }

        return connection;
    }

    waitForConnection(socket, connectTimeout) {
        return new Promise((resolve, reject) => {
            let lastError = null
            let timer = null

            const settle = () => {
                socket.off("connect", onConnect)
                socket.off("connect_error", onConnectError)
                socket.io.off("reconnect_failed", onReconnectFailed)
                clearTimeout(timer)
                if (this.pendingConnection === pending) {
                    this.pendingConnection = null
                }
            }

            const fail = (error) => {
                settle()
                reject(error)
            }

            const onConnect = () => {
                settle()
                resolve(true)
            }

            const onConnectError = (error) => {
                lastError = error
                if (!socket.active || !socket.io.reconnection()) {
                    fail(error)
                }
            }

            const onReconnectFailed = () => {
                fail(new Error("No fue posible conectarse con el Agente Web POS: se agotaron los reintentos", { cause: lastError }))
            }

            const onTimeout = () => {
                settle()
                this.closeSocket()
                reject(new Error(`No fue posible conectarse con el Agente Web POS en ${connectTimeout} ms`, { cause: lastError }))
            }

            const pending = {
                settle,
                resolve,
                reject,
                cancel: () => fail(new Error("La conexión con el Agente Web POS se cerró antes de establecerse"))
            }

            socket.on("connect", onConnect)
            socket.on("connect_error", onConnectError)
            socket.io.on("reconnect_failed", onReconnectFailed)
            if (connectTimeout !== undefined) {
                timer = setTimeout(onTimeout, connectTimeout)
            }
            this.pendingConnection = pending
        })
    }

    bindSocketEvents(socket) {
        socket.on("connect", () => {
            this.isConnected = true;
            this.emit('socket_connected');
        });

        socket.on("disconnect", (reason) => {
            this.isConnected = false;
            this.emit('socket_disconnected');
        });

        socket.on("connect_error", (error) => {
            this.emit('socket_connection_error', error);
        });

        socket.io.on("reconnect_failed", () => {
            this.emit('socket_connection_failed');
        });

        socket.on('event.port_opened', (port) => {
            this.emit('port_opened', port);
        })

        socket.on('event.port_closed', () => {
            this.emit('port_closed');
        })
    }

    closeSocket() {
        if (this.socket !== null) {
            this.socket.close()
            this.socket = null
        }
        if (this.pendingConnection) {
            this.pendingConnection.cancel()
        }
        this.isConnected = false
    }

    async disconnect() {
        this.closeSocket()
        return true;
    }

    send(method, params = {}) {
        return new Promise((resolve, reject) => {
            let ts = Date.now();
            let eventName = method + ".response" + ts;

            if (!this.isConnected || this.socket == null) {
                reject("Debe conectarse para poder enviar mensajes: Puede conectarse con POS.connect()")
                return
            }

            params.eventName = eventName;

            let timeout = setTimeout(() => {
                reject("Timeout: We have not received anything from POS on " + (this.timeout / 1000) + " seconds")
            }, this.timeout)

            this.socket.once(eventName, (data) => {
                clearTimeout(timeout)
                if (data.success) {
                    resolve(data.response)
                } else {
                    if(method === "poll" || method === "changeToNormalMode")
                        resolve(false)
                        
                    reject(data.message)
                }
            })

            this.socket.emit(method, params)
        })

    }

    async autoconnect(baudrate = 115200) {
        return await this.send("autoconnect", {baudrate})
    }
    
    async poll() {
        return await this.send("poll")
    }

    async getPorts() {
        return await this.send("listPorts")
    }

    async openPort(portName, baudrate = 115200) {
        if (portName===undefined) {
            throw new Error("Debe indicar el puerto del POS.")
        }
        return await this.send("openPort", {port: portName, baudrate})
    }

    async closePort() {
        return await this.send("closePort")
    }

    async loadKeys() {
        return await this.send("loadKeys")
    }

    async getKeys() { // Alias
        return this.loadKeys();
    }

    async getLastSale() {
        return await this.send("getLastSale")
    }

    async getTotals() {
        return await this.send("getTotals")
    }

    async refund(operationId) {
        if (operationId===undefined) {
            throw new Error("Debe indicar el ID de operación")
        }
        return await this.send("refund", {operationId})
    }

    async getDetails(printOnPos = false) {
        return this.send("salesDetail", {printOnPos})
    }

    async closeDay() {
        return await this.send("closeDay")
    }

    async setNormalMode() {
        return await this.send("changeToNormalMode")
    }

    async getPortStatus() {
        return await this.send("getPortStatus")
    }

    async doSale(amount, ticket, callback = null) {
        let params = { amount: amount, ticket: ticket }

        if (typeof callback === 'function' && this.socket !== null) {
            this.socket.on('sale_status.response', callback)
        }

        let response = await this.send("sale", params)
        this.socket.off('sale_status.response', callback)
        return response;
    }

    async doMulticodeSale(amount, ticket, commerceCode = '0', callback = null) {
        let params = { amount: amount, ticket: ticket, commerceCode: commerceCode }

        if (typeof callback === 'function' && this.socket !== null) {
            this.socket.on('multicode_sale_status.response', callback)
        }

        let response = await this.send("multicodeSale", params)
        this.socket.off('multicode_sale_status.response', callback)
        return response;
    }
}

export const POS = new TransbankPOSWebSocket()
export default POS
