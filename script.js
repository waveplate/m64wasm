var AUDIOBUFFSIZE = 1024;

class MyClass {
    constructor() {
        this.rom_name = '';
        this.rom_display_name = '';
        this.romSource = '';
        this.romSourceUrl = '';
        this.romShareable = false;
        this.romDbPromise = null;
        this.romStorageRequested = false;
        this.romLoadInProgress = false;
        this.soloPaused = false;
        this.mobileMode = false;
        this.iosMode = false;
        this.iosVersion = 0;
        this.audioInited = false;
        this.allSaveStates = [];
        this.loginModalOpened = false;
        this.loadSavestateAfterBoot = false;
        this.pendingManagedStateName = '';
        this.pendingManagedState = null;
        this.zoomLevel = 1;
        this.loadingStatusStartedAt = 0;
        this.loadingStatusTimer = null;
        this.loadingStatusLastEntry = '';
        this.eepData = null;
        this.sraData = null;
        this.flaData = null;
        this.dblist = [];
        var Module = {};
        Module['canvas'] = document.getElementById('canvas');
        window['Module'] = Module;
        document.getElementById('file-upload').addEventListener('change', this.uploadRom.bind(this));
        document.getElementById('file-upload-eep').addEventListener('change', this.uploadEep.bind(this));
        document.getElementById('file-upload-sra').addEventListener('change', this.uploadSra.bind(this));
        document.getElementById('file-upload-fla').addEventListener('change', this.uploadFla.bind(this));
        document.getElementById('romLibraryList').addEventListener(
            'click', (event) => {
                const game = event.target.closest('[data-cached-rom-hash]');
                if (game)
                    this.loadCachedRom(game.dataset.cachedRomHash);
            });
        const saveStateName = document.getElementById('saveStateName');
        const stateFile = document.getElementById('saveStateFile');
        document.getElementById('saveStateUpload').addEventListener(
            'click', () => stateFile.click());
        stateFile.addEventListener('change', () => {
            const file = stateFile.files[0];
            stateFile.value = '';
            if (file)
                this.uploadManagedSaveState(file);
        });
        for (const eventName of ['keydown', 'keyup', 'keypress'])
            saveStateName.addEventListener(
                eventName, (event) => event.stopPropagation());


        this.rivetsData = {
            message: '',
            beforeEmulatorStarted: true,
            moduleInitializing: true,
            showLogin: false,
            currentFPS: 0,
            audioSkipCount: 0,
            n64SaveStates: [],
            loggedIn: false,
            noCloudSave: true,
            password: '',
            inputController: null,
            remappings: null,
            remapMode: '',
            currKey: 0,
            currJoy: 0,
            chkUseJoypad: false,
            remappingPlayer1: false,
            hasRoms: false,
            romList: [],
            inputLoopStarted: false,
            noLocalSave: true,
            lblError: '',
            chkAdvanced: false,
            doubleSpeed: false,
            showDoubleSpeed: false,
            eepName: '',
            sraName: '',
            flaName: '',
            swapSticks: false,
            mouseMode: false,
            mouseSensitivity: 100,
            mouseSensitivityTemp: 100,
            volume: 50,
            volumeTemp: 50,
            showDiagnostics: false,
            showDiagnosticsTemp: false,
            useZasCMobile: false, //used for starcraft mobile
            showFPS: false,
            invert2P: false,
            invert3P: false,
            invert4P: false,
            disableAudioSync: true,
            hadNipple: false,
            hadFullscreen: false,
            forceAngry: false,
            ricePlugin: false,
            useVBO: false,
            darkMode: true,
            remapPlayer1: true,
            remapOptions: false,
            remapGameshark: false,
            settingMobile: 'Auto',
            iosShowWarning: false,
            cheatName: '',
            cheatAddress: '',
            cheatValue: '',
            cheats: [],
            settings: {
                CLOUDSAVEURL: "",
                SHOWADVANCED: false,
                SHOWOPTIONS: false
            }
        };

        //comes from settings.js
        this.rivetsData.settings = window["N64WASMSETTINGS"];
        this.netplay = new N64Netplay(this);

        if (this.rivetsData.settings.CLOUDSAVEURL!="")
        {
            this.rivetsData.showLogin = true;
        }


        if (window["ROMLIST"].length > 0)
        {
            this.rivetsData.hasRoms = true;
            window["ROMLIST"].forEach(rom => {
                this.rivetsData.romList.push(rom);
            });
        }

        rivets.formatters.ev = function (value, arg) {
            return eval(value + arg);
        }
        rivets.formatters.ev_string = function (value, arg) {
            if (String(arg).trim() === '.length > 0')
                return String(value || '').length > 0;
            return false;
        }

        rivets.bind(document.getElementById('topPanel'), { data: this.rivetsData });
        rivets.bind(document.getElementById('bottomPanel'), { data: this.rivetsData });
        rivets.bind(document.getElementById('loginModal'), { data: this.rivetsData });
        rivets.bind(document.getElementById('buttonsModal'), { data: this.rivetsData });
        rivets.bind(document.getElementById('lblError'), { data: this.rivetsData });
        rivets.bind(document.getElementById('mobileBottomPanel'), { data: this.rivetsData });
        rivets.bind(document.getElementById('mobileButtons'), { data: this.rivetsData });
        
        

        this.setupDragDropRom();
        this.detectMobile();
        this.setupSoloPlayback();
        this.setupLogin();
        this.createDB();
        this.refreshRomLibrary();
        this.retrieveSettings();

        $('#topPanel').show();
        $('#lblErrorOuter').show();
        
    }

    setupInputController(){
        this.rivetsData.inputController = new InputController();
        

        //try to load keymappings from localstorage
        try {
            let keymappings = localStorage.getItem('n64wasm_mappings_v3');
            if (keymappings) {
                let keymappings_object = JSON.parse(keymappings);

                for (let [key, value] of Object.entries(keymappings_object)) {
                    if (key in this.rivetsData.inputController.KeyMappings){
                        this.rivetsData.inputController.KeyMappings[key] = value;
                    }
                }
            }
        } catch (error) { }
        
    }

    inputLoop(){
        myClass.rivetsData.inputController.update();
        if (myClass.rivetsData.beforeEmulatorStarted ||
            myClass.rivetsData.remapWait ||
            $('#buttonsModal').hasClass('show')) {
            setTimeout(() => {
                myClass.inputLoop();
            }, 100);
        } else {
            myClass.rivetsData.inputLoopStarted = false;
        }
    }


    processPrintStatement(text) {
        console.log(text);

        //emulator has started event
        if (text.includes('mupen64plus: Starting R4300 emulator: Cached Interpreter')) {
            console.log('detected emulator started');

            if (myClass.pendingManagedState)
            {
                setTimeout(() => myClass.applyPendingManagedState(), 500);
            }
            else if (myClass.loadSavestateAfterBoot)
            {
                setTimeout(() => {
                    myClass.loadCloud();

                    myClass.afterRun();
                }, 500);
            }
            
        }

        //backup sram event
        if (text.includes('writing game.savememory')){
            const game = myClass.activeRomName || myClass.rom_name;
            const bytes = FS.readFile('/game.savememory');
            setTimeout(() => {
                myClass.SaveSram(game, bytes);
            }, 100);
        }
    }

    detectMobile(){
        let isIphone = navigator.userAgent.toLocaleLowerCase().includes('iphone');
        let isIpad = navigator.userAgent.toLocaleLowerCase().includes('ipad');
        if (isIphone || isIpad)
        {
            this.iosMode = true;
            try {
                let iosVersion = navigator.userAgent.substring(navigator.userAgent.indexOf("iPhone OS ") + 10);
                iosVersion = iosVersion.substring(0, iosVersion.indexOf(' '));
                iosVersion = iosVersion.substring(0, iosVersion.indexOf('_'));
                this.iosVersion = parseInt(iosVersion);
            } catch (err) { }

            //don't need this anymore
            // if (this.iosVersion > 15) {
            //     this.rivetsData.iosShowWarning = true;
            // }
        }
        if (window.innerWidth < 600 || isIphone)
            this.mobileMode = true;
        else
            this.mobileMode = false;
    }

    setupSoloPlayback() {
        this.pauseButtons = document.querySelectorAll(
            '#focusPause, #focusMobilePause');
        const toggle = () => this.syncSoloPlayback(!this.soloPaused);
        for (const button of this.pauseButtons)
            button.addEventListener('click', toggle);
        document.getElementById('focusResume').addEventListener(
            'click', () => this.syncSoloPlayback(false));
        window.addEventListener('keydown', (event) => {
            if (event.key !== 'Escape' || event.repeat || event.defaultPrevented ||
                event.isComposing || event.ctrlKey || event.metaKey ||
                event.altKey || event.shiftKey)
                return;
            if (document.querySelector('dialog[open]')) {
                // Preserve native Escape dismissal before SDL can cancel it.
                event.stopImmediatePropagation();
                return;
            }
            if (this.rivetsData.beforeEmulatorStarted || this.romLoadInProgress ||
                this.netplay.transport || this.netplay.netplayEnabled ||
                this.netplay.panelVisible || document.pointerLockElement ||
                document.fullscreenElement || document.webkitFullscreenElement ||
                event.target.isContentEditable ||
                event.target.matches?.('input, textarea, select') ||
                document.querySelector(
                    'body.modal-open, .modal.show, .dropdown-menu.show, #romLoadingOverlay:not([hidden])'))
                return;
            const controller = this.rivetsData.inputController;
            if (this.rivetsData.remapWait || controller.Remap_Check ||
                Object.values(controller.KeyMappings).includes('Escape'))
                return;
            event.preventDefault();
            event.stopImmediatePropagation();
            toggle();
        }, true);
        this.syncSoloPlayback();
    }

    // The room scheduler owns playback from transport setup through disconnect.
    syncSoloPlayback(paused = this.soloPaused) {
        const online = !!(this.netplay.transport || this.netplay.netplayEnabled);
        const available = !this.rivetsData.beforeEmulatorStarted && !online;
        paused = available && paused;
        if (this.soloPaused !== paused) {
            this.soloPaused = paused;
            this.applyAudioGain();
            if (paused) {
                // Don't replay queued audio after a state load or ROM switch.
                this.audioReadPosition = Module._neilGetAudioWritePosition();
                this.setRemainingAudio(0);
            }
            if (this.mobileMode) {
                if (paused)
                    this.rivetsData.inputController.menuTouch();
                else
                    this.hideMobileMenu();
            }
        }
        document.body.classList.toggle('focus-paused', paused);
        document.getElementById('focusPaused').hidden = !paused;
        const label = paused ? 'Resume' : 'Pause';
        for (const button of this.pauseButtons) {
            button.disabled = !available;
            button.title = online ? 'Pause is unavailable during netplay' : label;
            button.querySelector('.material-icons').textContent =
                paused ? 'play_arrow' : 'pause';
            button.querySelector('.focus-label').textContent = label;
        }
    }

    toggleDoubleSpeed(){
        if (this.rivetsData.doubleSpeed)
        {
            this.rivetsData.doubleSpeed = false;
            this.setDoubleSpeed(0)
        }
        else
        {
            this.rivetsData.doubleSpeed = true;
            this.setDoubleSpeed(1)
        }
    }

    beginRomLoad(message) {
        if (this.romLoadInProgress)
            return false;
        // A failed file read or download leaves the previous game running.
        if (!this.rivetsData.beforeEmulatorStarted) {
            const { rom_name, rom_display_name, romSource, romSourceUrl, romShareable } = this;
            this.previousRom = { rom_name, rom_display_name, romSource, romSourceUrl, romShareable };
        }
        this.hideRomLibrary();
        this.requestPersistentRomStorage();
        this.romLoadInProgress = true;
        this.rivetsData.lblError = '';
        for (const id of [
            'btnPlayGame', 'btnUploadRom', 'btnLoadRomAndSaveState'
        ]) {
            const button = document.getElementById(id);
            if (button)
                button.disabled = true;
        }
        this.beginLoadingStatus(
            this.netplay && this.netplay.joinProgressActive ?
                'Joining match' : 'Starting game',
            message || 'Loading game…',
            'Preparing the browser and emulator.', 5);
        return true;
    }

    beginLoadingStatus(title, message, detail, progress) {
        const overlay = document.getElementById('romLoadingOverlay');
        const wasHidden = !overlay || overlay.hidden;
        if (!overlay)
            return;
        if (wasHidden) {
            const log = document.getElementById('romLoadingLog');
            if (log)
                log.replaceChildren();
            this.loadingStatusStartedAt = performance.now();
            this.loadingStatusLastEntry = '';
        }
        overlay.hidden = false;
        overlay.dataset.state = 'working';
        overlay.setAttribute('aria-busy', 'true');
        const heading = document.getElementById('romLoadingTitle');
        const dismiss = document.getElementById('romLoadingDismiss');
        const bar = document.getElementById('romLoadingProgress');
        if (heading)
            heading.textContent = title || 'Working…';
        if (dismiss)
            dismiss.hidden = true;
        if (bar) {
            bar.classList.remove('bg-danger');
            bar.classList.add('progress-bar-animated');
        }
        this.updateLoadingStatus(message, progress, detail);
        if (!this.loadingStatusTimer) {
            this.loadingStatusTimer = setInterval(
                () => this.updateLoadingElapsed(), 100);
        }
    }

    updateLoadingElapsed() {
        const elapsed = document.getElementById('romLoadingElapsed');
        if (!elapsed || !this.loadingStatusStartedAt)
            return;
        elapsed.textContent =
            ((performance.now() - this.loadingStatusStartedAt) / 1000)
                .toFixed(1) + 's elapsed';
    }

    appendLoadingStatus(message, detail) {
        const entryText = String(message || '') + '\n' + String(detail || '');
        if (!message || entryText === this.loadingStatusLastEntry)
            return;
        this.loadingStatusLastEntry = entryText;
        const log = document.getElementById('romLoadingLog');
        if (!log)
            return;
        const item = document.createElement('li');
        const elapsed = this.loadingStatusStartedAt ?
            (performance.now() - this.loadingStatusStartedAt) / 1000 : 0;
        item.textContent = '[' + elapsed.toFixed(1) + 's] ' + message +
            (detail ? ' — ' + detail : '');
        log.appendChild(item);
        while (log.children.length > 8)
            log.removeChild(log.firstChild);
        log.scrollTop = log.scrollHeight;
    }

    updateLoadingStatus(message, progress, detail) {
        const label = document.getElementById('romLoadingMessage');
        const detailLabel = document.getElementById('romLoadingDetail');
        const bar = document.getElementById('romLoadingProgress');
        const percentLabel = document.getElementById('romLoadingPercent');
        if (label)
            label.textContent = message;
        if (detailLabel)
            detailLabel.textContent = detail || '';
        if (bar && Number.isFinite(progress)) {
            const percent = Math.max(0, Math.min(100, progress));
            bar.style.width = percent + '%';
            bar.setAttribute('aria-valuenow', String(Math.round(percent)));
            if (percentLabel)
                percentLabel.textContent = Math.round(percent) + '%';
        }
        this.appendLoadingStatus(message, detail);
        this.updateLoadingElapsed();
    }

    updateRomLoad(message, progress, detail) {
        this.updateLoadingStatus(message, progress, detail);
    }

    updateGameBootProgress(message, progress, detail) {
        const joining = this.netplay && this.netplay.joinProgressActive;
        const mapped = joining ? 55 + progress * .25 : progress;
        this.updateLoadingStatus(message, mapped, detail);
        if (joining)
            this.netplay.armJoinWatchdog();
    }

    finishRomLoadControls() {
        this.previousRom = null;
        this.romLoadInProgress = false;
        for (const id of [
            'btnPlayGame', 'btnUploadRom', 'btnLoadRomAndSaveState'
        ]) {
            const button = document.getElementById(id);
            if (button)
                button.disabled = !!this.rivetsData.moduleInitializing;
        }
    }

    endRomLoad() {
        this.finishRomLoadControls();
        if (this.netplay && this.netplay.joinProgressActive)
            return;
        this.completeLoadingStatus();
    }

    completeLoadingStatus() {
        if (this.loadingStatusTimer) {
            clearInterval(this.loadingStatusTimer);
            this.loadingStatusTimer = null;
        }
        const overlay = document.getElementById('romLoadingOverlay');
        if (overlay) {
            overlay.hidden = true;
            overlay.setAttribute('aria-busy', 'false');
        }
    }

    failLoadingStatus(title, message, detail) {
        this.beginLoadingStatus(
            title || 'Could not complete the operation',
            message || 'An unknown error occurred.', detail || '', 100);
        const overlay = document.getElementById('romLoadingOverlay');
        const dismiss = document.getElementById('romLoadingDismiss');
        const bar = document.getElementById('romLoadingProgress');
        if (this.loadingStatusTimer) {
            clearInterval(this.loadingStatusTimer);
            this.loadingStatusTimer = null;
        }
        if (overlay) {
            overlay.dataset.state = 'error';
            overlay.setAttribute('aria-busy', 'false');
        }
        if (dismiss)
            dismiss.hidden = false;
        if (bar) {
            bar.classList.add('bg-danger');
            bar.classList.remove('progress-bar-animated');
        }
        this.appendLoadingStatus('Failed', message);
    }

    dismissLoadingStatus() {
        this.completeLoadingStatus();
    }

    failRomLoad(message) {
        if (this.previousRom)
            Object.assign(this, this.previousRom);
        this.pendingManagedState = null;
        this.finishRomLoadControls();
        if (this.netplay)
            this.netplay.cancelPendingRomJoin();
        this.failLoadingStatus(
            'Could not load the game', message,
            'The operation stopped before the emulator could start.');
        this.rivetsData.lblError = message;
        if (typeof toastr !== 'undefined')
            toastr.error(message);
    }

    async LoadEmulator(byteArray){
        if (!this.romLoadInProgress)
            this.beginRomLoad('Preparing emulator…');
        if (!this.rivetsData.beforeEmulatorStarted)
            return this.replaceEmulatorRom(byteArray);
        try {
            this.updateGameBootProgress(
                'Waiting for emulator runtime…', 54,
                'Finishing WebAssembly initialization before starting the game.');
            await this.waitForModuleReady(30000);
            if (this.rom_name.toLocaleLowerCase().endsWith('.zip'))
                throw new Error(
                    'Zip format is not supported. Uncompress the ROM first.');
            this.updateGameBootProgress(
                'Preparing emulator files…', 58,
                'Loading the emulator assets into browser memory.');
            await this.writeAssets();
            this.updateGameBootProgress(
                'Loading game data…', 68,
                'Copying the verified ROM into the emulator filesystem.');
            FS.writeFile('custom.v64',byteArray);
            this.beforeRun();
            this.WriteConfigFile();
            this.initAudio(); //need to initAudio before next call for iOS to work
            this.updateGameBootProgress(
                'Loading save memory…', 78,
                'Preparing local save storage; the host save will replace it for netplay.');
            await this.LoadSram();
            this.updateGameBootProgress(
                'Verifying ROM for netplay…', 86,
                'Calculating SHA-256 so both players use identical game data.');
            await this.netplay.prepareCompatibility(byteArray);
            // ROM caching is deliberately non-blocking. Emulator startup should
            // still succeed if private browsing, storage quotas, or a blocked
            // IndexedDB upgrade make persistent storage unavailable.
            this.cacheCurrentRom(byteArray).then((stored) => {
                if (stored)
                    this.refreshRomLibrary();
            });
            this.updateGameBootProgress(
                'Starting emulator…', 94,
                'Initializing the N64 core and graphics plugins.');
            Module.callMain(['custom.v64']);
            this.findInDatabase();
            this.configureEmulator();
            this.rivetsData.beforeEmulatorStarted = false;
            this.showEmulatorCanvas();
            this.showToast = Module.cwrap('neil_toast_message', null, ['string']);
            this.toggleFPSModule = Module.cwrap('toggleFPS', null, ['number']);
            this.setMouseMode = Module.cwrap(
                'neil_set_mouse_mode', null, ['number']);
            this.setMouseSensitivity = Module.cwrap(
                'neil_set_mouse_sensitivity', null, ['number']);
            this.sendMobileControls = Module.cwrap('neil_send_mobile_controls', null, ['string','string','string']);
            this.setRemainingAudio = Module.cwrap('neil_set_buffer_remaining', null, ['number']);
            this.setDoubleSpeed = Module.cwrap('neil_set_double_speed', null, ['number']);
            this.setAudioOutputEnabled = Module.cwrap(
                'neil_set_audio_output_enabled', null, ['number']);
            this.updateAudioOutputEnabled();
            this.netplay.onEmulatorLoaded();
            this.updateRomLoad('Ready', 100);
            this.endRomLoad();
            return true;
        } catch (error) {
            console.error('ROM load failed', error);
            this.failRomLoad(
                'Could not start ' + (this.rom_display_name ||
                    this.rom_name || 'the game') + ': ' +
                (error && error.message ? error.message : String(error)));
            return false;
        }
    }

    async writeAssets(){

        let file = 'assets.zip';
        let responseText = await this.downloadFile(file);
        console.log(file,responseText.length);
        FS.writeFile(
            file, // file name
            responseText
        );
    }

    async downloadFile(url) {
        return new Promise(function (resolve, reject) {
            var oReq = new XMLHttpRequest();
            oReq.open("GET", url, true);
            oReq.responseType = "arraybuffer";
            oReq.onload = function (oEvent) {
                var arrayBuffer = oReq.response;
                var byteArray = new Uint8Array(arrayBuffer);
                resolve(byteArray);
            };
            oReq.onerror = function(){
                reject({
                    status: oReq.status,
                    statusText: oReq.statusText
                });
            }
            oReq.send();
        });
    }

    async initAudio() {

        if (!this.audioInited)
        {
            this.audioInited = true;
            this.audioContext = new AudioContext({
                latencyHint: 'interactive',
                sampleRate: 44100, //this number has to match what's in gui.cpp
            });
            this.gainNode = this.audioContext.createGain();
            this.applyAudioGain();
            this.gainNode.connect(this.audioContext.destination);
    
            //point at where the emulator is storing the audio buffer
            this.audioBufferResampled = new Int16Array(Module.HEAP16.buffer,Module._neilGetSoundBufferResampledAddress(),64000);
    
            this.audioWritePosition = 0;
            this.audioReadPosition = 0;
            this.audioBackOffCounter = 0;
            this.audioThreadLock = false;
    
    
            //emulator is synced to the OnAudioProcess event because it's way
            //more accurate than emscripten_set_main_loop or RAF
            //and the old method was having constant emulator slowdown swings
            //so the audio suffered as a result
            this.pcmPlayer = this.audioContext.createScriptProcessor(AUDIOBUFFSIZE, 2, 2);
            this.pcmPlayer.onaudioprocess = this.AudioProcessRecurring.bind(this);
            this.pcmPlayer.connect(this.gainNode);
        }

    }

    hasEnoughSamples(){

        let readPositionTemp = this.audioReadPosition;
        let enoughSamples = true;
        for (let sample = 0; sample < AUDIOBUFFSIZE; sample++)
        {
            if (this.audioWritePosition != readPositionTemp) {
                readPositionTemp += 2;

                //wrap back around within the ring buffer
                if (readPositionTemp == 64000) {
                    readPositionTemp = 0;
                }
            }
            else {
                enoughSamples = false;
            }
        }

        return enoughSamples;
    }

    //this method keeps getting called when it needs more audio
    //data to play so we just keep streaming it from the emulator
    AudioProcessRecurring(audioProcessingEvent){

        // Audio-synced play advances the core here instead of in preMainLoop.
        if (this.soloPaused) {
            audioProcessingEvent.outputBuffer.getChannelData(0).fill(0);
            audioProcessingEvent.outputBuffer.getChannelData(1).fill(0);
            return;
        }

        //I think this method is thread safe but just in case
        if (this.audioThreadLock || this.rivetsData.beforeEmulatorStarted)
        {
            // console.log('audio thread dupe');
            return;
        }
        
        this.audioThreadLock = true;



        var sampleRate = audioProcessingEvent.outputBuffer.sampleRate;
        let outputBuffer = audioProcessingEvent.outputBuffer;
        let outputData1 = outputBuffer.getChannelData(0);
        let outputData2 = outputBuffer.getChannelData(1);

        if (this.rivetsData.disableAudioSync)
        {
            this.audioWritePosition = Module._neilGetAudioWritePosition();
        }
        else
        {
            Module._runMainLoop();

            this.audioWritePosition = Module._neilGetAudioWritePosition();
    
    
            if (!this.hasEnoughSamples())
            {
                Module._runMainLoop();
            }

            this.audioWritePosition = Module._neilGetAudioWritePosition();
        }

        // Muting is also a lightweight performance mode when animation-frame
        // pacing is active: native output resampling is disabled and the
        // browser discards queued samples. N64 audio timing still runs, so
        // save states and netplay stay safe.
        if (this.normalizedVolume(this.rivetsData.volume) === 0) {
            outputData1.fill(0);
            outputData2.fill(0);
            this.audioReadPosition = this.audioWritePosition;
            if (this.setRemainingAudio)
                this.setRemainingAudio(0);
            this.audioThreadLock = false;
            return;
        }

    

        // if (!this.hasEnoughSamples())
        //     console.log('not enough samples');

        // console.log('Write: ' + this.audioWritePosition + ' Read: ' + this.audioReadPosition);

        let hadSkip = false;


        //the bytes are arranged L,R,L,R,etc.... for each speaker
        for (let sample = 0; sample < AUDIOBUFFSIZE; sample++) {

            if (this.audioWritePosition != this.audioReadPosition) {
                outputData1[sample] = (this.audioBufferResampled[this.audioReadPosition] / 32768);
                outputData2[sample] = (this.audioBufferResampled[this.audioReadPosition + 1] / 32768);

                this.audioReadPosition += 2;

                //wrap back around within the ring buffer
                if (this.audioReadPosition == 64000) {
                    this.audioReadPosition = 0;
                }
            }
            else {
                //if there's nothing to play then just play silence
                outputData1[sample] = 0;
                outputData2[sample] = 0;

                //if we caught up on samples then back off
                //for 2 frames to buffer some audio
                // if (this.audioBackOffCounter == 0) {
                //     this.audioBackOffCounter = 2;
                // }

                hadSkip = true;

            }

        }

        
        if (hadSkip)
            this.rivetsData.audioSkipCount++;

        //calculate remaining audio in buffer
        const audioBufferRemaining =
            (this.audioWritePosition - this.audioReadPosition + 64000) %
            64000;

        this.setRemainingAudio(audioBufferRemaining);
        //myClass.showToast("Buffer: " + audioBufferRemaining);
        
        this.audioThreadLock = false;

    }

    beforeRun(){
        //add any overriding logic here before the emulator starts
    }

    afterRun(){
        //add any overriding logic here after the emulator starts
    }

    WriteConfigFile()
    {
        let configString = "";

        //gamepad
        configString += this.rivetsData.inputController.KeyMappings.Joy_Mapping_Up + "\r\n";
        configString += this.rivetsData.inputController.KeyMappings.Joy_Mapping_Down + "\r\n";
        configString += this.rivetsData.inputController.KeyMappings.Joy_Mapping_Left + "\r\n";
        configString += this.rivetsData.inputController.KeyMappings.Joy_Mapping_Right + "\r\n";
        configString += this.rivetsData.inputController.KeyMappings.Joy_Mapping_Action_A + "\r\n";
        configString += this.rivetsData.inputController.KeyMappings.Joy_Mapping_Action_B + "\r\n";
        configString += this.rivetsData.inputController.KeyMappings.Joy_Mapping_Action_Start + "\r\n";
        configString += this.rivetsData.inputController.KeyMappings.Joy_Mapping_Action_Z + "\r\n";
        configString += this.rivetsData.inputController.KeyMappings.Joy_Mapping_Action_L + "\r\n";
        configString += this.rivetsData.inputController.KeyMappings.Joy_Mapping_Action_R + "\r\n";
        configString += this.rivetsData.inputController.KeyMappings.Joy_Mapping_Menu + "\r\n";
        configString += this.rivetsData.inputController.KeyMappings.Joy_Mapping_Action_CLEFT + "\r\n";
        configString += this.rivetsData.inputController.KeyMappings.Joy_Mapping_Action_CRIGHT + "\r\n";
        configString += this.rivetsData.inputController.KeyMappings.Joy_Mapping_Action_CUP + "\r\n";
        configString += this.rivetsData.inputController.KeyMappings.Joy_Mapping_Action_CDOWN + "\r\n";

        //keyboard
        configString += this.rivetsData.inputController.KeyMappings.Mapping_Left + "\r\n";
        configString += this.rivetsData.inputController.KeyMappings.Mapping_Right + "\r\n";
        configString += this.rivetsData.inputController.KeyMappings.Mapping_Up + "\r\n";
        configString += this.rivetsData.inputController.KeyMappings.Mapping_Down + "\r\n";
        configString += this.rivetsData.inputController.KeyMappings.Mapping_Action_Start + "\r\n";
        configString += this.rivetsData.inputController.KeyMappings.Mapping_Action_CUP + "\r\n";
        configString += this.rivetsData.inputController.KeyMappings.Mapping_Action_CDOWN + "\r\n";
        configString += this.rivetsData.inputController.KeyMappings.Mapping_Action_CLEFT + "\r\n";
        configString += this.rivetsData.inputController.KeyMappings.Mapping_Action_CRIGHT + "\r\n";
        configString += this.rivetsData.inputController.KeyMappings.Mapping_Action_Z + "\r\n";
        configString += this.rivetsData.inputController.KeyMappings.Mapping_Action_L + "\r\n";
        configString += this.rivetsData.inputController.KeyMappings.Mapping_Action_R + "\r\n";
        configString += this.rivetsData.inputController.KeyMappings.Mapping_Action_B + "\r\n";
        configString += this.rivetsData.inputController.KeyMappings.Mapping_Action_A + "\r\n";
        configString += this.rivetsData.inputController.KeyMappings.Mapping_Menu + "\r\n";
        configString += this.rivetsData.inputController.KeyMappings.Mapping_Action_Analog_Up + "\r\n";
        configString += this.rivetsData.inputController.KeyMappings.Mapping_Action_Analog_Down + "\r\n";
        configString += this.rivetsData.inputController.KeyMappings.Mapping_Action_Analog_Left + "\r\n";
        configString += this.rivetsData.inputController.KeyMappings.Mapping_Action_Analog_Right + "\r\n";

        //load save files
        if (this.eepData == null) configString += "0" + "\r\n"; else configString += "1" + "\r\n";
        if (this.sraData == null) configString += "0" + "\r\n"; else configString += "1" + "\r\n";
        if (this.flaData == null) configString += "0" + "\r\n"; else configString += "1" + "\r\n";

        //show FPS
        if (this.rivetsData.showFPS) configString += "1" + "\r\n"; else configString += "0" + "\r\n";

        //swap sticks
        if (this.rivetsData.swapSticks) configString += "1" + "\r\n"; else configString += "0" + "\r\n";

        //disable audio sync
        if (this.rivetsData.disableAudioSync) configString += "1" + "\r\n"; else configString += "0" + "\r\n";

        //invert player Y axis
        if (this.rivetsData.invert2P) configString += "1" + "\r\n"; else configString += "0" + "\r\n";
        if (this.rivetsData.invert3P) configString += "1" + "\r\n"; else configString += "0" + "\r\n";
        if (this.rivetsData.invert4P) configString += "1" + "\r\n"; else configString += "0" + "\r\n";

        //mobile mode
        if (this.rivetsData.settingMobile == 'ForceMobile') this.mobileMode = true;
        if (this.rivetsData.settingMobile == 'ForceDesktop') this.mobileMode = false;
        if (this.mobileMode) configString += "1" + "\r\n"; else configString += "0" + "\r\n";
    
        //angrylion software renderer
        if (this.rivetsData.forceAngry) configString += "1" + "\r\n"; else configString += "0" + "\r\n";

        //mouse mode
        if (this.rivetsData.mouseMode) configString += "1" + "\r\n"; else configString += "0" + "\r\n";

        //use vbo
        if (this.iosMode || this.rivetsData.useVBO) configString += "1" + "\r\n"; else configString += "0" + "\r\n";

        //rice plugin
        if (this.rivetsData.ricePlugin) configString += "1" + "\r\n"; else configString += "0" + "\r\n";

        //mouse sensitivity percentage
        configString += this.normalizedMouseSensitivity(
            this.rivetsData.mouseSensitivity) + "\r\n";

        FS.writeFile('config.txt',configString);

        //write cheats
        let cheatString = '';
        this.rivetsData.cheats.forEach(cheat => {
            if (cheat.active)
            {
                cheatString += cheat.address + "\r\n" + cheat.value + "\r\n";
            }
        });
        
        FS.writeFile('cheat.txt',cheatString);

        //we don't allow double speed when doing audio sync
        if (!this.rivetsData.disableAudioSync)
        {
            this.rivetsData.showDoubleSpeed = false;
        }

    }


    uploadBrowse() {
        this.initAudio();
        document.getElementById('file-upload').click();
    }

    requestRomLoad() {
        if (this.netplay && this.netplay.transport) {
            if (this.netplay.role !== 'host') {
                toastr.error('Only the room host can change the game.');
                return;
            }
        }
        document.getElementById('file-upload').click();
    }

    showRomLibrary() {
        document.getElementById('romLibrary').showModal();
        this.refreshRomLibrary();
    }

    hideRomLibrary() {
        document.getElementById('romLibrary').close();
    }

    showEmulatorCanvas() {
        this.activeRomName = this.rom_name;
        const title = this.netplay.displayGameName().replace(/_+/g, ' ');
        for (const element of document.querySelectorAll('[data-focus-title]'))
            element.textContent = title;
        $('#canvasDiv').show();
        document.body.classList.add('focus-playing');
        this.syncSoloPlayback(false);
    }

    uploadEepBrowse() {
        document.getElementById('file-upload-eep').click();
    }
    uploadSraBrowse() {
        document.getElementById('file-upload-sra').click();
    }
    uploadFlaBrowse() {
        document.getElementById('file-upload-fla').click();
    }

    uploadEep(event) {
        var file = event.currentTarget.files[0];
        console.log(file);
        myClass.rivetsData.eepName = 'File Ready';
        var reader = new FileReader();
        reader.onprogress = function (e) {
            console.log('loaded: ' + e.loaded);
        };
        reader.onload = function (e) {
            console.log('finished loading');
            var byteArray = new Uint8Array(this.result);
            myClass.eepData = byteArray;

            FS.writeFile(
                "game.eep", // file name
                byteArray
            );
        }
        reader.readAsArrayBuffer(file);
    }
    uploadSra(event) {
        var file = event.currentTarget.files[0];
        console.log(file);
        myClass.rivetsData.sraName = 'File Ready';
        var reader = new FileReader();
        reader.onprogress = function (e) {
            console.log('loaded: ' + e.loaded);
        };
        reader.onload = function (e) {
            console.log('finished loading');
            var byteArray = new Uint8Array(this.result);
            myClass.sraData = byteArray;

            FS.writeFile(
                "game.sra", // file name
                byteArray
            );
        }
        reader.readAsArrayBuffer(file);
    }
    uploadFla(event) {
        var file = event.currentTarget.files[0];
        console.log(file);
        myClass.rivetsData.flaName = 'File Ready';
        var reader = new FileReader();
        reader.onprogress = function (e) {
            console.log('loaded: ' + e.loaded);
        };
        reader.onload = function (e) {
            console.log('finished loading');
            var byteArray = new Uint8Array(this.result);
            myClass.flaData = byteArray;

            FS.writeFile(
                "game.fla", // file name
                byteArray
            );
        }
        reader.readAsArrayBuffer(file);
    }

    uploadRom(event) {
        var file = event.currentTarget.files[0];
        if (!file || !myClass.beginRomLoad('Reading ' + file.name + '…'))
            return;
        myClass.rom_name = file.name;
        myClass.rom_display_name =
            file.name.replace(/\.(zip|z64|n64|v64)$/i, '');
        myClass.romSource = 'custom';
        myClass.romSourceUrl = '';
        myClass.romShareable = true;
        console.log(file);
        var reader = new FileReader();
        reader.onprogress = function (e) {
            const progress = e.lengthComputable ?
                5 + (e.loaded / e.total) * 45 : 25;
            myClass.updateRomLoad('Reading ' + file.name + '…', progress);
        };
        reader.onload = function (e) {
            console.log('finished loading');
            var byteArray = new Uint8Array(this.result);
            if (myClass.netplay && myClass.netplay.transport)
                myClass.netplay.changeRoomRom(byteArray, file.name);
            else
                myClass.LoadEmulator(byteArray);
        }
        reader.onerror = function () {
            myClass.failRomLoad('Could not read ' + file.name + '.');
        };
        reader.readAsArrayBuffer(file);
        event.currentTarget.value = '';
    }

    async initModule(){
        console.log('module initialized');
        myClass.rivetsData.moduleInitializing = false;
        myClass.refreshRomLibrary();
        //myClass.loadFiles();
    }

    waitForModuleReady(timeoutMs) {
        const timeout = Number.isFinite(timeoutMs) ? timeoutMs : 30000;
        const started = Date.now();
        return new Promise((resolve, reject) => {
            const check = () => {
                const runtimeReady =
                    !this.rivetsData.moduleInitializing &&
                    typeof Module !== 'undefined' &&
                    Module.calledRun && Module.asm;
                if (runtimeReady) {
                    resolve();
                    return;
                }
                if (Date.now() - started >= timeout) {
                    reject(new Error(
                        'The emulator runtime did not initialize within ' +
                        Math.ceil(timeout / 1000) + ' seconds.'));
                    return;
                }
                setTimeout(check, 50);
            };
            check();
        });
    }

    //not being used currently
    async loadFiles(){
        let files = ["shader_vert.hlsl", "shader_frag.hlsl"];

        for (let i = 0; i < files.length; i++) {
            let file = files[i];
            let responseText = await $.ajax({
                url: file,
                beforeSend: function (xhr) {
                    xhr.overrideMimeType("text/plain; charset=x-user-defined");
                }
            });
            console.log(file,responseText.length);
            FS.writeFile(
                file, // file name
                responseText
            );
        }
    }

    //DRAG AND DROP ROM
    setupDragDropRom(){
        let dropArea = document.getElementById('dropArea');

        dropArea.addEventListener('dragenter', this.preventDefaults, false);
        dropArea.addEventListener('dragover', this.preventDefaults, false);
        dropArea.addEventListener('dragleave', this.preventDefaults, false);
        dropArea.addEventListener('drop', this.preventDefaults, false);
        
        dropArea.addEventListener('dragenter', this.dragDropHighlight, false);
        dropArea.addEventListener('dragover', this.dragDropHighlight, false);
        dropArea.addEventListener('dragleave', this.dragDropUnHighlight, false);
        dropArea.addEventListener('drop', this.dragDropUnHighlight, false);

        dropArea.addEventListener('drop', this.handleDrop, false);

    }

    preventDefaults(e){
        e.preventDefault();
        e.stopPropagation();
    }

    dragDropHighlight(e){
        e.currentTarget.classList.add('is-dragging');
    }

    dragDropUnHighlight(e){
        e.currentTarget.classList.remove('is-dragging');
    }

    handleDrop(e){
        let dt = e.dataTransfer;
        let files = dt.files;

        var file = files[0];
        if (!file || !myClass.beginRomLoad('Reading ' + file.name + '…'))
            return;
        myClass.rom_name = file.name;
        myClass.rom_display_name =
            file.name.replace(/\.(zip|z64|n64|v64)$/i, '');
        myClass.romSource = 'custom';
        myClass.romSourceUrl = '';
        myClass.romShareable = true;
        console.log(file);
        var reader = new FileReader();
        reader.onprogress = function (e) {
            const progress = e.lengthComputable ?
                5 + (e.loaded / e.total) * 45 : 25;
            myClass.updateRomLoad('Reading ' + file.name + '…', progress);
        };
        reader.onload = function (e) {
            console.log('finished loading');
            var byteArray = new Uint8Array(this.result);
            myClass.LoadEmulator(byteArray);
        }
        reader.onerror = function () {
            myClass.failRomLoad('Could not read ' + file.name + '.');
        };
        reader.readAsArrayBuffer(file);

    }

    extractRomName(name){
        if (name.includes('/'))
        {
            name = name.substr(name.lastIndexOf('/')+1);
        }

        return name;
    }

    loadRomAndSavestate(){
        let selector = document.getElementById('romselect');
        let saveToLoad = document.getElementById('savestateSelect')["value"];

        for (let i=0;i<selector.options.length;i++)
        {
            let romurl = selector.options[i].value;
            let romname = this.extractRomName(romurl);

            if (saveToLoad==romname + '.n64wasm')
            {
                selector.selectedIndex = i; 
                this.loadSavestateAfterBoot = true;
            }
        }

        this.loadRom();
    }

    async loadRom() {
        //get rom url
        const selector = document.getElementById('romselect');
        let romurl = selector["value"];
        const option = selector.options[selector.selectedIndex];
        console.log(romurl);
        this.loadRomFromUrl(
            romurl,
            option ? option.textContent.trim() : this.extractRomName(romurl),
            'catalog');
    }

    loadRomFromUrl(path, displayName, source, loadingAlreadyStarted) {
        const title = displayName || this.extractRomName(path);
        if (this.romLoadInProgress) {
            if (!loadingAlreadyStarted)
                return false;
        } else {
            this.beginRomLoad('Loading ' + title + '…');
        }
        this.rom_name = this.extractRomName(path);
        this.rom_display_name = title;
        this.romSource = source || 'catalog';
        this.romSourceUrl = this.absoluteRomUrl(path);
        this.romShareable = false;
        this.updateRomLoad('Checking this device for ' + title + '…', 10);
        this.getCachedRomBySourceUrl(path).then((cached) => {
            if (cached) {
                this.romSource = 'catalog-cache';
                this.updateRomLoad('Loading ' + title +
                    ' from this device…', 45);
                this.LoadEmulator(cached.bytes);
                return;
            }
            this.load_url(path);
        }).catch((error) => {
            console.warn('ROM cache lookup failed', error);
            this.load_url(path);
        });
        return true;
    }

    load_url(path) {
        console.log('loading ' + path);
        if (!this.romLoadInProgress)
            this.beginRomLoad('Downloading game…');

        var req = new XMLHttpRequest();
        req.open("GET", path);
        req.overrideMimeType("text/plain; charset=x-user-defined");
        req.onerror = () => this.failRomLoad(
            'Could not download the ROM: ' +
            (req.statusText || 'network error'));
        req.responseType = "arraybuffer";
        req.onprogress = function (event) {
            const progress = event.lengthComputable ?
                5 + (event.loaded / event.total) * 45 : 25;
            myClass.updateRomLoad('Downloading game…', progress);
        };

        req.onload = async function () {
            var arrayBuffer = req.response; // Note: not oReq.responseText
            try{
                if (req.status >= 200 && req.status < 300 && arrayBuffer) {
                    var byteArray = new Uint8Array(arrayBuffer);
                    await myClass.LoadEmulator(byteArray);
                }
                else{
                    throw new Error(
                        'HTTP ' + req.status + ' ' + req.statusText);
                }
            }
            catch(error){
                console.log(error);
                myClass.failRomLoad(
                    'Could not download the ROM: ' + error.message);
            }
        };

        req.send();
    }

    

    saveStateLocal(){
        console.log('saveStateLocal');
        Module._neil_serialize();
    }

    saveStateRomKey() {
        return String(this.netplay && this.netplay.romHash ||
            this.rom_name || 'unknown-rom');
    }

    toggleSaveStateManager(forceOpen, mode) {
        const manager = document.getElementById('saveStateManager');
        const open = forceOpen === undefined ? !manager.open : !!forceOpen;
        if (!open) {
            manager.close();
            return;
        }
        const create = document.getElementById('saveStateCreate');
        if (create)
            create.hidden = mode === 'load' ||
                !!this.rivetsData.beforeEmulatorStarted;
        const title = document.getElementById('saveStateManagerTitle');
        if (title)
            title.textContent = mode === 'save' ? 'Save state' : 'Load state';
        if (!manager.open)
            manager.showModal();
        this.refreshManagedSaveStates();
        if (mode === 'save' && !this.rivetsData.beforeEmulatorStarted)
            document.getElementById('saveStateName').focus();
    }

    openSaveStateManager(mode) {
        this.toggleSaveStateManager(true, mode === 'save' ? 'save' : 'load');
    }

    saveManagedState() {
        if (this.rivetsData.beforeEmulatorStarted)
            return;
        const input = document.getElementById('saveStateName');
        const supplied = String(input.value || '').trim();
        this.pendingManagedStateName = (supplied ||
            new Date().toLocaleString()).slice(0, 40);
        input.value = '';
        Module._neil_serialize();
    }

    stateUploadBlocked() {
        if (this.rivetsData.beforeEmulatorStarted || this.romLoadInProgress)
            return 'Start the matching game to upload a save state.';
        if (this.netplay.transport && this.netplay.role !== 'host')
            return 'Only the host can upload or load a state during netplay.';
        return '';
    }

    async uploadManagedSaveState(file) {
        const upload = document.getElementById('saveStateUpload');
        const status = document.getElementById('saveStateStatus');
        if (upload.disabled)
            return;
        upload.disabled = true;
        status.removeAttribute('data-error');
        status.textContent = 'Checking save state…';
        try {
            const romKey = this.saveStateRomKey();
            const blocked = this.stateUploadBlocked();
            if (blocked)
                throw new Error(blocked);
            const state = await SaveStateFile.read(file, Module._netplay_get_state_size());
            if (this.stateUploadBlocked() || this.saveStateRomKey() !== romKey)
                throw new Error('The game changed. Choose the file again.');

            // Compare against the core's normalized ROM ID without loading the file.
            if (!Module._netplay_serialize_state())
                throw new Error('The emulator is busy. Try again in a moment.');
            const id = Module._netplay_get_state_buffer() + 12;
            if (new TextDecoder().decode(Module.HEAPU8.subarray(id, id + 32)) !== state.romId)
                throw new Error('This state belongs to a different game or ROM version.');

            const supplied = document.getElementById('saveStateName').value.trim();
            const name = supplied || file.name.replace(/\.(n64wasm|gz)$/i, '')
                .replace(/^.*? - /, '');
            await this.storeManagedSaveState(state.bytes, name);
            document.getElementById('saveStateName').value = '';
            status.textContent = 'State added to this device. Select Load to play it.';
        } catch (error) {
            status.setAttribute('data-error', '');
            status.textContent = error.message || 'Could not import the save state.';
        } finally {
            upload.disabled = !!this.stateUploadBlocked();
        }
    }

    async storeManagedSaveState(bytes, name) {
        const romKey = this.saveStateRomKey();
        const key = 'savestate:' + romKey + ':' + Date.now() + ':' +
            Math.random().toString(36).slice(2, 8);
        const record = {
            kind: 'savestate',
            romKey: romKey,
            romHash: this.netplay && this.netplay.romHash || '',
            romFileName: this.rom_name || 'game.z64',
            romSourceUrl: this.romSourceUrl || '',
            romShareable: !!this.romShareable,
            romName: this.rom_display_name || this.rom_name || 'Game',
            name: String(name || 'Save state').slice(0, 40),
            createdAt: Date.now(),
            bytes: bytes instanceof Uint8Array ? bytes.slice() :
                new Uint8Array(bytes)
        };
        const db = await this.openRomDatabase();
        await new Promise((resolve, reject) => {
            const transaction = db.transaction('N64WASMSTATES', 'readwrite');
            transaction.objectStore('N64WASMSTATES').put(record, key);
            transaction.oncomplete = resolve;
            transaction.onerror = () => reject(transaction.error);
            transaction.onabort = () => reject(transaction.error);
        });
        await this.refreshManagedSaveStates();
        toastr.info('State saved');
    }

    async managedSaveStates(allGames) {
        const db = await this.openRomDatabase();
        const romKey = this.saveStateRomKey();
        return new Promise((resolve, reject) => {
            const states = [];
            const request = db.transaction('N64WASMSTATES', 'readonly')
                .objectStore('N64WASMSTATES').openCursor();
            request.onsuccess = () => {
                const cursor = request.result;
                if (!cursor) {
                    states.sort((left, right) =>
                        right.createdAt - left.createdAt);
                    resolve(states);
                    return;
                }
                const value = cursor.value;
                if (value && value.kind === 'savestate' &&
                    (allGames || value.romKey === romKey))
                    states.push(Object.assign({ key: cursor.key }, value));
                cursor.continue();
            };
            request.onerror = () => reject(request.error);
        });
    }

    async refreshManagedSaveStates() {
        const container = document.getElementById('saveStateList');
        const status = document.getElementById('saveStateStatus');
        const blocked = this.stateUploadBlocked();
        document.getElementById('saveStateUpload').disabled = !!blocked;
        status.removeAttribute('data-error');
        status.textContent = blocked || 'Choose a trusted .n64wasm or .gz file. Existing states are kept.';
        while (container.firstChild)
            container.removeChild(container.firstChild);
        try {
            const showAllGames = !!this.rivetsData.beforeEmulatorStarted;
            const states = await this.managedSaveStates(showAllGames);
            if (!states.length) {
                const empty = document.createElement('div');
                empty.className = 'small text-muted py-2';
                empty.textContent = showAllGames ?
                    'No save states on this device.' :
                    'No save states for this game.';
                container.appendChild(empty);
                return;
            }
            for (const state of states) {
                const row = document.createElement('div');
                row.className = 'save-state-row';
                const info = document.createElement('div');
                info.className = 'save-state-row-info';
                const title = document.createElement('strong');
                title.textContent = String(state.name || 'Save state');
                const date = document.createElement('small');
                date.className = 'text-muted';
                date.textContent = (showAllGames ?
                    String(state.romName || 'Game') + ' · ' : '') +
                    new Date(state.createdAt).toLocaleString();
                info.append(title, date);
                const load = document.createElement('button');
                load.className = 'btn btn-sm btn-primary';
                load.textContent = 'Load';
                load.disabled = !!(this.netplay && this.netplay.transport &&
                    this.netplay.role !== 'host');
                if (load.disabled)
                    load.title = 'Only the room host can load a state for everyone.';
                load.addEventListener('click', () => {
                    this.loadManagedSaveState(state.key).catch((error) => {
                        console.error('Could not load save state', error);
                        toastr.error(error && error.message ?
                            error.message : 'Could not load that state');
                    });
                });
                const download = document.createElement('button');
                download.type = 'button';
                download.className = 'btn btn-sm btn-outline-light';
                download.textContent = 'Download';
                download.addEventListener('click', () => {
                    const file = new Blob([state.bytes], { type: 'application/octet-stream' });
                    saveAs(file, SaveStateFile.filename(state.romName, state.name));
                });
                const remove = document.createElement('button');
                remove.className = 'btn btn-sm btn-outline-danger';
                remove.textContent = 'Delete';
                remove.addEventListener('click', () => {
                    if (!window.confirm('Delete this save state?'))
                        return;
                    this.deleteManagedSaveState(state.key).catch((error) => {
                        console.error('Could not delete save state', error);
                        toastr.error('Could not delete that state');
                    });
                });
                const actions = document.createElement('div');
                actions.className = 'save-state-actions';
                actions.append(load, download, remove);
                row.append(info, actions);
                container.appendChild(row);
            }
        } catch (error) {
            container.textContent = 'Browser storage is unavailable.';
        }
    }

    async replaceEmulatorRom(byteArray) {
        try {
            if (this.rom_name.toLocaleLowerCase().endsWith('.zip'))
                throw new Error('Zip format is not supported.');
            this.updateRomLoad('Preparing new game…', 20);
            FS.writeFile('custom.v64', byteArray);
            this.WriteConfigFile();
            this.updateRomLoad('Loading save memory…', 40);
            await this.LoadSram();
            this.updateRomLoad('Verifying ROM…', 60);
            await this.netplay.prepareCompatibility(byteArray);
            await this.cacheCurrentRom(byteArray);
            this.updateRomLoad('Switching game…', 82);
            if (!Module._neil_load_rom())
                throw new Error('The emulator could not switch ROMs.');
            this.netplay.onEmulatorReplaced();
            this.showEmulatorCanvas();
            this.updateGameBootProgress(
                'Game loaded', 100,
                this.netplay && this.netplay.joinProgressActive ?
                    'The ROM is ready; continuing the room handshake.' :
                    'The emulator is ready.');
            this.endRomLoad();
            return true;
        } catch (error) {
            console.error('ROM switch failed', error);
            this.failRomLoad('Could not load the new game: ' +
                (error && error.message ? error.message : String(error)));
            return false;
        }
    }

    async loadManagedSaveState(key) {
        if (this.netplay && this.netplay.transport &&
            this.netplay.role !== 'host')
            throw new Error(
                'Only the room host can load a state for everyone.');
        const db = await this.openRomDatabase();
        const record = await new Promise((resolve, reject) => {
            const request = db.transaction('N64WASMSTATES', 'readonly')
                .objectStore('N64WASMSTATES').get(key);
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
        if (!record || record.kind !== 'savestate' || !record.bytes)
            throw new Error('That save state is invalid.');
        if (this.rivetsData.beforeEmulatorStarted) {
            const romHash = /^[a-f0-9]{64}$/.test(record.romHash || '') ?
                record.romHash :
                (/^[a-f0-9]{64}$/.test(record.romKey || '') ?
                    record.romKey : '');
            const cached = romHash ?
                await this.getCachedRomByHash(romHash) : null;
            if (!cached) {
                throw new Error(
                    'The ROM for this state is no longer cached. Load that ROM once, then open the state again.');
            }
            if (!this.beginRomLoad(
                'Loading ' + (record.romName || cached.displayName ||
                    'saved game') + '…'))
                throw new Error('Another ROM load is already in progress.');
            this.pendingManagedState = {
                bytes: new Uint8Array(record.bytes),
                name: String(record.name || 'Save state')
            };
            this.rom_name = cached.fileName || record.romFileName ||
                (record.romName || 'game') + '.z64';
            this.rom_display_name = cached.displayName ||
                record.romName || 'Saved game';
            this.romSource = 'browser-cache';
            this.romSourceUrl = cached.sourceUrl ||
                record.romSourceUrl || '';
            this.romShareable = !!cached.shareable;
            this.toggleSaveStateManager(false);
            const loaded = await this.LoadEmulator(cached.bytes);
            if (!loaded)
                this.pendingManagedState = null;
            return;
        }
        if (record.romKey !== this.saveStateRomKey())
            throw new Error('Save state does not belong to this game.');
        FS.writeFile('/savestate.gz', new Uint8Array(record.bytes));
        if (!Module._neil_unserialize())
            throw new Error('The emulator could not load that state.');
        if (this.netplay && this.netplay.transport &&
            !this.netplay.synchronizeManagedState())
            throw new Error(
                'The state loaded locally but could not be synchronized to the room.');
        this.toggleSaveStateManager(false);
        toastr.info(this.netplay && this.netplay.transport ?
            'State loaded for the room' : 'State loaded');
    }

    applyPendingManagedState() {
        const pending = this.pendingManagedState;
        if (!pending)
            return;
        this.pendingManagedState = null;
        try {
            FS.writeFile('/savestate.gz', pending.bytes);
            if (!Module._neil_unserialize())
                throw new Error('The emulator rejected the save state.');
            this.toggleSaveStateManager(false);
            toastr.info((pending.name || 'Save state') + ' loaded', undefined, { escapeHtml: true });
        } catch (error) {
            console.error('Could not apply startup save state', error);
            toastr.error('The game started, but the save state could not be loaded.');
        }
    }

    async deleteManagedSaveState(key) {
        const db = await this.openRomDatabase();
        await new Promise((resolve, reject) => {
            const transaction = db.transaction('N64WASMSTATES', 'readwrite');
            transaction.objectStore('N64WASMSTATES').delete(key);
            transaction.oncomplete = resolve;
            transaction.onerror = () => reject(transaction.error);
        });
        await this.refreshManagedSaveStates();
    }

    loadStateLocal(){
        console.log('loadStateLocal');
        myClass.loadFromDatabase();
    }

    getIndexedDB() {
        const factory = window.indexedDB;
        if (!factory)
            throw new Error('IndexedDB is unavailable');
        return factory;
    }

    openRomDatabase() {
        // Accessing the factory or opening the database can throw before
        // IndexedDB returns a request. Don't cache a failed attempt.
        let request;
        try {
            const factory = this.getIndexedDB();
            if (this.romDbPromise)
                return this.romDbPromise;
            request = factory.open('N64WASMDB', 3);
        } catch (error) {
            return Promise.reject(error);
        }

        this.romDbPromise = new Promise((resolve, reject) => {
            request.onupgradeneeded = (event) => {
                const db = event.target.result;
                if (!db.objectStoreNames.contains('N64WASMSTATES'))
                    db.createObjectStore(
                        'N64WASMSTATES', { autoIncrement: true });
                let romStore;
                if (!db.objectStoreNames.contains('N64WASMROMS')) {
                    romStore = db.createObjectStore(
                        'N64WASMROMS', { keyPath: 'hash' });
                } else {
                    romStore = event.target.transaction.objectStore(
                        'N64WASMROMS');
                }
                if (!romStore.indexNames.contains('sourceUrl'))
                    romStore.createIndex('sourceUrl', 'sourceUrl',
                        { unique: false });
                if (!db.objectStoreNames.contains('N64WASMROMLIBRARY'))
                    db.createObjectStore(
                        'N64WASMROMLIBRARY', { keyPath: 'hash' });
            };
            request.onsuccess = (event) => {
                const db = event.target.result;
                db.onversionchange = () => db.close();
                resolve(db);
            };
            request.onerror = () => {
                this.romDbPromise = null;
                reject(request.error ||
                    new Error('Could not open browser storage'));
            };
            request.onblocked = () => console.warn(
                'ROM cache upgrade is blocked by another open tab');
        });
        return this.romDbPromise;
    }

    romCacheWithTimeout(operation, milliseconds) {
        const timeoutMs = milliseconds || 2000;
        let timer = null;
        return Promise.race([
            operation,
            new Promise((resolve) =>
                timer = setTimeout(() => resolve(null), timeoutMs))
        ]).catch((error) => {
            console.warn('Browser ROM cache unavailable', error);
            return null;
        }).finally(() => clearTimeout(timer));
    }

    requestPersistentRomStorage() {
        if (this.romStorageRequested)
            return;
        this.romStorageRequested = true;
        if (navigator.storage &&
            typeof navigator.storage.persist === 'function') {
            navigator.storage.persist().catch(() => {
                // The normal best-effort IndexedDB cache still works.
            });
        }
    }

    absoluteRomUrl(path) {
        try {
            return new URL(path, window.location.href).toString();
        } catch (error) {
            return String(path || '');
        }
    }

    getCachedRomByHash(hash) {
        if (!hash)
            return Promise.resolve(null);
        const operation = this.openRomDatabase().then((db) =>
            new Promise((resolve, reject) => {
                const request = db.transaction(
                    'N64WASMROMS', 'readonly')
                    .objectStore('N64WASMROMS').get(hash);
                request.onsuccess = () => {
                    const record = request.result;
                    if (!record || !record.bytes) {
                        resolve(null);
                        return;
                    }
                    record.bytes = record.bytes instanceof Uint8Array ?
                        record.bytes : new Uint8Array(record.bytes);
                    resolve(record);
                };
                request.onerror = () => reject(request.error);
            }));
        return this.romCacheWithTimeout(operation);
    }

    getCachedRomBySourceUrl(path) {
        const sourceUrl = this.absoluteRomUrl(path);
        if (!sourceUrl)
            return Promise.resolve(null);
        const operation = this.openRomDatabase().then((db) =>
            new Promise((resolve, reject) => {
                let newest = null;
                const request = db.transaction(
                    'N64WASMROMS', 'readonly')
                    .objectStore('N64WASMROMS')
                    .index('sourceUrl').openCursor(sourceUrl);
                request.onsuccess = () => {
                    const cursor = request.result;
                    if (cursor) {
                        if (!newest ||
                            Number(cursor.value.updatedAt) >
                                Number(newest.updatedAt))
                            newest = cursor.value;
                        cursor.continue();
                        return;
                    }
                    if (newest && newest.bytes &&
                        !(newest.bytes instanceof Uint8Array))
                        newest.bytes = new Uint8Array(newest.bytes);
                    resolve(newest);
                };
                request.onerror = () => reject(request.error);
            }));
        return this.romCacheWithTimeout(operation);
    }

    hasCachedRomHash(hash) {
        if (!hash)
            return Promise.resolve(false);
        const operation = this.openRomDatabase().then((db) =>
            new Promise((resolve, reject) => {
                const request = db.transaction(
                    'N64WASMROMS', 'readonly')
                    .objectStore('N64WASMROMS').count(hash);
                request.onsuccess = () => resolve(request.result > 0);
                request.onerror = () => reject(request.error);
            }));
        return this.romCacheWithTimeout(operation).then(Boolean);
    }

    cacheCurrentRom(bytes) {
        const hash = this.netplay && this.netplay.romHash;
        if (!hash || !bytes)
            return Promise.resolve(false);
        const byteArray = bytes instanceof Uint8Array ?
            bytes : new Uint8Array(bytes);
        const buffer = byteArray.byteOffset === 0 &&
            byteArray.byteLength === byteArray.buffer.byteLength ?
                byteArray.buffer : byteArray.slice().buffer;
        const record = {
            hash: hash,
            fileName: this.rom_name ||
                (this.rom_display_name || 'game') + '.z64',
            displayName: this.rom_display_name ||
                this.rom_name || 'Game',
            sourceUrl: this.romSourceUrl || '',
            shareable: this.romSource === 'custom' ||
                !!this.romShareable,
            bytes: buffer,
            size: byteArray.byteLength,
            updatedAt: Date.now()
        };
        const metadata = this.romLibraryMetadata(record);
        const operation = this.openRomDatabase().then((db) =>
            new Promise((resolve, reject) => {
                const transaction = db.transaction(
                    ['N64WASMROMS', 'N64WASMROMLIBRARY'], 'readwrite');
                transaction.objectStore('N64WASMROMS').put(record);
                transaction.objectStore('N64WASMROMLIBRARY').put(metadata);
                transaction.oncomplete = () => resolve(true);
                transaction.onerror = () => reject(transaction.error);
                transaction.onabort = () => reject(transaction.error);
            }));
        return this.romCacheWithTimeout(operation, 5000).then((stored) => {
            if (!stored)
                console.warn(
                    'The ROM is running but could not be cached locally.');
            return !!stored;
        });
    }

    romLibraryMetadata(record) {
        return {
            hash: String(record.hash || ''),
            fileName: String(record.fileName || 'game.z64'),
            displayName: String(record.displayName ||
                record.fileName || 'Game'),
            sourceUrl: String(record.sourceUrl || ''),
            shareable: !!record.shareable,
            size: Math.max(0, Number(record.size) ||
                (record.bytes && record.bytes.byteLength) || 0),
            updatedAt: Number(record.updatedAt) || Date.now()
        };
    }

    listCachedRoms() {
        return this.openRomDatabase().then((db) =>
            new Promise((resolve, reject) => {
                const request = db.transaction(
                    'N64WASMROMLIBRARY', 'readonly')
                    .objectStore('N64WASMROMLIBRARY').getAll();
                request.onsuccess = () => resolve((request.result || [])
                    .sort((left, right) =>
                        Number(right.updatedAt) - Number(left.updatedAt)));
                request.onerror = () => reject(request.error);
            })).then((records) => records.length ? records :
                this.backfillRomLibrary());
    }

    backfillRomLibrary() {
        return this.openRomDatabase().then((db) =>
            new Promise((resolve, reject) => {
                const records = [];
                const request = db.transaction('N64WASMROMS', 'readonly')
                    .objectStore('N64WASMROMS').openCursor();
                request.onsuccess = () => {
                    const cursor = request.result;
                    if (!cursor) {
                        resolve(records);
                        return;
                    }
                    records.push(this.romLibraryMetadata(cursor.value));
                    cursor.continue();
                };
                request.onerror = () => reject(request.error);
            })).then(async (records) => {
                if (!records.length)
                    return records;
                const db = await this.openRomDatabase();
                await new Promise((resolve, reject) => {
                    const transaction = db.transaction(
                        'N64WASMROMLIBRARY', 'readwrite');
                    const store = transaction.objectStore(
                        'N64WASMROMLIBRARY');
                    for (const record of records)
                        store.put(record);
                    transaction.oncomplete = resolve;
                    transaction.onerror = () => reject(transaction.error);
                    transaction.onabort = () => reject(transaction.error);
                });
                return records.sort((left, right) =>
                    Number(right.updatedAt) - Number(left.updatedAt));
            });
    }

    formatRomSize(bytes) {
        const size = Math.max(0, Number(bytes) || 0);
        if (size < 1024 * 1024)
            return Math.max(1, Math.round(size / 1024)) + ' KiB';
        return (size / (1024 * 1024)).toFixed(1) + ' MiB';
    }

    async refreshRomLibrary() {
        const list = document.getElementById('romLibraryList');
        const status = document.getElementById('romLibraryStatus');
        if (!list || !status)
            return;
        try {
            const records = await this.listCachedRoms();
            const guestInRoom = !!(this.netplay && this.netplay.transport &&
                this.netplay.role !== 'host');
            list.replaceChildren();
            status.textContent = records.length ? records.length + ' saved' +
                (guestInRoom ? ' · host controls game' : '') :
                'Ready for your ROMs';
            if (!records.length) {
                const empty = document.createElement('div');
                empty.className = 'rom-library-empty';
                empty.textContent =
                    'ROMs you open will be saved here for faster future loads.';
                list.appendChild(empty);
                return;
            }
            for (const record of records) {
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'rom-library-game';
                button.dataset.cachedRomHash = record.hash;
                button.disabled = !!this.rivetsData.moduleInitializing ||
                    this.romLoadInProgress || guestInRoom;
                button.title = guestInRoom ?
                    'Only the room host can change the game' :
                    'Load ' + record.displayName + ' from this device';
                const icon = document.createElement('span');
                icon.className = 'material-icons';
                icon.textContent = 'sports_esports';
                const copy = document.createElement('span');
                copy.className = 'rom-library-game-copy';
                const name = document.createElement('strong');
                name.textContent = record.displayName;
                const detail = document.createElement('small');
                detail.textContent = this.formatRomSize(record.size) +
                    ' · on this device';
                copy.append(name, detail);
                button.append(icon, copy);
                list.appendChild(button);
            }
        } catch (error) {
            console.warn('Could not display the ROM library', error);
            list.replaceChildren();
            const empty = document.createElement('div');
            empty.className = 'rom-library-empty';
            empty.textContent =
                'Browser storage is unavailable; use the upload button.';
            list.appendChild(empty);
            status.textContent = 'Storage unavailable';
        }
    }

    async loadCachedRom(hash) {
        if (this.romLoadInProgress || this.rivetsData.moduleInitializing)
            return;
        if (this.netplay && this.netplay.transport &&
            this.netplay.role !== 'host') {
            toastr.error('Only the room host can change the game.');
            return;
        }
        const cached = await this.getCachedRomByHash(hash);
        if (!cached) {
            toastr.error('That ROM is no longer available on this device.');
            this.refreshRomLibrary();
            return;
        }
        if (!this.beginRomLoad(
            'Loading ' + (cached.displayName || cached.fileName) + '…'))
            return;
        this.rom_name = cached.fileName || 'game.z64';
        this.rom_display_name = cached.displayName || this.rom_name;
        this.romSource = 'browser-cache';
        this.romSourceUrl = cached.sourceUrl || '';
        this.romShareable = !!cached.shareable;
        this.updateRomLoad(
            'Loading ' + this.rom_display_name + ' from this device…', 45,
            this.formatRomSize(cached.bytes.byteLength) +
                ' read from persistent browser storage.');
        if (this.netplay && this.netplay.transport)
            await this.netplay.changeRoomRom(cached.bytes, this.rom_name);
        else
            await this.LoadEmulator(cached.bytes);
    }

    createDB() {
        this.openRomDatabase().then((db) => {
            this.dblist = [];
            const romStore = db.transaction(
                'N64WASMSTATES', 'readonly')
                .objectStore('N64WASMSTATES');
            romStore.openCursor().onsuccess = (event) => {
                const cursor = event.target.result;
                if (cursor) {
                    this.dblist.push(cursor.key.toString());
                    cursor.continue();
                }
            };
        }).catch((error) => {
            console.warn('Browser save database unavailable', error);
        });
    }

    openSaveDatabase(onSuccess, onError) {
        let request;
        try {
            request = this.getIndexedDB().open('N64WASMDB');
        } catch (error) {
            onError(error);
            return;
        }
        request.onsuccess = () => onSuccess(request.result);
        request.onerror = () => onError(request.error);
    }

    findInDatabase() {
        this.rivetsData.noLocalSave = true;
        this.openSaveDatabase((db) => {
            var romStore = db.transaction("N64WASMSTATES", "readwrite").objectStore("N64WASMSTATES");
            try {
                romStore.openCursor().onsuccess = function (ev) {
                    var cursor = ev.target.result;
                    if (cursor) {
                        let rom = cursor.key.toString();
                        if (myClass.rom_name == rom)
                        {
                            myClass.rivetsData.noLocalSave = false;
                        }
                        cursor.continue();
                    }
                }

            } catch (error) {
                console.log('error reading keys');
                console.log(error);
            }
        }, (error) => console.warn('Browser save database unavailable', error));
    }

    async LoadSram() {
        const game = this.rom_name;
        return new Promise((resolve, reject) => {
            this.openSaveDatabase((db) => {
                const romStore = db.transaction('N64WASMSTATES', 'readwrite')
                    .objectStore('N64WASMSTATES');
                const rom = romStore.get(game + '.sram');
                rom.onsuccess = () => {
                    if (rom.result) {
                        FS.writeFile('/game.savememory', rom.result);
                    } else if (FS.analyzePath('/game.savememory').exists) {
                        // MEMFS survives a ROM switch, even for a fresh game.
                        FS.unlink('/game.savememory');
                    }
                    resolve();
                };
                rom.onerror = () => reject();
            }, reject);
        });
    }

    SaveSram(game, data) {
        game = game || this.activeRomName || this.rom_name;
        data = data || FS.readFile('/game.savememory');

        return new Promise((resolve) => {
            this.openSaveDatabase((db) => {
                var romStore = db.transaction("N64WASMSTATES", "readwrite").objectStore("N64WASMSTATES");
                var addRequest = romStore.put(data, game + '.sram');
                addRequest.onsuccess = function () {
                    console.log('sram added');
                    resolve(true);
                };
                addRequest.onerror = function (event) {
                    console.log('error adding sram');
                    console.log(event);
                    resolve(false);
                };
            }, (error) => {
                console.log('error opening SRAM database');
                console.log(error);
                resolve(false);
            });
        });
    }

    saveToDatabase(data) {
        const game = this.rom_name;
        const failed = (error) => {
            console.log('error adding data');
            console.log(error);
            toastr.error('Could not save state');
        };
        this.openSaveDatabase((db) => {
            const transaction = db.transaction('N64WASMSTATES', 'readwrite');
            transaction.objectStore('N64WASMSTATES').put(data, game);
            transaction.oncomplete = () => {
                if (this.rom_name === game)
                    this.rivetsData.noLocalSave = false;
                toastr.info('State Saved');
                this.showToast('State Saved');
            };
            transaction.onabort = () => failed(transaction.error);
        }, failed);
    }

    loadFromDatabase() {
        this.openSaveDatabase((db) => {
            var romStore = db.transaction("N64WASMSTATES", "readwrite").objectStore("N64WASMSTATES");
            var rom = romStore.get(myClass.rom_name);
            rom.onsuccess = function (event) {
                let byteArray = rom.result; //Uint8Array
                FS.writeFile('/savestate.gz',byteArray);
                Module._neil_unserialize();

            };
            rom.onerror = function (event) {
                toastr.error('error getting rom from store');
            }
        }, () => toastr.error('error loading from db'));
    }


    clearDatabase() {

        var request = indexedDB.deleteDatabase('N64WASMDB');
        request.onerror = function (event) {
            console.log("Error deleting database.");
            toastr.error("Error deleting database");
        };

        request.onsuccess = function (event) {
            console.log("Database deleted successfully");
            toastr.error("Database deleted successfully");
        };

    }
    

    exportEep(){
        Module._neil_export_eep();
    }
    ExportEepEvent()
    {
        console.log('js eep event');

        let filearray = FS.readFile("/game.eep");   
        var file = new File([filearray], "game.eep", {type: "text/plain; charset=x-user-defined"});
        saveAs(file);
    }
    exportSra(){
        Module._neil_export_sra();
    }
    ExportSraEvent()
    {
        console.log('js sra event');

        let filearray = FS.readFile("/game.sra");   
        var file = new File([filearray], "game.sra", {type: "text/plain; charset=x-user-defined"});
        saveAs(file);
    }
    exportFla(){
        Module._neil_export_fla();
    }
    ExportFlaEvent()
    {
        console.log('js fla event');

        let filearray = FS.readFile("/game.fla");   
        var file = new File([filearray], "game.fla", {type: "text/plain; charset=x-user-defined"});
        saveAs(file);
    }

    //when it returns from emscripten
    SaveStateEvent()
    {
        myClass.hideMobileMenu();

        console.log('js savestate event');
        let compressed = FS.readFile('/savestate.gz'); //this is a Uint8Array

        if (myClass.pendingManagedStateName) {
            const name = myClass.pendingManagedStateName;
            myClass.pendingManagedStateName = '';
            myClass.storeManagedSaveState(compressed, name).catch((error) => {
                console.error('Could not store save state', error);
                toastr.error('Could not save state');
            });
            return;
        }

        //use local db
        if (!myClass.rivetsData.loggedIn)
        {
            myClass.saveToDatabase(compressed);
            return;
        }


        var xhr = new XMLHttpRequest;
        xhr.open("POST", this.rivetsData.settings.CLOUDSAVEURL + "/SendStaveState?name=" + this.rom_name + '.n64wasm' + 
            "&password=" + this.rivetsData.password + "&emulator=n64", true);
        xhr.send(compressed);

        xhr.onreadystatechange = function() {
            try{
                if (xhr.readyState === 4) {
                    let result = xhr.response;
                    if (result=="\"Success\""){
                        myClass.rivetsData.noCloudSave = false;
                        toastr.info("Cloud State Saved");
                        myClass.showToast("Cloud State Saved");
                    }else{
                        toastr.error('Error Saving Cloud Save');
                    }
                }
            }
            catch(error){
                console.log(error);
                toastr.error('Error Loading Cloud Save');
            }
            
        }
    }

    saveCloud(){
        Module._neil_serialize();
    }

    loadCloud(){

        myClass.hideMobileMenu();

        //use local db
        if (!myClass.rivetsData.loggedIn)
        {
            myClass.loadFromDatabase();
            return;
        }

        var oReq = new XMLHttpRequest();
        oReq.open("GET", this.rivetsData.settings.CLOUDSAVEURL + "/LoadStaveState?name=" + this.rom_name + '.n64wasm' +
         "&password=" + this.rivetsData.password, true);
        oReq.responseType = "arraybuffer";

        oReq.onload = function (oEvent) {
            var arrayBuffer = oReq.response; // Note: not oReq.responseText
            try{
                if (arrayBuffer) {
                    var byteArray = new Uint8Array(arrayBuffer);
                    FS.writeFile('/savestate.gz',byteArray);
                    Module._neil_unserialize();
                }
                else{
                    toastr.error('Error Loading Cloud Save');
                }
            }
            catch(error){
                console.log(error);
                toastr.error('Error Loading Cloud Save');
            }
            
        };

        oReq.send(null);
    }

    fullscreen() {
        try {
            let el = document.getElementById('canvas');

            window["myApp"].rivetsData.hadFullscreen = true;

            if (el.requestFullscreen) {
                el.requestFullscreen();
            }
            else if (el.webkitRequestFullScreen) {
                el.webkitRequestFullScreen();
            }
            else {
                el.mozRequestFullScreen();
            }
        } catch (error) 
        { 
            console.log('full screen failed');
        }
    }

    zoomEmulator(change) {
        this.zoomLevel = Math.max(.5, Math.min(1, this.zoomLevel + change));
        document.getElementById('canvasDiv').style.setProperty(
            '--emulator-size', (this.zoomLevel * 100) + '%');
        document.getElementById('focusZoomIn').disabled = this.zoomLevel === 1;
        document.getElementById('focusZoomOut').disabled = this.zoomLevel === .5;
    }

    zoomIn() {
        this.zoomEmulator(.25);
    }

    zoomOut() {
        this.zoomEmulator(-.25);
    }

    configureEmulator(){
        if (this.mobileMode)
        {
            this.setupMobileMode();
        }


        if (this.rivetsData.password)
            this.loginSilent();

        if (!this.canvasMouseCaptureBound) {
            document.getElementById('canvasDiv').addEventListener("click", this.canvasClick.bind(this));
            this.canvasMouseCaptureBound = true;
        }
    }

    canvasClick(){
        if (!this.rivetsData.mouseMode)
            return;
        let isPointerCurrentlyLocked = document.pointerLockElement;
        if (!isPointerCurrentlyLocked)
            this.captureMouse();
    }

    captureMouse(){
        let canvas = document.getElementById('canvas');

        //mouse capture
        canvas.requestPointerLock = canvas.requestPointerLock ||
        canvas.mozRequestPointerLock;

        canvas.requestPointerLock()
    }

    setupMobileMode() {


        $("#btnHideMenu").show();
        let halfWidth = (window.innerWidth / 2) - 35;
        document.getElementById("menuDiv").style.left = halfWidth + "px";

        this.rivetsData.inputController.setupMobileControls('divTouchSurface');

        // document.getElementById('body').style['background-color'] = 'white';

        $("#mobileDiv").show();
        $("#applicationShell").hide();
        $("#maindiv").hide();
        $("#middleDiv").hide();
        $('#canvas').appendTo("#mobileCanvas");

        document.getElementById('maindiv').classList.remove('container');

        //fixes the small gap between canvas and mobile buttons
        document.getElementById('canvas').style.display = 'block';

        //scroll back to top
        try {
            document.body.scrollTop = 0; // For Safari
            document.documentElement.scrollTop = 0; // For Chrome, Firefox, IE and Opera
        } catch (error) { }
    }

    hideMobileMenu() {
        if (this.mobileMode && !this.soloPaused)
        {
            $("#mobileButtons").hide();
            $('#menuDiv').show();
        }
    }

    setFromLocalStorage(localStorageName, rivetsName){
        if (localStorage.getItem(localStorageName))
        {
            if (localStorage.getItem(localStorageName)=="true")
                this.rivetsData[rivetsName] = true;
            else if (localStorage.getItem(localStorageName)=="false")
                this.rivetsData[rivetsName] = false;
            else
                this.rivetsData[rivetsName] = localStorage.getItem(localStorageName);
        }
    }

    normalizedMouseSensitivity(value) {
        const parsed = Math.round(Number(value));
        if (!Number.isFinite(parsed))
            return 100;
        return Math.max(25, Math.min(300, parsed));
    }

    normalizedVolume(value) {
        const parsed = Math.round(Number(value));
        if (!Number.isFinite(parsed))
            return 50;
        return Math.max(0, Math.min(100, parsed));
    }

    setVolumeImmediately(value) {
        const volume = this.normalizedVolume(value);
        this.rivetsData.volume = volume;
        this.rivetsData.volumeTemp = volume;
        localStorage.setItem('n64wasm-volume', String(volume));
        this.applyAudioGain();
        this.updateAudioOutputEnabled();
    }

    applyAudioGain() {
        if (this.gainNode) {
            const gain = this.soloPaused ? 0 :
                this.normalizedVolume(this.rivetsData.volume) / 100;
            if (this.audioContext && this.gainNode.gain.setValueAtTime)
                this.gainNode.gain.setValueAtTime(
                    gain, this.audioContext.currentTime);
            else
                this.gainNode.gain.value = gain;
        }
    }

    updateAudioOutputEnabled() {
        if (this.setAudioOutputEnabled)
            this.setAudioOutputEnabled(
                this.normalizedVolume(this.rivetsData.volume) > 0 ||
                !this.rivetsData.disableAudioSync ? 1 : 0);
    }

    setMouseModeImmediately(enabled) {
        const active = !!enabled;
        this.rivetsData.mouseMode = active;
        this.rivetsData.mouseModeTemp = active;
        localStorage.setItem('n64wasm-mouseMode', active ? 'true' : 'false');
        if (this.setMouseMode)
            this.setMouseMode(active ? 1 : 0);
        if (!active && document.pointerLockElement &&
            document.exitPointerLock)
            document.exitPointerLock();
    }

    setArrowAnalogImmediately(enabled) {
        localStorage.setItem(
            'n64wasm-netplay-arrow-analog', enabled ? 'true' : 'false');
    }

    setDiagnosticsImmediately(enabled) {
        const active = !!enabled;
        this.rivetsData.showDiagnostics = active;
        this.rivetsData.showDiagnosticsTemp = active;
        localStorage.setItem(
            'n64wasm-netplay-diagnostics', active ? 'true' : 'false');
        if (this.netplay)
            this.netplay.updatePanel(false, true);
    }

    setToLocalStorage(localStorageName, rivetsName){

        if (typeof(myApp.rivetsData[rivetsName]) == 'boolean')
        {
            if (this.rivetsData[rivetsName])
                localStorage.setItem(localStorageName, 'true');
            else        
                localStorage.setItem(localStorageName, 'false');
        }
        else
        {
            localStorage.setItem(localStorageName, this.rivetsData[rivetsName]);
        }

    }

    retrieveSettings(){
        this.loadCheats();
        this.setFromLocalStorage('n64wasm-showfps','showFPS');
        this.setFromLocalStorage('n64wasm-disableaudiosyncnew','disableAudioSync');
        this.setFromLocalStorage('n64wasm-swapSticks','swapSticks');
        this.setFromLocalStorage('n64wasm-invert2P','invert2P');
        this.setFromLocalStorage('n64wasm-invert3P','invert3P');
        this.setFromLocalStorage('n64wasm-invert4P','invert4P');
        this.setFromLocalStorage('n64wasm-settingMobile','settingMobile');
        this.setFromLocalStorage('n64wasm-mouseMode','mouseMode');
        this.setFromLocalStorage(
            'n64wasm-mouse-sensitivity','mouseSensitivity');
        this.setFromLocalStorage('n64wasm-volume','volume');
        this.setFromLocalStorage(
            'n64wasm-netplay-diagnostics','showDiagnostics');
        this.setFromLocalStorage('n64wasm-forceAngry','forceAngry');
        this.setFromLocalStorage('n64wasm-ricePlugin','ricePlugin');
        this.setFromLocalStorage('n64wasm-useVBO','useVBO');
        this.setFromLocalStorage('n64wasm-darkMode','darkMode');
        if (this.netplay)
            this.netplay.updatePanel(false, true);

    }

    saveOptions(){

        this.rivetsData.showFPS = this.rivetsData.showFPSTemp;
        this.rivetsData.swapSticks = this.rivetsData.swapSticksTemp;
        this.rivetsData.mouseMode = this.rivetsData.mouseModeTemp;
        this.rivetsData.mouseSensitivity = this.normalizedMouseSensitivity(
            this.rivetsData.mouseSensitivityTemp);
        this.rivetsData.volume = this.normalizedVolume(
            this.rivetsData.volumeTemp);
        this.rivetsData.showDiagnostics =
            !!this.rivetsData.showDiagnosticsTemp;
        this.rivetsData.invert2P = this.rivetsData.invert2PTemp;
        this.rivetsData.invert3P = this.rivetsData.invert3PTemp;
        this.rivetsData.invert4P = this.rivetsData.invert4PTemp;
        this.rivetsData.disableAudioSync = this.rivetsData.disableAudioSyncTemp;
        this.rivetsData.settingMobile = this.rivetsData.settingMobileTemp;
        this.rivetsData.forceAngry = this.rivetsData.pluginTemp == 'angry';
        this.rivetsData.ricePlugin = this.rivetsData.pluginTemp == 'rice';
        this.rivetsData.useVBO = this.rivetsData.useVBOTemp;
        this.rivetsData.darkMode = this.rivetsData.darkModeTemp;

        if (this.toggleFPSModule)
            this.toggleFPSModule(this.rivetsData.showFPS ? 1 : 0);
        if (this.setMouseMode)
            this.setMouseMode(this.rivetsData.mouseMode ? 1 : 0);
        if (this.setMouseSensitivity)
            this.setMouseSensitivity(this.rivetsData.mouseSensitivity);
        this.setVolumeImmediately(this.rivetsData.volume);

        this.setToLocalStorage('n64wasm-showfps','showFPS');
        this.setToLocalStorage('n64wasm-disableaudiosyncnew','disableAudioSync');
        this.setToLocalStorage('n64wasm-swapSticks','swapSticks');
        this.setToLocalStorage('n64wasm-mouseMode','mouseMode');
        this.setToLocalStorage(
            'n64wasm-mouse-sensitivity','mouseSensitivity');
        this.setToLocalStorage('n64wasm-volume','volume');
        this.setToLocalStorage(
            'n64wasm-netplay-diagnostics','showDiagnostics');
        this.setToLocalStorage('n64wasm-invert2P','invert2P');
        this.setToLocalStorage('n64wasm-invert3P','invert3P');
        this.setToLocalStorage('n64wasm-invert4P','invert4P');
        this.setToLocalStorage('n64wasm-settingMobile','settingMobile');
        this.setToLocalStorage('n64wasm-forceAngry','forceAngry');
        this.setToLocalStorage('n64wasm-ricePlugin','ricePlugin');
        this.setToLocalStorage('n64wasm-useVBO','useVBO');
        this.setToLocalStorage('n64wasm-darkMode','darkMode');

    }


    showRemapModal() {

        const title = document.getElementById('buttonsModalTitle');
        if (title)
            title.textContent = 'Remap Keys';

        this.rivetsData.remapPlayer1 = true;
        this.rivetsData.remapOptions = false;
        this.rivetsData.remapGameshark = false;

        this.rivetsData.showFPSTemp = this.rivetsData.showFPS;
        this.rivetsData.swapSticksTemp = this.rivetsData.swapSticks;
        this.rivetsData.mouseModeTemp = this.rivetsData.mouseMode;
        this.rivetsData.mouseSensitivityTemp =
            this.normalizedMouseSensitivity(this.rivetsData.mouseSensitivity);
        this.rivetsData.volumeTemp =
            this.normalizedVolume(this.rivetsData.volume);
        this.rivetsData.showDiagnosticsTemp =
            !!this.rivetsData.showDiagnostics;
        this.rivetsData.invert2PTemp = this.rivetsData.invert2P;
        this.rivetsData.invert3PTemp = this.rivetsData.invert3P;
        this.rivetsData.invert4PTemp = this.rivetsData.invert4P;
        this.rivetsData.disableAudioSyncTemp = this.rivetsData.disableAudioSync;
        this.rivetsData.settingMobileTemp = this.rivetsData.settingMobile;
        this.rivetsData.pluginTemp = 'glide';
        if (this.rivetsData.forceAngry) this.rivetsData.pluginTemp = 'angry';
        if (this.rivetsData.ricePlugin) this.rivetsData.pluginTemp = 'rice';
        this.rivetsData.useVBOTemp = this.rivetsData.useVBO;
        this.rivetsData.darkModeTemp = this.rivetsData.darkMode;

        //start input loop
        if (!this.rivetsData.inputLoopStarted)
        {
            this.rivetsData.inputLoopStarted = true;
            this.rivetsData.inputController.setupGamePad();
            setTimeout(() => {
                myClass.inputLoop();
            }, 100);
        }
        
        if (this.rivetsData.inputController.Gamepad_Process_Axis)
            this.rivetsData.chkUseJoypad = true;
        this.rivetsData.remappings = JSON.parse(JSON.stringify(this.rivetsData.inputController.KeyMappings));
        this.rivetsData.remapWait = false;
        $("#buttonsModal").modal();
    }

    showSettingsModal() {
        this.showRemapModal();
        this.swapRemap('options');
        const title = document.getElementById('buttonsModalTitle');
        if (title)
            title.textContent = 'Settings';
    }

    addCheat(){
        let cheat = {
            name: this.rivetsData.cheatName.trim(),
            address: this.rivetsData.cheatAddress.trim(),
            value: this.rivetsData.cheatValue.trim(),
            active: true
        }

        this.rivetsData.cheats.push(cheat);
        this.rivetsData.cheatName = '';
        this.rivetsData.cheatAddress = '';
        this.rivetsData.cheatValue = '';

        this.saveCheats();
    }

    loadCheats(){
        try
        {
            let cheats = JSON.parse(localStorage.getItem('n64wasm-cheats'));
            for(let i = 0; i < cheats.length; i++)
            {
                let cheat = cheats[i];
                if (cheat.name && cheat.address && cheat.value)
                {
                    this.rivetsData.cheats.push(cheat);
                }
            }
        }catch(err){}
    }

    saveCheats(){
        localStorage.setItem('n64wasm-cheats',JSON.stringify(this.rivetsData.cheats));
    }

    deleteCheat(cheat){
        this.rivetsData.cheats = this.rivetsData.cheats.filter((a)=>{ return a.name != cheat.name; });
        this.saveCheats();
    }

    swapRemap(id){
        if (id=='options')
        {
            this.rivetsData.remapPlayer1 = false;
            this.rivetsData.remapOptions = true;
            this.rivetsData.remapGameshark = false;
        }
        if (id=='player1')
        {
            this.rivetsData.remapPlayer1 = true;
            this.rivetsData.remapOptions = false;
            this.rivetsData.remapGameshark = false;
        }
        if (id=='gameshark')
        {
            this.rivetsData.remapPlayer1 = false;
            this.rivetsData.remapOptions = false;
            this.rivetsData.remapGameshark = true;
        }
    }
    

    saveRemap() {
        if (this.rivetsData.chkUseJoypad)
            this.rivetsData.inputController.Gamepad_Process_Axis = true;
        else
            this.rivetsData.inputController.Gamepad_Process_Axis = false;

        this.rivetsData.inputController.KeyMappings = JSON.parse(JSON.stringify(this.rivetsData.remappings));
        this.rivetsData.inputController.setGamePadButtons();
        this.saveOptions();
        localStorage.setItem('n64wasm_mappings_v3', JSON.stringify(this.rivetsData.remappings));
        $("#buttonsModal").modal('hide');
    }

    btnRemapKey(keynum) {
        console.log(this);
        this.rivetsData.currKey = keynum;
        this.rivetsData.remapMode = 'Key';
        this.readyRemap();
    }

    btnRemapJoy(joynum) {

        this.rivetsData.currJoy = joynum;
        this.rivetsData.remapMode = 'Button';
        this.readyRemap();
    }

    readyRemap() {
        this.rivetsData.remapWait = true;
        this.rivetsData.inputController.Key_Last = '';
        this.rivetsData.inputController.Joy_Last = null;
        this.rivetsData.inputController.Remap_Check = true;
    }

    restoreDefaultKeymappings(){
        this.rivetsData.remappings = this.rivetsData.inputController.defaultKeymappings();
        this.rivetsData.showFPSTemp = false;
        this.rivetsData.swapSticksTemp = false;
        this.rivetsData.mouseModeTemp = false;
        this.rivetsData.mouseSensitivityTemp = 100;
        this.rivetsData.volumeTemp = 50;
        this.rivetsData.showDiagnosticsTemp = false;
        this.rivetsData.invert2PTemp = false;
        this.rivetsData.invert3PTemp = false;
        this.rivetsData.invert4PTemp = false;
        this.rivetsData.disableAudioSyncTemp = true;
        this.rivetsData.settingMobileTemp = 'Auto';
        this.rivetsData.pluginTemp = 'glide';
        this.rivetsData.useVBOTemp = false;
        this.rivetsData.darkModeTemp = true;
    }

    remapPressed() {
        if (this.rivetsData.remapMode == 'Key') {
            var keyLast = this.rivetsData.inputController.Key_Last;

            //player 1
            if (this.rivetsData.currKey == 1) this.rivetsData.remappings.Mapping_Up = keyLast;
            if (this.rivetsData.currKey == 2) this.rivetsData.remappings.Mapping_Down = keyLast;
            if (this.rivetsData.currKey == 3) this.rivetsData.remappings.Mapping_Left = keyLast;
            if (this.rivetsData.currKey == 4) this.rivetsData.remappings.Mapping_Right = keyLast;
            if (this.rivetsData.currKey == 5) this.rivetsData.remappings.Mapping_Action_A = keyLast;
            if (this.rivetsData.currKey == 6) this.rivetsData.remappings.Mapping_Action_B = keyLast;
            if (this.rivetsData.currKey == 8) this.rivetsData.remappings.Mapping_Action_Start = keyLast;
            if (this.rivetsData.currKey == 9) this.rivetsData.remappings.Mapping_Menu = keyLast;
            if (this.rivetsData.currKey == 10) this.rivetsData.remappings.Mapping_Action_Z = keyLast;
            if (this.rivetsData.currKey == 11) this.rivetsData.remappings.Mapping_Action_L = keyLast;
            if (this.rivetsData.currKey == 12) this.rivetsData.remappings.Mapping_Action_R = keyLast;
            if (this.rivetsData.currKey == 13) this.rivetsData.remappings.Mapping_Action_CUP = keyLast;
            if (this.rivetsData.currKey == 14) this.rivetsData.remappings.Mapping_Action_CDOWN = keyLast;
            if (this.rivetsData.currKey == 15) this.rivetsData.remappings.Mapping_Action_CLEFT = keyLast;
            if (this.rivetsData.currKey == 16) this.rivetsData.remappings.Mapping_Action_CRIGHT = keyLast;
            if (this.rivetsData.currKey == 17) this.rivetsData.remappings.Mapping_Action_Analog_Up = keyLast;
            if (this.rivetsData.currKey == 18) this.rivetsData.remappings.Mapping_Action_Analog_Down = keyLast;
            if (this.rivetsData.currKey == 19) this.rivetsData.remappings.Mapping_Action_Analog_Left = keyLast;
            if (this.rivetsData.currKey == 20) this.rivetsData.remappings.Mapping_Action_Analog_Right = keyLast;

        }
        if (this.rivetsData.remapMode == 'Button') {
            var joyLast = this.rivetsData.inputController.Joy_Last;
            if (this.rivetsData.currJoy == 1) this.rivetsData.remappings.Joy_Mapping_Up = joyLast;
            if (this.rivetsData.currJoy == 2) this.rivetsData.remappings.Joy_Mapping_Down = joyLast;
            if (this.rivetsData.currJoy == 3) this.rivetsData.remappings.Joy_Mapping_Left = joyLast;
            if (this.rivetsData.currJoy == 4) this.rivetsData.remappings.Joy_Mapping_Right = joyLast;
            if (this.rivetsData.currJoy == 5) this.rivetsData.remappings.Joy_Mapping_Action_A = joyLast;
            if (this.rivetsData.currJoy == 6) this.rivetsData.remappings.Joy_Mapping_Action_B = joyLast;
            if (this.rivetsData.currJoy == 8) this.rivetsData.remappings.Joy_Mapping_Action_Start = joyLast;
            if (this.rivetsData.currJoy == 9) this.rivetsData.remappings.Joy_Mapping_Menu = joyLast;
            if (this.rivetsData.currJoy == 10) this.rivetsData.remappings.Joy_Mapping_Action_Z = joyLast;
            if (this.rivetsData.currJoy == 11) this.rivetsData.remappings.Joy_Mapping_Action_L = joyLast;
            if (this.rivetsData.currJoy == 12) this.rivetsData.remappings.Joy_Mapping_Action_R = joyLast;
        }
        this.rivetsData.remapWait = false;
    }

    async setupLogin() {
        //prevent submit on enter 
        $('#txtPassword').bind("keypress", function (e) {
            if (e.keyCode == 13) {
                e.preventDefault();
                myClass.loginSubmit();
                return false;
            }
        });

        let pw = localStorage.getItem('n64wasm-password');
        if (pw==null)
            this.rivetsData.password = '';
        else
            this.rivetsData.password = pw;

        if (this.rivetsData.password){
            await this.loginSilent();
        }
            
    }

    loginModal(){
        $("#loginModal").modal();
        this.loginModalOpened = true;
        setTimeout(() => {
            //focus on textbox
            $("#txtPassword").focus();
        }, 500);
    }

    logout(){
        this.rivetsData.loggedIn = false;
        this.rivetsData.password = '';
        localStorage.setItem('n64wasm-password', this.rivetsData.password);
    }

    async loginSubmit(){
        $('#loginModal').modal('hide');
        this.loginModalOpened = false;
        let result = await this.loginToServer();
        if (result=='Success'){
            toastr.success('Logged In');
            localStorage.setItem('n64wasm-password', this.rivetsData.password);
            await this.getSaveStates();
            this.postLoginProcess();            
        }
        else{
            toastr.error('Login Failed');
            this.rivetsData.password = '';
            localStorage.setItem('n64wasm-password', '');
        }
    }

    async loginSilent(){
        if (!this.rivetsData.showLogin)
            return;
        
        let result = await this.loginToServer();
        if (result=='Success'){
            await this.getSaveStates();
            this.postLoginProcess();
        }
    }

    postLoginProcess(){
        //filter by .n64wasm extension and sort by date
        this.rivetsData.n64SaveStates = this.allSaveStates.filter((state)=>{
            return state.Name.endsWith('.n64wasm')
        });
        this.rivetsData.n64SaveStates.forEach(state => {
            state.Date = this.convertCSharpDateTime(state.Date);
        });
        this.rivetsData.n64SaveStates.sort((a,b)=>{ return b.Date.getTime() - a.Date.getTime() });
        this.rivetsData.loggedIn = true;
    }

    convertCSharpDateTime(initialDate) {
        let dateString = initialDate;
        dateString = dateString.substring(0, dateString.indexOf('T'));
        let timeString = initialDate.substr(initialDate.indexOf("T") + 1);
        let dateComponents = dateString.split('-');
        let timeComponents = timeString.split(':');
        let myDate = null;

        myDate = new Date(parseInt(dateComponents[0]), parseInt(dateComponents[1]) - 1, parseInt(dateComponents[2]),
            parseInt(timeComponents[0]), parseInt(timeComponents[1]), parseInt(timeComponents[2]));
        return myDate;
    }

    async loginToServer(){
        let result = await $.get(this.rivetsData.settings.CLOUDSAVEURL + '/Login?password=' + this.rivetsData.password);
        console.log('login result: ' + result);
        return result;
    }

    async getSaveStates(){
        let result = await $.get(this.rivetsData.settings.CLOUDSAVEURL + '/GetSaveStates?password=' + this.rivetsData.password);
        console.log('getSaveStates result: ', result);
        this.allSaveStates = result;
        result.forEach(element => {
            if (element.Name==this.rom_name + ".n64wasm")
                this.rivetsData.noCloudSave = false;
        });
        return result;
    }

    reset(){
        Module._neil_reset();
    }

    localCallback(){
    }
    
    // change mode on click
    listenForDarkModeCheckbox(){
        $(document).on("change", "input[name='darkmode']", function () {
            if (this.checked) {
                document.documentElement.dataset.darkmode = true;
            } else {
                document.documentElement.removeAttribute("data-darkmode");
            }
        });
    }
}
let myClass = new MyClass();
window["myApp"] = myClass; //so that I can reference from EM_ASM

//add any post loading logic to the window object
if (window.postLoad)
{
    window.postLoad();
}

window["Module"] = {
    onRuntimeInitialized: myClass.initModule,
    // Emscripten skips the animation-frame iteration when this returns false.
    preMainLoop: () => !myClass.soloPaused,
    canvas: document.getElementById('canvas'),
    print: (text) => myClass.processPrintStatement(text),
    // printErr: (text) => myClass.print(text)
}

var rando2 = Math.floor(Math.random() * 100000);
var script2 = document.createElement('script');
script2.src = 'input_controller.js?v=' + rando2;
document.getElementsByTagName('head')[0].appendChild(script2);

myClass.listenForDarkModeCheckbox();
