'use strict';

function n64DedicatedEncodeInvite(value) {
    const bytes = new TextEncoder().encode(value);
    let binary = '';
    for (const byte of bytes)
        binary += String.fromCharCode(byte);
    return btoa(binary)
        .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function n64DedicatedDecodeInvite(value) {
    if (!/^[A-Za-z0-9_-]{4,768}$/.test(value))
        return null;
    try {
        const base64 = value.replace(/-/g, '+').replace(/_/g, '/') +
            '='.repeat((4 - value.length % 4) % 4);
        const binary = atob(base64);
        const bytes = Uint8Array.from(binary,
            (character) => character.charCodeAt(0));
        return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch (error) {
        return null;
    }
}

/* Dedicated netplay transport.
 *
 * Scheme-less and HTTPS endpoints prefer WebTransport and fall back to
 * WebSocket. Explicit WSS endpoints use WebSocket directly. Both expose the small
 * WebSocket-shaped surface consumed by N64Netplay.
 */
class N64DedicatedNetplayTransport {
    constructor(url, constructors) {
        const normalized = N64DedicatedNetplayTransport.normalizeServerUrl(url);
        if (!normalized)
            throw new Error('Dedicated server must be a valid secure endpoint.');
        const dependencies = typeof constructors === 'function' ?
            { WebSocket: constructors } : (constructors || {});
        this.mode = 'dedicated';
        this.url = normalized;
        this.endpoint = N64DedicatedNetplayTransport.displayServerUrl(
            normalized);
        this.binaryType = 'arraybuffer';
        this.readyState = 0;
        this.transportName = null;
        this.socket = null;
        this.session = null;
        this.streamWriter = null;
        this.datagramWriter = null;
        this.writeQueue = Promise.resolve();
        this.datagramWriteQueue = Promise.resolve();
        this.closeEmitted = false;
        this.WebSocketConstructor = dependencies.WebSocket ||
            (typeof WebSocket !== 'undefined' ? WebSocket : null);
        this.WebTransportConstructor = dependencies.WebTransport ||
            (typeof WebTransport !== 'undefined' ? WebTransport : null);
        this.onopen = null;
        this.onmessage = null;
        this.onerror = null;
        this.onclose = null;

        const protocol = new URL(normalized).protocol;
        if (protocol === 'https:' && this.WebTransportConstructor)
            queueMicrotask(() => this.openWebTransport());
        else
            this.openWebSocket(false);
    }

    openWebSocket(reportFailure) {
        if (this.readyState >= 2)
            return;
        if (!this.WebSocketConstructor) {
            const error = new Error(
                'This browser supports neither WebTransport nor WebSocket.');
            if (reportFailure)
                this.fail(error);
            else
                throw error;
            return;
        }
        const websocketUrl = N64DedicatedNetplayTransport.websocketUrl(
            this.url);
        let socket;
        try {
            socket = new this.WebSocketConstructor(websocketUrl);
        } catch (error) {
            if (reportFailure)
                this.fail(error);
            else
                throw error;
            return;
        }
        this.socket = socket;
        this.transportName = 'websocket';
        socket.binaryType = this.binaryType;
        this.socket.onopen = (event) => {
            this.readyState = 1;
            if (this.onopen)
                this.onopen(event);
        };
        this.socket.onmessage = (event) => {
            if (this.onmessage)
                this.onmessage(event);
        };
        this.socket.onerror = (event) => {
            if (this.onerror)
                this.onerror(event);
        };
        this.socket.onclose = (event) => {
            this.emitClose(event);
        };
    }

    async openWebTransport() {
        if (this.readyState >= 2)
            return;
        let session;
        try {
            session = new this.WebTransportConstructor(
                N64DedicatedNetplayTransport.webTransportUrl(this.url), {
                    congestionControl: 'low-latency',
                    requireUnreliable: false
                });
            this.session = session;
            // Either session promise can reject first. A close during setup
            // must invalidate the session before the next await resumes.
            session.closed?.then(
                (details) => this.webTransportClosed(session, details),
                (error) => this.webTransportClosed(session, {
                    closeCode: 0,
                    reason: error && error.message || 'WebTransport closed'
                }));
            let readyTimer;
            await Promise.race([
                session.ready,
                new Promise((resolve, reject) => {
                    readyTimer = setTimeout(() => reject(new Error(
                        'WebTransport connection timed out.')), 3000);
                })
            ]).finally(() => clearTimeout(readyTimer));
            if (this.session !== session || this.readyState >= 2)
                return;
            const stream = await session.createBidirectionalStream();
            if (this.session !== session || this.readyState >= 2)
                return;
            this.streamWriter = stream.writable.getWriter();
            await this.streamWriter.write(
                new Uint8Array([0x4e, 0x36, 0x34, 0x57, 0x01]));
            if (this.session !== session || this.readyState >= 2)
                return;
            if (session.datagrams && session.datagrams.writable &&
                session.datagrams.readable) {
                this.datagramWriter = session.datagrams.writable.getWriter();
                this.readWebTransportDatagrams(
                    session.datagrams.readable, session);
            }
            this.transportName = 'webtransport';
            this.readyState = 1;
            this.readWebTransport(stream.readable, session);
            if (this.onopen)
                this.onopen({ type: 'open', transport: 'webtransport' });
        } catch (error) {
            if ((session && this.session !== session) || this.readyState >= 2)
                return;
            if (session) {
                try {
                    session.close({
                        closeCode: 0,
                        reason: 'falling back to WebSocket'
                    });
                } catch (closeError) {
                    // The failed handshake may already have closed the session.
                }
            }
            this.fallbackToWebSocket();
        }
    }

    fallbackToWebSocket() {
        // HTTPS endpoints are intentionally deployable before HTTP/3 is
        // enabled; retain a transparent secure-WebSocket fallback.
        this.session = null;
        this.streamWriter = null;
        this.datagramWriter = null;
        this.openWebSocket(true);
    }

    async readWebTransport(readable, session) {
        const reader = readable.getReader();
        let buffered = new Uint8Array(0);
        try {
            while (this.session === session && this.readyState < 2) {
                const result = await reader.read();
                if (result.done)
                    break;
                const chunk = result.value instanceof Uint8Array ?
                    result.value : new Uint8Array(result.value);
                const joined = new Uint8Array(buffered.byteLength + chunk.byteLength);
                joined.set(buffered);
                joined.set(chunk, buffered.byteLength);
                buffered = joined;
                while (buffered.byteLength >= 5) {
                    const view = new DataView(
                        buffered.buffer, buffered.byteOffset, buffered.byteLength);
                    const length = view.getUint32(1, false);
                    if (length > 32 * 1024 * 1024)
                        throw new Error('WebTransport message exceeds the client limit.');
                    if (buffered.byteLength < 5 + length)
                        break;
                    const kind = buffered[0];
                    const payload = buffered.slice(5, 5 + length);
                    buffered = buffered.slice(5 + length);
                    let data;
                    if (kind === 1) {
                        data = new TextDecoder('utf-8', { fatal: true })
                            .decode(payload);
                    } else if (kind === 2) {
                        data = payload.buffer.slice(
                            payload.byteOffset,
                            payload.byteOffset + payload.byteLength);
                    } else {
                        throw new Error('Unknown WebTransport message type.');
                    }
                    if (this.onmessage)
                        this.onmessage({ data: data });
                }
            }
            if (buffered.byteLength)
                throw new Error('WebTransport stream ended inside a message.');
        } catch (error) {
            if (this.session === session && this.readyState < 2) {
                if (this.onerror)
                    this.onerror({ error: error, message: error.message });
                this.close(0, error.message);
            }
        } finally {
            reader.releaseLock();
        }
    }

    async readWebTransportDatagrams(readable, session) {
        const reader = readable.getReader();
        try {
            while (this.session === session && this.readyState < 2) {
                const result = await reader.read();
                if (result.done)
                    break;
                const bytes = result.value instanceof Uint8Array ?
                    result.value : new Uint8Array(result.value);
                if (bytes.byteLength > 512)
                    continue;
                let message;
                try {
                    message = JSON.parse(new TextDecoder('utf-8', {
                        fatal: true
                    }).decode(bytes));
                } catch (error) {
                    continue;
                }
                if (!message || message.type !== 'latency_ping' ||
                    !Number.isSafeInteger(message.id) || message.id < 0)
                    continue;
                message.type = 'latency_pong';
                if (this.onmessage)
                    this.onmessage({ data: JSON.stringify(message) });
            }
        } catch (error) {
            // Datagram loss (including a closed datagram stream) is expected;
            // the reliable gameplay stream remains authoritative.
        } finally {
            reader.releaseLock();
        }
    }

    webTransportClosed(session, details) {
        if (this.session !== session)
            return;
        if (this.readyState === 0) {
            this.fallbackToWebSocket();
            return;
        }
        this.emitClose({
            type: 'close',
            code: details && details.closeCode || 0,
            reason: details && details.reason || '',
            wasClean: true
        });
    }

    fail(error) {
        this.readyState = 3;
        if (this.onerror)
            this.onerror({ error: error, message: error.message });
        this.emitClose({
            type: 'close', code: 0,
            reason: error && error.message || '', wasClean: false
        });
    }

    emitClose(event) {
        if (this.closeEmitted)
            return;
        this.closeEmitted = true;
        this.readyState = 3;
        if (this.onclose)
            this.onclose(event);
    }

    static defaultUrl(settings, currentLocation) {
        if (settings.NETPLAY_SERVER_URL &&
            settings.NETPLAY_SERVER_URL.trim())
            return this.displayServerUrl(settings.NETPLAY_SERVER_URL);
        const host = currentLocation.host || 'localhost:5500';
        return host + '/netplay';
    }

    static normalizeServerUrl(value) {
        try {
            const endpoint = String(value || '').trim();
            const pattern = /^(https:\/\/|wss:\/\/)?[A-Za-z0-9.-]+(?::[0-9]{1,5})?(?:\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]*)?$/i;
            const match = pattern.exec(endpoint);
            if (!match)
                return null;
            const url = new URL(match[1] ? endpoint : 'https://' + endpoint);
            return url.port === '0' ? null : url.toString();
        } catch (error) {
            return null;
        }
    }

    static endpointWithoutScheme(value) {
        const normalized = this.normalizeServerUrl(value);
        if (!normalized)
            return '';
        const url = new URL(normalized);
        let endpoint = url.host + url.pathname;
        if (endpoint.endsWith('/'))
            endpoint = endpoint.slice(0, -1);
        return endpoint;
    }

    static displayServerUrl(value) {
        const normalized = this.normalizeServerUrl(value);
        if (!normalized)
            return '';
        return this.endpointWithoutScheme(normalized);
    }

    static webTransportUrl(value) {
        const normalized = this.normalizeServerUrl(value);
        if (!normalized)
            return '';
        const url = new URL(normalized);
        url.protocol = 'https:';
        if (!url.port)
            return 'https://' + url.host + ':443' + url.pathname;
        return url.toString();
    }

    static websocketUrl(value) {
        const normalized = this.normalizeServerUrl(value);
        if (!normalized)
            return '';
        const url = new URL(normalized);
        url.protocol = 'wss:';
        return url.toString();
    }

    static parseInvite(currentLocation) {
        const hash = String(currentLocation && currentLocation.hash || '')
            .replace(/^#/, '');
        const route = hash.match(/^\/invite\/([A-Za-z0-9_-]+)$/);
        if (route) {
            const decoded = n64DedicatedDecodeInvite(route[1]);
            if (!decoded)
                return null;
            const webtransport = decoded.startsWith('t/');
            const body = webtransport || decoded.startsWith('d/') ?
                decoded.slice(2) : decoded;
            const separator = body.lastIndexOf('/');
            const roomText = body.slice(separator + 1);
            const endpoint = body.slice(0, separator);
            const room = Number(roomText);
            const serverUrl = this.normalizeServerUrl(
                (webtransport ? 'https://' : 'wss://') + endpoint);
            if (separator < 1 || !/^[1-9][0-9]*$/.test(roomText) ||
                !Number.isSafeInteger(room) || !serverUrl)
                return null;
            return {
                serverUrl: serverUrl,
                endpoint: this.displayServerUrl(serverUrl),
                room: room
            };
        }
        const parameters = new URLSearchParams(hash);
        if (parameters.get('netplay') !== 'dedicated')
            return null;
        const roomText = parameters.get('room') || '';
        const room = Number(roomText);
        const serverUrl = this.normalizeServerUrl(
            parameters.get('server'));
        if (!/^[1-9][0-9]*$/.test(roomText) ||
            !Number.isSafeInteger(room) || !serverUrl)
            return null;
        return {
            serverUrl: serverUrl,
            endpoint: this.displayServerUrl(serverUrl),
            room: room
        };
    }

    static invitationUrl(currentLocation, serverUrl, room) {
        const normalizedServerUrl = this.normalizeServerUrl(serverUrl);
        if (!normalizedServerUrl || !Number.isSafeInteger(room) || room < 1)
            throw new Error('Cannot create an invitation for this room.');
        const url = new URL(currentLocation.href);
        const endpoint = this.endpointWithoutScheme(normalizedServerUrl);
        const prefix = new URL(normalizedServerUrl).protocol === 'https:' ?
            't/' : '';
        const payload = n64DedicatedEncodeInvite(
            prefix + endpoint + '/' + room);
        url.hash = '/invite/' + payload;
        return url.toString();
    }

    invitationUrl(currentLocation, room) {
        return N64DedicatedNetplayTransport.invitationUrl(
            currentLocation, this.url, room);
    }

    send(data) {
        if (this.readyState !== 1)
            throw new Error('Dedicated transport is not open.');
        if (this.socket) {
            this.socket.send(data);
            return;
        }
        let kind;
        let payload;
        if (typeof data === 'string') {
            kind = 1;
            payload = new TextEncoder().encode(data);
        } else if (data instanceof ArrayBuffer) {
            kind = 2;
            payload = new Uint8Array(data);
        } else if (ArrayBuffer.isView(data)) {
            kind = 2;
            payload = new Uint8Array(
                data.buffer, data.byteOffset, data.byteLength);
        } else {
            throw new TypeError('Dedicated transport payload must be text or bytes.');
        }
        if (kind === 1 && this.datagramWriter && payload.byteLength <= 512) {
            let message;
            try {
                message = JSON.parse(data);
            } catch (error) {
                message = null;
            }
            if (message && message.type === 'latency_ping') {
                const writer = this.datagramWriter;
                this.datagramWriteQueue = this.datagramWriteQueue
                    .then(() => writer.write(payload))
                    .catch(() => {});
                return;
            }
        }
        const frame = new Uint8Array(5 + payload.byteLength);
        frame[0] = kind;
        new DataView(frame.buffer).setUint32(1, payload.byteLength, false);
        frame.set(payload, 5);
        const writer = this.streamWriter;
        this.writeQueue = this.writeQueue
            .then(() => writer.write(frame))
            .catch((error) => {
                if (this.onerror)
                    this.onerror({ error: error, message: error.message });
                this.close(0, error.message);
            });
    }

    close(code, reason) {
        if (this.readyState >= 2)
            return;
        this.readyState = 2;
        if (this.socket) {
            this.socket.close(code, reason);
            return;
        }
        const session = this.session;
        this.session = null;
        if (this.streamWriter) {
            const writer = this.streamWriter;
            this.writeQueue.then(() => writer.close()).catch(() => {});
            this.streamWriter = null;
        }
        if (this.datagramWriter) {
            const writer = this.datagramWriter;
            this.datagramWriteQueue
                .then(() => writer.close()).catch(() => {});
            this.datagramWriter = null;
        }
        if (session)
            session.close({ closeCode: code || 0, reason: reason || '' });
        this.emitClose({
            type: 'close', code: code || 0,
            reason: reason || '', wasClean: true
        });
    }
}

if (typeof window !== 'undefined')
    window.N64DedicatedNetplayTransport = N64DedicatedNetplayTransport;
if (typeof module !== 'undefined' && module.exports)
    module.exports = { N64DedicatedNetplayTransport };
