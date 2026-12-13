# Fluxbot - CMake Build Configuration

cmake_minimum_required(VERSION 3.20.0)

# Find Zephyr
find_package(Zephyr REQUIRED HINTS $ENV{ZEPHYR_BASE})

project(fluxbot VERSION 0.23.0)

# Include directories
target_include_directories(app PRIVATE
    ${CMAKE_CURRENT_SOURCE_DIR}/include
)

# Source files
target_sources(app PRIVATE
    src/main.c
    src/sensors.c
    src/storage.c
    src/alarm.c
    src/cal_log.c
    src/servo.c
    src/power.c
    src/rtc.c
    src/config.c
    src/cycle.c
    src/ble_service.c
    src/test_cycle.c
    src/ble_advertising.c
    src/ble_transfer.c
)
# CO2 sensor backend — the Senseair Sunrise is the only one (Kconfig FLUXBOT_CO2_SUNRISE)
target_sources_ifdef(CONFIG_FLUXBOT_CO2_SUNRISE app PRIVATE src/co2_sunrise.c)
# Bench shell (debug builds only — see firmware/debug-shell.conf)
target_sources_ifdef(CONFIG_FLUXBOT_BENCH_SHELL app PRIVATE src/bench_shell.c)
# Version info — see firmware/VERSION (consumed by Zephyr's app version system)

