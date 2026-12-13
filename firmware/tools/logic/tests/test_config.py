# SPDX-License-Identifier: MIT
import sys, pathlib
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
import fluxlogic

WIRING = str(pathlib.Path(__file__).resolve().parents[1] / "wiring.toml")


def test_load_wiring_reads_signal_map_and_devices():
    cfg = fluxlogic.load_wiring(WIRING)
    assert cfg["channels"]["D4"] == "i2c_sda"
    assert cfg["channels"]["D5"] == "i2c_scl"
    # i2c_devices keys parse to ints from the "0x69" TOML string keys.
    assert cfg["i2c_devices"][0x6A] == "CO2 (Sunrise)"
    assert cfg["i2c_devices"][0x68] == "DS3231 RTC"
    assert cfg["i2c_devices"][0x76] == "BME280"
    assert cfg["profiles"]["i2c"]["signals"] == ["i2c_sda", "i2c_scl"]


def test_load_wiring_channel_name_for_signal():
    cfg = fluxlogic.load_wiring(WIRING)
    assert fluxlogic.channel_for_signal(cfg, "i2c_scl") == "D5"
    assert fluxlogic.channel_for_signal(cfg, "sd_mosi") == "D10"
