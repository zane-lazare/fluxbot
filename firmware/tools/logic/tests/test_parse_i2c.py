# SPDX-License-Identifier: MIT
import sys, pathlib
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
import fluxlogic

# REAL sigrok i2c annotation format, captured from the Fluxbot bus
# (driver sipeed-slogic-analyzer, -A i2c=address-read:address-write:ack:nack).
# The bare "Write"/"Read" lines are the r/w-bit annotations; addresses are hex
# with no 0x prefix; data-byte ACKs follow the address ACK. All three addresses
# are verbatim from a live boot capture: RTC 0x68, BME280 0x76, and Sunrise CO2
# 0x6A all ACK at boot (boot-sensor-self-test firmware probes all three). This
# minimal subset reproduces the exact format of /tmp/i2c_real.txt (1304 lines).
I2C_ALL_PRESENT = """\
i2c-1: Write
i2c-1: Address write: 68
i2c-1: ACK
i2c-1: ACK
i2c-1: Read
i2c-1: Address read: 68
i2c-1: ACK
i2c-1: NACK
i2c-1: Write
i2c-1: Address write: 76
i2c-1: ACK
i2c-1: ACK
i2c-1: Read
i2c-1: Address read: 76
i2c-1: ACK
i2c-1: NACK
i2c-1: Write
i2c-1: Address write: 6A
i2c-1: ACK
i2c-1: ACK
i2c-1: Read
i2c-1: Address read: 6A
i2c-1: ACK
i2c-1: NACK
"""

I2C_CO2_MISSING = """\
i2c-1: Write
i2c-1: Address write: 68
i2c-1: ACK
i2c-1: ACK
i2c-1: Write
i2c-1: Address write: 6a
i2c-1: NACK
"""


def test_parse_i2c_extracts_address_rw_and_ack():
    events = fluxlogic.parse_i2c(I2C_ALL_PRESENT)
    pairs = [(e.addr, e.rw, e.ack) for e in events]
    assert (0x68, "write", True) in pairs
    assert (0x76, "write", True) in pairs
    assert (0x6A, "write", True) in pairs
    assert (0x6A, "read", True) in pairs


def test_parse_i2c_marks_nack():
    events = fluxlogic.parse_i2c(I2C_CO2_MISSING)
    co2 = [e for e in events if e.addr == 0x6A]
    assert len(co2) == 1
    assert co2[0].ack is False


def test_parse_i2c_tolerates_crlf_and_0x_prefix():
    text = "i2c-1: Address write: 0x69\r\ni2c-1: ACK\r\n"
    events = fluxlogic.parse_i2c(text)
    assert events == [fluxlogic.I2cEvent(addr=0x69, rw="write", ack=True)]


EXPECTED = {0x6A: "CO2 (Sunrise)", 0x68: "DS3231 RTC", 0x76: "BME280"}


def test_check_i2c_passes_when_all_ack():
    events = fluxlogic.parse_i2c(I2C_ALL_PRESENT)
    result = fluxlogic.check_i2c(events, EXPECTED)
    assert result.ok is True
    assert "0x6A" in result.summary or "all expected" in result.summary.lower()


def test_check_i2c_fails_when_co2_missing():
    events = fluxlogic.parse_i2c(I2C_CO2_MISSING)
    result = fluxlogic.check_i2c(events, EXPECTED)
    assert result.ok is False
    # 0x76 was never on the bus in this fixture -> reported as not seen.
    joined = "\n".join(result.details)
    assert "0x76" in joined
    assert "0x6A" in joined


def test_parse_i2c_does_not_drop_address_without_ack_token():
    # An address whose ACK/NACK line is missing/unrecognized must not vanish
    # when the next address arrives -- it is emitted unconfirmed (ack=False).
    text = "i2c-1: Address write: 69\ni2c-1: Address write: 68\ni2c-1: ACK\n"
    events = fluxlogic.parse_i2c(text)
    addrs = [(e.addr, e.ack) for e in events]
    assert (0x69, False) in addrs   # present, unconfirmed -- not lost
    assert (0x68, True) in addrs


def test_check_i2c_flags_unexpected_ack_as_possible_collision():
    text = "i2c-1: Address write: 50\ni2c-1: ACK\n"
    events = fluxlogic.parse_i2c(text)
    result = fluxlogic.check_i2c(events, EXPECTED)
    joined = "\n".join(result.details)
    assert "0x50" in joined and "collision" in joined.lower()


def test_check_i2c_only_subset_passes_when_others_silent():
    # Exercising ONLY the Sunrise: bus shows just 0x6A traffic.
    events = fluxlogic.parse_i2c("i2c-1: Write\ni2c-1: Address write: 6A\ni2c-1: ACK\n")
    known = {0x6A: "CO2 (Sunrise)", 0x68: "DS3231 RTC", 0x76: "BME280"}
    res = fluxlogic.check_i2c(events, {0x6A: "CO2 (Sunrise)"}, known=known)
    assert res.ok, res.details


def test_check_i2c_only_subset_ignores_other_known_devices():
    # Full-bus capture, but we only asked about the Sunrise: RTC/BME280 ACKs
    # must be reported as ignored, not as collisions, and must not fail.
    events = fluxlogic.parse_i2c(I2C_ALL_PRESENT)
    known = {0x6A: "CO2 (Sunrise)", 0x68: "DS3231 RTC", 0x76: "BME280"}
    res = fluxlogic.check_i2c(events, {0x6A: "CO2 (Sunrise)"}, known=known)
    assert res.ok, res.details
    assert any("ignored" in d for d in res.details)


def test_check_i2c_only_subset_still_fails_when_target_missing():
    events = fluxlogic.parse_i2c("i2c-1: Write\ni2c-1: Address write: 68\ni2c-1: ACK\n")
    known = {0x6A: "CO2 (Sunrise)", 0x68: "DS3231 RTC", 0x76: "BME280"}
    res = fluxlogic.check_i2c(events, {0x6A: "CO2 (Sunrise)"}, known=known)
    assert not res.ok
