# Setup: building sigrok-cli with SLogic16U3 support (MSYS2)

The SLogic16U3 driver (`sipeed-slogic-analyzer`) exists only in Sipeed's
`libsigrok` fork. There is **no prebuilt CLI anywhere** — Sipeed ships only
PulseView (GUI), and the mainline sigrok-cli nightly is **statically linked**
(can't load an external Sipeed `libsigrok-4.dll`). So `sigrok-cli` + Sipeed
`libsigrok` + `libsigrokdecode` must be **built from source** for Windows.

This runbook is the procedure that worked. It produces a
dynamically-linked `sigrok-cli.exe` that loads the Sipeed `libsigrok-4.dll`.
The build lives in `msys64\mingw64` under your Windows user folder. `wiring.toml` looks
`sigrok-cli.exe` up on the PATH by default, so set the `FLUXLOGIC_SIGROK` env
var (e.g. in `~/.bashrc`) to
`C:/Users/<you>/msys64/mingw64/bin/sigrok-cli.exe`, or put that full path in
`sigrok_exe`. `capture.sh` reads the same env var.

Everything below runs from WSL via interop (no admin / UAC).

## 1. Install MSYS2 (no UAC)

```bash
# your Windows user folder as a WSL path (run from a Windows cwd, e.g. cd /mnt/c)
WINHOME="$(wslpath "$(cmd.exe /c 'echo %USERPROFILE%' | tr -d '\r')")"

# self-extracting base archive -> %USERPROFILE%\msys64
curl -L -o "$WINHOME/Downloads/msys2-base.sfx.exe" \
  "https://github.com/msys2/msys2-installer/releases/download/nightly-x86_64/msys2-base-x86_64-latest.sfx.exe"
cmd.exe /c "%USERPROFILE%\Downloads\msys2-base.sfx.exe -y -o%USERPROFILE%"

BASH="$WINHOME/msys64/usr/bin/bash.exe"
"$BASH" -lc 'pacman -Syu --noconfirm'   # bootstrap pacman (run from a Windows cwd, e.g. cd "$WINHOME")
```

Invoke `bash.exe` **directly** from WSL (interop runs it). Do NOT wrap it in
`cmd.exe /c "... | tail"` — CMD eats the pipes. Run from a `/mnt/c` cwd to
avoid the "UNC paths not supported" warning.

## 2. Install toolchain + build deps

```bash
"$BASH" -lc 'pacman -S --needed --noconfirm \
  base-devel git autoconf-archive autoconf2.72 \
  autoconf-wrapper automake-wrapper libtool make patch \
  mingw-w64-x86_64-toolchain mingw-w64-x86_64-pkgconf \
  mingw-w64-x86_64-glib2 mingw-w64-x86_64-libzip mingw-w64-x86_64-libusb \
  mingw-w64-x86_64-libserialport mingw-w64-x86_64-python'
```

## 3. Clone sources

```bash
"$BASH" -lc 'mkdir -p ~/sigrok && cd ~/sigrok
  git clone --depth 1 -b slogic-dev https://github.com/sipeed/libsigrok
  git clone --depth 1 https://github.com/sigrokproject/libsigrokdecode
  git clone --depth 1 https://github.com/sigrokproject/sigrok-cli'
```

## 4. Build (order: libsigrok -> libsigrokdecode -> sigrok-cli)

The build env that matters (each component):

```bash
build() { "$BASH" -lc "
  set -e
  export PATH=/mingw64/bin:/usr/bin:/bin              # else gcc/pkgconf not found; keep Windows PATH out
  export ACLOCAL_PATH=/mingw64/share/aclocal:/usr/share/aclocal   # pkg.m4 lives in /mingw64
  export WANT_AUTOCONF=2.72                            # autoconf 2.73 breaks autoreconf (m4_shift3)
  export PKG_CONFIG_PATH=/mingw64/lib/pkgconfig
  cd ~/sigrok/$1
  git clean -xfd -q; ./autogen.sh
  ./configure --prefix=/mingw64 --build=x86_64-w64-mingw32 --host=x86_64-w64-mingw32 $2
  make ${3:-} -j\$(nproc); make install
"; }

# libsigrok: Sipeed driver only; needs -lws2_32 (tcp.c uses Winsock send/recv)
build libsigrok       "--disable-all-drivers --enable-sipeed-slogic-analyzer --disable-bindings" "LIBS=-lws2_32"
build libsigrokdecode ""
build sigrok-cli      "" "LIBS=-lws2_32"
```

### Gotchas (all real, all hit during this build)
- **`--host=x86_64-w64-mingw32` is mandatory.** `uname` reports `MSYS_NT`, so
  without it libtool builds a Cygwin-style `msys-sigrok-4.dll` (depends on
  `msys-2.0.dll`) instead of a native `libsigrok-4.dll`.
- **`WANT_AUTOCONF=2.72`** — autoconf 2.73 fails autoreconf with
  "undefined macro: m4_shift3".
- **`ACLOCAL_PATH` must include `/mingw64/share/aclocal`** — `pkg.m4` is there,
  not in the MSYS `/usr/share/aclocal` that `aclocal` searches by default.
- **Set `PATH=/mingw64/bin:/usr/bin:/bin` explicitly** — the interop login shell
  doesn't put `/mingw64/bin` first, so configure finds "no C compiler".
- **`LIBS=-lws2_32`** for libsigrok and sigrok-cli (Winsock `send`/`recv`).

## 5. Verify

```bash
EXE="$WINHOME/msys64/mingw64/bin/sigrok-cli.exe"
"$EXE" --scan     # -> sipeed-slogic-analyzer - Sipeed SLogic16 U3 ... 16 channels: D0..D15
"$EXE" -d sipeed-slogic-analyzer --show   # samplerates 5..100 MHz; voltage_threshold 0.0-6.0

# end-to-end through the tool (from firmware/):
python3 tools/logic/fluxlogic.py scan
python3 tools/logic/fluxlogic.py show
```

`wiring.toml` is already reconciled from this hardware: driver
`sipeed-slogic-analyzer`, channels `D0..D15`, with the samplerate and
`voltage_threshold` set there. The decoders (i2c/spi/sdcard_spi) and the bundled
Python resolve relative to the exe, so it runs as a bare Windows exe from WSL.

## Note on the bundle home

Point `FLUXLOGIC_SIGROK` at the in-place `msys64/mingw64` tree rather than a copied
bundle: the decoders + libpython resolve
relative to the exe in `mingw64`, and relocating risks breaking that. Keep MSYS2
installed; it is the runtime.
