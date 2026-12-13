# SPDX-License-Identifier: MIT
import sys, pathlib
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
import fluxlogic

# PROVISIONAL fixture — sigrok 'pwm' decoder annotation shape (duty% and
# period rows). MUST be reconciled against a real servo-hold capture during
# a bench pass, the way the i2c/sd fixtures were. Regexes are deliberately tolerant.
PWM_HOLD_1500US = """\
pwm-1: 7.5%
pwm-1: 20.0 ms
pwm-1: 7.5%
pwm-1: 20.0 ms
pwm-1: 7.5%
pwm-1: 20.0 ms
"""

PWM_SILENT = ""


def test_parse_pwm_extracts_duty_and_period():
    duties, periods_us = fluxlogic.parse_pwm(PWM_HOLD_1500US)
    assert duties == [7.5, 7.5, 7.5]
    assert periods_us == [20000.0, 20000.0, 20000.0]


def test_parse_pwm_unit_conversion():
    duties, periods_us = fluxlogic.parse_pwm(
        "pwm-1: 50%\npwm-1: 1500 us\npwm-1: 0.02 s\npwm-1: 1500 µs\n")
    assert periods_us == [1500.0, 20000.0, 1500.0]


def test_check_servo_pass_at_1500us():
    duties, periods_us = fluxlogic.parse_pwm(PWM_HOLD_1500US)
    res = fluxlogic.check_servo(duties, periods_us, expect_us=1500)
    assert res.ok, res.details


def test_check_servo_fails_on_silence():
    duties, periods_us = fluxlogic.parse_pwm(PWM_SILENT)
    res = fluxlogic.check_servo(duties, periods_us)
    assert not res.ok


def test_check_servo_fails_outside_expect_tolerance():
    duties, periods_us = fluxlogic.parse_pwm(PWM_HOLD_1500US)
    res = fluxlogic.check_servo(duties, periods_us, expect_us=2400)
    assert not res.ok


def test_check_servo_fails_on_wrong_period():
    # 1 kHz carrier is not a servo signal even if the pulse width is plausible
    duties, periods_us = fluxlogic.parse_pwm("pwm-1: 50%\npwm-1: 1.0 ms\n")
    res = fluxlogic.check_servo(duties, periods_us)
    assert not res.ok
