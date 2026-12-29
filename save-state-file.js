'use strict';

// Keep the existing gzip format so downloads also work with local/cloud saves.
const SaveStateFile = {
    filename(game, name) {
        const clean = (text) => String(text).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim();
        return clean(game || 'Game').slice(0, 60) + ' - ' +
            clean(name || 'Save state').slice(0, 40) + '.n64wasm';
    },

    async read(file, stateSize) {
        if (typeof DecompressionStream === 'undefined')
            throw new Error('This browser cannot verify gzip files. Try a newer browser.');
        if (!file.size || file.size > stateSize + 65536)
            throw new Error('Choose a nonempty m64wasm save state under 17 MiB.');

        // Check the entire stream, including the gzip checksum, before storage.
        // The native load path assumes a complete, fixed-size snapshot.
        const bytes = new Uint8Array(await file.arrayBuffer());
        const reader = new Blob([bytes]).stream()
            .pipeThrough(new DecompressionStream('gzip')).getReader();
        const data = new Uint8Array(stateSize);
        let offset = 0;
        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done)
                    break;
                if (offset + value.length > stateSize) {
                    await reader.cancel();
                    throw new Error();
                }
                data.set(value, offset);
                offset += value.length;
            }
        } catch {
            throw new Error('Invalid or damaged gzip save state.');
        }

        // Mupen64Plus v1.0 stores the 32-byte ROM identifier after the version.
        const header = new TextDecoder().decode(data.subarray(0, 44));
        if (offset !== stateSize || !/^M64\+SAVE\x00\x01\x00\x00[A-F0-9]{32}$/.test(header))
            throw new Error('This file is not a compatible m64wasm save state.');

        // savestates.c writes pairs of 32-bit words followed by a terminator.
        // interrupt.c has room for at most 16 scheduled events.
        const queue = new DataView(data.buffer, 16788292);
        for (let i = 0; i <= 16; ++i) {
            const type = queue.getUint32(i * 8, true);
            if (type === 0xffffffff && i > 0)
                return { bytes, romId: header.slice(12) };
            if (!type || type > 0x800 || (type & (type - 1)))
                break;
        }
        throw new Error('The save state has an invalid event queue.');
    }
};

if (typeof module !== 'undefined' && module.exports)
    module.exports = SaveStateFile;
