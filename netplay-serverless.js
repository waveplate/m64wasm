'use strict';

/* Serverless WebRTC netplay.
 *
 * Trystero is used only for decentralized discovery and WebRTC connection
 * setup. Once connected, this module gives N64Netplay the same socket-shaped
 * contract as the dedicated relay transport. The authoritative host browser
 * owns one N64ServerlessHostSession, which performs the slot assignment,
 * validation, and routing otherwise performed by netplay-relay.js.
 */

const N64_SERVERLESS_OPEN = 1;
const N64_SERVERLESS_CLOSED = 3;
const N64_SERVERLESS_ROOM = 1;
const N64_SERVERLESS_MIN_PLAYERS = 2;
const N64_SERVERLESS_MAX_PLAYERS = 4;
const N64_SERVERLESS_ROM_HASH = /^[a-f0-9]{64}$/;
const N64_SERVERLESS_CONTROL_TYPES = new Set([
    'hello',
    'peer_ready',
    'input',
    'state_hash',
    'checkpoint_digest',
    'checkpoint_confirm',
    'checkpoint_ready',
    'quality_report',
    'desync',
    'state_sync_ack',
    'pause',
    'resume',
    'rom_ready',
    'room_restart',
    'error'
]);
const N64_SERVERLESS_HOST_ONLY_TYPES = new Set([
    'checkpoint_confirm',
    'desync',
    'pause',
    'resume',
    'room_restart'
]);
const N64_SERVERLESS_STALE_LOBBY_TYPES = new Set([
    'hello',
    'peer_ready',
    'input',
    'state_hash',
    'checkpoint_digest',
    'checkpoint_confirm',
    'checkpoint_ready',
    'desync',
    'state_sync_ack',
    'pause',
    'resume'
]);

function n64ServerlessValidPlayerName(name) {
    return typeof name === 'string' &&
        /^[A-Za-z0-9_ -]{1,24}$/.test(name.trim());
}

function n64ServerlessPlayerName(message, player) {
    const name = message && message.player_name;
    return n64ServerlessValidPlayerName(name) ?
        name.trim() : 'Player_' + player;
}

function n64ServerlessValidRoomName(name) {
    return typeof name === 'string' && name.length <= 32 &&
        /^[A-Za-z0-9_]+(?:[A-Za-z0-9_ ]*[A-Za-z0-9_])?$/.test(name);
}

function n64ServerlessBytes(value) {
    if (value instanceof Uint8Array)
        return value;
    if (value instanceof ArrayBuffer)
        return new Uint8Array(value);
    if (ArrayBuffer.isView(value))
        return new Uint8Array(
            value.buffer, value.byteOffset, value.byteLength);
    throw new TypeError('Expected a binary WebRTC payload.');
}

async function n64ServerlessCompress(value) {
    const bytes = n64ServerlessBytes(value);
    if (typeof CompressionStream === 'undefined' ||
        typeof Blob === 'undefined' || typeof Response === 'undefined')
        return { bytes: bytes, encoding: 'identity' };
    try {
        const stream = new Blob([bytes]).stream()
            .pipeThrough(new CompressionStream('gzip'));
        const compressed =
            new Uint8Array(await new Response(stream).arrayBuffer());
        // Avoid spending receiver CPU when gzip did not produce a meaningful
        // reduction. The header and metadata cost are deliberately included.
        if (compressed.byteLength + 64 >= bytes.byteLength)
            return { bytes: bytes, encoding: 'identity' };
        return { bytes: compressed, encoding: 'gzip' };
    } catch (error) {
        console.warn('WebRTC payload compression unavailable', error);
        return { bytes: bytes, encoding: 'identity' };
    }
}

async function n64ServerlessDecompress(value, encoding, expectedSize) {
    const bytes = n64ServerlessBytes(value);
    if (!encoding || encoding === 'identity') {
        if (Number.isSafeInteger(expectedSize) && expectedSize >= 0 &&
            bytes.byteLength !== expectedSize)
            throw new Error('The peer payload has the wrong size.');
        return bytes;
    }
    if (encoding !== 'gzip' || typeof DecompressionStream === 'undefined' ||
        typeof Blob === 'undefined' || typeof Response === 'undefined')
        throw new Error('This browser cannot decompress the peer payload.');
    const stream = new Blob([bytes]).stream()
        .pipeThrough(new DecompressionStream('gzip'));
    const decompressed =
        new Uint8Array(await new Response(stream).arrayBuffer());
    if (Number.isSafeInteger(expectedSize) && expectedSize >= 0 &&
        decompressed.byteLength !== expectedSize)
        throw new Error('The decompressed peer payload has the wrong size.');
    return decompressed;
}

function n64ServerlessBase64Url(bytes) {
    let binary = '';
    for (const byte of bytes)
        binary += String.fromCharCode(byte);
    return btoa(binary)
        .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function n64ServerlessBase64UrlBytes(value, expectedLength) {
    if (!/^[A-Za-z0-9_-]+$/.test(value || ''))
        return null;
    try {
        const base64 = value.replace(/-/g, '+').replace(/_/g, '/') +
            '='.repeat((4 - value.length % 4) % 4);
        const binary = atob(base64);
        const bytes = Uint8Array.from(binary,
            (character) => character.charCodeAt(0));
        if (expectedLength !== undefined && bytes.length !== expectedLength)
            return null;
        return bytes;
    } catch (error) {
        return null;
    }
}

function n64ServerlessRandomToken(byteCount) {
    if (typeof crypto === 'undefined' || !crypto.getRandomValues)
        throw new Error('Secure random invitations require an HTTPS page.');
    const bytes = new Uint8Array(byteCount);
    crypto.getRandomValues(bytes);
    return n64ServerlessBase64Url(bytes);
}

class N64ServerlessHostSession {
    constructor(transport, protocolVersion) {
        this.transport = transport;
        this.protocolVersion = protocolVersion;
        this.room = null;
        this.peerPlayers = new Map();
        this.playerPeers = new Map();
        this.playerNames = new Map();
        this.pendingJoins = new Map();
        this.nextJoinRequestId = 1;
        this.pausingMove = false;
        this.startingRoom = false;
        this.pendingControl = [];
        this.closed = false;
    }

    parseJson(data) {
        if (typeof data === 'string')
            return JSON.parse(data);
        if (data && typeof data === 'object')
            return data;
        throw new Error('Netplay control data must be a JSON object.');
    }

    connectedPlayers() {
        if (!this.room)
            return [];
        return [1].concat(Array.from(this.playerPeers.keys()))
            .sort((left, right) => left - right);
    }

    summary() {
        const players = this.connectedPlayers();
        return {
            room: N64_SERVERLESS_ROOM,
            room_name: this.room.name,
            hidden: true,
            match_key: this.room.matchKey,
            game_name: this.room.gameName,
            rom_hash: this.room.romHash,
            rom_size: this.room.romSize,
            rom_available: true,
            players: players.length,
            player_slots: players,
            player_list: players.map((player) => ({
                player: player,
                name: this.playerNames.get(player) || 'Player_' + player
            })),
            max_players: this.room.maxPlayers,
            input_delay: this.room.inputDelay,
            wait_for_full: this.room.waitForFull,
            approval_required: this.room.approvalRequired,
            status: this.room.state,
            transport: 'serverless'
        };
    }

    rejectPeer(peerId, message) {
        this.transport.sendJsonToPeer(peerId, {
            type: 'error', message: message
        });
    }

    rejectLocal(message) {
        this.transport.deliverLocalJson({
            type: 'error', message: message
        });
    }

    validCreation(message) {
        return typeof message.match_key === 'string' &&
            message.match_key.length >= 1 && message.match_key.length <= 4096 &&
            typeof message.game_name === 'string' &&
            message.game_name.trim().length >= 1 &&
            message.game_name.trim().length <= 120 &&
            Number.isInteger(message.max_players) &&
            message.max_players >= N64_SERVERLESS_MIN_PLAYERS &&
            message.max_players <= N64_SERVERLESS_MAX_PLAYERS &&
            Number.isInteger(message.input_delay) &&
            message.input_delay >= 0 && message.input_delay <= 30 &&
            typeof message.rom_hash === 'string' &&
            N64_SERVERLESS_ROM_HASH.test(message.rom_hash) &&
            (message.room_name === undefined ||
                n64ServerlessValidRoomName(message.room_name)) &&
            (message.player_name === undefined ||
                n64ServerlessValidPlayerName(message.player_name)) &&
            (message.wait_for_full === undefined ||
                typeof message.wait_for_full === 'boolean') &&
            (message.approval_required === undefined ||
                typeof message.approval_required === 'boolean');
    }

    createRoom(message) {
        if (message.protocol !== this.protocolVersion ||
            !message.create || !this.validCreation(message)) {
            this.rejectLocal(
                'Could not create the direct room because its settings are invalid.');
            return;
        }
        this.room = {
            matchKey: message.match_key,
            name: message.room_name || 'Direct_Room',
            gameName: message.game_name.trim(),
            romHash: message.rom_hash,
            romSize: this.transport.romBytes ?
                n64ServerlessBytes(this.transport.romBytes).byteLength : 0,
            maxPlayers: message.max_players,
            inputDelay: message.input_delay,
            waitForFull: message.wait_for_full === true,
            approvalRequired: message.approval_required === true,
            state: 'lobby'
        };
        this.playerNames = new Map([
            [1, n64ServerlessPlayerName(message, 1)]
        ]);
        this.transport.deliverLocalJson(Object.assign({
            type: 'room_join', role: 'host', player: 1
        }, this.summary()));
        this.publishRoomUpdate();
    }

    adoptRoom(summary, matchKey, playerName) {
        if (!summary || typeof matchKey !== 'string' || !matchKey ||
            !N64_SERVERLESS_ROM_HASH.test(summary.rom_hash || '') ||
            !Number.isInteger(summary.max_players) ||
            summary.max_players < N64_SERVERLESS_MIN_PLAYERS ||
            summary.max_players > N64_SERVERLESS_MAX_PLAYERS ||
            !Number.isInteger(summary.input_delay) ||
            summary.input_delay < 0 || summary.input_delay > 30) {
            return false;
        }
        this.room = {
            matchKey: matchKey,
            name: n64ServerlessValidRoomName(summary.room_name || '') ?
                summary.room_name : 'Direct_Room',
            gameName: String(summary.game_name || 'Direct game').slice(0, 120),
            romHash: summary.rom_hash,
            romSize: Number(summary.rom_size) ||
                (this.transport.romBytes ?
                    n64ServerlessBytes(this.transport.romBytes).byteLength : 0),
            maxPlayers: summary.max_players,
            inputDelay: summary.input_delay,
            waitForFull: summary.wait_for_full === true,
            approvalRequired: summary.approval_required === true,
            state: 'lobby'
        };
        this.playerNames = new Map([[1,
            n64ServerlessValidPlayerName(playerName) ?
                playerName.trim() : 'Player_1'
        ]]);
        this.transport.deliverLocalJson(Object.assign({
            type: 'room_join', role: 'host', player: 1
        }, this.summary()));
        return true;
    }

    nextPlayerSlot() {
        if (!this.room)
            return 0;
        for (let player = 2; player <= this.room.maxPlayers; player++)
            if (!this.playerPeers.has(player))
                return player;
        return 0;
    }

    joinPeer(peerId, message) {
        if (!this.room) {
            this.rejectPeer(peerId, 'The host direct room is not ready.');
            return;
        }
        if (message.protocol !== this.protocolVersion) {
            this.rejectPeer(peerId,
                'The host and guest use different netplay protocol versions.');
            return;
        }
        if (this.peerPlayers.has(peerId)) {
            this.rejectPeer(peerId, 'This peer already joined the direct room.');
            return;
        }
        if (message.room !== N64_SERVERLESS_ROOM ||
            message.match_key !== this.room.matchKey) {
            this.rejectPeer(peerId,
                'Direct-room compatibility does not match the host.');
            return;
        }
        if (message.player_name !== undefined &&
            !n64ServerlessValidPlayerName(message.player_name)) {
            this.rejectPeer(peerId, 'Player name is invalid.');
            return;
        }
        const player = this.nextPlayerSlot();
        if (!player) {
            this.rejectPeer(peerId, 'The direct room is full.');
            return;
        }
        if (this.room.approvalRequired) {
            for (const pending of this.pendingJoins.values()) {
                if (pending.peerId === peerId) {
                    this.rejectPeer(peerId,
                        'A join request is already pending.');
                    return;
                }
            }
            const requestId = this.nextJoinRequestId++;
            this.pendingJoins.set(requestId, {
                peerId: peerId,
                message: message
            });
            this.transport.sendJsonToPeer(peerId, Object.assign({
                type: 'join_pending', request_id: requestId
            }, this.summary()));
            this.transport.deliverLocalJson({
                type: 'join_request',
                request_id: requestId,
                room: N64_SERVERLESS_ROOM,
                player_name: n64ServerlessPlayerName(message, player)
            });
            return;
        }
        this.admitPeer(peerId, message);
    }

    admitPeer(peerId, message) {
        const player = this.nextPlayerSlot();
        if (!player) {
            this.rejectPeer(peerId, 'The direct room is full.');
            return;
        }
        if (this.room.state === 'running') {
            this.room.state = 'lobby';
            this.broadcastJson({ type: 'pause', reason: 'player_joining' });
        }
        this.peerPlayers.set(peerId, player);
        this.playerPeers.set(player, peerId);
        this.playerNames.set(
            player, n64ServerlessPlayerName(message, player));
        this.transport.sendJsonToPeer(peerId, Object.assign({
            type: 'room_join', role: 'client', player: player
        }, this.summary()));
        this.publishRoomUpdate();
        this.startRoom();
    }

    decideJoin(message) {
        if (!Number.isSafeInteger(message.request_id) ||
            typeof message.approved !== 'boolean') {
            this.rejectLocal('Join decision is invalid.');
            return;
        }
        const pending = this.pendingJoins.get(message.request_id);
        if (!pending) {
            this.rejectLocal('That join request is no longer pending.');
            return;
        }
        this.pendingJoins.delete(message.request_id);
        this.transport.deliverLocalJson({
            type: 'join_resolved',
            request_id: message.request_id,
            approved: message.approved
        });
        if (!message.approved) {
            this.transport.sendJsonToPeer(pending.peerId, {
                type: 'join_resolved',
                request_id: message.request_id,
                approved: false,
                message: 'The host declined your join request.'
            });
            this.rejectPeer(
                pending.peerId, 'The host declined your join request.');
            return;
        }
        if (!this.transport.acceptedPeers.has(pending.peerId))
            return;
        this.admitPeer(pending.peerId, pending.message);
    }

    publishRoomUpdate() {
        if (!this.room)
            return;
        this.broadcastJson(Object.assign(
            { type: 'room_update' }, this.summary()));
    }

    publishPlayerAssignments() {
        if (!this.room)
            return;
        for (const player of this.connectedPlayers()) {
            this.sendToPlayer(player, {
                type: 'player_assignment',
                room: N64_SERVERLESS_ROOM,
                player: player,
                role: player === 1 ? 'host' : 'client'
            });
        }
    }

    movePlayer(message) {
        const room = this.room;
        const player = message.player;
        const target = message.target;
        if (!room || this.pausingMove || !Number.isInteger(player) ||
            !Number.isInteger(target) || player < 1 || player > room.maxPlayers ||
            target < 1 || target > room.maxPlayers || player === target ||
            (player !== 1 && !this.playerPeers.has(player))) {
            this.rejectLocal('Player slot move is invalid.');
            return;
        }
        const sourcePeer = this.playerPeers.get(player);
        const targetPeer = this.playerPeers.get(target);
        if (player === 1 && !targetPeer) {
            this.rejectLocal(
                'Player 1 can only be swapped with another connected player.');
            return;
        }
        const swapHost = player === 1 || target === 1;
        if (room.state === 'running') {
            // A pause callback can disconnect or replace either guest. Keep
            // the lobby from restarting until every player has seen the pause.
            room.state = 'lobby';
            this.pausingMove = true;
            try {
                this.broadcastJson({ type: 'pause', reason: 'players_moved' });
            } finally {
                this.pausingMove = false;
            }
            if (this.transport.closed || this.room !== room)
                return;
            if (this.playerPeers.get(player) !== sourcePeer ||
                this.playerPeers.get(target) !== targetPeer ||
                target > room.maxPlayers) {
                this.rejectLocal(swapHost ?
                    'The selected new host is no longer connected.' :
                    !this.playerPeers.has(player) ?
                        'The selected player is no longer connected.' :
                        'The selected player slots changed during the move.');
                this.startRoom();
                return;
            }
        }

        if (swapHost) {
            const newHostPeer = player === 1 ? targetPeer : sourcePeer;
            const selfId = this.transport.provider &&
                this.transport.provider.selfId || '';
            const assignments = [];
            for (const currentPlayer of this.connectedPlayers()) {
                let assignedPlayer = currentPlayer;
                if (currentPlayer === player)
                    assignedPlayer = target;
                else if (currentPlayer === target)
                    assignedPlayer = player;
                assignments.push({
                    peer_id: currentPlayer === 1 ? selfId :
                        this.playerPeers.get(currentPlayer),
                    player: assignedPlayer,
                    name: this.playerNames.get(currentPlayer) ||
                        'Player_' + currentPlayer
                });
            }
            const summary = this.summary();
            summary.status = 'lobby';
            summary.player_slots = assignments.map(
                (entry) => entry.player).sort((left, right) => left - right);
            summary.players = summary.player_slots.length;
            summary.player_list = assignments.map((entry) => ({
                player: entry.player,
                name: entry.name
            })).sort((left, right) => left.player - right.player);
            this.transport.beginHostHandoff(newHostPeer, {
                summary: summary,
                match_key: this.room.matchKey,
                assignments: assignments
            });
            return;
        }

        const sourceName = this.playerNames.get(player) ||
            'Player_' + player;
        const targetName = targetPeer ?
            this.playerNames.get(target) || 'Player_' + target : '';
        this.playerPeers.delete(player);
        this.playerPeers.delete(target);
        this.playerNames.delete(player);
        this.playerNames.delete(target);
        this.playerPeers.set(target, sourcePeer);
        this.peerPlayers.set(sourcePeer, target);
        this.playerNames.set(target, sourceName);
        if (targetPeer) {
            this.playerPeers.set(player, targetPeer);
            this.peerPlayers.set(targetPeer, player);
            this.playerNames.set(player, targetName);
        }
        this.publishPlayerAssignments();
        this.publishRoomUpdate();
        this.startRoom();
    }

    adoptHandoff(payload) {
        const summary = payload && payload.summary;
        const assignments = payload && payload.assignments;
        const selfId = this.transport.provider &&
            this.transport.provider.selfId || '';
        if (!summary || !Array.isArray(assignments) || !selfId ||
            typeof payload.match_key !== 'string' || !payload.match_key ||
            !Number.isInteger(summary.max_players) ||
            summary.max_players < N64_SERVERLESS_MIN_PLAYERS ||
            summary.max_players > N64_SERVERLESS_MAX_PLAYERS ||
            !assignments.some((entry) =>
                entry && entry.peer_id === selfId && entry.player === 1))
            return false;
        const players = new Set();
        const peers = new Set();
        for (const entry of assignments) {
            if (!entry || typeof entry.peer_id !== 'string' ||
                !entry.peer_id || !Number.isInteger(entry.player) ||
                entry.player < 1 || entry.player > summary.max_players ||
                !n64ServerlessValidPlayerName(entry.name) ||
                players.has(entry.player) || peers.has(entry.peer_id))
                return false;
            players.add(entry.player);
            peers.add(entry.peer_id);
        }
        this.room = {
            matchKey: payload.match_key,
            name: n64ServerlessValidRoomName(summary.room_name || '') ?
                summary.room_name : 'Direct_Room',
            gameName: String(summary.game_name || 'Direct game').slice(0, 120),
            romHash: summary.rom_hash,
            romSize: Number(summary.rom_size) ||
                (this.transport.romBytes ?
                    n64ServerlessBytes(this.transport.romBytes).byteLength : 0),
            maxPlayers: summary.max_players,
            inputDelay: summary.input_delay,
            waitForFull: summary.wait_for_full === true,
            approvalRequired: summary.approval_required === true,
            state: 'lobby'
        };
        this.peerPlayers.clear();
        this.playerPeers.clear();
        this.playerNames.clear();
        for (const entry of assignments) {
            this.playerNames.set(entry.player, entry.name.trim());
            if (entry.peer_id !== selfId) {
                this.peerPlayers.set(entry.peer_id, entry.player);
                this.playerPeers.set(entry.player, entry.peer_id);
            }
        }
        this.transport.maxPlayers = summary.max_players;
        return true;
    }

    activateHandoff() {
        if (!this.room)
            return;
        this.publishPlayerAssignments();
        this.publishRoomUpdate();
        this.startRoom();
    }

    startRoom() {
        if (this.pausingMove || this.transport.closed ||
            !this.room || this.room.state !== 'lobby' ||
            this.connectedPlayers().length < N64_SERVERLESS_MIN_PLAYERS ||
            (this.room.waitForFull &&
                this.connectedPlayers().length < this.room.maxPlayers))
            return;
        this.room.state = 'running';
        this.startingRoom = true;
        try {
            this.broadcastJson(Object.assign(
                { type: 'room_started' }, this.summary()));
        } finally {
            this.startingRoom = false;
        }
        const pending = this.pendingControl.splice(0);
        for (const entry of pending)
            this.forwardJson(entry.player, entry.message, entry.peerId);
    }

    sendToPlayer(player, message) {
        if (this.transport.closed)
            return;
        if (player === 1) {
            this.transport.deliverLocalJson(message);
            return;
        }
        const peerId = this.playerPeers.get(player);
        if (peerId)
            this.transport.sendJsonToPeer(peerId, message);
    }

    broadcastJson(message, exceptPlayer) {
        const players = this.connectedPlayers();
        // Send coordinator transitions to remote peers before invoking the
        // in-page host callback. The host callback can synchronously emit the
        // next protocol message (for example `hello`). Keeping player 1 last
        // preserves wire order for every guest.
        for (const player of players.filter((value) => value !== 1)) {
            if (player !== exceptPlayer)
                this.sendToPlayer(player, message);
        }
        if (players.includes(1) && exceptPlayer !== 1)
            this.sendToPlayer(1, message);
    }

    forwardOrQueue(player, message, peerId) {
        if (this.startingRoom) {
            this.pendingControl.push({
                player: player,
                message: message,
                peerId: peerId
            });
            return;
        }
        this.forwardJson(player, message, peerId);
    }

    handleHostData(data) {
        let message;
        try {
            message = this.parseJson(data);
        } catch (error) {
            this.rejectLocal('Malformed direct-room control message.');
            return;
        }
        if (message.type === 'room_join') {
            if (this.room)
                this.rejectLocal('The host already created its direct room.');
            else
                this.createRoom(message);
            return;
        }
        if (message.type === 'latency_ping') {
            this.transport.deliverLocalJson({
                type: 'latency_pong',
                id: message.id,
                sent_at: message.sent_at
            });
            return;
        }
        if (message.type === 'room_settings') {
            const waitForFull = message.wait_for_full === undefined ?
                (this.room && this.room.waitForFull) : message.wait_for_full;
            const approvalRequired = message.approval_required === undefined ?
                (this.room && this.room.approvalRequired) :
                message.approval_required;
            if (!this.room ||
                !n64ServerlessValidRoomName(message.room_name || '') ||
                typeof waitForFull !== 'boolean' ||
                typeof approvalRequired !== 'boolean' ||
                (message.max_players !== undefined &&
                    (!Number.isInteger(message.max_players) ||
                     message.max_players < N64_SERVERLESS_MIN_PLAYERS ||
                     message.max_players > N64_SERVERLESS_MAX_PLAYERS)) ||
                (message.max_players !== undefined &&
                    message.max_players < Math.max(...this.connectedPlayers()))) {
                this.rejectLocal(
                    'Room settings are invalid or exclude a connected player.');
                return;
            }
            this.room.name = message.room_name;
            const wasRunning = this.room.state === 'running';
            const maxPlayers = message.max_players === undefined ?
                this.room.maxPlayers : message.max_players;
            this.room.maxPlayers = maxPlayers;
            this.room.waitForFull = waitForFull;
            this.room.approvalRequired = approvalRequired;
            this.transport.maxPlayers = maxPlayers;
            if (wasRunning && this.room.waitForFull &&
                this.connectedPlayers().length <
                this.room.maxPlayers) {
                this.room.state = 'lobby';
                this.broadcastJson({
                    type: 'pause', reason: 'waiting_for_room'
                });
            }
            this.publishRoomUpdate();
            this.startRoom();
            return;
        }
        if (message.type === 'join_decision') {
            this.decideJoin(message);
            return;
        }
        if (message.type === 'player_move') {
            this.movePlayer(message);
            return;
        }
        if (message.type === 'player_settings') {
            if (!this.room ||
                !n64ServerlessValidPlayerName(message.player_name)) {
                this.rejectLocal('Player name is invalid.');
                return;
            }
            this.playerNames.set(1, message.player_name.trim());
            this.publishRoomUpdate();
            return;
        }
        if (message.type === 'room_rom_change') {
            this.changeRoomRom(message);
            return;
        }
        this.forwardOrQueue(1, message, null);
    }

    changeRoomRom(message) {
        if (!this.room ||
            typeof message.game_name !== 'string' ||
            !message.game_name.trim() || message.game_name.length > 120 ||
            typeof message.file_name !== 'string' ||
            !message.file_name || message.file_name.length > 180 ||
            !N64_SERVERLESS_ROM_HASH.test(message.rom_hash || '') ||
            !Number.isSafeInteger(message.rom_size) ||
            message.rom_size < 1 ||
            typeof message.match_key !== 'string' ||
            !message.match_key || message.match_key.length > 4096) {
            this.rejectLocal('New ROM metadata is invalid.');
            return;
        }
        this.room.gameName = message.game_name.trim();
        this.room.romHash = message.rom_hash;
        this.room.romSize = message.rom_size;
        this.room.matchKey = message.match_key;
        this.broadcastJson(Object.assign({
            type: 'rom_change',
            file_name: message.file_name
        }, this.summary()));
    }

    handlePeerData(peerId, data) {
        if (!this.transport.acceptedPeers.has(peerId))
            return;
        let message;
        try {
            message = this.parseJson(data);
        } catch (error) {
            this.rejectPeer(peerId, 'Malformed direct-room control message.');
            return;
        }
        if (message.type === 'room_join') {
            this.joinPeer(peerId, message);
            return;
        }
        if (message.type === 'latency_ping') {
            this.transport.sendJsonToPeer(peerId, {
                type: 'latency_pong',
                id: message.id,
                sent_at: message.sent_at
            });
            return;
        }
        const player = this.peerPlayers.get(peerId);
        if (!player) {
            this.rejectPeer(peerId, 'Join the direct room before sending data.');
            return;
        }
        if (message.type === 'player_settings') {
            if (!n64ServerlessValidPlayerName(message.player_name)) {
                this.rejectPeer(peerId, 'Player name is invalid.');
                return;
            }
            this.playerNames.set(player, message.player_name.trim());
            this.publishRoomUpdate();
            return;
        }
        this.forwardOrQueue(player, message, peerId);
    }

    forwardJson(player, message, peerId) {
        const allowedInLobby = message.type === 'quality_report' ||
            message.type === 'rom_ready' ||
            message.type === 'room_restart';
        if (!this.room) {
            const error = 'The direct room has not started.';
            if (peerId) this.rejectPeer(peerId, error);
            else this.rejectLocal(error);
            return;
        }
        if (this.room.state !== 'running' && !allowedInLobby) {
            if (N64_SERVERLESS_STALE_LOBBY_TYPES.has(message.type))
                return;
            const error = 'The direct room has not started.';
            if (peerId) this.rejectPeer(peerId, error);
            else this.rejectLocal(error);
            return;
        }
        if (!N64_SERVERLESS_CONTROL_TYPES.has(message.type)) {
            const error = 'Unknown direct-room message type.';
            if (peerId) this.rejectPeer(peerId, error);
            else this.rejectLocal(error);
            return;
        }
        if (N64_SERVERLESS_HOST_ONLY_TYPES.has(message.type) && player !== 1) {
            this.rejectPeer(peerId,
                'Only the host may send ' + message.type + '.');
            return;
        }
        if (message.type === 'state_sync_ack' && player === 1) {
            this.rejectLocal('The host cannot acknowledge its own state sync.');
            return;
        }
        if ((message.type === 'checkpoint_ready' ||
             message.type === 'checkpoint_digest') && player === 1) {
            this.rejectLocal('The host cannot acknowledge its own checkpoint.');
            return;
        }
        if (message.type === 'quality_report' &&
            (!Number.isFinite(message.rtt_ms) ||
             !Number.isFinite(message.jitter_ms) ||
             message.rtt_ms < 0 || message.rtt_ms > 60000 ||
             message.jitter_ms < 0 || message.jitter_ms > 60000)) {
            if (peerId) this.rejectPeer(peerId, 'Connection report is invalid.');
            else this.rejectLocal('Connection report is invalid.');
            return;
        }
        if (message.type === 'input' &&
            message.player !== undefined && message.player !== player) {
            if (peerId)
                this.rejectPeer(peerId,
                    'Input player does not match the assigned player.');
            else
                this.rejectLocal(
                    'Input player does not match the assigned player.');
            return;
        }

        const forwarded = Object.assign({}, message, { player: player });
        if (player !== 1 &&
            ((message.type === 'input' && message.input_epoch !== undefined) ||
             message.type === 'state_hash' ||
             message.type === 'state_sync_ack' ||
             message.type === 'checkpoint_digest' ||
             message.type === 'checkpoint_ready' ||
             message.type === 'rom_ready')) {
            this.sendToPlayer(1, forwarded);
            return;
        }
        this.broadcastJson(forwarded, player);
    }

    handleHostBinary(data) {
        if (!this.room || this.room.state !== 'running') {
            this.rejectLocal(
                'Cannot send state data before the direct match starts.');
            return;
        }
        const peerIds = Array.from(this.playerPeers.values());
        this.transport.sendBinaryToPeers(data, peerIds);
    }

    handlePeerLeave(peerId) {
        for (const [requestId, pending] of this.pendingJoins) {
            if (pending.peerId === peerId)
                this.pendingJoins.delete(requestId);
        }
        const player = this.peerPlayers.get(peerId);
        if (!player)
            return;
        this.peerPlayers.delete(peerId);
        this.playerPeers.delete(player);
        this.playerNames.delete(player);
        if (!this.room)
            return;
        if (this.room.state === 'running') {
            this.room.state = 'lobby';
            this.broadcastJson({
                type: 'pause', reason: 'player_disconnected'
            });
        }
        this.publishRoomUpdate();
        this.startRoom();
    }
}

class N64ServerlessNetplayTransport {
    constructor(options) {
        this.mode = 'serverless';
        this.role = options.role;
        this.provider = options.provider;
        this.protocolVersion = options.protocolVersion;
        this.roomId = options.roomId;
        this.password = options.password;
        this.hostId = options.hostId || '';
        this.appId = options.appId;
        this.maxPlayers = options.maxPlayers || 2;
        this.romOffer = options.romOffer || null;
        this.romBytes = options.romBytes || null;
        this.signalingRelays = options.signalingRelays || [];
        this.compression = options.compression !== false;
        this.readyState = 0;
        this.binaryType = 'arraybuffer';
        this.onopen = options.onopen || null;
        this.onmessage = options.onmessage || null;
        this.onerror = options.onerror || null;
        this.onclose = options.onclose || null;
        this.onromoffer = options.onromoffer || null;
        this.onrom = options.onrom || null;
        this.onstatus = options.onstatus || null;
        this.onsignalingstatus = options.onsignalingstatus || null;
        this.ontransferprogress = options.ontransferprogress || null;
        this.room = null;
        this.acceptedPeers = new Set();
        this.knownPeers = new Set();
        this.peerGzip = new Map();
        this.hostSession = null;
        this.controlAction = null;
        this.stateAction = null;
        this.bootstrapAction = null;
        this.romAction = null;
        this.binarySendQueue = Promise.resolve();
        this.binaryReceiveQueue = Promise.resolve();
        this.romPayloadPromise = null;
        this.lastJoinRequest = null;
        this.lastRoomSummary = null;
        this.migrationTimer = null;
        this.pendingHostHandoff = null;
        this.outgoingHostHandoff = null;
        this.signalingStartedAt = 0;
        this.signalingTimer = null;
        this.signalingStage = 'idle';
        this.closed = false;
    }

    static async loadProvider(moduleUrl, suppliedProvider) {
        if (suppliedProvider)
            return suppliedProvider;
        if (!moduleUrl)
            throw new Error('No decentralized signaling module is configured.');
        if (!this.providerPromises)
            this.providerPromises = new Map();
        if (!this.providerPromises.has(moduleUrl))
            this.providerPromises.set(moduleUrl, import(moduleUrl));
        return this.providerPromises.get(moduleUrl);
    }

    static async createHost(options) {
        const provider = await this.loadProvider(
            options.moduleUrl, options.provider);
        if (!provider || typeof provider.joinRoom !== 'function' ||
            typeof provider.selfId !== 'string' || !provider.selfId)
            throw new Error('The decentralized signaling module is invalid.');
        const transport = new N64ServerlessNetplayTransport(Object.assign(
            {}, options, {
                role: 'host',
                provider: provider,
                roomId: options.roomId || n64ServerlessRandomToken(12),
                password: options.password || n64ServerlessRandomToken(16),
                hostId: provider.selfId
            }));
        return transport;
    }

    static async createClient(options) {
        const provider = await this.loadProvider(
            options.moduleUrl, options.provider);
        if (!provider || typeof provider.joinRoom !== 'function')
            throw new Error('The decentralized signaling module is invalid.');
        const transport = new N64ServerlessNetplayTransport(Object.assign(
            {}, options, { role: 'client', provider: provider }));
        return transport;
    }

    static parseInvite(currentLocation) {
        const hash = String(currentLocation && currentLocation.hash || '')
            .replace(/^#/, '');
        const route = hash.match(/^\/invite\/([A-Za-z0-9_-]{39})$/);
        if (route) {
            const payload = n64ServerlessBase64UrlBytes(route[1]);
            if (!payload || payload.length !== 29 || payload[0] !== 1)
                return null;
            return {
                roomId: n64ServerlessBase64Url(payload.slice(1, 13)),
                password: n64ServerlessBase64Url(payload.slice(13, 29)),
                hostId: ''
            };
        }
        const parameters = new URLSearchParams(hash);
        if (parameters.get('netplay') !== 'direct')
            return null;
        const roomId = parameters.get('room') || '';
        const password = parameters.get('key') || '';
        const hostId = parameters.get('host') || '';
        const tokenPattern = /^[A-Za-z0-9_-]+$/;
        if (!tokenPattern.test(roomId) || roomId.length < 16 ||
            !tokenPattern.test(password) || password.length < 24 ||
            !/^[A-Za-z0-9_-]{8,256}$/.test(hostId))
            return null;
        return { roomId: roomId, password: password, hostId: hostId };
    }

    invitationUrl(currentLocation) {
        const url = new URL(currentLocation.href);
        const roomBytes = n64ServerlessBase64UrlBytes(this.roomId, 12);
        const passwordBytes =
            n64ServerlessBase64UrlBytes(this.password, 16);
        if (!roomBytes || !passwordBytes)
            throw new Error('Direct invitation credentials are invalid.');
        const payload = new Uint8Array(29);
        payload[0] = 1;
        payload.set(roomBytes, 1);
        payload.set(passwordBytes, 13);
        url.hash = '/invite/' + n64ServerlessBase64Url(payload);
        return url.toString();
    }

    open() {
        if (this.room || this.closed)
            return;
        const config = {
            appId: this.appId,
            password: this.password
        };
        if (this.signalingRelays.length) {
            config.relayConfig = {
                urls: this.signalingRelays,
                redundancy: this.signalingRelays.length
            };
        }
        this.room = this.provider.joinRoom(config, this.roomId, {
            onJoinError: (details) => {
                this.stopSignalingFeedback('webrtc_failed');
                this.emitError(details && details.error ||
                    new Error(
                        'Could not establish the direct WebRTC connection.'));
            }
        });
        this.controlAction = this.room.makeAction('n64ctl');
        this.stateAction = this.room.makeAction('n64state');
        this.bootstrapAction = this.room.makeAction('n64boot');
        this.romAction = this.room.makeAction('n64rom');

        this.controlAction.onMessage =
            (data, context) => this.handleControl(data, context);
        this.stateAction.onMessage =
            (data, context) => this.handleState(data, context);
        this.stateAction.onReceiveProgress = (progress, context) => {
            if (this.ontransferprogress) {
                this.ontransferprogress({
                    kind: 'state', direction: 'receive', progress: progress,
                    peerId: context && context.peerId,
                    metadata: context && context.metadata
                });
            }
        };
        this.bootstrapAction.onMessage =
            (data, context) => this.handleBootstrap(data, context);
        this.romAction.onMessage =
            (data, context) => this.handleRom(data, context);
        this.romAction.onReceiveProgress = (progress, context) => {
            if (this.ontransferprogress) {
                this.ontransferprogress({
                    kind: 'rom', direction: 'receive', progress: progress,
                    peerId: context && context.peerId,
                    metadata: context && context.metadata
                });
            }
        };
        this.room.onPeerJoin = (peerId) => this.handlePeerJoin(peerId);
        this.room.onPeerLeave = (peerId) => this.handlePeerLeave(peerId);
        this.startSignalingFeedback();

        if (this.role === 'host') {
            this.hostSession = new N64ServerlessHostSession(
                this, this.protocolVersion);
            this.readyState = N64_SERVERLESS_OPEN;
            queueMicrotask(() => {
                if (this.onopen && !this.closed)
                    this.onopen({ type: 'open' });
            });
            this.setStatus('Invitation created; connecting signaling relays…');
        } else {
            this.setStatus('Connecting to decentralized signaling relays…');
        }
    }

    setStatus(message) {
        if (this.onstatus)
            this.onstatus(message);
    }

    signalingSnapshot(stage) {
        let sockets = [];
        try {
            if (this.provider &&
                typeof this.provider.getRelaySockets === 'function') {
                sockets = Object.values(
                    this.provider.getRelaySockets() || {});
            }
        } catch (error) {
            // Diagnostics must never interfere with connection setup.
        }
        return {
            role: this.role,
            stage: stage || this.signalingStage,
            elapsed_ms: this.signalingStartedAt ?
                Date.now() - this.signalingStartedAt : 0,
            online: typeof navigator === 'undefined' ||
                navigator.onLine !== false,
            relays_total: sockets.length,
            relays_open: sockets.filter((socket) =>
                socket && socket.readyState === 1).length,
            relays_connecting: sockets.filter((socket) =>
                socket && socket.readyState === 0).length,
            relays_closed: sockets.filter((socket) =>
                socket && (socket.readyState === 2 ||
                    socket.readyState === 3)).length,
            peers_connected: this.acceptedPeers.size
        };
    }

    emitSignalingStatus(stage) {
        if (stage)
            this.signalingStage = stage;
        const report = this.signalingSnapshot();
        if (this.onsignalingstatus)
            this.onsignalingstatus(report);
        return report;
    }

    updateSignalingFeedback() {
        if (this.closed)
            return;
        const report = this.emitSignalingStatus('signaling');
        if (!report.online) {
            this.setStatus(
                'This browser is offline; waiting for network access…');
            return;
        }
        const seconds = Math.floor(report.elapsed_ms / 1000);
        const relaySummary = report.relays_total ?
            report.relays_open + '/' + report.relays_total +
                ' signaling relays connected' :
            'signaling relays initializing';
        if (this.role === 'host') {
            if (seconds >= 15 && report.relays_open === 0) {
                this.setStatus('No signaling relays connected after ' +
                    seconds + ' seconds. Check firewall or tracking protection.');
            } else {
                this.setStatus('Invitation active; ' + relaySummary +
                    '; waiting for guests…');
            }
            return;
        }
        if (seconds >= 15 && report.relays_open === 0) {
            this.setStatus('No signaling relays connected after ' + seconds +
                ' seconds. Check firewall, VPN, or tracking protection.');
        } else if (seconds >= 45) {
            this.setStatus('Host not found after ' + seconds +
                ' seconds. Confirm the host tab is open and reopen the complete invite link.');
        } else if (seconds >= 15) {
            this.setStatus('Still looking for the host (' + seconds +
                ' seconds); ' + relaySummary + '.');
        } else {
            this.setStatus('Looking for the host; ' + relaySummary + '…');
        }
    }

    startSignalingFeedback() {
        this.stopSignalingFeedback();
        this.signalingStartedAt = Date.now();
        this.signalingStage = 'signaling';
        this.updateSignalingFeedback();
        this.signalingTimer = setInterval(
            () => this.updateSignalingFeedback(), 2000);
    }

    stopSignalingFeedback(stage) {
        if (this.signalingTimer !== null) {
            clearInterval(this.signalingTimer);
            this.signalingTimer = null;
        }
        if (stage)
            this.emitSignalingStatus(stage);
    }

    contextPeer(context) {
        return context && typeof context.peerId === 'string' ?
            context.peerId : '';
    }

    handlePeerJoin(peerId) {
        if (this.closed)
            return;
        this.knownPeers.add(peerId);
        if (this.role === 'host') {
            if (this.acceptedPeers.has(peerId))
                return;
            if (this.acceptedPeers.size >= this.maxPlayers - 1) {
                void this.sendAction(this.bootstrapAction, {
                    type: 'rejected', message: 'The direct room is full.'
                }, peerId).catch((error) => this.emitError(error));
                return;
            }
            this.acceptedPeers.add(peerId);
            this.stopSignalingFeedback('peer_connected');
            void this.sendAction(this.bootstrapAction,
                { type: 'host_hello' }, peerId)
                .catch((error) => this.emitError(error));
            this.sendRomOffer(peerId);
            this.setStatus('A guest connected and is preparing the ROM.');
            return;
        }
        if (this.hostId && peerId !== this.hostId)
            return;
        if (!this.hostId)
            return;
        this.acceptedPeers.add(peerId);
        this.stopSignalingFeedback('peer_connected');
        this.readyState = N64_SERVERLESS_OPEN;
        queueMicrotask(() => {
            if (this.onopen && !this.closed)
                this.onopen({ type: 'open' });
        });
        this.setStatus('Connected to host; waiting for game details…');
    }

    handlePeerLeave(peerId) {
        this.knownPeers.delete(peerId);
        const wasAccepted = this.acceptedPeers.has(peerId);
        this.acceptedPeers.delete(peerId);
        if (this.role === 'host') {
            if (!wasAccepted)
                return;
            if (this.hostSession)
                this.hostSession.handlePeerLeave(peerId);
            this.peerGzip.delete(peerId);
            this.setStatus('A direct-room guest disconnected.');
            return;
        }
        if (peerId === this.hostId) {
            this.emitSignalingStatus('host_disconnected');
            this.beginHostMigration();
        }
    }

    beginHostMigration() {
        if (this.role !== 'client' || this.closed)
            return;
        this.hostId = '';
        this.deliverRemoteJson({
            type: 'pause', player: 1, reason: 'host_disconnected'
        });
        this.setStatus('Host disconnected; electing a new direct-room host…');
        if (this.migrationTimer !== null)
            clearTimeout(this.migrationTimer);
        this.migrationTimer = setTimeout(() => {
            this.migrationTimer = null;
            this.electDirectHost();
        }, 100);
    }

    electDirectHost() {
        if (this.role !== 'client' || this.closed || this.hostId)
            return;
        const selfId = this.provider && this.provider.selfId || '';
        if (!selfId || !this.lastJoinRequest || !this.lastRoomSummary) {
            this.failHostMigration();
            return;
        }
        const candidates = [selfId].concat(Array.from(this.knownPeers))
            .filter((peerId) => typeof peerId === 'string' && peerId)
            .sort();
        const elected = candidates[0];
        if (elected === selfId) {
            this.promoteToDirectHost();
            return;
        }
        this.hostId = elected;
        this.acceptedPeers.clear();
        this.acceptedPeers.add(elected);
        this.setStatus('Waiting for the elected direct-room host…');
        this.migrationTimer = setTimeout(() => {
            this.migrationTimer = null;
            if (this.role === 'client' && !this.closed)
                this.failHostMigration();
        }, 10000);
    }

    promoteToDirectHost() {
        const selfId = this.provider && this.provider.selfId || '';
        if (!selfId || !this.romOffer || !this.romBytes) {
            this.failHostMigration();
            return;
        }
        this.role = 'host';
        this.hostId = selfId;
        this.maxPlayers = this.lastRoomSummary.max_players;
        this.acceptedPeers = new Set(this.knownPeers);
        this.hostSession = new N64ServerlessHostSession(
            this, this.protocolVersion);
        if (!this.hostSession.adoptRoom(
            this.lastRoomSummary, this.lastJoinRequest.match_key,
            this.lastJoinRequest.player_name)) {
            this.failHostMigration();
            return;
        }
        this.setStatus(
            'You are now the direct-room host; waiting for players to rejoin…');
        this.emitSignalingStatus('host_migrated');
        for (const peerId of this.acceptedPeers) {
            void this.sendAction(this.bootstrapAction, {
                type: 'host_hello', migrated: true
            }, peerId).catch((error) => this.emitError(error));
        }
    }

    acceptMigratedHost(peerId) {
        if (this.migrationTimer !== null) {
            clearTimeout(this.migrationTimer);
            this.migrationTimer = null;
        }
        this.hostId = peerId;
        this.acceptedPeers.clear();
        this.acceptedPeers.add(peerId);
        this.readyState = N64_SERVERLESS_OPEN;
        this.setStatus('A new direct-room host was elected; rejoining…');
        this.emitSignalingStatus('host_migrated');
        void this.sendAction(this.bootstrapAction, {
            type: 'capabilities',
            gzip: typeof DecompressionStream !== 'undefined'
        }, peerId).catch((error) => this.emitError(error));
        if (this.lastJoinRequest) {
            void this.sendAction(
                this.controlAction, this.lastJoinRequest, peerId)
                .catch((error) => this.emitError(error));
        }
    }

    failHostMigration() {
        this.readyState = N64_SERVERLESS_CLOSED;
        const onclose = this.onclose;
        this.close();
        if (onclose)
            onclose({ type: 'close', reason: 'host_disconnected' });
    }

    sendAction(action, data, target, metadata, onProgress) {
        if (this.closed)
            return Promise.reject(
                new Error('The direct WebRTC transport is closed.'));
        if (!action)
            return Promise.reject(new Error('WebRTC action is unavailable.'));
        const options = {};
        if (target !== undefined && target !== null)
            options.target = target;
        if (metadata !== undefined)
            options.metadata = metadata;
        if (onProgress)
            options.onProgress = onProgress;
        return Promise.resolve(action.send(data, options));
    }

    sendRomOffer(peerId) {
        if (!this.romOffer)
            return;
        void this.sendAction(this.bootstrapAction, Object.assign({
            type: 'rom_offer'
        }, this.romOffer), peerId).catch((error) => this.emitError(error));
    }

    updateRom(offer, bytes) {
        this.romBytes = n64ServerlessBytes(bytes);
        this.romOffer = Object.assign({}, this.romOffer || {}, offer, {
            protocol: this.protocolVersion,
            rom_size: this.romBytes.byteLength
        });
        this.romPayloadPromise = null;
    }

    handleBootstrap(data, context) {
        const peerId = this.contextPeer(context);
        if (!peerId || !data || typeof data !== 'object')
            return;
        if (this.role === 'host') {
            if (!this.acceptedPeers.has(peerId))
                return;
            if (data.type === 'host_handoff_ready') {
                if (this.outgoingHostHandoff &&
                    this.outgoingHostHandoff.newHostPeer === peerId)
                    void this.commitHostHandoff();
            } else if (data.type === 'capabilities') {
                this.peerGzip.set(peerId, data.gzip === true);
            } else if (data.type === 'who_is_host') {
                void this.sendAction(this.bootstrapAction,
                    { type: 'host_hello' }, peerId)
                    .catch((error) => this.emitError(error));
                this.sendRomOffer(peerId);
            } else if (data.type === 'request_offer')
                this.sendRomOffer(peerId);
            else if (data.type === 'request_rom')
                this.sendRom(peerId);
            return;
        }
        if (data.type === 'host_handoff_notice' && peerId === this.hostId &&
            typeof data.new_host === 'string' && data.new_host) {
            this.pendingHostHandoff = {
                oldHost: peerId,
                newHost: data.new_host,
                payload: data.payload
            };
            this.setStatus(data.new_host ===
                (this.provider && this.provider.selfId) ?
                'Preparing to become the direct-room host…' :
                'The direct-room host is transferring control…');
            if (data.new_host ===
                (this.provider && this.provider.selfId)) {
                void this.sendAction(this.bootstrapAction, {
                    type: 'host_handoff_ready'
                }, peerId).catch((error) => this.emitError(error));
            }
            return;
        }
        if (data.type === 'host_handoff_commit' &&
            this.pendingHostHandoff &&
            peerId === this.pendingHostHandoff.oldHost &&
            data.new_host === this.pendingHostHandoff.newHost) {
            const handoff = this.pendingHostHandoff;
            this.pendingHostHandoff = null;
            if (data.new_host ===
                (this.provider && this.provider.selfId))
                this.promoteForHostHandoff(handoff.payload);
            else
                this.acceptControlledHost(data.new_host);
            return;
        }
        if (data.type === 'host_hello' && data.migrated === true) {
            if (this.hostId && peerId !== this.hostId)
                return;
            this.acceptMigratedHost(peerId);
            return;
        }
        if (data.type === 'host_hello' && !this.hostId) {
            this.hostId = peerId;
            this.acceptedPeers.add(peerId);
            this.stopSignalingFeedback('peer_connected');
            this.readyState = N64_SERVERLESS_OPEN;
            queueMicrotask(() => {
                if (this.onopen && !this.closed)
                    this.onopen({ type: 'open' });
            });
            this.setStatus('Connected to host; waiting for game details…');
            return;
        }
        if (peerId !== this.hostId)
            return;
        if (data.type === 'rom_offer') {
            this.romOffer = Object.assign({}, data);
            void this.sendAction(this.bootstrapAction, {
                type: 'capabilities',
                gzip: typeof DecompressionStream !== 'undefined'
            }, this.hostId).catch((error) => this.emitError(error));
            if (this.onromoffer)
                this.onromoffer(data);
        } else if (data.type === 'rejected') {
            this.emitError(new Error(data.message ||
                'The host rejected this direct invitation.'));
        }
    }

    beginHostHandoff(newHostPeer, payload) {
        if (this.role !== 'host' ||
            !this.acceptedPeers.has(newHostPeer) ||
            this.outgoingHostHandoff) {
            this.emitError(new Error(
                'The selected direct-room host is not connected.'));
            return;
        }
        this.outgoingHostHandoff = {
            newHostPeer: newHostPeer,
            payload: payload
        };
        const targets = Array.from(this.acceptedPeers);
        void this.sendAction(this.bootstrapAction, {
            type: 'host_handoff_notice',
            new_host: newHostPeer,
            payload: payload
        }, targets.length === 1 ? targets[0] : targets).catch((error) => {
            this.outgoingHostHandoff = null;
            this.emitError(error);
        });
        this.setStatus('Transferring direct-room control to the new host…');
    }

    async commitHostHandoff() {
        const handoff = this.outgoingHostHandoff;
        if (!handoff || this.role !== 'host')
            return;
        try {
            const targets = Array.from(this.acceptedPeers);
            await this.sendAction(this.bootstrapAction, {
                type: 'host_handoff_commit',
                new_host: handoff.newHostPeer
            }, targets.length === 1 ? targets[0] : targets);
            this.role = 'client';
            this.hostId = handoff.newHostPeer;
            this.acceptedPeers.clear();
            this.acceptedPeers.add(handoff.newHostPeer);
            this.hostSession = null;
            this.outgoingHostHandoff = null;
            this.setStatus('Direct-room control transferred to the new host.');
            void this.sendAction(this.bootstrapAction, {
                type: 'capabilities',
                gzip: typeof DecompressionStream !== 'undefined'
            }, this.hostId).catch((error) => this.emitError(error));
        } catch (error) {
            this.outgoingHostHandoff = null;
            this.emitError(error);
        }
    }

    acceptControlledHost(peerId) {
        this.role = 'client';
        this.hostId = peerId;
        this.acceptedPeers.clear();
        this.acceptedPeers.add(peerId);
        this.hostSession = null;
        this.setStatus('Direct-room control transferred to the new host.');
        this.emitSignalingStatus('host_migrated');
        void this.sendAction(this.bootstrapAction, {
            type: 'capabilities',
            gzip: typeof DecompressionStream !== 'undefined'
        }, peerId).catch((error) => this.emitError(error));
    }

    promoteForHostHandoff(payload) {
        const selfId = this.provider && this.provider.selfId || '';
        if (!selfId || !this.romOffer || !this.romBytes) {
            this.emitError(new Error(
                'This player cannot take over the direct room without the ROM.'));
            return;
        }
        this.role = 'host';
        this.hostId = selfId;
        this.acceptedPeers = new Set(this.knownPeers);
        this.hostSession = new N64ServerlessHostSession(
            this, this.protocolVersion);
        if (!this.hostSession.adoptHandoff(payload)) {
            this.emitError(new Error(
                'The direct-room host handoff data was invalid.'));
            return;
        }
        this.setStatus('You are now the direct-room host.');
        this.emitSignalingStatus('host_migrated');
        setTimeout(() => {
            if (this.role === 'host' && this.hostSession)
                this.hostSession.activateHandoff();
        }, 100);
    }

    requestRom() {
        if (this.role !== 'client' || !this.hostId)
            return false;
        void this.sendAction(
            this.bootstrapAction, { type: 'request_rom' }, this.hostId)
            .catch((error) => this.emitError(error));
        this.setStatus('Downloading the ROM directly from the host…');
        return true;
    }

    prepareRomPayload(allowCompression) {
        const bytes = n64ServerlessBytes(this.romBytes);
        if (!allowCompression)
            return Promise.resolve({ bytes: bytes, encoding: 'identity' });
        if (!this.romPayloadPromise) {
            this.romPayloadPromise = (async () => {
                this.setStatus('Compressing the ROM for direct transfer…');
                return n64ServerlessCompress(bytes);
            })();
        }
        return this.romPayloadPromise;
    }

    async sendRom(peerId) {
        if (this.role !== 'host' || !this.acceptedPeers.has(peerId) ||
            !this.romBytes || !this.romOffer)
            return;
        try {
            const payload = await this.prepareRomPayload(
                this.compression && this.peerGzip.get(peerId) === true);
            const metadata = {
                encoding: payload.encoding,
                uncompressed_size: this.romBytes.byteLength,
                rom_hash: this.romOffer.rom_hash,
                file_name: this.romOffer.file_name,
                game_name: this.romOffer.game_name
            };
            await this.sendAction(
                this.romAction, payload.bytes, peerId, metadata,
                (progress, progressContext) => {
                    if (this.ontransferprogress) {
                        this.ontransferprogress({
                            kind: 'rom', direction: 'send', progress: progress,
                            peerId: progressContext && progressContext.peerId ||
                                peerId,
                            metadata: metadata
                        });
                    }
                });
            this.setStatus('ROM transfer complete; waiting for the guest.');
        } catch (error) {
            this.emitError(error);
        }
    }

    handleRom(data, context) {
        const peerId = this.contextPeer(context);
        const metadata = context && context.metadata || {};
        if (this.role !== 'client' || peerId !== this.hostId)
            return;
        Promise.resolve().then(async () => {
            const bytes = await n64ServerlessDecompress(
                data, metadata.encoding, metadata.uncompressed_size);
            this.romBytes = bytes;
            this.romOffer = Object.assign({}, this.romOffer || {}, metadata, {
                protocol: this.protocolVersion,
                rom_size: bytes.byteLength
            });
            if (this.onrom)
                this.onrom(bytes, metadata);
        }).catch((error) => this.emitError(error));
    }

    handleControl(data, context) {
        const peerId = this.contextPeer(context);
        if (this.role === 'host') {
            if (this.hostSession)
                this.hostSession.handlePeerData(peerId, data);
            return;
        }
        if (peerId !== this.hostId)
            return;
        if (data && typeof data === 'object' &&
            ['room_join', 'room_update', 'room_started', 'rom_change']
                .includes(data.type)) {
            this.lastRoomSummary = Object.assign({}, data);
            if (Number.isInteger(data.max_players))
                this.maxPlayers = data.max_players;
            if (data.type === 'rom_change' && this.lastJoinRequest &&
                typeof data.match_key === 'string')
                this.lastJoinRequest.match_key = data.match_key;
            if (data.type === 'rom_change') {
                this.romOffer = Object.assign(
                    {}, this.romOffer || {}, data, {
                        protocol: this.protocolVersion
                    });
            }
        }
        this.deliverRemoteJson(data);
    }

    handleState(data, context) {
        const peerId = this.contextPeer(context);
        const metadata = context && context.metadata || {};
        if (this.role !== 'client' || peerId !== this.hostId)
            return;
        this.binaryReceiveQueue = this.binaryReceiveQueue.then(async () => {
            const bytes = await n64ServerlessDecompress(
                data, metadata.encoding, metadata.uncompressed_size);
            if (this.onmessage) {
                const buffer = bytes.byteOffset === 0 &&
                    bytes.byteLength === bytes.buffer.byteLength ?
                    bytes.buffer : bytes.slice().buffer;
                this.onmessage({ data: buffer });
            }
        }).catch((error) => this.emitError(error));
    }

    deliverRemoteJson(message) {
        if (this.onmessage) {
            const data = typeof message === 'string' ?
                message : JSON.stringify(message);
            this.onmessage({ data: data });
        }
    }

    deliverLocalJson(message) {
        this.deliverRemoteJson(message);
    }

    sendJsonToPeer(peerId, message) {
        if (!this.acceptedPeers.has(peerId))
            return;
        void this.sendAction(this.controlAction, message, peerId)
            .catch((error) => {
                // A departing guest's last write may reject after the
                // coordinator has already restarted the remaining players.
                if (!this.closed && this.acceptedPeers.has(peerId))
                    this.emitError(error);
            });
    }

    sendBinaryToPeers(data, peerIds) {
        if (!peerIds.length)
            return;
        this.binarySendQueue = this.binarySendQueue.then(async () => {
            const source = n64ServerlessBytes(data);
            const gzipPeers = this.compression ? peerIds.filter((peerId) =>
                this.peerGzip.get(peerId) === true) : [];
            const identityPeers = peerIds.filter((peerId) =>
                !gzipPeers.includes(peerId));
            if (gzipPeers.length) {
                const payload = await n64ServerlessCompress(source);
                const target = gzipPeers.length === 1 ?
                    gzipPeers[0] : gzipPeers;
                await this.sendAction(
                    this.stateAction, payload.bytes, target, {
                        encoding: payload.encoding,
                        uncompressed_size: source.byteLength
                    }, (progress, context) => {
                        if (this.ontransferprogress) {
                            this.ontransferprogress({
                                kind: 'state', direction: 'send',
                                progress: progress,
                                peerId: context && context.peerId,
                                metadata: {
                                    encoding: payload.encoding,
                                    uncompressed_size: source.byteLength
                                }
                            });
                        }
                    });
            }
            if (identityPeers.length) {
                const target = identityPeers.length === 1 ?
                    identityPeers[0] : identityPeers;
                await this.sendAction(
                    this.stateAction, source, target, {
                        encoding: 'identity',
                        uncompressed_size: source.byteLength
                    }, (progress, context) => {
                        if (this.ontransferprogress) {
                            this.ontransferprogress({
                                kind: 'state', direction: 'send',
                                progress: progress,
                                peerId: context && context.peerId,
                                metadata: {
                                    encoding: 'identity',
                                    uncompressed_size: source.byteLength
                                }
                            });
                        }
                    });
            }
        }).catch((error) => this.emitError(error));
    }

    send(data) {
        if (this.readyState !== N64_SERVERLESS_OPEN)
            throw new Error('The direct WebRTC transport is not open.');
        if (typeof data === 'string') {
            let message;
            try {
                message = JSON.parse(data);
            } catch (error) {
                throw new Error('Direct netplay attempted to send invalid JSON.');
            }
            if (message.type === 'room_join')
                this.lastJoinRequest = Object.assign({}, message);
            if (this.role === 'host')
                this.hostSession.handleHostData(message);
            else {
                void this.sendAction(
                    this.controlAction, message, this.hostId)
                    .catch((error) => this.emitError(error));
            }
            return;
        }
        if (this.role !== 'host')
            throw new Error('Only the direct host may send binary state data.');
        this.hostSession.handleHostBinary(data);
    }

    emitError(error) {
        const normalized = error instanceof Error ?
            error : new Error(String(error || 'WebRTC transport error.'));
        if (this.onerror)
            this.onerror({ type: 'error', error: normalized });
        else
            console.error(normalized);
    }

    close() {
        if (this.closed)
            return;
        this.closed = true;
        const terminalStage = this.signalingStage === 'webrtc_failed' ||
            this.signalingStage === 'host_disconnected';
        this.stopSignalingFeedback(terminalStage ? null : 'closed');
        this.readyState = N64_SERVERLESS_CLOSED;
        if (this.migrationTimer !== null) {
            clearTimeout(this.migrationTimer);
            this.migrationTimer = null;
        }
        if (this.room)
            this.room.leave();
        this.acceptedPeers.clear();
        this.knownPeers.clear();
        this.peerGzip.clear();
        this.pendingHostHandoff = null;
        this.outgoingHostHandoff = null;
    }
}

if (typeof window !== 'undefined') {
    window.N64ServerlessHostSession = N64ServerlessHostSession;
    window.N64ServerlessNetplayTransport = N64ServerlessNetplayTransport;
}
if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
        N64ServerlessHostSession,
        N64ServerlessNetplayTransport,
        n64ServerlessCompress,
        n64ServerlessDecompress
    };
}
