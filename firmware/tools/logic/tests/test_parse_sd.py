# SPDX-License-Identifier: MIT
import sys, pathlib
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
import fluxlogic

# Documented sigrok sdcard_spi annotation shape: a command line naming CMDn,
# followed by its reply byte(s).
SD_INIT_OK = """\
sdcard_spi-1: CMD0: GO_IDLE_STATE
sdcard_spi-1: R1: 0x01
sdcard_spi-1: CMD8: SEND_IF_COND
sdcard_spi-1: R7: 0x01 0x00 0x00 0x01 0xAA
sdcard_spi-1: CMD55: APP_CMD
sdcard_spi-1: R1: 0x01
sdcard_spi-1: ACMD41: SD_SEND_OP_COND
sdcard_spi-1: R1: 0x00
"""

SD_NO_CARD = """\
sdcard_spi-1: CMD0: GO_IDLE_STATE
sdcard_spi-1: R1: 0xFF
"""


def test_parse_sd_extracts_commands_and_responses():
    events = fluxlogic.parse_sd(SD_INIT_OK)
    cmds = {e.cmd for e in events}
    assert 0 in cmds and 8 in cmds and 41 in cmds
    cmd0 = next(e for e in events if e.cmd == 0)
    assert 0x01 in cmd0.responses


def test_parse_sd_handles_missing_card():
    events = fluxlogic.parse_sd(SD_NO_CARD)
    cmd0 = next(e for e in events if e.cmd == 0)
    assert cmd0.responses == [0xFF]


def test_check_sd_passes_on_full_handshake():
    events = fluxlogic.parse_sd(SD_INIT_OK)
    result = fluxlogic.check_sd(events)
    assert result.ok is True


def test_check_sd_fails_without_idle_response():
    events = fluxlogic.parse_sd(SD_NO_CARD)
    result = fluxlogic.check_sd(events)
    assert result.ok is False
    joined = "\n".join(result.details)
    assert "CMD0" in joined


# Classic failure: CMD0 idle + CMD8 seen, but ACMD41 never completes (stuck at
# 0x01). CMD8's R7 contains 0x00 bytes -- check_sd must NOT be fooled into pass.
SD_STUCK_IN_IDLE = """\
sdcard_spi-1: CMD0: GO_IDLE_STATE
sdcard_spi-1: R1: 0x01
sdcard_spi-1: CMD8: SEND_IF_COND
sdcard_spi-1: R7: 0x01 0x00 0x00 0x01 0xAA
sdcard_spi-1: CMD55: APP_CMD
sdcard_spi-1: R1: 0x01
sdcard_spi-1: ACMD41: SD_SEND_OP_COND
sdcard_spi-1: R1: 0x01
"""


def test_check_sd_fails_when_init_never_completes():
    events = fluxlogic.parse_sd(SD_STUCK_IN_IDLE)
    result = fluxlogic.check_sd(events)
    assert result.ok is False
    joined = "\n".join(result.details)
    assert "ACMD41" in joined or "CMD1" in joined
