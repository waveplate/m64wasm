/* Only the host schedules controller samples in a host-paced match. The
 * source frame is the guest's playhead when it sampled the controller.
 * A late sample can still control a future frame, never an executed one. */
class N64HostInputs {
    static holdFrames = 3;
    static maxBacklog = 600;

    constructor(players, start, delay) {
        this.start = start;
        this.delay = delay;
        this.pending = null;
        this.slots = new Map(players.map(player => [player, {
            latest: start - 1, tail: start - 1, queue: new Map(),
            previous: 0, misses: 0
        }]));
    }

    enqueue(player, frame, sample, current) {
        const slot = this.slots.get(player);
        if (!slot || !Number.isSafeInteger(frame) || frame <= slot.latest ||
            frame > current || current - frame > 60 ||
            !Number.isInteger(sample) || sample < 0 || sample > 0xffffffff)
            return;
        slot.latest = frame;
        // Keep short taps in order through jitter, but coalesce a burst of
        // overdue samples instead of building up seconds of input latency.
        const target = Math.max(frame + this.delay, this.pending ? current + 1 : current);
        slot.tail = Math.min(target + 2, Math.max(target, slot.tail + 1));
        slot.queue.set(slot.tail, sample);
    }

    resolve(frame, epoch) {
        // A synchronous transport error can occur partway through fan-out.
        // Retrying must send exactly what the first recipient already saw.
        if (this.pending)
            return this.pending;
        const ports = [0, 0, 0, 0];
        let fallback = 0;
        for (const [player, slot] of this.slots) {
            const sample = slot.queue.get(frame);
            if (sample !== undefined) {
                ports[player - 1] = sample;
            } else if (frame >= this.start + this.delay) {
                fallback |= 1 << (player - 1);
                // Briefly bridge jitter, then release stuck buttons/sticks.
                if (slot.misses < N64HostInputs.holdFrames)
                    ports[player - 1] = slot.previous;
            }
        }
        this.pending = { type: 'input', player: 1, frame, input_epoch: epoch,
            ports, fallback };
        return this.pending;
    }

    // Advance the queues only after the transport accepted the whole frame.
    commit() {
        const packet = this.pending;
        this.pending = null;
        for (const [player, slot] of this.slots) {
            slot.misses = slot.queue.delete(packet.frame) ? 0 : slot.misses + 1;
            slot.previous = packet.ports[player - 1];
        }
    }
}

/* Serialized states use binary transport packets; control traffic is JSON. */
class N64Netplay {
    constructor(app) {
        this.app = app;
        this.protocolVersion = 7;
        this.binaryHeaderSize = 24;
        this.deltaHeaderSize = 44;
        this.deltaPageSize = 4096;
        this.binaryMagic = [0x4e, 0x36, 0x34, 0x53]; // N64S
        this.compressedStateMagic = [0x4e, 0x36, 0x34, 0x5a]; // N64Z
        this.compressedStateHeaderSize = 12;
        this.binaryKinds = Object.freeze({
            initial_state: 1,
            state_sync: 2,
            state_delta: 3
        });
        this.binaryInitialState = this.binaryKinds.initial_state;
        this.binaryStateSync = this.binaryKinds.state_sync;
        this.binaryStateDelta = this.binaryKinds.state_delta;
        this.debugPackets = false;
        this.emulatorLoaded = false;
        this.compatibilityPrepared = false;
        this.transport = null;
        this.transportOpenHandled = false;
        this.mode = 'dedicated';
        this.state = 'idle';
        this.role = '';
        this.player = 0;
        this.roomPlayers = [];
        this.roomPlayerNames = new Map();
        this.sessionPlayers = [];
        this.maxPlayers = 2;
        this.playerNameEditActive = false;
        this.slotMenuActive = false;
        this.roomName = '';
        this.roomHidden = false;
        this.waitForFull = false;
        this.approvalRequired = false;
        this.pendingJoinRequests = new Map();
        this.roomSettingsTimer = null;
        this.roomStatus = '';
        this.currentFrame = 0;
        this.inputDelay = 6;
        this.roomInputDelay = 6;
        this.hashInterval = 30;
        this.checkpointInterval = 300;
        this.inputs = new Map();
        this.localSentFrames = new Set();
        this.inputEpochSequence = 0;
        this.resetHostFrames();
        this.localHashes = new Map();
        this.remoteHashes = new Map();
        this.remoteComponents = new Map();
        this.lastRemoteHashes = new Map();
        this.peerHellos = new Map();
        this.compatibilityReady = new Set();
        this.initialStateLoaded = new Set();
        this.sentPeerReady = false;
        this.initialStateSent = false;
        this.initialStatePreparing = false;
        this.pendingSyncFrame = null;
        this.pendingSyncAcks = new Set();
        this.pendingRepairCheckpoint = null;
        this.pendingClientRestore = false;
        this.checkpointCandidates = new Map();
        this.checkpointDigests = new Map();
        this.confirmedCheckpoint = null;
        this.checkpointReady = new Set();
        this.lastSyncMode = 'none';
        this.lastRestoredState = null;
        this.netplayEnabled = false;
        this.waitingForInput = false;
        this.missingInputPlayers = [];
        this.nextFrameTime = 0;
        this.inputWaitStarted = null;
        this.stallRecordedFrame = -1;
        this.rafStarted = false;
        this.lastPanelUpdate = 0;
        this.panelUpdateIntervalMs = 100;
        this.lastLocalHash = '-';
        this.roomListSocket = null;
        this.roomListServerUrl = '';
        this.roomListRequestTimer = null;
        this.roomRefreshTimer = null;
        this.panelVisible = false;
        this.availableRooms = new Map();
        this.pendingRoomJoin = null;
        this.joinProgressActive = false;
        this.joinProgressPercent = 0;
        this.joinWatchdogTimer = null;
        this.joinWatchdogMs = 45000;
        this.romCacheUpload = null;
        this.pendingRoomRomBytes = null;
        this.roomRomHash = '';
        this.roomRomResumeStatus = '';
        this.activeRoomRomOffer = null;
        this.roomRomReady = new Set();
        this.customRomBytes = null;
        this.directRomBytes = null;
        this.pendingDirectTransport = null;
        this.pendingDirectOffer = null;
        this.incomingDirectInvite = null;
        this.pendingDedicatedInvite = null;
        this.directStarting = false;
        this.roomInviteUrl = '';
        this.temporaryCompatibilityKey =
            'n64wasm-netplay-temporary-compatibility';
        this.leaveConfirmationArmed = false;
        this.leaveConfirmationReadyTimer = null;
        this.leaveConfirmationExpiryTimer = null;
        this.connectInProgress = false;
        this.connectAttempt = 0;
        this.pendingRoomInputs = null;
        this.qualityProbeTimer = null;
        this.qualityPingSequence = 0;
        this.qualityPings = new Map();
        this.connectionQuality = new Map();
        this.lastQualityRtt = null;
        this.qualityJitter = 0;
        this.saveMemoryHash = '-';
        this.saveStatus = 'local save not checked';
        this.stats = this.newStats();
        this.bindPanel();
        this.updatePanel();
        if (/^#\/invite(?:\/|$)/.test(location.hash) ||
            ['direct', 'dedicated'].includes(
                new URLSearchParams(location.hash.slice(1)).get('netplay')))
            this.inviteHash = location.hash;
        if (typeof N64ServerlessNetplayTransport !== 'undefined') {
            this.incomingDirectInvite =
                N64ServerlessNetplayTransport.parseInvite(location);
            if (this.incomingDirectInvite) {
                this.setMode('serverless');
                setTimeout(() => this.joinDirectInvitation(
                    this.incomingDirectInvite), 0);
            }
        }
        if (!this.incomingDirectInvite &&
            typeof N64DedicatedNetplayTransport !== 'undefined') {
            const dedicatedInvite =
                N64DedicatedNetplayTransport.parseInvite(location);
            if (dedicatedInvite) {
                setTimeout(() => this.joinDedicatedInvitation(
                    dedicatedInvite), 0);
            } else if (this.inviteHash) {
                this.app.failLoadingStatus('Invalid invitation',
                    'This link is incomplete or invalid.',
                    'Ask the host for a new link or browse open rooms.');
                this.returnToRoomsOnDismiss();
            }
        }
    }

    defaultServerUrl(settings, currentLocation) {
        if (typeof N64DedicatedNetplayTransport !== 'undefined')
            return N64DedicatedNetplayTransport.defaultUrl(
                settings, currentLocation);
        if (settings.NETPLAY_SERVER_URL &&
            settings.NETPLAY_SERVER_URL.trim())
            return settings.NETPLAY_SERVER_URL.trim()
                .replace(/^wss:\/\//i, '').replace(/\/$/, '');
        const host = currentLocation.host || 'localhost:5500';
        return host + '/netplay';
    }

    newStats() {
        return {
            framesExecuted: 0,
            framesStalled: 0,
            fallbackFrames: [0, 0, 0, 0],
            hashComparisons: 0,
            hashMismatches: 0,
            stateSyncBytesSent: 0,
            successfulStateRestores: 0,
            failedStateRestores: 0,
            successfulResyncs: 0,
            fullStateSyncs: 0,
            deltaStateSyncs: 0,
            stateSyncBytesAvoided: 0,
            waitTotalMs: 0,
            waitSamples: 0,
            waitMaxMs: 0
        };
    }

    recommendedInputDelay() {
        const base = Number.isInteger(this.roomInputDelay) ?
            this.roomInputDelay :
            (Number.isInteger(this.inputDelay) ? this.inputDelay : 6);
        const players = Array.isArray(this.sessionPlayers) ?
            this.sessionPlayers : [];
        const quality = this.connectionQuality || new Map();
        const reports = players
            .map((player) => quality.get(player))
            .filter((report) => report && Number.isFinite(report.rtt) &&
                Number.isFinite(report.jitter))
            .sort((left, right) => right.rtt - left.rtt);
        if (!reports.length || reports.length < players.length)
            return Math.max(0, Math.min(30, base));
        const slowest = reports[0];
        const second = reports[1] || slowest;
        const pathMs = (slowest.rtt + second.rtt) / 2;
        const jitterMs = Math.max(...reports.map((report) => report.jitter));
        const frameMs = 1000 / Math.max(1, this.fps || 60);
        const networkFrames = Math.ceil(
            (pathMs + jitterMs * 2) / frameMs);
        return Math.max(0, Math.min(30,
            Math.max(base, networkFrames + 3)));
    }

    applyNegotiatedInputDelay(delay) {
        if (!Number.isInteger(delay) || delay < 0 || delay > 30)
            return false;
        this.inputDelay = delay;
        const input = typeof document !== 'undefined' ?
            document.getElementById('netplayInputDelay') : null;
        if (input)
            input.value = String(delay);
        return true;
    }

    bindPanel() {
        const panel = document.getElementById('netplayPanel');
        // The dock lives outside the application shell, which is hidden
        // when the emulator switches to the mobile touch layout.
        this.dock = document.getElementById('netplayDock');
        this.dock.hidden = true;
        panel.style.removeProperty('display');
        panel.setAttribute('role', 'dialog');
        panel.setAttribute('aria-labelledby', 'netplayPanelTitle');
        panel.setAttribute('aria-modal', 'true');
        this.dock.addEventListener('click', (event) => {
            if (event.target === this.dock)
                this.hidePanel();
        });
        this.panelButtons = [
            document.getElementById('focusNetplay'),
            document.getElementById('mobileNetplayButton')
        ];
        this.desktopLabel = this.panelButtons[0].querySelector('.focus-label');
        for (const button of this.panelButtons) {
            button.setAttribute('aria-haspopup', 'dialog');
            button.setAttribute('aria-controls', panel.id);
            button.setAttribute('aria-expanded', 'false');
            button.addEventListener('click', () => this.showPanel());
        }
        this.loadingOverlay = document.getElementById('romLoadingOverlay');
        this.joinCancel = document.getElementById('romLoadingCancel');
        this.loadingDismiss = document.getElementById('romLoadingDismiss');
        this.joinCancel.addEventListener('click', () => this.cancelJoin());
        this.loadingDismiss.addEventListener('click', () => {
            if (this.returnToRooms) {
                this.returnToRooms = false;
                this.clearInvitationHash();
                this.showPanel();
            }
        });
        document.addEventListener('keydown', (event) =>
            this.handlePanelKey(event), true);
        for (const surface of [panel, this.loadingOverlay]) {
            for (const eventName of ['keydown', 'keyup', 'keypress'])
                surface.addEventListener(eventName, (event) => event.stopPropagation());
            // Release keys held when the drawer opened, even over inputs
            // that normally suppress the document's gameplay handlers.
            surface.addEventListener('keyup', (event) =>
                this.app.rivetsData.inputController?.keyUp({ key: event.key }), true);
        }
        document.getElementById('netplayIntro').classList.remove('sr-only');
        const heading = document.createElement('h6');
        heading.id = 'netplaySetupHeading';
        panel.querySelector('.netplay-room-setup').prepend(heading);
        const settings = this.app.rivetsData.settings || {};
        const defaultUrl = this.defaultServerUrl(settings, location);
        const serverInput = document.getElementById('netplayServerUrl');
        const modeInput = document.getElementById('netplayMode');
        const delayInput = document.getElementById('netplayInputDelay');
        this.hostFramesToggle = document.getElementById('netplayHostFrames');
        const roomInput = document.getElementById('netplayRoomId');
        serverInput.addEventListener('keydown', (event) => {
            if (event.key === 'Enter')
                this.refreshRooms();
        });
        const maxPlayersInput = document.getElementById('netplayMaxPlayers');
        const roomNameInput = document.getElementById('netplayRoomName');
        const hiddenInput = document.getElementById('netplayRoomHidden');
        const waitForFullInput =
            document.getElementById('netplayWaitForFull');
        const approvalInput =
            document.getElementById('netplayApprovalRequired');
        const arrowInput = document.getElementById('netplayArrowAnalog');
        roomInput.setAttribute('aria-label', 'Room ID');
        roomInput.addEventListener('keydown', (event) => {
            if (event.key === 'Enter')
                document.getElementById('netplayJoinClient').click();
        });
        serverInput.value = defaultUrl;
        modeInput.value =
            localStorage.getItem('n64wasm-netplay-mode') || 'dedicated';
        roomInput.value = '';
        delayInput.value = '6';
        maxPlayersInput.value =
            localStorage.getItem('n64wasm-netplay-max-players') || '2';
        roomNameInput.value =
            localStorage.getItem('n64wasm-netplay-room-name') || '';
        const storedPlayerName =
            localStorage.getItem('n64wasm-netplay-player-name') || '';
        this.playerName = this.validPlayerName(storedPlayerName) ?
            storedPlayerName.trim() : 'Player_' +
                Math.random().toString(36).slice(2, 6).toUpperCase();
        localStorage.setItem('n64wasm-netplay-player-name', this.playerName);
        hiddenInput.checked = false;
        waitForFullInput.checked = false;
        approvalInput.checked = false;
        arrowInput.checked =
            localStorage.getItem('n64wasm-netplay-arrow-analog') === 'true';
        arrowInput.addEventListener('change', () =>
            this.app.setArrowAnalogImmediately(arrowInput.checked));
        roomNameInput.addEventListener('input', () => {
            this.validateRoomNameInput();
            this.scheduleRoomSettingsUpdate();
        });
        roomNameInput.addEventListener('change', () => {
            if (this.validateRoomNameInput())
                localStorage.setItem('n64wasm-netplay-room-name',
                    roomNameInput.value.trim());
            this.scheduleRoomSettingsUpdate(true);
        });
        maxPlayersInput.addEventListener('change', () => {
            localStorage.setItem(
                'n64wasm-netplay-max-players', maxPlayersInput.value);
            this.scheduleRoomSettingsUpdate(true);
        });
        hiddenInput.addEventListener('change', () =>
            this.scheduleRoomSettingsUpdate(true));
        waitForFullInput.addEventListener('change', () =>
            this.scheduleRoomSettingsUpdate(true));
        approvalInput.addEventListener('change', () =>
            this.scheduleRoomSettingsUpdate(true));
        document.getElementById('netplayRefreshRooms').addEventListener(
            'click', () => this.refreshRooms());
        document.getElementById('netplayFindMatch').addEventListener(
            'click', () => this.connectDedicated('auto'));
        document.getElementById('netplayCreateHost').addEventListener(
            'click', () => this.connectDedicated('host'));
        document.getElementById('netplayJoinClient').addEventListener(
            'click', () => this.connectDedicated('client'));
        document.getElementById('netplayDirectHost').addEventListener(
            'click', () => this.startDirectHost());
        document.getElementById('netplayCopyInvite').addEventListener(
            'click', () => this.copyRoomInvitation());
        document.getElementById('netplayCopyStats').addEventListener(
            'click', () => this.copyConnectionStats());
        modeInput.addEventListener('change', () =>
            this.setMode(modeInput.value));
        document.getElementById('netplayDisconnect').addEventListener(
            'click', () => this.showLeaveConfirmation());
        document.getElementById('netplayClosePanel').addEventListener(
            'click', () => this.hidePanel());
        document.getElementById('netplayRoomList').addEventListener(
            'click', (event) => {
                const button = event.target.closest('[data-netplay-room]');
                if (!button)
                    return;
                const roomId =
                    Number(button.getAttribute('data-netplay-room'));
                const room = this.availableRooms.get(roomId);
                if (room)
                    this.joinAvailableRoom(room);
            });
        document.getElementById('netplayPlayerRoster').addEventListener(
            'click', (event) => {
                const editName = event.target.closest(
                    '[data-edit-player-name]');
                if (editName) {
                    this.beginPlayerNameEdit(editName.closest(
                        '.netplay-player-row'));
                    return;
                }
                const saveName = event.target.closest(
                    '[data-save-player-name]');
                if (saveName) {
                    const input = saveName.closest(
                        '.netplay-inline-name-editor').querySelector('input');
                    this.updatePlayerName(input.value, input);
                    return;
                }
                if (event.target.closest('[data-cancel-player-name]')) {
                    this.playerNameEditActive = false;
                    this.renderPlayerRoster();
                    return;
                }
                const button = event.target.closest('[data-join-request]');
                if (!button)
                    return;
                this.decideJoinRequest(
                    Number(button.getAttribute('data-join-request')),
                    button.getAttribute('data-join-approved') === 'true');
            });
        document.getElementById('netplayPlayerRoster').addEventListener(
            'pointerdown', (event) => {
                if (event.target.closest('[data-move-player]'))
                    this.slotMenuActive = true;
            });
        document.getElementById('netplayPlayerRoster').addEventListener(
            'focusout', (event) => {
                if (!event.target.closest('[data-move-player]'))
                    return;
                setTimeout(() => {
                    this.slotMenuActive = false;
                    this.renderPlayerRoster();
                }, 0);
            });
        document.getElementById('netplayPlayerRoster').addEventListener(
            'change', (event) => {
                const select = event.target.closest('[data-move-player]');
                if (!select)
                    return;
                this.slotMenuActive = false;
                const player = Number(
                    select.getAttribute('data-move-player'));
                const target = Number(select.value);
                if (player !== target)
                    this.movePlayer(player, target);
                else
                    this.renderPlayerRoster();
            });
        this.setMode(modeInput.value, true);
    }

    setMode(mode, initial) {
        const next = mode === 'serverless' ? 'serverless' : 'dedicated';
        if (!initial && (this.transport || this.pendingDirectTransport) &&
            this.mode !== next) {
            document.getElementById('netplayMode').value = this.mode;
            this.setError('Leave the current room before changing netplay mode.');
            return false;
        }
        this.mode = next;
        localStorage.setItem('n64wasm-netplay-mode', next);
        document.getElementById('netplayMode').value = next;
        document.getElementById('netplayDedicatedControls').style.display =
            next === 'dedicated' ? 'block' : 'none';
        document.getElementById('netplayServerlessControls').style.display =
            next === 'serverless' ? 'block' : 'none';
        if (next === 'dedicated') {
            if (!initial)
                this.refreshRooms();
        } else {
            this.pendingDedicatedInvite = null;
            this.closeRoomBrowser();
        }
        this.updatePanel(false, true);
        return true;
    }

    validPlayerName(name) {
        return /^[A-Za-z0-9_ -]{1,24}$/.test(String(name || '').trim());
    }

    validRoomName(name) {
        const value = String(name || '').trim();
        return !value || (value.length <= 32 &&
            /^[A-Za-z0-9_]+(?:[A-Za-z0-9_ ]*[A-Za-z0-9_])?$/.test(value));
    }

    validateRoomNameInput() {
        const input = document.getElementById('netplayRoomName');
        const valid = this.validRoomName(input.value);
        input.setCustomValidity(valid ? '' :
            'Use only letters, numbers, spaces, and underscores.');
        input.classList.toggle('is-invalid', !valid);
        return valid;
    }

    updatePlayerName(value, input) {
        const name = String(value || '').trim();
        if (!this.validPlayerName(name)) {
            if (input) {
                input.setCustomValidity(
                    'Use 1–24 letters, numbers, spaces, hyphens, or underscores.');
                input.classList.add('is-invalid');
                input.reportValidity();
            }
            if (typeof toastr !== 'undefined')
                toastr.error(
                    'Player names may use letters, numbers, spaces, hyphens, and underscores.');
            return false;
        }
        if (input) {
            input.setCustomValidity('');
            input.classList.remove('is-invalid');
        }
        this.playerName = name;
        this.playerNameEditActive = false;
        localStorage.setItem('n64wasm-netplay-player-name', name);
        if (this.transport && this.player) {
            this.roomPlayerNames.set(this.player, name);
            this.sendJson({ type: 'player_settings', player_name: name });
            this.renderPlayerRoster();
        }
        return true;
    }

    beginPlayerNameEdit(row) {
        if (!row || !this.player)
            return;
        const line = row.querySelector('.netplay-player-name-line');
        if (!line)
            return;
        this.playerNameEditActive = true;
        while (line.firstChild)
            line.removeChild(line.firstChild);
        const editor = document.createElement('div');
        editor.className = 'netplay-inline-name-editor';
        const input = document.createElement('input');
        input.className = 'form-control form-control-sm';
        input.maxLength = 24;
        input.value = this.playerName;
        input.setAttribute('aria-label', 'Player name');
        const save = document.createElement('button');
        save.type = 'button';
        save.className = 'btn btn-sm btn-primary';
        save.textContent = 'Save';
        save.setAttribute('data-save-player-name', 'true');
        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.className = 'btn btn-sm btn-outline-secondary';
        cancel.textContent = 'Cancel';
        cancel.setAttribute('data-cancel-player-name', 'true');
        for (const eventName of ['keydown', 'keyup', 'keypress']) {
            input.addEventListener(eventName, (event) => {
                event.stopPropagation();
                if (eventName !== 'keydown')
                    return;
                if (event.key === 'Enter') {
                    event.preventDefault();
                    this.updatePlayerName(input.value, input);
                } else if (event.key === 'Escape') {
                    event.preventDefault();
                    this.playerNameEditActive = false;
                    this.renderPlayerRoster();
                }
            });
        }
        editor.append(input, save, cancel);
        line.appendChild(editor);
        input.focus();
        input.select();
    }

    scheduleRoomSettingsUpdate(immediate) {
        clearTimeout(this.roomSettingsTimer);
        if (!this.transport || this.role !== 'host' ||
            !this.validateRoomNameInput())
            return;
        this.roomSettingsTimer = setTimeout(
            () => this.updateRoomSettings(), immediate ? 0 : 350);
    }

    showLeaveConfirmation() {
        const button = document.getElementById('netplayDisconnect');
        if (!button)
            return;
        if (this.leaveConfirmationArmed && !button.disabled) {
            this.hideLeaveConfirmation();
            this.disconnect(true);
            if (this.panelVisible)
                document.getElementById('netplayClosePanel').focus();
            return;
        }
        if (this.leaveConfirmationArmed)
            return;
        this.leaveConfirmationArmed = true;
        const hadFocus = document.activeElement === button;
        button.classList.add('netplay-leave-armed');
        button.disabled = true;
        button.title = 'Click again to leave the game';
        button.setAttribute('aria-label', 'Click again to leave the game');
        const icon = button.querySelector('.material-icons');
        if (icon)
            icon.textContent = 'priority_high';
        this.leaveConfirmationReadyTimer = setTimeout(() => {
            button.disabled = false;
            if (hadFocus && document.activeElement === document.body)
                button.focus();
            this.leaveConfirmationReadyTimer = null;
        }, 650);
        this.leaveConfirmationExpiryTimer = setTimeout(() =>
            this.hideLeaveConfirmation(), 5000);
    }

    hideLeaveConfirmation() {
        clearTimeout(this.leaveConfirmationReadyTimer);
        clearTimeout(this.leaveConfirmationExpiryTimer);
        this.leaveConfirmationReadyTimer = null;
        this.leaveConfirmationExpiryTimer = null;
        this.leaveConfirmationArmed = false;
        const button = document.getElementById('netplayDisconnect');
        if (!button)
            return;
        button.disabled = false;
        button.classList.remove('netplay-leave-armed');
        button.title = 'Leave Game';
        button.setAttribute('aria-label', 'Leave game');
        const icon = button.querySelector('.material-icons');
        if (icon)
            icon.textContent = 'exit_to_app';
    }

    directConfiguration() {
        const settings = this.app.rivetsData.settings || {};
        return {
            moduleUrl: settings.NETPLAY_SERVERLESS_MODULE_URL || '',
            appId: settings.NETPLAY_SERVERLESS_APP_ID ||
                'n64wasm-netplay-direct-v1',
            signalingRelays: Array.isArray(
                settings.NETPLAY_SERVERLESS_SIGNALING_RELAYS) ?
                    settings.NETPLAY_SERVERLESS_SIGNALING_RELAYS.filter(
                        (url) => typeof url === 'string' &&
                            /^wss:\/\//i.test(url)) : [],
            compression: settings.NETPLAY_SERVERLESS_COMPRESSION !== false,
            maxRomBytes: Number(settings.NETPLAY_MAX_DIRECT_ROM_BYTES) ||
                64 * 1024 * 1024
        };
    }

    setDirectStatus(message) {
        this.setText('netplayDirectStatus', message);
    }

    // The emulator owns an in-progress ROM boot. Only offer cancellation
    // before that handoff or once boot has returned control to netplay.
    setJoinCancelable(enabled) {
        if (!this.joinCancel)
            return;
        this.joinCancel.hidden = !enabled;
        if (enabled)
            this.joinCancel.focus({ preventScroll: true });
    }

    clearInvitationHash() {
        // A reload after cancelling or leaving must not rejoin the same room.
        if (this.inviteHash && location.hash === this.inviteHash)
            history.replaceState(history.state, '', location.href.split('#')[0]);
        this.inviteHash = '';
    }

    cancelJoin() {
        if (!this.joinProgressActive || this.joinCancel.hidden)
            return;
        this.disconnect(true);
        this.showPanel();
    }

    returnToRoomsOnDismiss() {
        this.returnToRooms = true;
        this.loadingDismiss?.focus({ preventScroll: true });
    }

    beginJoinProgress(message, detail, progress) {
        this.hidePanel();
        this.joinProgressActive = true;
        this.joinProgressPercent = Math.max(
            0, Math.min(100, Number(progress) || 0));
        if (this.app && typeof this.app.beginLoadingStatus === 'function')
            this.app.beginLoadingStatus(
                'Joining match', message, detail, this.joinProgressPercent);
        this.setJoinCancelable(true);
        this.armJoinWatchdog();
    }

    updateJoinProgress(message, detail, progress) {
        if (!this.joinProgressActive)
            return;
        if (Number.isFinite(progress))
            this.joinProgressPercent = Math.max(
                this.joinProgressPercent,
                Math.min(100, Number(progress)));
        if (this.app && typeof this.app.beginLoadingStatus === 'function')
            this.app.beginLoadingStatus(
                'Joining match', message, detail,
                this.joinProgressPercent);
        this.armJoinWatchdog();
    }

    armJoinWatchdog() {
        clearTimeout(this.joinWatchdogTimer);
        if (!this.joinProgressActive)
            return;
        this.joinWatchdogTimer = setTimeout(() => {
            this.joinWatchdogTimer = null;
            if (this.joinProgressActive)
                this.setError(
                    'Joining timed out because the current connection stage ' +
                    'made no progress for 45 seconds. Check the relay or ' +
                    'network connection and try again.');
        }, this.joinWatchdogMs);
    }

    clearJoinWatchdog() {
        clearTimeout(this.joinWatchdogTimer);
        this.joinWatchdogTimer = null;
    }

    completeJoinProgress() {
        if (!this.joinProgressActive)
            return;
        this.joinProgressActive = false;
        this.setJoinCancelable(false);
        this.clearJoinWatchdog();
        this.joinProgressPercent = 100;
        if (this.app && typeof this.app.completeLoadingStatus === 'function')
            this.app.completeLoadingStatus();
    }

    failJoinProgress(message, detail) {
        if (!this.joinProgressActive)
            return;
        this.joinProgressActive = false;
        this.setJoinCancelable(false);
        this.clearJoinWatchdog();
        if (this.app && typeof this.app.failLoadingStatus === 'function') {
            this.app.failLoadingStatus(
                'Could not join the match', message,
                detail || 'The join process stopped before gameplay began.');
            this.returnToRoomsOnDismiss();
        }
    }

    directTransferProgress(event) {
        if (!event || (event.kind !== 'rom' && event.kind !== 'state'))
            return;
        const percent = Math.max(0, Math.min(1, Number(event.progress) || 0));
        if (event.kind === 'state') {
            const label = event.direction === 'send' ?
                'Sending synchronized game state… ' :
                'Receiving the host’s synchronized game state… ';
            this.setDirectStatus(label + Math.round(percent * 100) + '%');
            if (event.direction === 'receive')
                this.updateJoinProgress(
                    'Receiving host save and game state…',
                    Math.round(percent * 100) +
                        '% of the compressed state transfer received.',
                    92 + percent * 5);
            return;
        }
        const label = event.direction === 'send' ?
            'Sending ROM to guest… ' : 'Receiving ROM from host… ';
        this.setDirectStatus(label + Math.round(percent * 100) + '%');
        if (event.direction === 'receive')
            this.updateJoinProgress(
                'Downloading ROM directly from the host…',
                Math.round(percent * 100) + '% received over WebRTC.',
                20 + percent * 35);
    }

    directSignalingStatus(report) {
        if (!report)
            return;
        const seconds = Math.max(
            0, Math.floor(Number(report.elapsed_ms) / 1000));
        let connection;
        if (!report.online) {
            connection = 'browser offline';
        } else if (report.relays_total) {
            connection = report.relays_open + '/' + report.relays_total +
                ' relays online';
            if (report.relays_connecting)
                connection += ', ' + report.relays_connecting + ' connecting';
        } else {
            connection = 'relay connections initializing';
        }
        let stage = 'searching';
        if (report.stage === 'peer_connected')
            stage = 'WebRTC peer connected';
        else if (report.stage === 'webrtc_failed')
            stage = 'peer discovered; WebRTC failed';
        else if (report.stage === 'host_disconnected')
            stage = 'host disconnected';
        else if (report.stage === 'host_migrated')
            stage = 'host migration complete';
        else if (report.stage === 'closed')
            stage = 'closed';
        this.setText('netplayDirectDiagnostics',
            'Direct connection: ' + stage + ' · Signaling: ' + connection +
            ' · ' + seconds + 's elapsed');
        if (this.joinProgressActive) {
            const progress = report.stage === 'peer_connected' ? 15 : 8;
            // Periodic signaling heartbeats are not progress and must not
            // extend the join timeout or replace later transfer messages.
            if (progress <= this.joinProgressPercent)
                return;
            this.updateJoinProgress(
                report.stage === 'peer_connected' ?
                    'Direct connection established.' :
                    'Finding the host through decentralized signaling…',
                stage + '; ' + connection + '; ' + seconds + 's elapsed.',
                progress);
        }
    }

    setRoomInvitation(url, status) {
        this.roomInviteUrl = String(url || '');
        document.getElementById('netplayCopyInvite').disabled =
            !this.roomInviteUrl;
        if (status !== undefined)
            this.setText('netplayInviteStatus', status);
    }

    async copyRoomInvitation() {
        if (!this.roomInviteUrl)
            return;
        const copied = await this.copyText(this.roomInviteUrl);
        this.setText('netplayInviteStatus', copied ?
            'Invitation copied.' : 'Could not copy the invitation.');
    }

    async copyText(value) {
        try {
            await navigator.clipboard.writeText(String(value));
            return true;
        } catch (error) {
            const copy = document.createElement('textarea');
            copy.value = String(value);
            copy.style.position = 'fixed';
            copy.style.opacity = '0';
            document.body.appendChild(copy);
            copy.select();
            const copied = document.execCommand('copy');
            copy.remove();
            return copied;
        }
    }

    connectionStatsText() {
        const status = document.getElementById('netplayStatus');
        const quality = Array.from(this.connectionQuality.entries())
            .sort((left, right) => left[0] - right[0])
            .map(([player, report]) => 'P' + player + ': ' + report.rtt +
                ' ms RTT, ' + report.jitter + ' ms jitter')
            .join('\n') || 'No latency samples yet';
        const average = this.stats.waitSamples ?
            this.stats.waitTotalMs / this.stats.waitSamples : 0;
        return [
            'N64 Wasm netplay diagnostics',
            'Room: ' + (this.roomName || this.room || '-'),
            'Game: ' + this.displayGameName(),
            'Mode: ' + this.mode,
            'Status: ' + (status ? status.textContent : this.state),
            'Player: ' + (this.player || '-'),
            'Frame: ' + this.currentFrame,
            'Input delay: ' + this.inputDelay,
            'Resyncs: ' + this.stats.successfulResyncs,
            'Divergences: ' + this.stats.hashMismatches,
            'Frames executed: ' + this.stats.framesExecuted,
            'Frames stalled: ' + this.stats.framesStalled,
            'Fallback frames: ' + this.fallbackSummary(),
            'Hash checks: ' + this.stats.hashComparisons,
            'Hash mismatches: ' + this.stats.hashMismatches,
            'Sync data: ' + this.formatBytes(this.stats.stateSyncBytesSent),
            'Last repair: ' + this.lastSyncMode,
            'Full repairs: ' + this.stats.fullStateSyncs,
            'Delta repairs: ' + this.stats.deltaStateSyncs,
            'Successful restores: ' + this.stats.successfulStateRestores,
            'Failed restores: ' + this.stats.failedStateRestores,
            'Average wait: ' + average.toFixed(1) + ' ms',
            'Maximum wait: ' + this.stats.waitMaxMs.toFixed(1) + ' ms',
            'Latency:',
            quality
        ].join('\n');
    }

    async copyConnectionStats() {
        const copied = await this.copyText(this.connectionStatsText());
        this.setText('netplayStatsCopyStatus', copied ?
            'Copied.' : 'Copy failed.');
    }

    joinDedicatedInvitation(invite) {
        if (!invite || this.transport || this.connectInProgress)
            return;
        this.beginJoinProgress(
            'Finding the invited room…',
            'Contacting ' + (invite.endpoint || 'the dedicated server') +
                ' for room #' + invite.room + '.', 3);
        this.setMode('dedicated', true);
        document.getElementById('netplayServerUrl').value =
            invite.endpoint || N64DedicatedNetplayTransport.displayServerUrl(
                invite.serverUrl);
        document.getElementById('netplayRoomId').value = String(invite.room);
        this.pendingDedicatedInvite = invite;
        this.setRoomInvitation(String(location.href || ''),
            'Finding the invited room on its dedicated server…');
        this.setRoomListStatus('Finding invited room #' + invite.room + '…');
        this.refreshRooms();
    }

    validateRoomInputs() {
        const delay = Number(
            document.getElementById('netplayInputDelay').value);
        const maxPlayers = Number(
            document.getElementById('netplayMaxPlayers').value);
        if (!Number.isInteger(delay) || delay < 0 || delay > 30) {
            this.setError('Input delay must be an integer from 0 to 30.');
            return null;
        }
        /* The select only yields 2, 3 or 4, or '' when nothing is selected. */
        if (!(maxPlayers >= 2 && maxPlayers <= 4)) {
            this.setError('Room size must be between 2 and 4 players.');
            return null;
        }
        const maxPlayersInput =
            document.getElementById('netplayMaxPlayers');
        const highestPlayer = this.roomPlayers.length ?
            Math.max(...this.roomPlayers) : 1;
        if (this.transport && maxPlayers < highestPlayer) {
            maxPlayersInput.setCustomValidity(
                'A connected player would be excluded.');
            maxPlayersInput.classList.add('is-invalid');
            if (typeof toastr !== 'undefined')
                toastr.error(
                    'The room must keep every connected player slot.');
            return null;
        }
        maxPlayersInput.setCustomValidity('');
        maxPlayersInput.classList.remove('is-invalid');
        const name = document.getElementById('netplayRoomName').value.trim();
        if (!this.validRoomName(name)) {
            this.validateRoomNameInput();
            this.setError(
                'Room names may contain letters, numbers, spaces, and underscores.');
            return null;
        }
        return {
            delay: delay,
            maxPlayers: maxPlayers,
            roomName: name,
            hidden: document.getElementById('netplayRoomHidden').checked,
            waitForFull:
                document.getElementById('netplayWaitForFull').checked,
            approvalRequired:
                document.getElementById('netplayApprovalRequired').checked
        };
    }

    updateRoomSettings() {
        if (this.role !== 'host' || !this.transport)
            return;
        const values = this.validateRoomInputs();
        if (!values)
            return;
        this.sendJson({
            type: 'room_settings',
            room_name: values.roomName || 'Room_' + this.room,
            hidden: this.mode === 'serverless' ? true : values.hidden,
            max_players: values.maxPlayers,
            wait_for_full: values.waitForFull,
            approval_required: values.approvalRequired
        });
    }

    async changeRoomRom(bytes, fileName) {
        if (this.role !== 'host' || !this.transport)
            return;
        try {
            const romBytes = bytes instanceof Uint8Array ?
                bytes : new Uint8Array(bytes);
            if (this.mode === 'serverless' &&
                romBytes.byteLength > this.directConfiguration().maxRomBytes)
                throw new Error(
                    'This ROM exceeds the direct-transfer size limit.');
            this.pendingRoomRomBytes = romBytes;
            this.setNetplayEnabled(false);
            this.setState('switching_rom');
            await this.prepareCompatibility(romBytes);
            if (!this.compatibilityPrepared || !this.romHash)
                throw new Error('The ROM could not be verified.');
            this.customRomBytes = romBytes;
            if (this.mode === 'dedicated') {
                this.beginRomCacheUpload(romBytes);
                if (this.romCacheUpload && !(await this.romCacheUpload))
                    throw new Error(
                        'The dedicated server rejected the ROM upload.');
            }
            const message = {
                type: 'room_rom_change',
                game_name: this.displayGameName(),
                file_name: String(fileName || 'game.z64')
                    .replace(/^.*[\\/]/, '').slice(0, 180),
                rom_hash: this.romHash,
                rom_size: romBytes.byteLength,
                match_key: this.matchmakingKey()
            };
            if (this.mode === 'serverless' &&
                typeof this.transport.updateRom === 'function') {
                this.transport.updateRom(Object.assign({
                    protocol: this.protocolVersion,
                    input_delay: this.inputDelay,
                    max_players: this.maxPlayers
                }, message), romBytes);
            }
            this.sendJson(message);
        } catch (error) {
            this.pendingRoomRomBytes = null;
            this.app.failRomLoad('Could not change the room ROM: ' +
                (error && error.message ? error.message : String(error)));
        }
    }

    async onRoomRomChange(message) {
        if (typeof message.rom_hash !== 'string' ||
            !/^[a-f0-9]{64}$/.test(message.rom_hash) ||
            typeof message.game_name !== 'string' ||
            typeof message.file_name !== 'string' ||
            (this.mode === 'serverless' &&
                (!Number.isSafeInteger(message.rom_size) ||
                 message.rom_size < 1 ||
                 message.rom_size > this.directConfiguration().maxRomBytes)))
            return;
        this.roomRomHash = message.rom_hash;
        this.roomRomResumeStatus = message.status === 'lobby' ?
            'lobby' : 'running';
        this.roomRomReady.clear();
        this.activeRoomRomOffer = message;
        this.setNetplayEnabled(false);
        this.setState('switching_rom');
        try {
            let bytes = null;
            if (this.role === 'host' && this.pendingRoomRomBytes)
                bytes = this.pendingRoomRomBytes;
            if (!bytes && typeof this.app.getCachedRomByHash === 'function') {
                const cached = await this.app.getCachedRomByHash(
                    message.rom_hash);
                if (cached)
                    bytes = cached.bytes;
            }
            if (!bytes) {
                if (this.mode === 'serverless') {
                    if (!this.app.romLoadInProgress && !this.app.beginRomLoad(
                        'Receiving the room’s new game…'))
                        throw new Error('Another ROM load is already in progress.');
                    if (!this.transport.requestRom())
                        throw new Error('The host ROM transfer is unavailable.');
                    return;
                }
                const response = await fetch(this.romCacheUrl(message.rom_hash));
                if (!response.ok)
                    throw new Error('HTTP ' + response.status);
                bytes = new Uint8Array(await response.arrayBuffer());
            }
            await this.loadRoomRomBytes(message, bytes);
        } catch (error) {
            this.app.failRomLoad('Could not load the room’s new game: ' +
                (error && error.message ? error.message : String(error)));
        }
    }

    async loadRoomRomBytes(message, bytes) {
        const romBytes = bytes instanceof Uint8Array ?
            bytes : new Uint8Array(bytes);
        if (this.mode === 'serverless' &&
            romBytes.byteLength !== message.rom_size)
            throw new Error('The direct ROM transfer has the wrong size.');
        if (await this.sha256(romBytes) !== message.rom_hash)
            throw new Error('The new ROM failed SHA-256 verification.');
        if (!this.app.romLoadInProgress && !this.app.beginRomLoad(
            'Loading the room’s new game…'))
            throw new Error('Another ROM load is already in progress.');
        this.app.rom_name = message.file_name.slice(0, 180);
        this.app.rom_display_name = message.game_name.slice(0, 120);
        this.app.romSource = this.role === 'host' ? 'custom' :
            (this.mode === 'serverless' ? 'direct-peer' : 'netplay-cache');
        this.app.romSourceUrl = '';
        this.app.romShareable = true;
        if (this.mode === 'serverless' && this.transport &&
            typeof this.transport.updateRom === 'function')
            this.transport.updateRom(message, romBytes);
        await this.app.LoadEmulator(romBytes);
    }

    onRoomRomLoaded(hash) {
        if (!this.roomRomHash || hash !== this.roomRomHash)
            return;
        this.pendingRoomRomBytes = null;
        if (this.role === 'host') {
            this.roomRomReady.add(1);
            this.maybeRestartRoomAfterRomChange();
        } else {
            this.sendJson({ type: 'rom_ready', rom_hash: hash });
        }
    }

    onRoomRomReady(message) {
        if (this.role !== 'host' || message.rom_hash !== this.roomRomHash ||
            !this.roomPlayers.includes(Number(message.player)))
            return;
        this.roomRomReady.add(Number(message.player));
        this.maybeRestartRoomAfterRomChange();
    }

    maybeRestartRoomAfterRomChange() {
        if (this.role !== 'host' || !this.roomRomHash ||
            !this.roomPlayers.every((player) => this.roomRomReady.has(player)))
            return;
        const message = {
            type: 'room_restart',
            room: this.room,
            rom_hash: this.roomRomHash
        };
        this.sendJson(message);
        this.onRoomRestart(message);
    }

    onRoomRestart(message) {
        if (message.room !== this.room || message.rom_hash !== this.romHash)
            return;
        const resumeStatus = this.roomRomResumeStatus || 'running';
        const players = this.roomPlayers.slice();
        this.roomRomHash = '';
        this.roomRomResumeStatus = '';
        this.activeRoomRomOffer = null;
        this.roomRomReady.clear();
        this.resetSession();
        this.roomPlayers = players;
        if (resumeStatus === 'lobby') {
            this.roomStatus = 'lobby';
            this.setNetplayEnabled(players.length > 1);
            this.setState('lobby');
            this.updatePanel(false, true);
            return;
        }
        this.sessionPlayers = players;
        this.roomStatus = 'running';
        this.saveStatus = this.role === 'host' ?
            'this host save will be used by every player' :
            'waiting for the host save';
        this.setState('handshaking');
        this.sendJson(this.compatibilityHello());
    }

    async startDirectHost() {
        if (!this.emulatorLoaded || !this.compatibilityPrepared ||
            !this.directRomBytes) {
            this.setError('Load a ROM before creating a direct invitation.');
            return;
        }
        const roomInputs = this.validateRoomInputs();
        if (!roomInputs || this.directStarting)
            return;
        const config = this.directConfiguration();
        if (this.directRomBytes.byteLength > config.maxRomBytes) {
            this.setError(
                'This ROM exceeds the configured direct-transfer size limit.');
            return;
        }
        if (!config.moduleUrl) {
            this.setError(
                'Direct signaling is disabled in this deployment’s settings.');
            return;
        }

        this.directStarting = true;
        this.setMode('serverless', true);
        this.setDirectStatus('Connecting to decentralized signaling…');
        this.updatePanel(false, true);
        try {
            this.disconnect(false, true);
            this.inputDelay = roomInputs.delay;
            this.roomInputDelay = roomInputs.delay;
            const offer = {
                protocol: this.protocolVersion,
                game_name: this.displayGameName(),
                file_name: String(this.app.rom_name || 'game.z64')
                    .replace(/^.*[\\/]/, '').slice(0, 180),
                rom_hash: this.romHash,
                rom_size: this.directRomBytes.byteLength,
                match_key: this.matchmakingKey(),
                input_delay: roomInputs.delay,
                max_players: roomInputs.maxPlayers,
                room_name: roomInputs.roomName || 'Direct_Room',
                hidden: true,
                wait_for_full: roomInputs.waitForFull,
                approval_required: roomInputs.approvalRequired
            };
            const transport =
                await N64ServerlessNetplayTransport.createHost({
                    moduleUrl: config.moduleUrl,
                    appId: config.appId,
                    protocolVersion: this.protocolVersion,
                    maxPlayers: roomInputs.maxPlayers,
                    romOffer: offer,
                    romBytes: this.directRomBytes,
                    compression: config.compression,
                    signalingRelays: config.signalingRelays,
                    onstatus: (message) => this.setDirectStatus(message),
                    onsignalingstatus:
                        (report) => this.directSignalingStatus(report),
                    ontransferprogress:
                        (event) => this.directTransferProgress(event)
                });
            transport.open();
            this.setRoomInvitation(transport.invitationUrl(location),
                'Private direct invitation ready to share.');
            this.maxPlayers = roomInputs.maxPlayers;
            this.pendingRoomInputs = roomInputs;
            this.beginTransportSession('host', transport, null, offer);
            this.setDirectStatus(
                'Direct room ready. Copy the private invitation link.');
        } catch (error) {
            this.setError('Could not create the direct room: ' +
                (error && error.message ? error.message : String(error)));
        } finally {
            this.directStarting = false;
            this.updatePanel(false, true);
        }
    }

    async joinDirectInvitation(invite) {
        if (!invite || this.directStarting || this.transport)
            return;
        const joinAttempt = this.connectAttempt;
        this.beginJoinProgress(
            'Connecting to the direct host…',
            'Opening signaling connections and attempting a WebRTC path.', 3);
        const config = this.directConfiguration();
        if (!config.moduleUrl) {
            this.setError(
                'This deployment does not enable direct invitation netplay.');
            return;
        }
        this.directStarting = true;
        this.setMode('serverless', true);
        this.setRoomInvitation(String(location.href || ''),
            'Joining this private direct invitation…');
        this.setDirectStatus('Connecting to the direct host…');
        this.updatePanel(false, true);
        try {
            const transport =
                await N64ServerlessNetplayTransport.createClient({
                    moduleUrl: config.moduleUrl,
                    appId: config.appId,
                    protocolVersion: this.protocolVersion,
                    roomId: invite.roomId,
                    password: invite.password,
                    hostId: invite.hostId,
                    compression: config.compression,
                    signalingRelays: config.signalingRelays,
                    onromoffer: (offer) =>
                        this.handleDirectRomOffer(transport, offer),
                    onrom: (bytes, metadata) =>
                        this.handleDirectRom(transport, bytes, metadata),
                    onstatus: (message) => {
                        if (joinAttempt === this.connectAttempt)
                            this.setDirectStatus(message);
                    },
                    onsignalingstatus: (report) => {
                        if (joinAttempt === this.connectAttempt)
                            this.directSignalingStatus(report);
                    },
                    ontransferprogress: (event) => {
                        if (joinAttempt === this.connectAttempt)
                            this.directTransferProgress(event);
                    },
                    onerror: (event) => {
                        if (joinAttempt === this.connectAttempt)
                            this.handleDirectBootstrapError(transport, event);
                    }
                });
            if (joinAttempt !== this.connectAttempt) {
                transport.close();
                return;
            }
            this.pendingDirectTransport = transport;
            transport.open();
        } catch (error) {
            if (joinAttempt === this.connectAttempt)
                this.setError('Could not join the direct invitation: ' +
                    (error && error.message ? error.message : String(error)));
        } finally {
            if (joinAttempt === this.connectAttempt) {
                this.directStarting = false;
                this.updatePanel(false, true);
            }
        }
    }

    handleDirectBootstrapError(transport, event) {
        if (transport !== this.pendingDirectTransport && transport !== this.transport)
            return;
        const detail = event && event.error && event.error.message;
        this.setError(
            'Direct WebRTC connection failed because no direct path could ' +
            'be established' + (detail ? ': ' + detail : '.') +
            ' Use dedicated netplay on these networks.');
    }

    validDirectOffer(offer) {
        const config = this.directConfiguration();
        return offer && offer.protocol === this.protocolVersion &&
            typeof offer.game_name === 'string' &&
            offer.game_name.trim().length >= 1 &&
            offer.game_name.length <= 120 &&
            typeof offer.file_name === 'string' &&
            /^[^\\/\0]{1,180}$/.test(offer.file_name) &&
            typeof offer.rom_hash === 'string' &&
            /^[a-f0-9]{64}$/.test(offer.rom_hash) &&
            typeof offer.match_key === 'string' &&
            offer.match_key.length >= 1 && offer.match_key.length <= 4096 &&
            Number.isSafeInteger(offer.rom_size) && offer.rom_size > 0 &&
            offer.rom_size <= config.maxRomBytes &&
            Number.isInteger(offer.input_delay) &&
            offer.input_delay >= 0 && offer.input_delay <= 30 &&
            Number.isInteger(offer.max_players) &&
            offer.max_players >= 2 && offer.max_players <= 4;
    }

    async handleDirectRomOffer(transport, offer) {
        if (transport !== this.pendingDirectTransport) {
            if (transport)
                transport.close();
            return;
        }
        if (!this.validDirectOffer(offer)) {
            transport.close();
            this.setError('The direct host sent invalid game metadata.');
            return;
        }
        if (offer.input_delay !== this.inputDelay)
            this.captureTemporaryCompatibilitySettings();
        this.inputDelay = offer.input_delay;
        this.roomInputDelay = offer.input_delay;
        document.getElementById('netplayInputDelay').value =
            String(offer.input_delay);
        if (!await this.ensureRoomCompatibility(offer) ||
            transport !== this.pendingDirectTransport)
            return;
        if (this.emulatorLoaded) {
            if (this.romHash === offer.rom_hash) {
                if (this.directRomBytes &&
                    typeof transport.updateRom === 'function')
                    transport.updateRom(offer, this.directRomBytes);
                this.pendingDirectTransport = null;
                this.beginTransportSession('client', transport, 1, offer);
            } else {
                transport.close();
                this.setError(
                    'The invitation is for a different ROM than the loaded game.');
            }
            return;
        }
        this.pendingDirectOffer = offer;
        document.getElementById('netplayMaxPlayers').value =
            String(offer.max_players);
        this.setDirectStatus('Checking this device for the host ROM…');
        this.updateJoinProgress(
            'Checking this device for the host ROM…',
            'Looking in the persistent browser ROM cache for SHA-256 ' +
                offer.rom_hash + '.', 17);
        const cached = typeof this.app.getCachedRomByHash === 'function' ?
            await this.app.getCachedRomByHash(offer.rom_hash) : null;
        if (transport !== this.pendingDirectTransport)
            return;
        if (cached) {
            await this.loadDirectRom(transport, offer, cached.bytes, true);
            return;
        }
        if (!this.app.beginRomLoad(
            'Waiting for ROM transfer from direct host…')) {
            transport.close();
            this.setError('Another ROM load is already in progress.');
            return;
        }
        transport.requestRom();
    }

    async handleDirectRom(transport, bytes, metadata) {
        if (transport === this.transport && this.roomRomHash &&
            this.activeRoomRomOffer) {
            try {
                if (!metadata || metadata.rom_hash !== this.roomRomHash)
                    throw new Error('The direct ROM transfer metadata is invalid.');
                await this.loadRoomRomBytes(
                    this.activeRoomRomOffer, bytes);
            } catch (error) {
                this.app.failRomLoad('Could not load the room’s new game: ' +
                    (error && error.message ? error.message : String(error)));
            }
            return;
        }
        const offer = this.pendingDirectOffer;
        if (transport !== this.pendingDirectTransport)
            return;
        if (!offer ||
            !metadata || metadata.rom_hash !== offer.rom_hash ||
            bytes.byteLength !== offer.rom_size) {
            transport.close();
            this.app.failRomLoad('The direct ROM transfer was invalid.');
            return;
        }
        await this.loadDirectRom(transport, offer, bytes, false);
    }

    waitForModuleReady(timeoutMs) {
        if (this.app && typeof this.app.waitForModuleReady === 'function')
            return this.app.waitForModuleReady(timeoutMs);
        const started = Date.now();
        return new Promise((resolve, reject) => {
            const check = () => {
                if (!this.app.rivetsData.moduleInitializing) {
                    resolve();
                    return;
                }
                if (Date.now() - started >= timeoutMs) {
                    reject(new Error('The emulator runtime did not initialize.'));
                    return;
                }
                setTimeout(check, 50);
            };
            check();
        });
    }

    async loadDirectRom(transport, offer, bytes, fromCache) {
        try {
            if (!this.app.romLoadInProgress && !this.app.beginRomLoad(
                fromCache ? 'Loading the host ROM from this device…' :
                    'Preparing the ROM received from the host…'))
                throw new Error('Another ROM load is already in progress.');
            this.updateJoinProgress(
                fromCache ? 'Loading the cached host ROM…' :
                    'Verifying the ROM received from the host…',
                this.formatBytes(bytes.byteLength) +
                    (fromCache ? ' read from this device.' :
                        ' received directly from the host.'), 55);
            await this.waitForModuleReady(30000);
            if (transport !== this.pendingDirectTransport)
                return;
            this.app.rom_name = String(offer.file_name || 'netplay-game.z64');
            this.app.rom_display_name =
                String(offer.game_name || 'Direct netplay game');
            this.app.romSource = fromCache ?
                'browser-cache' : 'direct-peer';
            this.app.romSourceUrl = '';
            this.app.romShareable = true;
            if (typeof transport.updateRom === 'function')
                transport.updateRom(offer, bytes);
            this.pendingDirectTransport = transport;
            this.pendingDirectOffer = offer;
            this.setJoinCancelable(false);
            await this.app.LoadEmulator(bytes);
        } catch (error) {
            if (transport !== this.pendingDirectTransport)
                return;
            transport.close();
            this.pendingDirectTransport = null;
            this.pendingDirectOffer = null;
            this.app.failRomLoad('Could not load the direct host ROM: ' +
                (error && error.message ? error.message : String(error)));
        }
    }

    cancelPendingRomJoin() {
        // Called by failRomLoad immediately before the app shows its error.
        if (!this.joinProgressActive)
            return;
        this.disconnect(true);
        this.returnToRooms = true;
        queueMicrotask(() => this.loadingDismiss.focus({ preventScroll: true }));
    }

    async prepareCompatibility(romBytes) {
        try {
            const nextHash = await this.sha256(romBytes);
            if (nextHash !== this.romHash)
                this.romCacheUpload = null;
            this.romHash = nextHash;
            this.compatibilityPrepared = true;
            this.directRomBytes = romBytes instanceof Uint8Array ?
                romBytes : new Uint8Array(romBytes);
            if (this.app.romSource === 'custom' ||
                (this.app.romSource === 'browser-cache' &&
                    this.app.romShareable)) {
                this.customRomBytes = romBytes instanceof Uint8Array ?
                    romBytes : new Uint8Array(romBytes);
            } else {
                this.customRomBytes = null;
                this.romCacheUpload = null;
            }
        } catch (error) {
            this.compatibilityPrepared = false;
            console.error('netplay compatibility hashing failed', error);
        }
    }

    onEmulatorReplaced() {
        this.buildId = Module.cwrap('netplay_get_build_id', 'string', [])();
        this.rdramSize = Module._netplay_get_rdram_size() >>> 0;
        this.fps = Math.max(1, Module._netplay_get_fps() | 0);
        Module._netplay_refresh_state_hash();
        this.saveMemoryHash = this.readHash('netplay_get_save_hash');
        this.saveStatus = 'local save ready';
        document.getElementById('netplayGameName').textContent =
            this.displayGameName();
        if (this.roomRomHash)
            this.onRoomRomLoaded(this.romHash);
        this.updatePanel(false, true);
    }

    onEmulatorLoaded() {
        this.emulatorLoaded = true;
        this.buildId = Module.cwrap('netplay_get_build_id', 'string', [])();
        this.rdramSize = Module._netplay_get_rdram_size() >>> 0;
        this.fps = Math.max(1, Module._netplay_get_fps() | 0);
        Module._netplay_refresh_state_hash();
        this.saveMemoryHash = this.readHash('netplay_get_save_hash');
        this.saveStatus = 'local save ready';
        document.getElementById('netplayGameName').textContent =
            this.displayGameName();
        if (this.app.mobileMode)
            document.getElementById('mobileNetplayButton').style.display = 'block';
        if (this.joinProgressActive)
            this.setJoinCancelable(true);
        if (!this.rafStarted) {
            this.rafStarted = true;
            requestAnimationFrame((time) => this.pump(time));
        }
        if (this.mode === 'dedicated')
            this.refreshRooms();
        this.updatePanel();
        this.updateJoinProgress(
            'Game loaded; joining the room…',
            'The ROM and emulator are ready. Establishing the room session now.',
            80);
        if (this.pendingDirectTransport && this.pendingDirectOffer) {
            const transport = this.pendingDirectTransport;
            const offer = this.pendingDirectOffer;
            this.pendingDirectTransport = null;
            this.pendingDirectOffer = null;
            if (offer.rom_hash !== this.romHash) {
                transport.close();
                this.setError(
                    'The ROM received from the direct host failed SHA-256 verification.');
            } else {
                this.beginTransportSession('client', transport,
                    1, offer);
            }
            return;
        }
        const pending = this.pendingRoomJoin;
        if (pending) {
            this.pendingRoomJoin = null;
            if (pending.rom_hash && pending.rom_hash !== this.romHash) {
                this.setError(
                    'The downloaded ROM does not match room #' +
                    pending.room + '. Expected SHA-256 ' +
                    pending.rom_hash + ', but loaded ' + this.romHash + '.');
            } else {
                this.connectDedicated('client', pending);
            }
        }
    }

    displayGameName() {
        const name = String(
            this.app.rom_display_name || this.app.rom_name || 'Loaded game')
            .replace(/^.*[\\/]/, '')
            .replace(/\.(zip|z64|n64|v64)$/i, '');
        return name.slice(0, 120) || 'Loaded game';
    }

    showPanel() {
        if (this.panelVisible || this.joinProgressActive)
            return;
        this.panelVisible = true;
        this.dock.hidden = false;
        for (const button of this.panelButtons)
            button.setAttribute('aria-expanded', 'true');
        document.getElementById('netplayClosePanel').focus();
        this.refreshRooms();
    }

    hidePanel() {
        if (!this.panelVisible)
            return;
        this.panelVisible = false;
        this.dock.hidden = true;
        this.hideLeaveConfirmation();
        this.closeRoomBrowser();
        for (const button of this.panelButtons)
            button.setAttribute('aria-expanded', 'false');
        this.panelButtons.find((button) => button.getClientRects().length)?.focus();
    }

    handlePanelKey(event) {
        if (event.key !== 'Escape' && event.key !== 'Tab')
            return;
        const loading = this.joinProgressActive || this.returnToRooms;
        if ((!loading && !this.panelVisible) || event.isComposing)
            return;
        if (event.key === 'Escape') {
            // The inline name editor handles its own first Escape.
            if (event.target.closest('.netplay-inline-name-editor input'))
                return;
            event.preventDefault();
            event.stopPropagation();
            if (this.returnToRooms)
                this.loadingDismiss.click();
            else if (loading)
                this.cancelJoin();
            else
                this.hidePanel();
            return;
        }
        const container = loading ? this.loadingOverlay : this.dock;
        const controls = Array.from(container.querySelectorAll(
            'button:enabled, input:enabled, select:enabled, summary'
        )).filter((control) => control.getClientRects().length);
        const first = controls[0];
        const last = controls[controls.length - 1];
        if (!container.contains(event.target) ||
            event.target === (event.shiftKey ? first : last)) {
            event.preventDefault();
            (event.shiftKey ? last : first).focus();
        }
    }

    async sha256(bytes) {
        if (!window.crypto || !window.crypto.subtle)
            throw new Error('Web Crypto SHA-256 is unavailable');
        const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
        const digest = await window.crypto.subtle.digest('SHA-256', view);
        return Array.from(new Uint8Array(digest))
            .map((value) => value.toString(16).padStart(2, '0')).join('');
    }

    romCacheUrl(hash) {
        const serverUrl = N64DedicatedNetplayTransport.normalizeServerUrl(
            document.getElementById('netplayServerUrl').value.trim());
        if (!serverUrl)
            throw new Error('Invalid dedicated server endpoint.');
        const websocketUrl = new URL(serverUrl);
        websocketUrl.protocol = 'https:';
        websocketUrl.search = '';
        websocketUrl.hash = '';
        websocketUrl.pathname =
            websocketUrl.pathname.replace(/\/$/, '') + '/roms/' + hash;
        return websocketUrl.toString();
    }

    async readRomDownload(response, gameName) {
        const total = Number(response.headers.get('content-length'));
        // Fetch decodes the body, while Content-Length counts encoded bytes.
        const encoding = response.headers.get('content-encoding');
        // Cross-origin servers can expose the length but hide the encoding.
        const expected = (encoding === 'identity' || (!encoding && response.type !== 'cors')) &&
            Number.isFinite(total) && total > 0 ? total : 0;
        if (!response.body || typeof response.body.getReader !== 'function') {
            this.updateJoinProgress(
                'Downloading ' + gameName + '…',
                expected ? this.formatBytes(expected) +
                    ' expected; this browser does not expose streaming progress.' :
                    'The server did not provide a size; waiting for the response body.',
                30);
            return new Uint8Array(await response.arrayBuffer());
        }
        const reader = response.body.getReader();
        const chunks = [];
        let received = 0;
        const started = performance.now();
        try {
            while (true) {
                let timeout;
                const stalled = new Promise((resolve, reject) => {
                    timeout = setTimeout(() => reject(new Error(
                        'The ROM download received no data for 30 seconds.')),
                    30000);
                });
                let result;
                try {
                    result = await Promise.race([reader.read(), stalled]);
                } finally {
                    clearTimeout(timeout);
                }
                if (result.done)
                    break;
                const chunk = result.value instanceof Uint8Array ?
                    result.value : new Uint8Array(result.value);
                chunks.push(chunk);
                received += chunk.byteLength;
                const elapsed = Math.max(
                    .001, (performance.now() - started) / 1000);
                const rate = received / elapsed;
                const ratio = expected ? Math.min(1, received / expected) : 0;
                let detail = this.formatBytes(received) +
                    (expected ? ' / ' + this.formatBytes(expected) : '') +
                    ' at ' + this.formatBytes(Math.round(rate)) + '/s';
                if (expected && rate > 0 && received < expected)
                    detail += ' · about ' +
                        Math.ceil((expected - received) / rate) + 's remaining';
                this.updateJoinProgress(
                    'Downloading ' + gameName + '…', detail,
                    expected ? 20 + ratio * 35 : 30);
            }
        } catch (error) {
            try { await reader.cancel(); } catch (cancelError) {}
            throw error;
        }
        if (expected && received !== expected)
            throw new Error(
                'The ROM download ended at ' + this.formatBytes(received) +
                ', but the server promised ' + this.formatBytes(expected) + '.');
        const bytes = new Uint8Array(received);
        let offset = 0;
        for (const chunk of chunks) {
            bytes.set(chunk, offset);
            offset += chunk.byteLength;
        }
        this.updateJoinProgress(
            'ROM download complete.',
            this.formatBytes(received) + ' received; verifying the file now.',
            55);
        return bytes;
    }

    romSharingEnabled() {
        return this.mode === 'dedicated';
    }

    beginRomCacheUpload(bytes) {
        if (!this.compatibilityPrepared || !this.romSharingEnabled() ||
            !bytes || this.romCacheUpload)
            return this.romCacheUpload;
        let cacheUrl;
        try {
            cacheUrl = this.romCacheUrl(this.romHash);
        } catch (error) {
            this.romCacheUpload = Promise.resolve(false);
            return this.romCacheUpload;
        }
        this.romCacheUpload = fetch(cacheUrl, {
            method: 'PUT',
            headers: { 'content-type': 'application/octet-stream' },
            body: bytes
        }).then(async (response) => {
            if (!response.ok) {
                let detail = '';
                try {
                    detail = (await response.json()).error || '';
                } catch (error) {
                    detail = response.statusText;
                }
                throw new Error(detail || ('HTTP ' + response.status));
            }
            this.customRomBytes = null;
            this.refreshRooms();
            return true;
        }).catch((error) => {
            console.warn('temporary netplay ROM upload failed', error);
            return false;
        });
        return this.romCacheUpload;
    }

    async ensureRomCacheUpload() {
        if (this.mode !== 'dedicated')
            return;
        if (this.customRomBytes && !this.romCacheUpload)
            this.beginRomCacheUpload(this.customRomBytes);
        if (this.romCacheUpload)
            await this.romCacheUpload;
    }

    compatibilityHello() {
        const data = this.app.rivetsData;
        const activeCheats = (data.cheats || [])
            .filter((cheat) => cheat.active)
            .map((cheat) => ({ address: cheat.address, value: cheat.value }));
        return {
            type: 'hello',
            host_frames: true,
            protocol: this.protocolVersion,
            rom_hash: this.romHash,
            build_id: this.buildId,
            config: {
                core: 'cached_interpreter',
                gfx_plugin: data.forceAngry ? 'angrylion' :
                    (data.ricePlugin ? 'rice' : 'glide64'),
                cheats: activeCheats,
                input_delay: this.inputDelay
            },
            expansion_pak: this.rdramSize === 0x800000,
            rdram_size: this.rdramSize
        };
    }

    matchmakingKey() {
        const hello = this.compatibilityHello();
        delete hello.type;
        // Optional session capabilities must not split protocol-7 lobbies.
        delete hello.host_frames;
        return JSON.stringify(hello);
    }

    compatibilityDifferences(peer) {
        const local = this.compatibilityHello();
        const localConfig = local.config || {};
        const remoteConfig = peer.config || {};
        const fields = [
            {
                label: 'netplay protocol version',
                local: local.protocol,
                remote: peer.protocol,
                cause: 'The two pages are running different netplay versions. ' +
                    'Refresh both devices and clear stale cached site data.'
            },
            {
                label: 'ROM file',
                local: local.rom_hash,
                remote: peer.rom_hash,
                cause: 'Both players must load the exact same ROM dump.'
            },
            {
                label: 'emulator core build',
                local: local.build_id,
                remote: peer.build_id,
                cause: 'The devices have different WASM builds. Redeploy all ' +
                    'dist files together, then refresh both devices.'
            },
            {
                label: 'emulator core mode',
                local: localConfig.core,
                remote: remoteConfig.core,
                cause: 'Both devices must use the same CPU core mode.'
            },
            {
                label: 'graphics plugin',
                local: localConfig.gfx_plugin,
                remote: remoteConfig.gfx_plugin,
                cause: 'Select the same video plugin in Options on both devices.'
            },
            {
                label: 'active cheats',
                local: JSON.stringify(localConfig.cheats),
                remote: JSON.stringify(remoteConfig.cheats),
                cause: 'Enable the same Gameshark codes on both devices.'
            },
            {
                label: 'input delay',
                local: localConfig.input_delay,
                remote: remoteConfig.input_delay,
                cause: 'Enter the same Input delay value on both devices.'
            },
            {
                label: 'Expansion Pak setting',
                local: local.expansion_pak,
                remote: peer.expansion_pak,
                cause: 'Both devices must use the same Expansion Pak setting.'
            },
            {
                label: 'RDRAM size',
                local: local.rdram_size,
                remote: peer.rdram_size,
                cause: 'The emulator memory configuration differs.'
            }
        ];
        return fields.filter((field) => field.local !== field.remote);
    }

    formatCompatibilityValue(value) {
        const text = value === undefined ? 'missing' : String(value);
        return text.length > 180 ? text.slice(0, 177) + '...' : text;
    }

    compatibilityError(differences) {
        const details = differences.map((difference) =>
            difference.label + ' differs (reported values: ' +
            this.formatCompatibilityValue(difference.local) + ' vs ' +
            this.formatCompatibilityValue(difference.remote) + '). ' +
            difference.cause);
        return 'Compatibility mismatch. ' + details.join(' ');
    }

    roomCompatibility(room) {
        if (!room || typeof room.match_key !== 'string')
            return null;
        try {
            const compatibility = JSON.parse(room.match_key);
            return compatibility && typeof compatibility === 'object' ?
                compatibility : null;
        } catch (error) {
            return null;
        }
    }

    automaticCompatibilityDifferences(room) {
        const compatibility = this.roomCompatibility(room);
        if (!compatibility)
            return [];
        const differences = this.compatibilityDifferences(compatibility);
        const adjustable = new Set([
            'graphics plugin', 'active cheats'
        ]);
        return differences.length && differences.every((difference) =>
            adjustable.has(difference.label)) ? differences : [];
    }

    compatibilityChangeSummary(differences) {
        return differences.map((difference) => {
            if (difference.label === 'graphics plugin')
                return 'video plugin to ' + difference.remote;
            let count = 0;
            try {
                const cheats = JSON.parse(difference.remote);
                count = Array.isArray(cheats) ? cheats.length : 0;
            } catch (error) {}
            return 'active cheats to the room\'s ' + count +
                ' code' + (count === 1 ? '' : 's');
        }).join(' and ');
    }

    captureTemporaryCompatibilitySettings() {
        if (typeof sessionStorage === 'undefined')
            return false;
        try {
            if (sessionStorage.getItem(this.temporaryCompatibilityKey))
                return true;
            const data = this.app.rivetsData;
            const delayInput = document.getElementById('netplayInputDelay');
            const snapshot = {
                forceAngry: !!data.forceAngry,
                ricePlugin: !!data.ricePlugin,
                cheats: JSON.parse(JSON.stringify(data.cheats || [])),
                inputDelay: delayInput ? delayInput.value :
                    String(this.inputDelay)
            };
            sessionStorage.setItem(
                this.temporaryCompatibilityKey, JSON.stringify(snapshot));
            return true;
        } catch (error) {
            console.warn('Could not remember pre-room settings', error);
            return false;
        }
    }

    restoreTemporaryCompatibilitySettings() {
        if (typeof sessionStorage === 'undefined')
            return false;
        let snapshot;
        try {
            const stored = sessionStorage.getItem(
                this.temporaryCompatibilityKey);
            if (!stored)
                return false;
            snapshot = JSON.parse(stored);
            sessionStorage.removeItem(this.temporaryCompatibilityKey);
        } catch (error) {
            console.warn('Could not restore pre-room settings', error);
            return false;
        }
        const data = this.app.rivetsData;
        data.forceAngry = !!snapshot.forceAngry;
        data.ricePlugin = !!snapshot.ricePlugin;
        data.pluginTemp = data.forceAngry ? 'angry' :
            (data.ricePlugin ? 'rice' : 'glide');
        data.cheats = Array.isArray(snapshot.cheats) ?
            snapshot.cheats : [];
        localStorage.setItem(
            'n64wasm-forceAngry', data.forceAngry ? 'true' : 'false');
        localStorage.setItem(
            'n64wasm-ricePlugin', data.ricePlugin ? 'true' : 'false');
        if (typeof this.app.saveCheats === 'function')
            this.app.saveCheats();
        const delayInput = document.getElementById('netplayInputDelay');
        const delay = Number(snapshot.inputDelay);
        if (delayInput)
            delayInput.value = Number.isInteger(delay) ?
                String(delay) : '6';
        this.inputDelay = Number.isInteger(delay) ? delay : 6;
        return true;
    }

    restoreRoomInputDelay() {
        if (this.restoreTemporaryCompatibilitySettings())
            return;
        this.applyNegotiatedInputDelay(
            Number.isInteger(this.roomInputDelay) ?
                this.roomInputDelay : 6);
    }

    applyRoomCompatibility(room, differences) {
        this.captureTemporaryCompatibilitySettings();
        const compatibility = this.roomCompatibility(room);
        const config = compatibility && compatibility.config || {};
        const data = this.app.rivetsData;
        if (differences.some((difference) =>
            difference.label === 'graphics plugin')) {
            data.forceAngry = config.gfx_plugin === 'angrylion';
            data.ricePlugin = config.gfx_plugin === 'rice';
            data.pluginTemp = data.forceAngry ? 'angry' :
                (data.ricePlugin ? 'rice' : 'glide');
            localStorage.setItem(
                'n64wasm-forceAngry', data.forceAngry ? 'true' : 'false');
            localStorage.setItem(
                'n64wasm-ricePlugin', data.ricePlugin ? 'true' : 'false');
        }
        if (differences.some((difference) =>
            difference.label === 'active cheats')) {
            const requested = Array.isArray(config.cheats) ?
                config.cheats : [];
            const cheats = data.cheats ?? (data.cheats = []);
            for (const cheat of cheats)
                cheat.active = requested.some((entry) =>
                    entry.address === cheat.address &&
                    entry.value === cheat.value);
            for (const entry of requested) {
                if (!cheats.some((cheat) =>
                    cheat.address === entry.address &&
                    cheat.value === entry.value)) {
                    cheats.push({
                        name: 'Netplay room cheat',
                        address: entry.address,
                        value: entry.value,
                        active: true
                    });
                }
            }
            if (typeof this.app.saveCheats === 'function')
                this.app.saveCheats();
        }
    }

    async ensureRoomCompatibility(room) {
        const differences = this.automaticCompatibilityDifferences(room);
        if (!differences.length)
            return true;
        const summary = this.compatibilityChangeSummary(differences);
        if (!window.confirm(
            'This room uses different deterministic settings. Change ' +
            summary + ' and restart automatically?')) {
            this.cancelJoin();
            this.setRoomListStatus('Join cancelled; settings were not changed.');
            return false;
        }
        this.applyRoomCompatibility(room, differences);
        this.updateJoinProgress(
            'Applying the room’s settings…',
            'Preparing to restart with ' + summary + '.', 12);
        if (!this.emulatorLoaded)
            return true;
        if (this.mode === 'dedicated') {
            try {
                const endpoint = document.getElementById(
                    'netplayServerUrl').value.trim();
                const retryUrl =
                    N64DedicatedNetplayTransport.invitationUrl(
                        location, endpoint, room.room);
                history.replaceState(null, '', retryUrl);
            } catch (error) {
                this.setError(
                    'Could not preserve the room invitation for the restart.');
                return false;
            }
        }
        location.reload();
        return false;
    }

    setRoomListStatus(message) {
        this.setText('netplayRoomListStatus', message);
    }

    renderRoomList(rooms) {
        const body = document.getElementById('netplayRoomList');
        const focusedRoom = body.contains(document.activeElement) ?
            document.activeElement.dataset.netplayRoom : null;
        this.availableRooms.clear();
        while (body.firstChild)
            body.removeChild(body.firstChild);
        if (!rooms.length) {
            const row = document.createElement('tr');
            const cell = document.createElement('td');
            cell.colSpan = 4;
            cell.className = 'text-muted text-center';
            cell.textContent = this.emulatorLoaded ?
                'No open rooms yet. Create one or use Quick Match.' :
                'No open rooms yet. Load a game to host the first one.';
            row.appendChild(cell);
            body.appendChild(row);
            return;
        }
        for (const room of rooms) {
            if (!Number.isSafeInteger(room.room) ||
                !Number.isInteger(room.players) ||
                !Number.isInteger(room.max_players))
                continue;
            this.availableRooms.set(room.room, room);
            const row = document.createElement('tr');
            const values = [
                String(room.room_name || ('Room_' + room.room)) +
                    '  #' + room.room,
                String(room.game_name || this.displayGameName()),
                room.players + ' / ' + room.max_players + ' players' +
                    (room.status === 'running' ? ' · Playing' : '')
            ];
            for (const value of values) {
                const cell = document.createElement('td');
                cell.textContent = value;
                row.appendChild(cell);
            }
            const actionCell = document.createElement('td');
            const join = document.createElement('button');
            join.type = 'button';
            join.className = 'btn btn-sm btn-success';
            let roomActionUnavailable = false;
            const romMatches = !room.rom_hash ||
                (this.compatibilityPrepared &&
                    room.rom_hash === this.romHash);
            const catalogRom = this.catalogRomForRoom(room);
            if (this.emulatorLoaded && !romMatches) {
                join.textContent = 'Different ROM';
                join.className = 'btn btn-sm btn-outline-secondary';
                join.disabled = true;
                roomActionUnavailable = true;
            } else if (!this.emulatorLoaded &&
                (room.rom_available || catalogRom)) {
                join.textContent = 'Load & Join';
                join.disabled = false;
            } else if (!this.emulatorLoaded) {
                join.textContent = 'ROM needed';
                join.className = 'btn btn-sm btn-outline-secondary';
                join.disabled = true;
                roomActionUnavailable = true;
            } else {
                join.textContent = room.approval_required ?
                    'Request Join' : 'Join';
                join.disabled = !!this.room && !!this.transport;
            }
            if (roomActionUnavailable)
                join.setAttribute('data-netplay-unavailable', 'true');
            join.setAttribute('data-netplay-room', String(room.room));
            join.setAttribute('aria-label', join.textContent + ': ' + values[0]);
            if (room.compatible === false && romMatches)
                join.title =
                    'The ROM matches, but a netplay setting differs. ' +
                    'Joining will show the exact compatibility error.';
            actionCell.appendChild(join);
            row.appendChild(actionCell);
            body.appendChild(row);
            if (focusedRoom === String(room.room))
                join.focus({ preventScroll: true });
            if (!this.emulatorLoaded && room.rom_hash &&
                roomActionUnavailable &&
                typeof this.app.hasCachedRomHash === 'function') {
                const roomId = room.room;
                const romHash = room.rom_hash;
                this.app.hasCachedRomHash(romHash).then((cached) => {
                    const current = this.availableRooms.get(roomId);
                    if (!cached || !join.isConnected ||
                        !current || current.rom_hash !== romHash)
                        return;
                    join.textContent = 'Load & Join';
                    join.setAttribute('aria-label', join.textContent + ': ' + values[0]);
                    join.className = 'btn btn-sm btn-success';
                    join.disabled = false;
                    join.removeAttribute('data-netplay-unavailable');
                });
            }
        }
    }

    closeRoomBrowser() {
        clearTimeout(this.roomRefreshTimer);
        clearTimeout(this.roomListRequestTimer);
        const socket = this.roomListSocket;
        if (!socket)
            return;
        this.roomListSocket = null;
        socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
        socket.close();
    }

    roomLookupFailed(message) {
        if (this.pendingDedicatedInvite) {
            this.setError(message);
            return;
        }
        this.setRoomListStatus(message);
        this.scheduleRoomRefresh();
    }

    scheduleRoomRefresh() {
        clearTimeout(this.roomRefreshTimer);
        if (this.mode !== 'dedicated' || !this.panelVisible)
            return;
        this.roomRefreshTimer = setTimeout(() => {
            if (this.state === 'idle' || this.state === 'error')
                this.refreshRooms();
        }, 5000);
    }

    refreshRooms() {
        if (this.mode !== 'dedicated' || this.transport ||
            (!this.panelVisible && !this.pendingDedicatedInvite))
            return;
        const serverEndpoint =
            document.getElementById('netplayServerUrl').value.trim();
        const serverUrl = N64DedicatedNetplayTransport.normalizeServerUrl(
            serverEndpoint);
        if (!serverUrl) {
            this.closeRoomBrowser();
            this.roomLookupFailed('Enter a valid secure server endpoint.');
            return;
        }
        this.setRoomListStatus('Refreshing…');
        const sendRequest = (socket) => {
            if (socket.readyState !== 1)
                return;
            const invite = this.pendingDedicatedInvite;
            const request = invite && invite.serverUrl === serverUrl ? {
                type: 'room_info_request',
                protocol: this.protocolVersion,
                room: invite.room
            } : {
                type: 'room_list_request',
                protocol: this.protocolVersion
            };
            if (request.type === 'room_list_request' &&
                this.emulatorLoaded && this.compatibilityPrepared)
                request.match_key = this.matchmakingKey();
            clearTimeout(this.roomListRequestTimer);
            this.roomListRequestTimer = setTimeout(() => {
                if (this.roomListSocket === socket)
                    this.roomLookupFailed('Room list request timed out.');
            }, 5000);
            socket.send(JSON.stringify(request));
        };
        if (this.roomListSocket && this.roomListServerUrl === serverUrl) {
            if (this.roomListSocket.readyState === 1)
                sendRequest(this.roomListSocket);
            return;
        }
        this.closeRoomBrowser();
        let socket;
        try {
            socket = new N64DedicatedNetplayTransport(serverUrl);
        } catch (error) {
            this.roomLookupFailed(
                'Could not contact dedicated server: ' + error.message);
            return;
        }
        this.roomListSocket = socket;
        this.roomListServerUrl = serverUrl;
        socket.onopen = () => sendRequest(socket);
        socket.onmessage = (event) => {
            clearTimeout(this.roomListRequestTimer);
            this.roomListRequestTimer = null;
            let message;
            try {
                message = JSON.parse(event.data);
            } catch (error) {
                this.roomLookupFailed(
                    'Dedicated server returned an invalid room list.');
                return;
            }
            if (message.type === 'room_list' && Array.isArray(message.rooms)) {
                this.renderRoomList(message.rooms);
                this.setRoomListStatus(
                    message.rooms.length === 1 ?
                        '1 open room' :
                        message.rooms.length + ' open rooms');
                this.acceptDedicatedInvitationRooms(
                    serverUrl, message.rooms);
                this.scheduleRoomRefresh();
            } else if (message.type === 'room_info' &&
                Number.isSafeInteger(message.room)) {
                this.acceptDedicatedInvitationRooms(serverUrl, [message]);
                this.scheduleRoomRefresh();
            } else if (message.type === 'error') {
                this.roomLookupFailed(message.message || 'Room list failed.');
            }
        };
        socket.onerror = () =>
            this.roomLookupFailed('Could not reach the dedicated netplay server.');
        socket.onclose = () => {
            clearTimeout(this.roomListRequestTimer);
            this.roomListRequestTimer = null;
            if (this.roomListSocket === socket)
                this.roomListSocket = null;
            if (this.pendingDedicatedInvite)
                this.setError('The server closed the connection before finding the room.');
            else
                this.scheduleRoomRefresh();
        };
    }

    acceptDedicatedInvitationRooms(serverUrl, rooms) {
        const invite = this.pendingDedicatedInvite;
        if (!invite || serverUrl !== invite.serverUrl)
            return;
        this.pendingDedicatedInvite = null;
        this.closeRoomBrowser();
        const room = rooms.find((candidate) =>
            candidate && candidate.room === invite.room);
        if (!room) {
            this.setError(
                'The invited dedicated room is no longer open or does not exist.');
            this.setText('netplayInviteStatus',
                'This dedicated-room invitation is no longer joinable.');
            return;
        }
        this.setText('netplayInviteStatus',
            'Invited room found. Loading its ROM and joining…');
        this.joinAvailableRoom(room);
    }

    catalogRomForRoom(room) {
        const gameName = String(room.game_name || '').trim().toLowerCase();
        if (!gameName || !Array.isArray(window.ROMLIST))
            return null;
        return window.ROMLIST.find((rom) => {
            const title = String(rom.title || '').trim().toLowerCase();
            const filename = String(rom.url || '')
                .replace(/^.*[\\/]/, '')
                .replace(/\.(zip|z64|n64|v64)$/i, '')
                .toLowerCase();
            return title === gameName || filename === gameName;
        }) || null;
    }

    async joinAvailableRoom(room) {
        if (!room || !Number.isSafeInteger(room.room))
            return;
        const joinAttempt = this.connectAttempt;
        if (!this.joinProgressActive) {
            this.beginJoinProgress(
                'Preparing to join room #' + room.room + '…',
                'Checking whether the required ROM is already on this device.',
                5);
        }
        if (Number.isInteger(room.input_delay)) {
            if (room.input_delay !== Number(
                document.getElementById('netplayInputDelay').value))
                this.captureTemporaryCompatibilitySettings();
            document.getElementById('netplayInputDelay').value =
                String(room.input_delay);
            this.inputDelay = room.input_delay;
        }
        if (!await this.ensureRoomCompatibility(room))
            return;
        if (joinAttempt !== this.connectAttempt)
            return;
        if (this.emulatorLoaded) {
            this.connectDedicated('client', room);
            return;
        }

        const catalogRom = this.catalogRomForRoom(room);
        if (!room.rom_hash && !catalogRom) {
            this.setError('Room #' + room.room + ' uses ' +
                (room.game_name || 'a custom ROM') +
                ', but the relay does not have a temporary copy. Ask the host ' +
                'to load the ROM again, or browse to the exact same ROM file on ' +
                'this device.');
            return;
        }
        if (!this.app.beginRomLoad(
            'Looking for ' + (room.game_name || 'the room ROM') + '…')) {
            this.setError('Another ROM load is already in progress.');
            return;
        }
        this.pendingRoomJoin = room;
        try {
            let cached = room.rom_hash && this.app.getCachedRomByHash ?
                await this.app.getCachedRomByHash(room.rom_hash) : null;
            if (joinAttempt !== this.connectAttempt)
                return;
            // Keep catalog and relay downloads under the same abort signal.
            // The ordinary catalog loader starts the emulator unconditionally.
            const relay = room.rom_hash && room.rom_available;
            const catalog = !cached && !relay && catalogRom;
            if (catalog) {
                cached = await this.app.getCachedRomBySourceUrl(catalog.url);
                if (joinAttempt !== this.connectAttempt)
                    return;
            }
            let bytes;
            if (cached) {
                bytes = cached.bytes;
                this.updateJoinProgress(
                    'Found the ROM on this device.',
                    this.formatBytes(bytes.byteLength) +
                        ' loaded from persistent browser storage.', 55);
            } else if (relay || catalog) {
                const url = relay ? this.romCacheUrl(room.rom_hash) :
                    this.app.absoluteRomUrl(catalog.url);
                bytes = await this.downloadJoinRom(url, room.game_name);
                if (joinAttempt !== this.connectAttempt)
                    return;
                this.joinDownload = null;
            } else {
                throw new Error(
                    'This ROM is not cached on this device or the relay.');
            }
            this.app.rom_name = catalog ? this.app.extractRomName(catalog.url) :
                cached?.fileName || String(room.game_name || 'netplay-game') + '.z64';
            this.app.rom_display_name = catalog?.title || cached?.displayName ||
                String(room.game_name || 'Netplay game');
            this.app.romSource = catalog ? (cached ? 'catalog-cache' : 'catalog') :
                (cached ? 'browser-cache' : 'netplay-cache');
            this.app.romSourceUrl = catalog ? this.app.absoluteRomUrl(catalog.url) :
                cached?.sourceUrl || '';
            this.app.romShareable = !catalog && (!cached || !!cached.shareable);
            this.setJoinCancelable(false);
            await this.app.LoadEmulator(bytes);
        } catch (error) {
            if (joinAttempt === this.connectAttempt)
                this.app.failRomLoad('Could not load the room’s ROM: ' +
                    error.message);
        }
    }

    async downloadJoinRom(url, gameName) {
        this.updateJoinProgress('Requesting the shared ROM…',
            'Fetching it from ' + new URL(url).host + '.', 18);
        this.joinDownload = new AbortController();
        let response;
        try {
            response = await fetch(url, { signal: this.joinDownload.signal });
        } catch (error) {
            throw new Error('Could not reach the ROM endpoint at ' +
                new URL(url).origin + ': ' + error.message);
        }
        if (!response.ok) {
            let detail = response.statusText;
            try {
                detail = (await response.json()).error || detail;
            } catch (error) {
                // Keep the HTTP status text.
            }
            throw new Error('ROM endpoint returned HTTP ' + response.status +
                (detail ? ' (' + detail + ')' : '') + '.');
        }
        return this.readRomDownload(response, gameName || 'shared ROM');
    }

    resetSession() {
        this.currentFrame = 0;
        this.inputs.clear();
        this.localSentFrames.clear();
        this.resetHostFrames();
        this.localHashes.clear();
        this.remoteHashes.clear();
        this.remoteComponents.clear();
        this.lastRemoteHashes.clear();
        this.peerHellos.clear();
        this.compatibilityReady.clear();
        this.initialStateLoaded.clear();
        this.sentPeerReady = false;
        this.initialStateSent = false;
        this.initialStatePreparing = false;
        this.pendingSyncFrame = null;
        this.pendingSyncAcks.clear();
        this.pendingRepairCheckpoint = null;
        this.pendingClientRestore = false;
        this.checkpointCandidates.clear();
        this.checkpointDigests.clear();
        this.confirmedCheckpoint = null;
        this.checkpointReady.clear();
        this.lastSyncMode = 'none';
        this.lastRestoredState = null;
        this.waitingForInput = false;
        this.missingInputPlayers = [];
        this.lastLocalHash = '-';
        this.roomPlayers = [];
        this.roomPlayerNames.clear();
        this.sessionPlayers = [];
        this.roomStatus = '';
        this.connectionQuality.clear();
        this.qualityPings.clear();
        this.lastQualityRtt = null;
        this.qualityJitter = 0;
        this.saveStatus = 'local save ready';
        this.stats = this.newStats();
        this.inputWaitStarted = null;
        this.stallRecordedFrame = -1;
    }

    setNetplayEnabled(enabled) {
        const next = !!enabled;
        if (this.netplayEnabled === next)
            return;
        Module._netplay_set_enabled(next ? 1 : 0);
        this.netplayEnabled = next;
        this.app?.syncSoloPlayback?.();
        if (next) {
            Module._netplay_refresh_state_hash();
            this.saveMemoryHash =
                this.readHash('netplay_get_save_hash');
            this.saveStatus = 'local save ready';
        }
        this.updatePanel(false, true);
    }

    startQualityProbes() {
        this.stopQualityProbes();
        this.sendQualityProbe();
        this.qualityProbeTimer =
            setInterval(() => this.sendQualityProbe(), 2000);
    }

    stopQualityProbes() {
        if (this.qualityProbeTimer !== null) {
            clearInterval(this.qualityProbeTimer);
            this.qualityProbeTimer = null;
        }
        this.qualityPings.clear();
    }

    sendQualityProbe() {
        if (!this.transport || this.transport.readyState !== 1)
            return;
        const id = ++this.qualityPingSequence;
        const sentAt = performance.now();
        this.qualityPings.set(id, sentAt);
        for (const [pendingId, pendingAt] of this.qualityPings) {
            if (sentAt - pendingAt > 10000)
                this.qualityPings.delete(pendingId);
        }
        this.transport.send(JSON.stringify({
            type: 'latency_ping',
            id: id,
            sent_at: sentAt
        }));
    }

    connectionQualityLevel(rtt, jitter) {
        if (rtt <= 100 && jitter <= 20)
            return 'good';
        if (rtt <= 200 && jitter <= 50)
            return 'fair';
        return 'poor';
    }

    onLatencyPong(message) {
        const sentAt = this.qualityPings.get(message.id);
        if (sentAt === undefined)
            return;
        this.qualityPings.delete(message.id);
        const rtt = Math.max(0, performance.now() - sentAt);
        if (this.lastQualityRtt !== null) {
            const variation = Math.abs(rtt - this.lastQualityRtt);
            this.qualityJitter =
                this.qualityJitter * 0.75 + variation * 0.25;
        }
        this.lastQualityRtt = rtt;
        const report = {
            rtt: Math.round(rtt),
            jitter: Math.round(this.qualityJitter)
        };
        this.connectionQuality.set(this.player, report);
        this.sendJson({
            type: 'quality_report',
            rtt_ms: report.rtt,
            jitter_ms: report.jitter
        });
        this.renderConnectionQuality();
    }

    onQualityReport(message) {
        const player = Number(message.player);
        if (!this.roomPlayers.includes(player) ||
            !Number.isFinite(message.rtt_ms) ||
            !Number.isFinite(message.jitter_ms))
            return;
        this.connectionQuality.set(player, {
            rtt: Math.max(0, Math.round(message.rtt_ms)),
            jitter: Math.max(0, Math.round(message.jitter_ms))
        });
        this.renderConnectionQuality();
    }

    renderConnectionQuality() {
        this.renderPlayerRoster();
    }

    renderPlayerRoster() {
        const container = document.getElementById('netplayPlayerRoster');
        if (!container)
            return;
        if (this.playerNameEditActive || this.slotMenuActive ||
            container.querySelector('[data-move-player]:focus'))
            return;
        // Quality reports rebuild the roster. Preserve keyboard focus even
        // when an edit is saved or a pending request has been resolved.
        const focused = container.contains(document.activeElement) ?
            document.activeElement : null;
        while (container.firstChild)
            container.removeChild(container.firstChild);
        for (let player = 1; player <= 4; player++) {
            if (!this.roomPlayers.includes(player)) {
                const empty = document.createElement('div');
                empty.className =
                    'netplay-player-row netplay-player-row-empty';
                if (player > this.maxPlayers)
                    empty.classList.add('netplay-player-row-closed');
                const emptySlot = document.createElement('div');
                emptySlot.className = 'netplay-player-slot';
                emptySlot.textContent = 'P' + player;
                const emptyInfo = document.createElement('div');
                emptyInfo.className = 'netplay-player-info';
                const emptyName = document.createElement('strong');
                emptyName.textContent = player <= this.maxPlayers ?
                    'Open' : 'Closed';
                const emptyDetail = document.createElement('small');
                emptyDetail.className = 'text-muted';
                emptyDetail.textContent = player <= this.maxPlayers ?
                    'Controller port ' + player :
                    'Port unavailable';
                emptyInfo.append(emptyName, emptyDetail);
                empty.append(emptySlot, emptyInfo);
                container.appendChild(empty);
                continue;
            }
            const quality = this.connectionQuality.get(player);
            const row = document.createElement('div');
            row.className = 'netplay-player-row';
            row.dataset.netplayPlayer = String(player);
            let slot;
            if (this.role === 'host') {
                slot = document.createElement('select');
                slot.className =
                    'netplay-player-slot netplay-player-slot-select';
                slot.setAttribute('data-move-player', String(player));
                slot.setAttribute('aria-label',
                    'Move ' + (this.roomPlayerNames.get(player) ||
                        'Player ' + player) + ' to another slot');
                for (let target = 1; target <= this.maxPlayers; target++) {
                    const option = document.createElement('option');
                    option.value = String(target);
                    option.textContent = 'Port ' + target;
                    option.selected = target === player;
                    slot.appendChild(option);
                }
                slot.title = 'Move or swap player slot';
            } else {
                slot = document.createElement('div');
                slot.className = 'netplay-player-slot';
                slot.textContent = 'P' + player;
            }
            const info = document.createElement('div');
            info.className = 'netplay-player-info';
            const nameLine = document.createElement('div');
            nameLine.className = 'netplay-player-name-line';
            const name = document.createElement('strong');
            name.textContent = this.roomPlayerNames.get(player) ||
                'Player_' + player;
            nameLine.appendChild(name);
            if (player === this.player) {
                const edit = document.createElement('button');
                edit.type = 'button';
                edit.className = 'netplay-name-edit-button';
                edit.title = 'Change player name';
                edit.setAttribute('aria-label', 'Change player name');
                edit.setAttribute('data-edit-player-name', 'true');
                const icon = document.createElement('span');
                icon.className = 'material-icons';
                icon.textContent = 'edit';
                edit.appendChild(icon);
                nameLine.appendChild(edit);
            }
            const role = document.createElement('small');
            role.className = 'text-muted';
            role.textContent = (player === 1 ? 'Host' : 'Guest') +
                (player === this.player ? ' · You' : '') +
                ' · ' + (this.roomStatus === 'running' ?
                    'Playing' : 'In lobby');
            info.append(nameLine, role);
            const connection = document.createElement('div');
            connection.className = 'netplay-player-connection';
            const primary = document.createElement('strong');
            const detail = document.createElement('small');
            detail.className = 'text-muted';
            if (quality) {
                const level = this.connectionQualityLevel(
                    quality.rtt, quality.jitter);
                primary.className = 'netplay-quality-' + level;
                primary.textContent = quality.rtt + ' ms';
                detail.textContent = '±' + quality.jitter +
                    ' ms jitter · ' + level;
            } else {
                primary.textContent = 'Measuring…';
                detail.textContent = this.mode === 'serverless' ?
                    'Direct connection' : 'Dedicated relay';
            }
            connection.append(primary, detail);
            row.append(slot, info, connection);
            container.appendChild(row);
        }
        if (this.role === 'host') {
            for (const [requestId, request] of this.pendingJoinRequests) {
                const row = document.createElement('div');
                row.className = 'netplay-player-row netplay-join-request';
                const slot = document.createElement('div');
                slot.className = 'netplay-player-slot';
                slot.textContent = '?';
                const info = document.createElement('div');
                info.className = 'netplay-player-info';
                const name = document.createElement('strong');
                name.textContent = request.name;
                const note = document.createElement('small');
                note.className = 'text-muted';
                note.textContent = 'wants to join';
                info.append(name, note);
                const actions = document.createElement('div');
                actions.className = 'netplay-join-actions';
                for (const [label, approved, className] of [
                    ['Approve', true, 'btn-success'],
                    ['Decline', false, 'btn-outline-secondary']
                ]) {
                    const button = document.createElement('button');
                    button.type = 'button';
                    button.className = 'btn btn-sm ' + className;
                    button.textContent = label;
                    button.setAttribute('data-join-request', String(requestId));
                    button.setAttribute('data-join-approved', String(approved));
                    actions.appendChild(button);
                }
                row.append(slot, info, actions);
                container.appendChild(row);
            }
        }
        if (focused) {
            const { joinRequest, joinApproved } = focused.dataset;
            const control = joinRequest ?
                container.querySelector('[data-join-request="' + joinRequest +
                    '"][data-join-approved="' + joinApproved + '"]') :
                container.querySelector('[data-edit-player-name]');
            (control || document.getElementById('netplayClosePanel'))
                .focus({ preventScroll: true });
        }
    }

    async connectDedicated(desiredRole, selectedRoom) {
        if (!this.emulatorLoaded) {
            this.setError(
                'Load a ROM before creating a room or using Quick Match. ' +
                'You can join a listed room with “Load & Join”.');
            return;
        }
        if (!this.compatibilityPrepared) {
            this.setError('ROM hashing is unavailable; netplay cannot verify that both players loaded the same game.');
            return;
        }

        const serverUrl = document.getElementById('netplayServerUrl').value.trim();
        const roomText = document.getElementById('netplayRoomId').value.trim();
        const selectedRoomDetails =
            selectedRoom && typeof selectedRoom === 'object' ?
                selectedRoom : null;
        const room = selectedRoomDetails ?
            selectedRoomDetails.room : (selectedRoom || Number(roomText));
        if (selectedRoomDetails &&
            Number.isInteger(selectedRoomDetails.input_delay)) {
            document.getElementById('netplayInputDelay').value =
                String(selectedRoomDetails.input_delay);
        }
        const delay = Number(document.getElementById('netplayInputDelay').value);
        const maxPlayers =
            Number(document.getElementById('netplayMaxPlayers').value);
        if (!serverUrl) {
            this.setError('Server URL is required.');
            return;
        }
        if (desiredRole === 'client' &&
            (!Number.isSafeInteger(room) || room < 1)) {
            this.setError('Enter the host\'s numeric room ID.');
            return;
        }
        if (!Number.isInteger(delay) || delay < 0 || delay > 30) {
            this.setError('Input delay must be an integer from 0 to 30.');
            return;
        }
        if (!(maxPlayers >= 2 && maxPlayers <= 4)) {
            this.setError('Room size must be between 2 and 4 players.');
            return;
        }
        const roomInputs = desiredRole === 'client' ? null :
            this.validateRoomInputs();
        if (desiredRole !== 'client' && !roomInputs)
            return;
        if (selectedRoomDetails && selectedRoomDetails.rom_hash &&
            selectedRoomDetails.rom_hash !== this.romHash) {
            this.setError(
                'Room #' + room + ' is for a different ROM. This device ' +
                'loaded SHA-256 ' + this.romHash + ', while the room needs ' +
                selectedRoomDetails.rom_hash + '.');
            return;
        }
        if (this.connectInProgress)
            return;
        if (desiredRole === 'client') {
            if (!this.joinProgressActive) {
                this.beginJoinProgress(
                    'Connecting to room #' + room + '…',
                    'The game is loaded; opening the dedicated transport.', 80);
            } else {
                this.updateJoinProgress(
                    'Connecting to the dedicated server…',
                    'Opening a secure connection for room #' + room + '.', 82);
            }
        }
        this.setMode('dedicated', true);
        const connectAttempt = ++this.connectAttempt;
        this.connectInProgress = true;
        this.updatePanel(false, true);
        if (desiredRole === 'host' || desiredRole === 'auto')
            await this.ensureRomCacheUpload();
        if (connectAttempt !== this.connectAttempt)
            return;

        this.inputDelay = delay;
        this.roomInputDelay = delay;
        this.maxPlayers = maxPlayers;
        this.pendingRoomInputs = roomInputs;
        let transport;
        try {
            transport = new N64DedicatedNetplayTransport(serverUrl);
        } catch (error) {
            this.connectInProgress = false;
            this.setError('Could not open the dedicated transport: ' + error.message);
            return;
        }
        this.beginTransportSession(desiredRole, transport, room);
    }

    beginTransportSession(desiredRole, transport, room, offer) {
        this.disconnect(false, true);
        this.setNetplayEnabled(false);
        this.closeRoomBrowser();
        if (offer) {
            this.inputDelay = offer.input_delay;
            this.roomInputDelay = offer.input_delay;
            this.maxPlayers = offer.max_players;
        }
        this.mode = transport.mode === 'serverless' ?
            'serverless' : 'dedicated';
        this.desiredRole = desiredRole;
        this.room = desiredRole === 'client' ? room : null;
        this.resetSession();
        Module._netplay_refresh_state_hash();
        this.saveMemoryHash = this.readHash('netplay_get_save_hash');
        this.saveStatus = 'local save ready';
        this.setState('connecting');
        if (desiredRole === 'client')
            this.updateJoinProgress(
                'Opening the netplay transport…',
                this.mode === 'serverless' ?
                    'The WebRTC data channel is being attached to the room.' :
                    'Waiting for the dedicated transport to open.', 83);
        this.connectInProgress = true;
        this.transportOpenHandled = false;
        this.transport = transport;
        this.app?.syncSoloPlayback?.();
        transport.binaryType = 'arraybuffer';
        transport.onopen = () => this.onTransportOpen(transport);
        transport.onmessage = (event) =>
            this.onTransportMessage(event.data);
        transport.onerror = (event) =>
            this.onTransportError(transport, event);
        transport.onclose = (event) =>
            this.onTransportClose(transport, event);
        if (transport.readyState === 1)
            queueMicrotask(() => this.onTransportOpen(transport));
    }

    onTransportOpen(transport) {
        if (transport !== this.transport || this.transportOpenHandled)
            return;
        this.transportOpenHandled = true;
        this.connectInProgress = false;
        console.log(this.mode + ' netplay transport connected');
        this.setState('connected');
        if (this.desiredRole === 'client')
            this.updateJoinProgress(
                'Connected; requesting a player slot…',
                'Sending room, ROM, emulator-build, and deterministic-setting metadata.',
                85);
        const join = {
            type: 'room_join',
            create: this.desiredRole === 'host',
            protocol: this.protocolVersion,
            match_key: this.matchmakingKey(),
            player_name: this.playerName
        };
        if (this.desiredRole === 'client')
            join.room = this.room;
        if (this.desiredRole === 'host' || this.desiredRole === 'auto') {
            const roomInputs = this.pendingRoomInputs || {
                roomName: '', hidden: false
            };
            join.game_name = this.displayGameName();
            join.max_players = this.maxPlayers;
            join.input_delay = this.inputDelay;
            join.rom_hash = this.romHash;
            if (roomInputs.roomName)
                join.room_name = roomInputs.roomName;
            join.hidden = roomInputs.hidden;
            join.wait_for_full = !!roomInputs.waitForFull;
            join.approval_required = !!roomInputs.approvalRequired;
        }
        if (this.desiredRole === 'auto')
            join.matchmake = true;
        this.pendingRoomInputs = null;
        this.sendJson(join);
    }

    onTransportError(transport, event) {
        if (transport !== this.transport)
            return;
        this.connectInProgress = false;
        if (this.mode === 'serverless') {
            this.setError(
                'Direct WebRTC transport error: a direct path is unavailable ' +
                'between these networks.');
        } else {
            const detail = event && event.error && event.error.message;
            this.setError('Dedicated WebSocket transport error' +
                (detail ? ': ' + detail : '.'));
        }
    }

    onTransportClose(transport, event) {
        if (transport !== this.transport)
            return;
        this.connectInProgress = false;
        if (this.joinProgressActive && this.state !== 'error') {
            const code = event && Number.isInteger(event.code) ?
                ' WebSocket close code ' + event.code + '.' : '';
            const reason = event && event.reason ?
                ' Server reason: ' + event.reason : '';
            this.setError(
                'The netplay connection closed before the match finished joining.' +
                code + reason);
            return;
        }
        this.stopQualityProbes();
        if (this.roomStatus === 'lobby')
            this.setNetplayEnabled(false);
        if (this.state !== 'idle' && this.state !== 'error') {
            this.setState(this.netplayEnabled ? 'paused' : 'idle');
            console.log(this.netplayEnabled ?
                'netplay disconnected; emulation remains paused' :
                'netplay lobby disconnected; local play resumed');
        }
        this.transport = null;
        this.app?.syncSoloPlayback?.();
        this.transportOpenHandled = false;
        this.restoreRoomInputDelay();
        this.updatePanel();
        if (this.mode === 'dedicated')
            this.refreshRooms();
    }

    disconnect(resumeLocal, preserveConnectAttempt) {
        if (!preserveConnectAttempt) {
            this.connectAttempt++;
            this.connectInProgress = false;
            this.directStarting = false;
            this.pendingRoomInputs = null;
            this.pendingDedicatedInvite = null;
            this.joinDownload?.abort();
            this.joinDownload = null;
            if (this.app?.romLoadInProgress &&
                (this.pendingRoomJoin || this.pendingDirectOffer))
                this.app.finishRomLoadControls();
            this.closeRoomBrowser();
        }
        this.stopQualityProbes();
        if (this.transport) {
            this.transport.onmessage = null;
            this.transport.onclose = null;
            this.transport.close();
            this.transport = null;
        }
        this.transportOpenHandled = false;
        if (this.pendingDirectTransport) {
            this.pendingDirectTransport.close();
            this.pendingDirectTransport = null;
        }
        this.pendingDirectOffer = null;
        if (resumeLocal && this.emulatorLoaded)
            this.setNetplayEnabled(false);
        if (resumeLocal) {
            this.clearInvitationHash();
            this.clearJoinWatchdog();
            this.completeJoinProgress();
            this.restoreRoomInputDelay();
            this.pendingRoomJoin = null;
            this.role = '';
            this.player = 0;
            this.room = null;
            this.roomPlayers = [];
            this.roomPlayerNames.clear();
            this.sessionPlayers = [];
            this.resetHostFrames();
            this.roomStatus = '';
            this.roomName = '';
            this.roomHidden = false;
            this.playerNameEditActive = false;
            this.slotMenuActive = false;
            this.pendingJoinRequests.clear();
            this.hideLeaveConfirmation();
            this.connectionQuality.clear();
            this.renderConnectionQuality();
            this.setRoomInvitation('', '');
            this.setState('idle');
            if (this.mode === 'dedicated')
                this.refreshRooms();
            else {
                this.setDirectStatus('No direct room is active.');
                this.setText('netplayDirectDiagnostics',
                    'Direct connection: closed.');
            }
        }
        this.app?.syncSoloPlayback?.();
    }

    sendJson(message) {
        if (!this.transport || this.transport.readyState !== 1)
            return false;
        const quiet = message.type === 'input' ||
            message.type === 'quality_report';
        if (this.debugPackets || !quiet)
            console.debug('netplay send', message.type, message.frame === undefined ? '' : message.frame);
        try {
            this.transport.send(JSON.stringify(message));
            return true;
        } catch (error) {
            console.warn('netplay send failed', error);
            return false;
        }
    }

    onTransportMessage(data) {
        if (data instanceof ArrayBuffer) {
            this.onBinaryMessage(data);
            return;
        }
        if (data instanceof Blob) {
            const source = this.transport;
            data.arrayBuffer().then((buffer) => {
                if (source === this.transport)
                    this.onBinaryMessage(buffer);
            });
            return;
        }

        let message;
        try {
            message = JSON.parse(data);
        } catch (error) {
            this.setError('Netplay transport sent malformed JSON.');
            return;
        }
        const quiet = message.type === 'input' ||
            message.type === 'latency_pong' ||
            message.type === 'quality_report';
        if (this.debugPackets || !quiet)
            console.debug('netplay receive', message.type,
                message.frame === undefined ? '' : message.frame);

        switch (message.type) {
        case 'room_join': this.onRoomJoined(message); break;
        case 'player_assignment': this.onPlayerAssignment(message); break;
        case 'room_update': this.onRoomUpdate(message); break;
        case 'room_started': this.onRoomStarted(message); break;
        case 'join_pending': this.onJoinPending(message); break;
        case 'join_request': this.onJoinRequest(message); break;
        case 'join_resolved': this.onJoinResolved(message); break;
        case 'rom_change': this.onRoomRomChange(message); break;
        case 'rom_ready': this.onRoomRomReady(message); break;
        case 'room_restart': this.onRoomRestart(message); break;
        case 'hello': this.onHello(message); break;
        case 'peer_ready': this.onPeerReady(message); break;
        case 'input': this.onInput(message); break;
        case 'state_hash': this.onStateHash(message); break;
        case 'checkpoint_digest': this.onCheckpointDigest(message); break;
        case 'checkpoint_confirm': this.onCheckpointConfirm(message); break;
        case 'checkpoint_ready': this.onCheckpointReady(message); break;
        case 'latency_pong': this.onLatencyPong(message); break;
        case 'quality_report': this.onQualityReport(message); break;
        case 'desync': this.onDesync(message); break;
        case 'pause': this.onPause(message); break;
        case 'resume': this.onResume(message); break;
        case 'state_sync_ack': this.onStateSyncAck(message); break;
        case 'state_transfer_start':
            this.onStateTransferStart(message); break;
        case 'error': this.setError(message.message || 'Coordinator/peer error.'); break;
        default: this.setError('Unknown netplay message type: ' + message.type); break;
        }
    }

    onJoinPending(message) {
        if (!Number.isSafeInteger(message.request_id))
            return;
        this.room = Number(message.room) || this.room;
        this.roomStatus = message.status || 'lobby';
        this.setState('awaiting_approval');
        this.setText('netplayStatus', 'Waiting for the host to approve your join request…');
        this.updateJoinProgress(
            'Waiting for host approval…',
            'Do Not Disturb is enabled. The host must approve this request before a slot is assigned.',
            86);
    }

    onJoinRequest(message) {
        if (this.role !== 'host' ||
            !Number.isSafeInteger(message.request_id) ||
            !this.validPlayerName(message.player_name))
            return;
        this.pendingJoinRequests.set(message.request_id, {
            name: message.player_name.trim()
        });
        this.renderPlayerRoster();
        this.updatePanel(false, true);
    }

    onJoinResolved(message) {
        if (!Number.isSafeInteger(message.request_id))
            return;
        this.pendingJoinRequests.delete(message.request_id);
        if (this.state === 'awaiting_approval' &&
            message.approved === false) {
            this.setError(message.message ||
                'The host declined your join request.');
            return;
        }
        this.renderPlayerRoster();
        this.updatePanel(false, true);
    }

    decideJoinRequest(requestId, approved) {
        if (this.role !== 'host' || !this.pendingJoinRequests.has(requestId))
            return;
        this.sendJson({
            type: 'join_decision',
            request_id: requestId,
            approved: !!approved
        });
    }

    movePlayer(player, target) {
        if (this.role !== 'host' ||
            !this.roomPlayers.includes(player) ||
            !Number.isInteger(target) || target < 1 ||
            target > this.maxPlayers)
            return;
        if ((player === 1 || target === 1) &&
            !this.roomPlayers.includes(player === 1 ? target : player)) {
            this.setError(
                'Player 1 can only be swapped with another connected player.');
            this.renderPlayerRoster();
            return;
        }
        this.sendJson({
            type: 'player_move',
            player: player,
            target: target
        });
    }

    onRoomJoined(message) {
        if (!Number.isSafeInteger(message.room) || message.room < 1)
            return;
        if (this.desiredRole === 'client' && message.room !== this.room)
            return;
        const players = this.validPlayerList(message.player_slots);
        if (!players || !players.includes(message.player | 0)) {
            this.setError('The room coordinator assigned an invalid player list.');
            return;
        }
        this.room = message.room;
        document.getElementById('netplayRoomId').value = String(this.room);
        this.role = message.role;
        this.player = message.player | 0;
        this.updateJoinProgress(
            'Player slot assigned…',
            'Joined room #' + this.room + ' as Player ' + this.player + '.',
            88);
        this.applyRoomDetails(message, players);
        if (this.mode === 'serverless') {
            this.setDirectStatus(this.role === 'host' ?
                'Direct room ready. Copy the private invitation link.' :
                'Joined the direct room as Player ' + this.player + '.');
        } else if (this.transport &&
            typeof this.transport.invitationUrl === 'function') {
            try {
                this.setRoomInvitation(
                    this.transport.invitationUrl(location, this.room),
                    'Dedicated room invitation ready to share.');
            } catch (error) {
                this.setText('netplayInviteStatus',
                    'Could not generate an invitation for this room.');
            }
        }
        this.startQualityProbes();
        if (this.role === 'client' || players.length > 1)
            this.setNetplayEnabled(true);
        else if (this.netplayEnabled)
            this.setNetplayEnabled(false);
        this.setState('lobby');
        if (this.joinProgressActive && this.waitForFull &&
            players.length < this.maxPlayers && this.roomStatus === 'lobby') {
            // Joining succeeded; waiting for more players isn't a stalled
            // connection. Let the guest see the roster and leave normally.
            this.completeJoinProgress();
            this.showPanel();
        }
        this.updatePanel();
    }

    onPlayerAssignment(message) {
        if (message.room !== this.room ||
            !Number.isInteger(message.player) || message.player < 1 ||
            message.player > this.maxPlayers)
            return;
        this.player = message.player;
        this.role = message.player === 1 ? 'host' : 'client';
        this.desiredRole = this.role;
        if (this.role !== 'host')
            this.pendingJoinRequests.clear();
        this.setText('netplayStatus', this.role === 'host' ?
            'You are now the room host.' :
            'Moved to Player ' + this.player + '.');
        this.renderPlayerRoster();
        this.updatePanel(false, true);
    }

    validPlayerList(players) {
        if (!Array.isArray(players) ||
            players.length < 1 || players.length > 4)
            return null;
        const normalized = players.map(Number);
        if (normalized.some((player) =>
            !Number.isInteger(player) || player < 1 || player > 4))
            return null;
        const unique = Array.from(new Set(normalized))
            .sort((left, right) => left - right);
        if (unique.length !== normalized.length || unique[0] !== 1)
            return null;
        return unique;
    }

    applyRoomDetails(message, players) {
        this.roomPlayers = players;
        const names = new Map();
        if (Array.isArray(message.player_list)) {
            for (const entry of message.player_list) {
                const player = Number(entry && entry.player);
                const name = String(entry && entry.name || '').trim();
                if (players.includes(player) && this.validPlayerName(name))
                    names.set(player, name);
            }
        }
        for (const player of players) {
            if (!names.has(player))
                names.set(player, this.roomPlayerNames.get(player) ||
                    (player === this.player ? this.playerName :
                        'Player_' + player));
        }
        this.roomPlayerNames = names;
        this.roomStatus = message.status || this.roomStatus || 'lobby';
        if (typeof message.room_name === 'string' &&
            this.validRoomName(message.room_name)) {
            this.roomName = message.room_name;
            document.getElementById('netplayRoomName').value = this.roomName;
        }
        if (typeof message.hidden === 'boolean') {
            this.roomHidden = message.hidden;
            document.getElementById('netplayRoomHidden').checked =
                this.roomHidden;
        }
        if (typeof message.wait_for_full === 'boolean') {
            this.waitForFull = message.wait_for_full;
            document.getElementById('netplayWaitForFull').checked =
                this.waitForFull;
        }
        if (typeof message.approval_required === 'boolean') {
            this.approvalRequired = message.approval_required;
            document.getElementById('netplayApprovalRequired').checked =
                this.approvalRequired;
        }
        if (Number.isInteger(message.input_delay) &&
            message.input_delay >= 0 && message.input_delay <= 30) {
            this.roomInputDelay = message.input_delay;
            if (this.roomStatus !== 'running')
                this.applyNegotiatedInputDelay(this.roomInputDelay);
        }
        if (Number.isInteger(message.max_players) &&
            message.max_players >= 2 && message.max_players <= 4) {
            this.maxPlayers = message.max_players;
            const maxPlayersInput =
                document.getElementById('netplayMaxPlayers');
            maxPlayersInput.value = String(this.maxPlayers);
            maxPlayersInput.setCustomValidity('');
            maxPlayersInput.classList.remove('is-invalid');
        }
        this.renderConnectionQuality();
        this.renderPlayerRoster();
        this.updatePanel();
    }

    onRoomUpdate(message) {
        if (message.room !== this.room)
            return;
        const players = this.validPlayerList(message.player_slots);
        if (!players)
            return;
        this.applyRoomDetails(message, players);
        if (this.roomStatus === 'lobby') {
            if (this.role === 'host')
                this.setNetplayEnabled(players.length > 1);
            this.setState('lobby');
        }
    }

    onRoomStarted(message) {
        if (message.room !== this.room)
            return;
        const players = this.validPlayerList(message.player_slots);
        if (!players || players.length < 2 || !players.includes(this.player)) {
            this.setError('The room coordinator started with an invalid player list.');
            return;
        }
        const measuredQuality = new Map(this.connectionQuality);
        this.resetSession();
        for (const [player, report] of measuredQuality) {
            if (players.includes(player))
                this.connectionQuality.set(player, report);
        }
        this.applyRoomDetails(message, players);
        this.applyNegotiatedInputDelay(this.roomInputDelay);
        this.setNetplayEnabled(true);
        this.roomStatus = 'running';
        this.sessionPlayers = players;
        this.saveStatus = this.role === 'host' ?
            'this host save will be used by every player' :
            'waiting for the host save';
        this.setState('handshaking');
        this.updateJoinProgress(
            'Verifying match compatibility…',
            'Comparing ROM, emulator build, graphics settings, cheats, and memory configuration.',
            90);
        this.sendJson(this.compatibilityHello());
    }

    otherPlayers() {
        return this.sessionPlayers.filter((player) => player !== this.player);
    }

    hasEveryOtherPlayer(collection) {
        return this.otherPlayers().every((player) => collection.has(player));
    }

    onHello(message) {
        const peerPlayer = Number(message.player);
        if (!this.sessionPlayers.includes(peerPlayer) ||
            peerPlayer === this.player) {
            this.setError('The transport delivered a handshake for an invalid player.');
            return;
        }
        const differences = this.compatibilityDifferences(message);
        if (differences.length) {
            const error = this.compatibilityError(differences);
            if (this.role === 'host') {
                console.warn('rejecting incompatible player:', error);
                this.setText('netplayStatus',
                    'An incompatible player was rejected; returning to the lobby…');
            } else {
                this.setError(error);
            }
            return;
        }
        this.peerHellos.set(peerPlayer, message);
        if (!this.sentPeerReady &&
            this.hasEveryOtherPlayer(this.peerHellos)) {
            this.sentPeerReady = true;
            this.sendJson({ type: 'peer_ready', phase: 'compatibility' });
        }
        console.log('handshake successful with player ' + peerPlayer);
        this.updateJoinProgress(
            'Compatibility verified with Player ' + peerPlayer + '…',
            'Waiting for every player to finish the same verification.', 92);
        this.maybeSendInitialState();
    }

    onPeerReady(message) {
        const peerPlayer = Number(message.player);
        if (!this.sessionPlayers.includes(peerPlayer) ||
            peerPlayer === this.player)
            return;
        if (message.phase === 'compatibility') {
            this.compatibilityReady.add(peerPlayer);
            if (this.role === 'client')
                this.updateJoinProgress(
                    'Waiting for the host’s authoritative state…',
                    'The host is serializing and transferring its save and current emulator state (about ' +
                        this.formatBytes(Module._netplay_get_state_size() >>> 0) +
                        ' before compression).', 93);
            this.maybeSendInitialState();
            return;
        }
        if (message.phase === 'initial_state_loaded' && this.role === 'host') {
            if (this.initialStateLoaded.has(peerPlayer))
                return;
            if (!this.initialStateSent || message.frame !== 0 ||
                message.hash !== this.lastLocalHash) {
                this.setError(
                    'Player ' + peerPlayer +
                    ' did not verify the initial authoritative state.');
                return;
            }
            this.initialStateLoaded.add(peerPlayer);
            this.checkpointReady.add(peerPlayer);
            if (this.hasEveryOtherPlayer(this.initialStateLoaded))
                this.resumeAsHost(0, true);
        }
    }

    resumeAsHost(frame, initial) {
        const hostPaced = initial ?
            this.sessionPlayers.length >= 3 &&
            this.hostFramesToggle?.checked !== false &&
            this.otherPlayers().every(player =>
                this.peerHellos?.get(player)?.host_frames === true) :
            !!this.inputEpoch;
        if (initial)
            this.applyNegotiatedInputDelay(hostPaced ?
                this.roomInputDelay : this.recommendedInputDelay());
        const message = { type: 'resume', frame, initial,
            input_delay: this.inputDelay };
        if (hostPaced)
            message.input_epoch = ++this.inputEpochSequence;
        if (!this.sendJson(message)) {
            this.setError('Could not send the host resume message.');
            return;
        }
        this.startRunning(frame, initial, message.input_epoch);
    }

    onStateTransferStart(message) {
        if (message.player !== 1 || this.role !== 'client' ||
            !Number.isSafeInteger(message.bytes) || message.bytes < 1 ||
            !Number.isSafeInteger(message.uncompressed_bytes) ||
            message.uncompressed_bytes < message.bytes ||
            !['gzip', 'identity'].includes(message.encoding))
            return;
        this.updateJoinProgress(
            'Downloading the host save and game state…',
            (message.encoding === 'gzip' ?
                'Compressed ' + this.formatBytes(message.uncompressed_bytes) +
                    ' to ' + this.formatBytes(message.bytes) + '.' :
                'Transferring ' + this.formatBytes(message.bytes) +
                    ' without compression.') +
                ' The browser will validate it as soon as the WebSocket message arrives.',
            94);
    }

    async maybeSendInitialState() {
        if (this.role !== 'host' || this.initialStateSent ||
            this.initialStatePreparing ||
            !this.hasEveryOtherPlayer(this.peerHellos) ||
            !this.hasEveryOtherPlayer(this.compatibilityReady))
            return;
        this.initialStatePreparing = true;
        if (!Module._netplay_serialize_state()) {
            this.initialStatePreparing = false;
            this.setError('Host failed to serialize the initial emulator state.');
            return;
        }
        try {
            const hash = this.readCurrentHash();
            const initialState = this.serializedStateCopy();
            if (!this.restoreLocalAuthoritativeState(
                0, hash, initialState)) {
                throw new Error(
                    'The host could not verify its own initial snapshot.');
            }
            const packet = this.makeStatePacket(
                this.binaryInitialState, 0, hash, initialState);
            const outgoing = await this.compressDedicatedStatePacket(packet);
            if (this.role !== 'host' || this.initialStateSent ||
                !this.transport || this.transport.readyState !== 1)
                return;
            if (this.mode === 'dedicated') {
                this.sendJson({
                    type: 'state_transfer_start',
                    encoding: outgoing.byteLength < packet.byteLength ?
                        'gzip' : 'identity',
                    bytes: outgoing.byteLength,
                    uncompressed_bytes: packet.byteLength
                });
            }
            this.transport.send(outgoing);
            this.stats.stateSyncBytesSent += outgoing.byteLength;
            this.lastSyncMode = outgoing.byteLength < packet.byteLength ?
                'full (gzip)' : 'full';
            this.promoteCheckpoint({
                frame: 0,
                hash: hash,
                state: initialState
            });
            this.initialStateSent = true;
            this.lastLocalHash = hash;
            this.setState('paused');
        } catch (error) {
            this.setError('Could not prepare the initial state transfer: ' +
                (error && error.message ? error.message : String(error)));
        } finally {
            this.initialStatePreparing = false;
        }
    }

    seedInitialInputs() {
        const neutral = { buttons: 0, stick_x: 0, stick_y: 0 };
        for (let frame = 0; frame < this.inputDelay; frame++)
            this.submitInput(frame, neutral);
    }

    fillLocalInputPipeline(frame) {
        const sampledInput = this.captureLocalInput();
        for (let pending = frame;
            pending <= frame + this.inputDelay; pending++) {
            const frameInputs = this.inputs.get(pending);
            const input = frameInputs && frameInputs[this.player] ?
                frameInputs[this.player] : sampledInput;
            this.submitInput(pending, input);
        }
    }

    resetInputWindow(frame) {
        for (const pending of this.inputs.keys()) {
            if (pending >= frame)
                this.inputs.delete(pending);
        }
        for (const pending of this.localSentFrames) {
            if (pending >= frame)
                this.localSentFrames.delete(pending);
        }
    }

    resetHostFrames(frame = 0, epoch = 0) {
        this.inputEpoch = epoch;
        // A guest can become host after a slot swap or host migration.
        if (epoch)
            this.inputEpochSequence = Math.max(this.inputEpochSequence, epoch);
        this.hostInputs = epoch && this.role === 'host' ?
            new N64HostInputs(this.sessionPlayers, frame, this.inputDelay) : null;
        this.hostFrameQueue = new Map();
        this.nextHostFrame = frame;
    }

    startRunning(frame, initial, epoch = 0) {
        this.currentFrame = frame;
        this.resetHostFrames(frame, epoch);
        this.discardBefore(frame);
        if (epoch || !initial)
            this.resetInputWindow(frame);
        if (!epoch) {
            if (initial)
                this.seedInitialInputs();
            else
                this.fillLocalInputPipeline(frame);
        }
        this.inputWaitStarted = null;
        this.stallRecordedFrame = -1;
        this.nextFrameTime = performance.now();
        this.waitingForInput = false;
        this.missingInputPlayers = [];
        this.setState('running');
        this.completeJoinProgress();
        if (initial)
            this.hidePanel();
    }

    onInput(message) {
        // Packets already in flight can arrive after a restart or pause.
        // The host's resume marks when input belongs to the active timeline.
        if (this.state !== 'running')
            return;
        if (this.inputEpoch || message.input_epoch !== undefined) {
            if (this.inputEpoch && message.input_epoch === this.inputEpoch)
                this.onHostPacedInput(message);
            return;
        }
        const frame = Number(message.frame);
        const player = Number(message.player);
        if (!Number.isSafeInteger(frame) || frame < 0 ||
            !this.sessionPlayers.includes(player) ||
            player === this.player ||
            !Number.isInteger(message.buttons) ||
            !Number.isInteger(message.stick_x) ||
            !Number.isInteger(message.stick_y)) {
            this.setError('Peer sent invalid input data.');
            return;
        }
        if (frame < this.currentFrame)
            return;
        if (frame > this.currentFrame + this.inputDelay + 120) {
            this.setError('Peer sent input too far ahead of the current frame.');
            return;
        }
        const input = {
            buttons: message.buttons & 0xffff,
            stick_x: Math.max(-128, Math.min(127, message.stick_x)),
            stick_y: Math.max(-128, Math.min(127, message.stick_y))
        };
        const existing = this.getFrameInputs(frame)[player];
        if (existing && (existing.buttons !== input.buttons ||
            existing.stick_x !== input.stick_x ||
            existing.stick_y !== input.stick_y)) {
            // A duplicate can straddle an authoritative pause/resume. This
            // frame has not executed locally (older frames returned above),
            // so adopting the newest ordered packet is recoverable and must
            // never tear down the room.
            console.warn(
                'replaced queued input for player ' + player +
                ' at frame ' + frame);
        }
        this.storeInput(frame, player, input);
    }

    onHostPacedInput(message) {
        const { player, frame, sample, ports, fallback } = message;
        if (this.hostInputs) {
            if (player !== 1)
                this.hostInputs.enqueue(player, frame, sample, this.currentFrame);
            return;
        }
        // Older relays also fan out raw guest samples. Only the assigned
        // host may commit a frame, including our own controller.
        if (player !== 1 || frame < this.nextHostFrame)
            return;
        if (frame !== this.nextHostFrame ||
            !Number.isInteger(fallback) || fallback < 0 || fallback > 14 ||
            (fallback & 1) || !Array.isArray(ports) || ports.length !== 4 ||
            ports.some((value, index) =>
                !Number.isInteger(value) || value < 0 || value > 0xffffffff ||
                ((value || (fallback & (1 << index))) &&
                 !this.sessionPlayers.includes(index + 1)))) {
            this.setError('The host sent an invalid or incomplete input frame.');
            return;
        }
        if (this.hostFrameQueue.size >= N64HostInputs.maxBacklog) {
            this.setError('This device fell too far behind the host. Rejoin the room to catch up.');
            return;
        }
        this.hostFrameQueue.set(frame, { ports, fallback });
        this.nextHostFrame++;
    }

    getFrameInputs(frame) {
        if (!this.inputs.has(frame))
            this.inputs.set(frame, [null, null, null, null, null]);
        return this.inputs.get(frame);
    }

    storeInput(frame, player, input) {
        this.getFrameInputs(frame)[player] = input;
    }

    submitInput(frame, input) {
        if (this.localSentFrames.has(frame))
            return true;
        this.storeInput(frame, this.player, input);
        const sent = this.sendJson({
            type: 'input',
            frame: frame,
            player: this.player,
            buttons: input.buttons,
            stick_x: input.stick_x,
            stick_y: input.stick_y
        });
        if (sent)
            this.localSentFrames.add(frame);
        return sent;
    }

    unpackController(value) {
        const signedByte = (byte) => byte > 127 ? byte - 256 : byte;
        return {
            buttons: value & 0xffff,
            stick_x: signedByte((value >>> 16) & 0xff),
            stick_y: signedByte((value >>> 24) & 0xff)
        };
    }

    captureLocalInput() {
        const input = this.unpackController(Module._netplay_capture_local_input());
        const arrowMode = document.getElementById('netplayArrowAnalog');
        const controller = this.app.rivetsData.inputController;
        if (arrowMode && arrowMode.checked && controller) {
            if (controller.Arrow_Left || controller.Arrow_Right)
                input.stick_x = (controller.Arrow_Right ? 80 : 0) -
                    (controller.Arrow_Left ? 80 : 0);
            if (controller.Arrow_Up || controller.Arrow_Down)
                input.stick_y = (controller.Arrow_Up ? 80 : 0) -
                    (controller.Arrow_Down ? 80 : 0);
        }
        return input;
    }

    applyControllerInputs(frameInputs) {
        const neutral = { buttons: 0, stick_x: 0, stick_y: 0 };
        for (let player = 1; player <= 4; player++) {
            const input = frameInputs[player] || neutral;
            Module._netplay_set_controller_input(
                player - 1, input.buttons, input.stick_x, input.stick_y);
        }
    }

    pump(time) {
        requestAnimationFrame((nextTime) => this.pump(nextTime));
        if (this.state !== 'running' || time < this.nextFrameTime)
            return;

        if (this.inputEpoch) {
            this.pumpHostFrames(time);
            return;
        }

        // Retry any locally rejected send in the active input window. Most
        // iterations are Set lookups; only the new tail frame is normally sent.
        this.fillLocalInputPipeline(this.currentFrame);

        const frameInputs = this.getFrameInputs(this.currentFrame);
        const missingPlayers = this.sessionPlayers.filter(
            (player) => !frameInputs[player] ||
                (player === this.player && !this.localSentFrames.has(this.currentFrame)));
        if (missingPlayers.length)
            return this.waitForInputs(missingPlayers);
        this.runFrame(frameInputs, time);
    }

    pumpHostFrames(time) {
        const frame = this.currentFrame;
        if (!this.localSentFrames.has(frame) && !this.hostInputs?.pending) {
            const input = this.captureLocalInput();
            const sample = (input.buttons | (input.stick_x << 16) |
                (input.stick_y << 24)) >>> 0;
            if (this.hostInputs) {
                this.hostInputs.enqueue(1, frame, sample, frame);
            } else if (this.sendJson({ type: 'input', player: this.player,
                input_epoch: this.inputEpoch, frame, sample })) {
                this.localSentFrames.add(frame);
            }
        }

        if (this.hostInputs) {
            const packet = this.hostInputs.resolve(frame, this.inputEpoch);
            if (!this.sendJson(packet))
                return this.waitForInputs([1]);
            this.hostInputs.commit();
            this.runHostFrame(packet, time);
            return;
        }

        const packet = this.hostFrameQueue.get(frame);
        if (!packet)
            return this.waitForInputs([1]);
        this.runHostFrame(packet, time);
        // A stalled guest can repay one frame of backlog per refresh. Keep
        // a little jitter headroom and never skip emulation or hash checks.
        if (this.state === 'running' && this.hostFrameQueue.size >= 3)
            this.runHostFrame(this.hostFrameQueue.get(this.currentFrame), time, true);
    }

    runHostFrame(packet, time, catchingUp = false) {
        this.hostFrameQueue.delete(this.currentFrame);
        const inputs = [null];
        for (let slot = 0; slot < 4; slot++) {
            inputs.push(this.unpackController(packet.ports[slot]));
            if (packet.fallback & (1 << slot))
                this.stats.fallbackFrames[slot]++;
        }
        this.runFrame(inputs, time, catchingUp);
    }

    waitForInputs(missingPlayers) {
        this.waitingForInput = true;
        this.missingInputPlayers = missingPlayers;
        if (this.inputWaitStarted === null)
            this.inputWaitStarted = performance.now();
        if (this.stallRecordedFrame !== this.currentFrame) {
            this.stats.framesStalled++;
            this.stallRecordedFrame = this.currentFrame;
        }
        // The first wait can be inside the panel's refresh throttle.
        this.updatePanel();
    }

    runFrame(frameInputs, time, catchingUp = false) {
        this.waitingForInput = false;
        this.missingInputPlayers = [];

        this.applyControllerInputs(frameInputs);

        const completedFrame = this.currentFrame + 1;
        const shouldHash = completedFrame % this.hashInterval === 0;
        if (!Module._netplay_run_frame(shouldHash ? 1 : 0)) {
            this.setError('Native core rejected a netplay frame request.');
            return;
        }

        const now = performance.now();
        const waitMs = this.inputWaitStarted === null ? 0 :
            Math.max(0, now - this.inputWaitStarted);
        this.stats.waitTotalMs += waitMs;
        this.stats.waitSamples++;
        this.stats.waitMaxMs = Math.max(this.stats.waitMaxMs, waitMs);
        this.stats.framesExecuted++;
        this.currentFrame++;
        this.inputWaitStarted = null;
        this.stallRecordedFrame = -1;
        // Keep cadence relative to the animation deadline. Basing this on
        // `now` after emulation/hash work makes a 60 Hz browser skip the next
        // refresh and effectively run the core at 30 Hz.
        const frameInterval = 1000 / this.fps;
        if (!catchingUp)
            this.nextFrameTime = Math.max(
                this.nextFrameTime + frameInterval, time);

        if (shouldHash) {
            const hash = this.readCurrentHash();
            this.lastLocalHash = hash;
            this.localHashes.set(this.currentFrame, hash);
            if (this.currentFrame % this.checkpointInterval === 0)
                this.captureCheckpointCandidate(
                    this.currentFrame, hash);
            this.sendJson({
                type: 'state_hash',
                frame: this.currentFrame,
                hash: hash,
                rdram_hash: this.readHash('netplay_get_rdram_hash'),
                cpu_hash: this.readHash('netplay_get_cpu_hash'),
                rsp_hash: this.readHash('netplay_get_rsp_hash'),
                save_hash: this.readHash('netplay_get_save_hash')
            });
            if (this.role === 'host') {
                for (const player of this.otherPlayers())
                    this.compareHash(this.currentFrame, player);
            }
        }

        this.inputs.delete(this.currentFrame - 1);
        this.localSentFrames.delete(this.currentFrame - 1);
        // Keep hashes long enough to compare a catching-up guest's frames.
        const oldest = this.currentFrame - (this.inputEpoch ? N64HostInputs.maxBacklog : 120);
        this.pruneMap(this.localHashes, oldest);
        this.pruneRemoteHashes(oldest);
        this.updatePanel();
    }

    readHash(prefix) {
        const low = Module['_' + prefix + '_low']() >>> 0;
        const high = Module['_' + prefix + '_high']() >>> 0;
        return high.toString(16).padStart(8, '0') +
               low.toString(16).padStart(8, '0');
    }

    readCurrentHash() {
        return this.readHash('netplay_get_state_hash');
    }

    serializedStateCopy() {
        const stateSize = Module._netplay_get_state_size() >>> 0;
        const statePointer = Module._netplay_get_state_buffer() >>> 0;
        return Module.HEAPU8.slice(
            statePointer, statePointer + stateSize);
    }

    restoreLocalAuthoritativeState(frame, hash, state) {
        return this.restoreStatePacket({
            kind: this.binaryStateSync,
            frame: frame,
            stateSize: state.byteLength,
            hash: hash,
            state: state
        });
    }

    captureCheckpointCandidate(frame, expectedHash) {
        if (!Module._netplay_serialize_state())
            return false;
        const hash = this.readCurrentHash();
        if (hash !== expectedHash) {
            console.warn(
                'checkpoint hash changed while serializing frame ' + frame);
            return false;
        }
        const candidate = {
            frame: frame,
            hash: hash,
            state: this.serializedStateCopy()
        };
        this.checkpointCandidates.set(frame, candidate);
        while (this.checkpointCandidates.size > 2) {
            const oldest = this.checkpointCandidates.keys().next().value;
            this.checkpointCandidates.delete(oldest);
            this.checkpointDigests.delete(oldest);
        }
        this.sha256(candidate.state).then((snapshotHash) => {
            if (this.checkpointCandidates.get(frame) !== candidate)
                return;
            candidate.snapshotHash = snapshotHash;
            if (!this.checkpointDigests.has(frame))
                this.checkpointDigests.set(frame, new Map());
            this.checkpointDigests.get(frame).set(
                this.player, snapshotHash);
            if (this.role !== 'host') {
                this.sendJson({
                    type: 'checkpoint_digest',
                    frame: frame,
                    hash: hash,
                    snapshot_hash: snapshotHash
                });
            }
            this.maybeConfirmCheckpoint(frame);
        }).catch((error) => {
            console.warn(
                'checkpoint digest failed at frame ' + frame, error);
        });
        return true;
    }

    promoteCheckpoint(checkpoint) {
        this.confirmedCheckpoint = checkpoint;
        this.checkpointCandidates.clear();
        this.checkpointDigests.clear();
        this.checkpointReady = new Set([this.player]);
        console.log(
            'confirmed local delta checkpoint at frame ' +
            checkpoint.frame);
    }

    maybeConfirmCheckpoint(frame) {
        if (this.role !== 'host' ||
            frame % this.checkpointInterval !== 0)
            return;
        const candidate = this.checkpointCandidates.get(frame);
        if (!candidate || !candidate.snapshotHash)
            return;
        const localHash = candidate.hash;
        const digests = this.checkpointDigests.get(frame);
        if (!digests)
            return;
        for (const player of this.otherPlayers()) {
            const hashes = this.remoteHashes.get(player);
            if (!hashes || hashes.get(frame) !== localHash)
                return;
            if (digests.get(player) !== candidate.snapshotHash)
                return;
        }
        if (this.confirmedCheckpoint &&
            this.confirmedCheckpoint.frame >= frame)
            return;
        this.promoteCheckpoint(candidate);
        this.sendJson({
            type: 'checkpoint_confirm',
            frame: frame,
            hash: localHash,
            snapshot_hash: candidate.snapshotHash
        });
    }

    onCheckpointDigest(message) {
        if (this.role !== 'host' ||
            !Number.isSafeInteger(message.frame) ||
            !this.sessionPlayers.includes(Number(message.player)) ||
            !/^[0-9a-f]{16}$/.test(message.hash) ||
            !/^[0-9a-f]{64}$/.test(message.snapshot_hash))
            return;
        if (this.confirmedCheckpoint &&
            message.frame <= this.confirmedCheckpoint.frame)
            return;
        if (!this.checkpointDigests.has(message.frame))
            this.checkpointDigests.set(message.frame, new Map());
        this.checkpointDigests.get(message.frame).set(
            Number(message.player), message.snapshot_hash);
        this.maybeConfirmCheckpoint(message.frame);
    }

    onCheckpointConfirm(message) {
        if (message.player !== 1 ||
            !Number.isSafeInteger(message.frame) ||
            !/^[0-9a-f]{16}$/.test(message.hash) ||
            !/^[0-9a-f]{64}$/.test(message.snapshot_hash))
            return;
        const candidate =
            this.checkpointCandidates.get(message.frame);
        if (!candidate ||
            candidate.hash !== message.hash ||
            candidate.snapshotHash !== message.snapshot_hash) {
            console.warn(
                'host confirmed a checkpoint this client no longer has');
            return;
        }
        this.promoteCheckpoint(candidate);
        this.sendJson({
            type: 'checkpoint_ready',
            frame: candidate.frame,
            hash: candidate.hash,
            snapshot_hash: candidate.snapshotHash
        });
    }

    onCheckpointReady(message) {
        if (this.role !== 'host' || !this.confirmedCheckpoint)
            return;
        const player = Number(message.player);
        if (!this.sessionPlayers.includes(player) ||
            message.frame !== this.confirmedCheckpoint.frame ||
            message.hash !== this.confirmedCheckpoint.hash ||
            (this.confirmedCheckpoint.snapshotHash &&
             message.snapshot_hash !==
                this.confirmedCheckpoint.snapshotHash))
            return;
        this.checkpointReady.add(player);
    }

    deltaBaseReady() {
        return !!this.confirmedCheckpoint &&
            this.sessionPlayers.every((player) =>
                this.checkpointReady.has(player));
    }

    onStateHash(message) {
        if (this.inputEpoch && this.state !== 'running')
            return;
        const player = Number(message.player);
        if (!Number.isSafeInteger(message.frame) ||
            !this.sessionPlayers.includes(player) ||
            player === this.player ||
            !/^[0-9a-f]{16}$/.test(message.hash)) {
            this.setError('Peer sent an invalid state hash.');
            return;
        }
        this.lastRemoteHashes.set(player, message.hash);
        if (!this.remoteHashes.has(player))
            this.remoteHashes.set(player, new Map());
        this.remoteHashes.get(player).set(message.frame, message.hash);
        this.remoteComponents.set(player, {
            rdram: message.rdram_hash,
            cpu: message.cpu_hash,
            rsp: message.rsp_hash,
            save: message.save_hash
        });
        if (this.role === 'host')
            this.compareHash(message.frame, player);
        this.updatePanel();
    }

    compareHash(frame, player) {
        if (this.state !== 'running')
            return;
        const local = this.localHashes.get(frame);
        const playerHashes = this.remoteHashes.get(player);
        const remote = playerHashes && playerHashes.get(frame);
        if (!local || !remote)
            return;
        this.stats.hashComparisons++;
        if (local !== remote) {
            this.stats.hashMismatches++;
            console.error('desync at frame ' + frame + ': host=' + local +
                ' player' + player + '=' + remote);
            console.error('local components', {
                rdram: this.readHash('netplay_get_rdram_hash'),
                cpu: this.readHash('netplay_get_cpu_hash'),
                rsp: this.readHash('netplay_get_rsp_hash'),
                save: this.readHash('netplay_get_save_hash')
            }, 'player ' + player + ' components',
            this.remoteComponents.get(player));
            this.beginAuthoritativeSync(frame, local, remote, player);
        } else if (frame % 300 === 0) {
            console.log(
                'frame ' + frame + ' hash match with player ' + player);
        }
        if (local === remote)
            this.maybeConfirmCheckpoint(frame);
        this.updatePanel();
    }

    beginAuthoritativeSync(mismatchFrame, hostHash, clientHash, clientPlayer) {
        if (this.role !== 'host' || this.state !== 'running')
            return;
        this.setState('resynchronizing');
        this.sendJson({
            type: 'desync',
            frame: mismatchFrame,
            host_hash: hostHash,
            client_hash: clientHash,
            client_player: clientPlayer
        });
        this.sendJson({ type: 'pause', frame: this.currentFrame });

        if (!Module._netplay_serialize_state()) {
            this.setError('Host failed to serialize an authoritative state.');
            return;
        }
        const authoritativeHash = this.readCurrentHash();
        const authoritativeState = this.serializedStateCopy();
        if (!this.restoreLocalAuthoritativeState(
            this.currentFrame, authoritativeHash, authoritativeState)) {
            this.setError(
                'Host failed to verify its own authoritative state.');
            return;
        }
        const delta = this.deltaBaseReady() ?
            this.makeDeltaStatePacket(
                this.currentFrame,
                authoritativeHash,
                authoritativeState) :
            null;
        const packet = delta ?
            delta.packet :
            this.makeStatePacket(
                this.binaryStateSync,
                this.currentFrame,
                authoritativeHash,
                authoritativeState);
        this.transport.send(packet);
        this.stats.stateSyncBytesSent += packet.byteLength;
        if (delta) {
            this.stats.deltaStateSyncs++;
            this.stats.stateSyncBytesAvoided +=
                delta.fullPacketSize - packet.byteLength;
            this.lastSyncMode =
                'delta (' + delta.changedPages + '/' +
                delta.totalPages + ' pages, ' +
                packet.byteLength + ' bytes)';
            console.log(
                'sending delta repair: ' + delta.changedPages + '/' +
                delta.totalPages + ' pages, saved ' +
                (delta.fullPacketSize - packet.byteLength) + ' bytes');
        } else {
            this.stats.fullStateSyncs++;
            this.lastSyncMode =
                'full snapshot (' + packet.byteLength + ' bytes)';
            console.log('sending full-state repair: ' +
                packet.byteLength + ' bytes');
        }
        this.pendingSyncFrame = this.currentFrame;
        this.pendingSyncAcks = new Set(this.otherPlayers());
        this.pendingRepairCheckpoint = {
            frame: this.currentFrame,
            hash: authoritativeHash,
            state: authoritativeState
        };
        this.lastLocalHash = authoritativeHash;
        this.updatePanel();
    }

    synchronizeManagedState() {
        if (!this.transport)
            return true;
        if (this.role !== 'host') {
            this.setError('Only the room host can load a save state.');
            return false;
        }
        // A lobby has no shared timeline yet. The newly loaded host state is
        // automatically used as the authoritative initial state when it fills.
        if (this.roomStatus !== 'running' ||
            this.sessionPlayers.length < 2) {
            this.saveStatus = 'host state ready for the room';
            this.updatePanel(false, true);
            return true;
        }
        this.setState('resynchronizing');
        this.sendJson({ type: 'pause', frame: this.currentFrame });
        if (!Module._netplay_serialize_state()) {
            this.setError('The loaded state could not be synchronized.');
            return false;
        }
        const hash = this.readCurrentHash();
        const state = this.serializedStateCopy();
        if (!this.restoreLocalAuthoritativeState(
            this.currentFrame, hash, state)) {
            this.setError(
                'The host could not verify the loaded save state.');
            return false;
        }
        const packet = this.makeStatePacket(
            this.binaryStateSync, this.currentFrame, hash, state);
        this.transport.send(packet);
        this.stats.stateSyncBytesSent += packet.byteLength;
        this.stats.fullStateSyncs++;
        this.lastSyncMode =
            'loaded save state (' + packet.byteLength + ' bytes)';
        this.pendingSyncFrame = this.currentFrame;
        this.pendingSyncAcks = new Set(this.otherPlayers());
        this.pendingRepairCheckpoint = {
            frame: this.currentFrame,
            hash: hash,
            state: state
        };
        this.lastLocalHash = hash;
        this.saveStatus = 'loaded host state — synchronizing players';
        this.updatePanel(false, true);
        return true;
    }

    onDesync(message) {
        if (message.player !== 1)
            return;
        console.error('desync at frame ' + message.frame + ': host=' +
            message.host_hash + ' player' + message.client_player + '=' +
            message.client_hash);
        if (this.role === 'client') {
            this.stats.hashMismatches++;
            this.setState('resynchronizing');
        }
    }

    onPause(message) {
        if (message && message.player !== undefined && message.player !== 1)
            return;
        if (this.role === 'client')
            this.setState('resynchronizing');
        else if (this.state === 'running')
            this.setState('paused');
    }

    onResume(message) {
        if (message.player !== 1) {
            this.setError('Only the host may resume a match.');
            return;
        }
        if (!Number.isSafeInteger(message.frame) || message.frame < 0) {
            this.setError('Peer sent an invalid resume frame.');
            return;
        }
        if (message.input_epoch !== undefined &&
            (!Number.isSafeInteger(message.input_epoch) ||
             message.input_epoch <= 0 || this.sessionPlayers.length < 3)) {
            this.setError('The host sent an invalid input epoch.');
            return;
        }
        // A duplicate resume must not rewind a running guest or replace
        // a repaired timeline with a stale one.
        if (this.inputEpoch && (!message.input_epoch ||
            message.input_epoch <= this.inputEpoch))
            return;
        if (message.input_delay !== undefined &&
            !this.applyNegotiatedInputDelay(Number(message.input_delay))) {
            this.setError('The host sent an invalid input-delay buffer.');
            return;
        }
        if (this.pendingClientRestore) {
            this.stats.successfulResyncs++;
            this.pendingClientRestore = false;
            console.log('resynchronization successful');
        }
        this.startRunning(message.frame, !!message.initial, message.input_epoch);
    }

    onStateSyncAck(message) {
        if (this.role !== 'host' || this.pendingSyncFrame === null)
            return;
        const player = Number(message.player);
        if (!this.pendingSyncAcks.has(player))
            return;
        if (!message.ok || message.frame !== this.pendingSyncFrame ||
            message.hash !== this.lastLocalHash) {
            this.setError(
                'Player ' + player +
                ' failed to restore the authoritative state.');
            return;
        }
        this.pendingSyncAcks.delete(player);
        if (this.pendingSyncAcks.size)
            return;
        const frame = this.pendingSyncFrame;
        this.pendingSyncFrame = null;
        this.stats.successfulResyncs++;
        if (this.pendingRepairCheckpoint) {
            this.promoteCheckpoint(this.pendingRepairCheckpoint);
            this.checkpointReady =
                new Set(this.sessionPlayers);
            this.pendingRepairCheckpoint = null;
        }
        this.discardBefore(frame);
        console.log('resynchronization successful');
        this.resumeAsHost(frame, false);
    }

    writeStateHeader(view, kind, frame, stateSize, hash) {
        for (let index = 0; index < this.binaryMagic.length; index++)
            view.setUint8(index, this.binaryMagic[index]);
        view.setUint8(4, this.protocolVersion);
        view.setUint8(5, kind);
        view.setUint16(6, 0, true);
        view.setUint32(8, frame, true);
        view.setUint32(12, stateSize, true);
        view.setUint32(16, parseInt(hash.slice(8), 16), true);
        view.setUint32(20, parseInt(hash.slice(0, 8), 16), true);
    }

    makeStatePacket(kind, frame, hash, stateData) {
        const stateSize = Module._netplay_get_state_size() >>> 0;
        const state = stateData || this.serializedStateCopy();
        if (state.byteLength !== stateSize)
            throw new Error('Cannot packetize an invalid emulator state.');
        const packet = new Uint8Array(this.binaryHeaderSize + stateSize);
        const view = new DataView(packet.buffer);
        this.writeStateHeader(
            view, kind, frame, stateSize, hash);
        packet.set(state, this.binaryHeaderSize);
        return packet;
    }

    makeDeltaStatePacket(frame, hash, currentState) {
        const base = this.confirmedCheckpoint;
        if (!base || base.state.byteLength !== currentState.byteLength)
            return null;
        const stateSize = currentState.byteLength;
        const pageSize = this.deltaPageSize;
        const pageCount = Math.ceil(stateSize / pageSize);
        const changedPages = [];
        let changedBytes = 0;
        for (let page = 0; page < pageCount; page++) {
            const start = page * pageSize;
            const end = Math.min(start + pageSize, stateSize);
            let changed = false;
            for (let offset = start; offset < end; offset++) {
                if (currentState[offset] !== base.state[offset]) {
                    changed = true;
                    break;
                }
            }
            if (changed) {
                changedPages.push(page);
                changedBytes += end - start;
            }
        }
        const packetSize = this.deltaHeaderSize +
            changedPages.length * 4 + changedBytes;
        const fullPacketSize = this.binaryHeaderSize + stateSize;
        // Page replacement is deliberately simple and cheap. If too many
        // pages changed, a full snapshot is both smaller and faster to apply.
        if (packetSize >= fullPacketSize * 0.9)
            return null;

        const packet = new Uint8Array(packetSize);
        const view = new DataView(packet.buffer);
        this.writeStateHeader(
            view, this.binaryStateDelta, frame, stateSize, hash);
        view.setUint32(24, base.frame, true);
        view.setUint32(
            28, parseInt(base.hash.slice(8), 16), true);
        view.setUint32(
            32, parseInt(base.hash.slice(0, 8), 16), true);
        view.setUint32(36, pageSize, true);
        view.setUint32(40, changedPages.length, true);
        let cursor = this.deltaHeaderSize;
        for (const page of changedPages) {
            const start = page * pageSize;
            const end = Math.min(start + pageSize, stateSize);
            view.setUint32(cursor, page, true);
            cursor += 4;
            packet.set(currentState.subarray(start, end), cursor);
            cursor += end - start;
        }
        return {
            packet: packet,
            fullPacketSize: fullPacketSize,
            changedPages: changedPages.length,
            totalPages: pageCount
        };
    }

    parseStatePacket(buffer) {
        if (buffer.byteLength < this.binaryHeaderSize)
            throw new Error('State packet is too short');
        const bytes = new Uint8Array(buffer);
        for (let index = 0; index < this.binaryMagic.length; index++) {
            if (bytes[index] !== this.binaryMagic[index])
                throw new Error('State packet magic is invalid');
        }
        const view = new DataView(buffer);
        if (view.getUint8(4) !== this.protocolVersion)
            throw new Error('State packet protocol version is incompatible');
        const kind = view.getUint8(5);
        const frame = view.getUint32(8, true);
        const stateSize = view.getUint32(12, true);
        const expectedSize = Module._netplay_get_state_size() >>> 0;
        if (stateSize !== expectedSize)
            throw new Error(
                'Serialized state size is incompatible. The two devices are ' +
                'probably using different cached WASM/netplay builds; refresh both.');
        const low = view.getUint32(16, true);
        const high = view.getUint32(20, true);
        const hash = high.toString(16).padStart(8, '0') +
            low.toString(16).padStart(8, '0');
        if (kind === this.binaryStateDelta) {
            if (buffer.byteLength < this.deltaHeaderSize)
                throw new Error('Delta state packet is too short.');
            const baseFrame = view.getUint32(24, true);
            const baseLow = view.getUint32(28, true);
            const baseHigh = view.getUint32(32, true);
            const baseHash =
                baseHigh.toString(16).padStart(8, '0') +
                baseLow.toString(16).padStart(8, '0');
            const pageSize = view.getUint32(36, true);
            const changedPageCount = view.getUint32(40, true);
            const totalPages = Math.ceil(stateSize / pageSize);
            if (pageSize !== this.deltaPageSize ||
                changedPageCount > totalPages)
                throw new Error('Delta state page metadata is invalid.');
            const pages = [];
            let cursor = this.deltaHeaderSize;
            let previousPage = -1;
            for (let index = 0; index < changedPageCount; index++) {
                if (cursor + 4 > buffer.byteLength)
                    throw new Error('Delta state page index is truncated.');
                const page = view.getUint32(cursor, true);
                cursor += 4;
                if (page >= totalPages || page <= previousPage)
                    throw new Error('Delta state page order is invalid.');
                const start = page * pageSize;
                const length = Math.min(pageSize, stateSize - start);
                if (cursor + length > buffer.byteLength)
                    throw new Error('Delta state page data is truncated.');
                pages.push({
                    page: page,
                    data: bytes.subarray(cursor, cursor + length)
                });
                cursor += length;
                previousPage = page;
            }
            if (cursor !== buffer.byteLength)
                throw new Error('Delta state packet has trailing data.');
            return {
                kind: kind,
                frame: frame,
                stateSize: stateSize,
                hash: hash,
                baseFrame: baseFrame,
                baseHash: baseHash,
                pageSize: pageSize,
                pages: pages
            };
        }
        if ((kind !== this.binaryInitialState &&
             kind !== this.binaryStateSync) ||
            buffer.byteLength !== this.binaryHeaderSize + stateSize)
            throw new Error('Full state packet length/type is invalid.');
        return {
            kind: kind,
            frame: frame,
            stateSize: stateSize,
            hash: hash,
            state: bytes.subarray(this.binaryHeaderSize)
        };
    }

    async compressDedicatedStatePacket(packet) {
        if (this.mode !== 'dedicated' ||
            typeof n64ServerlessCompress !== 'function')
            return packet;
        this.updateJoinProgress(
            'Compressing the host state…',
            'Reducing ' + this.formatBytes(packet.byteLength) +
                ' before it crosses the network.', 94);
        const payload = await n64ServerlessCompress(packet);
        if (payload.encoding !== 'gzip')
            return packet;
        const wrapped = new Uint8Array(
            this.compressedStateHeaderSize + payload.bytes.byteLength);
        const view = new DataView(wrapped.buffer);
        for (let index = 0; index < this.compressedStateMagic.length; index++)
            view.setUint8(index, this.compressedStateMagic[index]);
        view.setUint8(4, this.protocolVersion);
        view.setUint8(5, 1); // gzip
        view.setUint16(6, 0, true);
        view.setUint32(8, packet.byteLength, true);
        wrapped.set(payload.bytes, this.compressedStateHeaderSize);
        return wrapped;
    }

    async decompressStatePacket(buffer) {
        if (!(buffer instanceof ArrayBuffer)) {
            if (!ArrayBuffer.isView(buffer))
                throw new Error('The state transfer was not binary data.');
            buffer = buffer.buffer.slice(
                buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
        }
        if (buffer.byteLength < this.compressedStateHeaderSize)
            return buffer;
        const bytes = new Uint8Array(buffer);
        const compressed = this.compressedStateMagic.every(
            (value, index) => bytes[index] === value);
        if (!compressed)
            return buffer;
        const view = new DataView(buffer);
        if (view.getUint8(4) !== this.protocolVersion)
            throw new Error(
                'Compressed state protocol version is incompatible.');
        if (view.getUint8(5) !== 1)
            throw new Error('Compressed state encoding is unsupported.');
        const expectedSize = view.getUint32(8, true);
        const fullStateSize =
            this.binaryHeaderSize + (Module._netplay_get_state_size() >>> 0);
        if (expectedSize !== fullStateSize)
            throw new Error('Compressed state size is invalid.');
        if (typeof n64ServerlessDecompress !== 'function')
            throw new Error(
                'This browser cannot decompress the host state transfer.');
        this.updateJoinProgress(
            'Decompressing the host state…',
            this.formatBytes(buffer.byteLength) + ' received; expanding to ' +
                this.formatBytes(expectedSize) + '.', 96);
        const expanded = await n64ServerlessDecompress(
            bytes.subarray(this.compressedStateHeaderSize),
            'gzip', expectedSize);
        return expanded.buffer.slice(
            expanded.byteOffset, expanded.byteOffset + expanded.byteLength);
    }

    async onBinaryMessage(buffer) {
        this.updateJoinProgress(
            'Received the host’s authoritative state…',
            this.formatBytes(buffer.byteLength) +
                ' received; validating and restoring it now.', 96);
        const source = this.transport;
        let packet;
        try {
            buffer = await this.decompressStatePacket(buffer);
            if (source !== this.transport)
                return;
            packet = this.parseStatePacket(buffer);
        } catch (error) {
            if (source === this.transport)
                this.setError(error.message);
            return;
        }
        if (this.joinProgressActive)
            this.setJoinCancelable(false);
        if (packet.kind === this.binaryInitialState) {
            this.loadInitialState(packet);
        } else {
            // parseStatePacket accepts only initial, full sync and delta.
            this.loadAuthoritativeState(packet);
        }
    }

    restoreStatePacket(packet) {
        const pointer = Module._netplay_get_state_buffer() >>> 0;
        if (packet.kind === this.binaryStateDelta) {
            const base = this.confirmedCheckpoint;
            if (!base ||
                base.frame !== packet.baseFrame ||
                base.hash !== packet.baseHash ||
                base.state.byteLength !== packet.stateSize)
                return false;
            Module.HEAPU8.set(base.state, pointer);
            for (const page of packet.pages) {
                Module.HEAPU8.set(
                    page.data,
                    pointer + page.page * packet.pageSize);
            }
        } else {
            Module.HEAPU8.set(packet.state, pointer);
        }
        const restoredState = Module.HEAPU8.slice(
            pointer, pointer + packet.stateSize);
        if (!Module._netplay_unserialize_state(packet.stateSize)) {
            this.lastRestoredState = null;
            return false;
        }
        const restoredHash = this.readCurrentHash();
        this.lastLocalHash = restoredHash;
        if (restoredHash !== packet.hash) {
            this.lastRestoredState = null;
            return false;
        }
        this.lastRestoredState = restoredState;
        return true;
    }

    loadInitialState(packet) {
        if (this.role !== 'client' || packet.frame !== 0) {
            this.setError('Unexpected initial state packet.');
            return;
        }
        this.setState('resynchronizing');
        this.updateJoinProgress(
            'Applying the host save and emulator state…',
            'Restoring the snapshot and verifying its deterministic hash.', 97);
        if (!this.restoreStatePacket(packet)) {
            this.stats.failedStateRestores++;
            this.setError(
                'Could not verify the host’s initial emulator state after ' +
                'restoring it. This is not a local-save mismatch: the host ' +
                'save is always authoritative. Refresh both devices and ' +
                'make sure they are using the same deployed emulator build.');
            return;
        }
        this.stats.successfulStateRestores++;
        this.promoteCheckpoint({
            frame: 0,
            hash: packet.hash,
            state: packet.state.slice()
        });
        this.saveMemoryHash = this.readHash('netplay_get_save_hash');
        // Restoring the snapshot already replaced the emulated save memory.
        // Always persist that authoritative host copy; a client's previous
        // save is never compared and can never prevent joining.
        try {
            if (Module._netplay_write_save_memory()) {
                const persistence = this.app.SaveSram();
                this.saveStatus =
                    'host save applied — saving it on this device';
                if (persistence && typeof persistence.then === 'function') {
                    persistence.then((saved) => {
                        this.saveStatus = saved ?
                            'host save applied and saved on this device' :
                            'host save applied in-game; browser storage unavailable';
                        this.updatePanel(false, true);
                    }).catch(() => {
                        this.saveStatus =
                            'host save applied in-game; browser storage unavailable';
                        this.updatePanel(false, true);
                    });
                }
            } else {
                this.saveStatus =
                    'host save applied in-game; browser storage unavailable';
            }
        } catch (error) {
            console.warn('Could not persist the host save locally', error);
            this.saveStatus =
                'host save applied in-game; browser storage unavailable';
        }
        this.currentFrame = 0;
        this.inputs.clear();
        this.localSentFrames.clear();
        console.log('initial state loaded');
        this.sendJson({
            type: 'peer_ready',
            phase: 'initial_state_loaded',
            frame: 0,
            hash: packet.hash
        });
        this.updateJoinProgress(
            'State verified; waiting for the host to resume…',
            'The host save is active and this device acknowledged the exact state hash.',
            99);
        this.setState('paused');
        this.updatePanel();
    }

    loadAuthoritativeState(packet) {
        if (this.role !== 'client') {
            this.setError('Only the client may receive an authoritative repair state.');
            return;
        }
        this.setState('resynchronizing');
        console.log('received authoritative state for frame ' + packet.frame);
        if (!this.restoreStatePacket(packet)) {
            this.stats.failedStateRestores++;
            this.sendJson({
                type: 'state_sync_ack', frame: packet.frame,
                hash: this.lastLocalHash, ok: false
            });
            this.setError('Authoritative state restore/hash verification failed.');
            return;
        }
        this.stats.successfulStateRestores++;
        if (packet.kind === this.binaryStateDelta)
            this.stats.deltaStateSyncs++;
        else
            this.stats.fullStateSyncs++;
        this.lastSyncMode = packet.kind === this.binaryStateDelta ?
            'delta (' + packet.pages.length + ' changed pages)' :
            'full snapshot';
        this.currentFrame = packet.frame;
        this.discardBefore(packet.frame);
        this.pendingClientRestore = true;
        this.promoteCheckpoint({
            frame: packet.frame,
            hash: packet.hash,
            state: this.lastRestoredState
        });
        this.sendJson({
            type: 'state_sync_ack',
            frame: packet.frame,
            hash: packet.hash,
            ok: true
        });
        this.updatePanel();
    }

    discardBefore(frame) {
        for (const key of this.inputs.keys())
            if (key < frame) this.inputs.delete(key);
        for (const key of this.localSentFrames)
            if (key < frame) this.localSentFrames.delete(key);
        this.pruneMap(this.localHashes, frame);
        this.pruneRemoteHashes(frame);
    }

    pruneMap(map, minimumFrame) {
        for (const key of map.keys())
            if (key < minimumFrame) map.delete(key);
    }

    pruneRemoteHashes(minimumFrame) {
        for (const hashes of this.remoteHashes.values())
            this.pruneMap(hashes, minimumFrame);
    }

    corruptClientRdram() {
        if (this.role !== 'client' || this.state !== 'running') {
            this.setError('RDRAM corruption is available only on a running client.');
            return;
        }
        if (Module._netplay_corrupt_rdram()) {
            this.lastLocalHash = this.readCurrentHash();
            console.warn('deliberately corrupted one client RDRAM byte');
            this.updatePanel();
        }
    }

    setState(state) {
        this.state = state;
        if (state !== 'running')
            this.waitingForInput = false;
        this.updatePanel(false, true);
    }

    setError(message) {
        console.error('netplay error:', message);
        const previousState = this.state;
        if (this.joinProgressActive) {
            this.failJoinProgress(message);
            this.disconnect(true);
            return;
        }
        if (previousState !== 'idle' &&
            previousState !== 'lobby' && this.app &&
            typeof this.app.failLoadingStatus === 'function') {
            this.app.failLoadingStatus(
                'Netplay stopped', message,
                'The room was in the “' + previousState +
                    '” stage. Dismiss this message after noting the reason; ' +
                    'optional diagnostics can be enabled in Settings.');
            this.hidePanel();
            this.returnToRoomsOnDismiss();
        }
        this.state = 'error';
        if (this.app && this.app.rivetsData)
            this.app.rivetsData.lblError = 'Netplay: ' + message;
        const status = document.getElementById('netplayStatus');
        status.textContent = 'error: ' + message;
        this.updatePanel(true, true);
    }

    setText(id, value) {
        const element = document.getElementById(id);
        if (element && element.textContent !== String(value))
            element.textContent = String(value);
    }

    remoteHashSummary() {
        if (!this.lastRemoteHashes.size)
            return '-';
        return Array.from(this.lastRemoteHashes.entries())
            .sort((left, right) => left[0] - right[0])
            .map((entry) => 'P' + entry[0] + ' ' + entry[1])
            .join(' · ');
    }

    fallbackSummary() {
        if (!this.inputEpoch)
            return '-';
        return this.sessionPlayers.filter(player => player !== 1)
            .map(player => 'P' + player + ' ' + this.stats.fallbackFrames[player - 1])
            .join(' · ');
    }

    formatBytes(bytes) {
        if (bytes < 1024)
            return bytes + ' B';
        if (bytes < 1024 * 1024)
            return (bytes / 1024).toFixed(1) + ' KiB';
        return (bytes / (1024 * 1024)).toFixed(1) + ' MiB';
    }

    updatePanel(preserveError, force) {
        const now = performance.now();
        if (!force && !preserveError && this.state === 'running' &&
            now - this.lastPanelUpdate < this.panelUpdateIntervalMs)
            return;
        this.lastPanelUpdate = now;
        if (!preserveError) {
            let status = this.state;
            if (this.state === 'running')
                status += this.inputEpoch ? ' · host paced' : ' · lockstep';
            if (this.state === 'idle' &&
                (this.connectInProgress || this.directStarting))
                status = 'Preparing room…';
            if (this.state === 'running' && this.waitingForInput) {
                const missing = this.missingInputPlayers.length ?
                    this.missingInputPlayers.map((player) =>
                        this.roomPlayerNames.get(player) || 'P' + player)
                        .join(', ') : 'a peer';
                status = 'network catch-up — missing ' + missing +
                    ' packet for frame ' + this.currentFrame;
            } else if (this.state === 'lobby' &&
                this.role === 'host' &&
                this.roomPlayers.length === 1 &&
                !this.netplayEnabled) {
                status = 'lobby open — game continues until someone joins';
            } else if (this.state === 'lobby' &&
                this.netplayEnabled) {
                status = this.waitForFull ?
                    'lobby waiting — starts when the room is full' :
                    'lobby ready';
            }
            this.setText('netplayStatus', status);
        }
        this.setText('netplayPlayer',
            this.player ? 'Player ' + this.player : '-');
        this.setText('netplayRoomDisplay', this.room ?
            (this.roomName ||
                (this.mode === 'serverless' ? 'Direct room' : '#' + this.room)) :
            '-');
        this.setText('netplayRoomPlayers',
            this.roomPlayers.length ?
                this.roomPlayers.map((player) => 'P' + player).join(', ') +
                    ' (' + this.roomPlayers.length + ' / ' +
                    this.maxPlayers + ')' :
                '-');
        const playersNeeded = Math.max(
            0, this.maxPlayers - this.roomPlayers.length);
        this.setText('netplayLobbyHint',
            this.roomStatus === 'lobby' ?
                (this.waitForFull && playersNeeded ?
                    'Starts automatically when ' + playersNeeded +
                    ' more player' + (playersNeeded === 1 ? '' : 's') +
                    ' join.' :
                    (this.roomPlayers.length < 2 ?
                        'Waiting for one more player.' :
                        'Starting automatically…')) :
                '');
        this.setText('netplayFrame', this.currentFrame);
        this.setText('netplayDelayDisplay', this.inputDelay);
        this.setText('netplaySaveStatus', this.saveStatus);
        this.setText('netplayLocalHash', this.lastLocalHash);
        this.setText('netplayRemoteHash', this.remoteHashSummary());
        this.setText('netplayDivergences', this.stats.hashMismatches);
        this.setText('netplayResyncs', this.stats.successfulResyncs);
        this.setText('netplayFramesExecuted', this.stats.framesExecuted);
        this.setText('netplayFramesStalled', this.stats.framesStalled);
        this.setText('netplaySummaryStalls', this.stats.framesStalled);
        const fallback = this.fallbackSummary();
        this.setText('netplayFallbackFrames', fallback);
        this.setText('netplayInputPolicy', this.state === 'running' && this.inputEpoch ?
            'When a guest lags, the host holds their last input for up to ' +
            N64HostInputs.holdFrames + ' frames, then releases it. Fallback frames · ' +
            fallback : '');
        this.setText('netplayHashComparisons', this.stats.hashComparisons);
        this.setText('netplayHashMismatches', this.stats.hashMismatches);
        this.setText('netplaySyncBytes',
            this.formatBytes(this.stats.stateSyncBytesSent));
        this.setText('netplayLastSyncMode', this.lastSyncMode);
        this.setText('netplayFullSyncs', this.stats.fullStateSyncs);
        this.setText('netplayDeltaSyncs', this.stats.deltaStateSyncs);
        this.setText('netplaySyncBytesAvoided',
            this.formatBytes(this.stats.stateSyncBytesAvoided));
        this.setText('netplayRestoresOk', this.stats.successfulStateRestores);
        this.setText('netplayRestoresFailed', this.stats.failedStateRestores);
        const average = this.stats.waitSamples ?
            this.stats.waitTotalMs / this.stats.waitSamples : 0;
        this.setText('netplayWaitAverage', average.toFixed(1) + ' ms');
        this.setText('netplayWaitMaximum', this.stats.waitMaxMs.toFixed(1) + ' ms');
        const inRoom = !!this.room && !!this.transport;
        const directPending = !!this.pendingDirectTransport;
        const busy = this.connectInProgress || this.directStarting ||
            directPending;
        document.getElementById('netplayFindMatch').disabled =
            inRoom || !this.emulatorLoaded || busy;
        document.getElementById('netplayCreateHost').disabled =
            inRoom || !this.emulatorLoaded || busy;
        document.getElementById('netplayJoinClient').disabled =
            inRoom || !this.emulatorLoaded || busy;
        document.getElementById('netplayDirectHost').disabled =
            inRoom || !this.emulatorLoaded || !this.compatibilityPrepared ||
            !this.directRomBytes || busy;
        document.getElementById('netplayCopyInvite').disabled =
            !this.roomInviteUrl;
        document.getElementById('netplayMode').disabled = inRoom || busy;
        document.getElementById('netplayMaxPlayers').disabled =
            busy || (inRoom && this.role !== 'host');
        document.getElementById('netplayRoomName').disabled =
            inRoom && this.role !== 'host';
        document.getElementById('netplayRoomHidden').disabled =
            inRoom && (this.role !== 'host' || this.mode === 'serverless');
        document.getElementById('netplayWaitForFull').disabled =
            busy || (inRoom && this.role !== 'host');
        document.getElementById('netplayApprovalRequired').disabled =
            busy || (inRoom && this.role !== 'host');
        document.getElementById('netplayInputDelay').disabled =
            inRoom || busy;
        if (this.hostFramesToggle)
            this.hostFramesToggle.disabled = inRoom || busy;
        document.getElementById('netplayServerUrl').disabled = inRoom || busy;
        document.getElementById('netplayRefreshRooms').disabled = inRoom || busy;
        for (const button of document.querySelectorAll(
            '[data-netplay-room]'))
            button.disabled = inRoom || busy ||
                button.getAttribute('data-netplay-unavailable') === 'true';
        const statsBar = document.getElementById('netplayStatsBar');
        if (statsBar)
            statsBar.style.display = this.emulatorLoaded &&
                this.app.rivetsData.showDiagnostics ? 'block' : 'none';
        const directDiagnostics =
            document.getElementById('netplayDirectDiagnostics');
        if (directDiagnostics)
            directDiagnostics.style.display =
                this.app.rivetsData.showDiagnostics ? '' : 'none';
        document.getElementById('netplayModeRow').style.display =
            inRoom ? 'none' : '';
        document.getElementById('netplayServerSettings').style.display =
            this.mode === 'dedicated' ? '' : 'none';
        document.getElementById('netplayDedicatedControls').style.display =
            !inRoom && this.mode === 'dedicated' ? 'flex' : 'none';
        document.getElementById('netplayServerlessControls').style.display =
            !inRoom && this.mode === 'serverless' ? 'block' : 'none';
        document.getElementById('netplayCreateHost').style.display =
            !inRoom && this.mode === 'dedicated' ? '' : 'none';
        document.getElementById('netplayDirectHost').style.display =
            !inRoom && this.mode === 'serverless' ? '' : 'none';
        const roster = document.getElementById('netplayPlayerRosterView');
        roster.hidden = !inRoom;
        const roomSummary = document.getElementById('netplayRoomSummary');
        roomSummary.hidden = !inRoom && this.state === 'idle' && !busy;
        this.setText('netplayPanelTitle', inRoom ?
            (this.roomName || (this.mode === 'serverless' ?
                'Direct room' : 'Room #' + this.room)) : 'Netplay');
        this.setText('netplaySetupHeading', inRoom ? 'Room settings' : 'Host a room');
        this.setText('netplayIntro', inRoom ? '' :
            (this.mode === 'serverless' ?
                (this.emulatorLoaded ? 'Share a private link to play peer to peer.' :
                    'Load a game to host a private WebRTC room.') :
                (this.emulatorLoaded ? '' :
                    'Join a listed game, or load your own to host or use Quick Match.')));
        const inviteButton = document.getElementById('netplayCopyInvite');
        inviteButton.style.display = this.roomInviteUrl ? '' : 'none';
        let label = 'Netplay';
        if (this.state === 'error')
            label += ' · Error';
        else if (this.state === 'running')
            label += ' · P' + this.player;
        else if (this.roomStatus === 'lobby')
            label += ' · ' + this.roomPlayers.length + '/' + this.maxPlayers;
        else if (this.state !== 'idle' || busy)
            label += ' · ' + (busy ? 'Connecting' : this.state.replace(/_/g, ' '));
        if (this.pendingJoinRequests.size)
            label += ' · ' + this.pendingJoinRequests.size + ' request' +
                (this.pendingJoinRequests.size === 1 ? '' : 's');
        const roomLabel = inRoom ? label + ', ' +
            (this.roomName || 'Room ' + this.room) + ', ' + this.state : label;
        if (roomLabel !== this.panelLabel) {
            this.panelLabel = roomLabel;
            this.desktopLabel.textContent = label;
            this.panelButtons[1].textContent = label;
            for (const button of this.panelButtons) {
                button.title = roomLabel;
                button.setAttribute('aria-label', roomLabel);
                button.classList.toggle('has-requests', this.pendingJoinRequests.size > 0);
                button.classList.toggle('has-error', this.state === 'error');
            }
        }
        document.getElementById('netplayDisconnect').style.display =
            inRoom || this.netplayEnabled ? '' : 'none';
        if (!inRoom && !this.netplayEnabled && this.leaveConfirmationArmed)
            this.hideLeaveConfirmation();
    }
}

if (typeof window !== 'undefined')
    window.N64Netplay = N64Netplay;
if (typeof module !== 'undefined' && module.exports)
    module.exports = { N64Netplay };
