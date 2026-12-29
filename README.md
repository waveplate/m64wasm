# <img src="m64-webui/screenshots/m64-mark.svg" alt="" width="40"> m64wasm

A Nintendo 64 emulator for the web. Play solo or online with up to three friends.

**[Play in your browser](https://waveplate.github.io/m64wasm/)** · [Netplay guide](m64-webui/NETPLAY.md) · [Local setup](#local-development) · [Build from source](m64-webui/NETPLAY.md#build)

![Loading Coast Run 64, steering the car, then setting up a four-player WebRTC room](m64-webui/screenshots/m64wasm.gif)

## Playing a game

Drop a `.z64`, `.n64`, or `.v64` file onto the player, or select **Load ROM**. Games aren't included. Once you've opened a game, you can launch it again from **Game library** in the same browser.

Press <kbd>Enter</kbd> for Start, <kbd>D</kbd> for A, and <kbd>S</kbd> for B. Open **Controls** to see or change the keyboard and gamepad mappings. On mobile, use the touch controls.

Open **Save states**, enter a name, and click **Save**. Next time, choose **Load state** on the start screen. If the ROM is no longer cached, open the same file first. Use **Download** to back up a state before clearing site data.

If a game starts with a blank screen, try **Software Renderer** in **Settings**, then reload the ROM. The homebrew demo above, *Coast Run 64*, uses this renderer.

## Netplay

Each browser runs the game locally. Players exchange controller inputs rather than streaming video. The host supplies the starting state and save data, and can resynchronize the room if the emulators drift apart.

A match starts when the second player joins. Select **Pause If Room Not Full** to wait for everyone. Two-player games wait for both players' inputs each frame. With three or four players on current clients, the host can [keep the game running through guest lag](m64-webui/NETPLAY.md#playing-with-a-slow-connection).

### Direct WebRTC

Load a game and open **Netplay**. Select **Direct WebRTC**, set the player count, and click **Host Direct Game**. Use **Copy invite** to send the link privately.

When a guest opens the link, their browser checks for a cached copy of the game. If it can't find one, your browser sends them the ROM directly. Only share games you have permission to distribute.

### Online rooms

If you can't connect directly, try **Online rooms**. You can browse the room list before loading a game. **Load & Join** looks for the ROM in your library, the catalog, or the relay's optional ROM cache.

With a game loaded, **Quick Match** joins a compatible room or creates one. **Create Room** always starts a new room. Use **Hidden** to keep it off the public list or **Do Not Disturb** to approve each new player.

## Local development

The [web client](m64-webui/README.md) includes a prebuilt WebAssembly binary. From the repository root:

```sh
python3 -m http.server 8000 --directory m64-webui/dist
```

Open [localhost:8000](http://localhost:8000). You only need [Emscripten 2.0.7](m64-webui/NETPLAY.md#build) if you're rebuilding the emulator. GitHub Pages serves `m64-webui/dist/` from the `gh-pages` branch.

### Running a relay

Online rooms use `netplay.omegaware.ca` by default. Direct WebRTC doesn't need a room relay. To run the [Rust relay](m64-netplayd/README.md) locally:

```sh
cargo run --locked --release --manifest-path m64-netplayd/Cargo.toml
```

[Configure TLS](m64-netplayd/README.md#webtransport-deployment), then open **Connection settings** in **Netplay**. Enter the endpoint without a scheme in **Netplay server**, for example `netplay.example/netplay`. The client tries WebTransport first and falls back to secure WebSocket.

### Tests

The web client and [reference relay](m64-webui/server/netplay/) use Node.js 24 for tests. The dedicated relay uses Rust.

```sh
npm ci --prefix tools/coverage
npm --prefix m64-webui/server/netplay install --no-package-lock
node --test m64-webui/test/*.test.js \
  m64-webui/server/netplay/netplay-relay.test.js \
  m64-webui/server/netplay/netplay-relay.unit.test.js
cargo test --locked --manifest-path m64-netplayd/Cargo.toml
```

The [WebAssembly workflow](.github/workflows/wasm.yml) runs the web tests and rebuilds the emulator on pull requests and pushes to `main`.

<details>
<summary>Coverage audit</summary>

Run the [coverage workflow](.github/workflows/unit-coverage.yml) manually for all seven targets. To collect web and native coverage locally, install Python 3.12, Clang/LLVM 18, CMake and Ninja, then run:

```sh
export COVERAGE_DIR="$(mktemp -d)"
python3 -m unittest discover -s tools/coverage -p 'test_*.py'
python3 tools/coverage/run.py inventory
python3 tools/coverage/run.py collect web
python3 tools/coverage/run.py collect native
```

`python3 tools/coverage/run.py check` expects reports for web, native, PHP, Rust, ISA, shaders and scripts from the same revision in `$COVERAGE_DIR`. See `summary.md` for uncovered or unmeasured code. Exit status 1 means coverage is incomplete; 2 means evidence is missing or invalid.

</details>

---

Based on [N64Wasm](https://github.com/nbarkhina/N64Wasm) by Neil Barkhina. [Web UI license](m64-webui/LICENSE) · [Daemon license](m64-netplayd/LICENSE)
