# SPDX-License-Identifier: MIT
import sys, pathlib
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
import pytest
import fluxlogic

WIRING = str(pathlib.Path(__file__).resolve().parents[1] / "wiring.toml")

CFG = {
    "bundle": {"sigrok_exe": "C:/msys64/mingw64/bin/sigrok-cli.exe",
               "driver": "sipeed-slogic-analyzer"},
    "capture": {"samplerate": "4 MHz", "threshold": "1.0", "default_time_ms": 2000},
    "channels": {"D4": "i2c_sda", "D5": "i2c_scl"},
    "profiles": {"i2c": {"signals": ["i2c_sda", "i2c_scl"]}},
    "i2c_devices": {0x69: "CO2 (Sunrise)"},
}


def test_resolve_sigrok_exe_prefers_env(monkeypatch):
    monkeypatch.setenv("FLUXLOGIC_SIGROK", "C:/override/sigrok-cli.exe")
    assert fluxlogic.resolve_sigrok_exe(CFG) == "C:/override/sigrok-cli.exe"


def test_resolve_sigrok_exe_falls_back_to_config(monkeypatch):
    monkeypatch.delenv("FLUXLOGIC_SIGROK", raising=False)
    assert fluxlogic.resolve_sigrok_exe(CFG) == "C:/msys64/mingw64/bin/sigrok-cli.exe"


def test_build_capture_args_maps_profile_signals_to_channels():
    args = fluxlogic.build_capture_args(CFG, profile="i2c",
                                        out_win_path="C:\\Temp\\cap.sr",
                                        time_ms=1500)
    assert "-d" in args and "sipeed-slogic-analyzer" in args
    # channels are the analyzer channel NAMES for the profile's signals
    chan_arg = args[args.index("-C") + 1]
    assert "D4" in chan_arg and "D5" in chan_arg
    assert "-o" in args and "C:\\Temp\\cap.sr" in args
    assert "--time" in args and "1500ms" in args
    # threshold is emitted as its own voltage_threshold -c flag (not comma-joined)
    assert any(a == "voltage_threshold=1.0" for a in args)
    assert any(a == "samplerate=4 MHz" for a in args)


def test_build_decode_args_for_i2c_uses_channel_names():
    args = fluxlogic.build_decode_args(CFG, sr_win_path="C:\\Temp\\cap.sr",
                                       proto="i2c")
    joined = " ".join(args)
    assert "-i" in args and "C:\\Temp\\cap.sr" in args
    # i2c decoder must bind scl/sda to the analyzer channel names from config
    assert "i2c:scl=D5:sda=D4" in joined or "i2c:sda=D4:scl=D5" in joined


def test_win_path_passes_through_windows_paths():
    assert fluxlogic.win_path("C:\\Temp\\cap.sr") == "C:\\Temp\\cap.sr"
    assert fluxlogic.win_path("D:/x/y.sr") == "D:/x/y.sr"


def test_main_no_subcommand_returns_tooling_exit():
    rc = fluxlogic.main(["--config", WIRING])
    assert rc == fluxlogic.EXIT_TOOLING


def test_main_bogus_subcommand_exits_2():
    # argparse rejects an unregistered subcommand with SystemExit(2) == EXIT_TOOLING.
    with pytest.raises(SystemExit) as exc:
        fluxlogic.main(["--config", WIRING, "bogus"])
    assert exc.value.code == 2


def test_cmd_check_all_captures_once(monkeypatch):
    # `check all` must capture ONE combined trace and decode both buses from it,
    # not take two disjoint captures (design: one harness clip, decode subsets).
    cfg = fluxlogic.load_wiring(WIRING)
    calls = {"capture": 0, "profiles": []}

    def fake_capture(cfg, profile, time_ms=None):
        calls["capture"] += 1
        calls["profiles"].append(profile)
        return "C:\\Temp\\all.sr"

    def fake_decode(cfg, path, proto):
        return ""  # empty -> checks fail, but we only assert capture behavior

    monkeypatch.setattr(fluxlogic, "capture", fake_capture)
    monkeypatch.setattr(fluxlogic, "decode", fake_decode)
    fluxlogic._cmd_check(cfg, "all")
    assert calls["capture"] == 1
    assert calls["profiles"] == ["all"]


def test_cmd_check_servo_dispatch(monkeypatch):
    # `check servo` must decode PWM and map the result to EXIT_OK/EXIT_ASSERT.
    cfg = fluxlogic.load_wiring(WIRING)
    pwm_text = "pwm-1: 7.5%\npwm-1: 20.0 ms\npwm-1: 7.5%\npwm-1: 20.0 ms\n"

    monkeypatch.setattr(fluxlogic, "capture", lambda cfg, profile, time_ms=None: "C:\\Temp\\servo.sr")
    monkeypatch.setattr(fluxlogic, "decode", lambda cfg, path, proto: pwm_text)
    assert fluxlogic._cmd_check(cfg, "servo", expect_us=1500) == fluxlogic.EXIT_OK

    monkeypatch.setattr(fluxlogic, "decode", lambda cfg, path, proto: "")
    assert fluxlogic._cmd_check(cfg, "servo") == fluxlogic.EXIT_ASSERT


def test_cmd_check_i2c_only_dispatch(monkeypatch):
    # `check i2c` with only=[0x6A] must pass on a capture showing just 0x6A.
    cfg = fluxlogic.load_wiring(WIRING)
    i2c_text = "i2c-1: Write\ni2c-1: Address write: 6A\ni2c-1: ACK\n"

    monkeypatch.setattr(fluxlogic, "capture", lambda cfg, profile, time_ms=None: "C:\\Temp\\i2c.sr")
    monkeypatch.setattr(fluxlogic, "decode", lambda cfg, path, proto: i2c_text)
    assert fluxlogic._cmd_check(cfg, "i2c", only=[0x6A]) == fluxlogic.EXIT_OK
