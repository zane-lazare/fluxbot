#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Activate the nRF Connect SDK toolchain env for WSL `west build`. The env is NOT auto-sourced
# in this setup, so source this first:  source tools/buildenv.sh
# Mirrors $NCS_TOOLCHAIN/environment.json + ZEPHYR_BASE. NCS_TOOLCHAIN defaults to the first
# toolchain under $HOME/ncs/toolchains; export it (and ZEPHYR_BASE) if yours differ. Build to /tmp
# only (firmware/build/ is Windows-owned). Example:
#   source tools/buildenv.sh
#   west build -b xiao_ble/nrf52840 -d /tmp/fluxbot-build-xiao-rtt --no-sysbuild \
#     <repo>/firmware -- -DEXTRA_CONF_FILE=debug-rtt.conf
: "${NCS_TOOLCHAIN:=$(ls -d "$HOME"/ncs/toolchains/*/ 2>/dev/null | head -1)}"
NCS_TOOLCHAIN="${NCS_TOOLCHAIN%/}"
: "${ZEPHYR_BASE:=$HOME/ncs/v3.2.3/zephyr}"
T="$NCS_TOOLCHAIN"

export PATH="$T/bin:$T/usr/bin:$T/usr/local/bin:$T/opt/bin:$T/opt/nanopb/generator-bin:$T/nrfutil/bin:$T/opt/zephyr-sdk/arm-zephyr-eabi/bin:$T/opt/zephyr-sdk/riscv64-zephyr-elf/bin:$PATH"
export LD_LIBRARY_PATH="$T/lib:$T/lib/x86_64-linux-gnu:$T/usr/local/lib:${LD_LIBRARY_PATH:-}"
export PYTHONHOME="$T/usr/local"
export PYTHONPATH="$T/usr/local/lib/python3.12:$T/usr/local/lib/python3.12/site-packages"
export NRFUTIL_HOME="$T/nrfutil/home"
export ZEPHYR_TOOLCHAIN_VARIANT="zephyr"
export ZEPHYR_SDK_INSTALL_DIR="$T/opt/zephyr-sdk"
export ZEPHYR_BASE
