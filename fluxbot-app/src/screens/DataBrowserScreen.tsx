import React, {useCallback, useEffect, useMemo, useState} from 'react';
import {
  FlatList,
  Modal,
  Text,
  TouchableOpacity,
  View,
  StyleSheet,
  Alert,
} from 'react-native';
import Share from 'react-native-share';
import {Buffer} from 'buffer';
import DateTimePicker from '@react-native-community/datetimepicker';
import {format} from 'date-fns';
import {NativeStackScreenProps} from '@react-navigation/native-stack';
import {useFocusEffect} from '@react-navigation/native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';

import {RootStackParamList} from '../navigation/AppNavigator';
import {
  AppSettings,
  CrossDeviceCycleSummary,
  CycleFilter,
  CycleSummary,
  DEFAULT_SETTINGS,
} from '../models/types';
import {
  getAllCyclesFiltered,
  getCyclesFiltered,
  getDevice,
  getCalibrationsForDevices,
  getDistinctDevicesAndSites,
  getSamplesTyped,
} from '../data/database';
import {loadSettings} from '../data/settings';
import {buildCycleCsv, buildMultiCycleCsv, cycleLabels, CycleCsvInput, ExportCalibration} from '../data/csvExport';
import {CycleListItem} from '../components/CycleListItem';
import {CycleMetricChart, TREND_EXCLUDED_EXT} from '../components/CycleMetricChart';
import {CycleTrendView} from './CycleTrendView';
import {FxButton, FxCard, FxScreenHeader, FxSegmented} from '../components/ui';
import {useTheme} from '../theme';

type Props = NativeStackScreenProps<RootStackParamList, 'DataBrowser'>;

type FilterMode = '7d' | '30d' | 'all' | 'custom';
type ViewMode = 'list' | 'trend';
type TrendSubmode = 'metrics' | 'samples';
type Metric = 'flux' | 'slope' | 'r2';

interface DeviceOption {
  deviceId: string;
  siteId: string;
}

type AnyCycle = CycleSummary | CrossDeviceCycleSummary;

function isCrossDeviceCycle(c: AnyCycle): c is CrossDeviceCycleSummary {
  return 'deviceMac' in c;
}

function cycleKey(c: AnyCycle, fallbackMac: string): string {
  const mac = isCrossDeviceCycle(c) ? c.deviceMac : fallbackMac;
  // Row id: cycle numbers repeat across a unit's data files.
  return `${mac}:${c.id}`;
}

// Open-ended custom-range bounds. The DB query is a plain BETWEEN, so a
// missing end becomes an explicit extreme rather than a silent "All".
const RANGE_MIN_SEC = 0;
const RANGE_MAX_SEC = 253402300799; // 9999-12-31T23:59:59Z

function customFromSec(d: Date): number {
  return Math.floor(new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0).getTime() / 1000);
}

function customToSec(d: Date): number {
  return Math.floor(new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59).getTime() / 1000);
}

// From > To (day granularity) is a user error: applying it would BETWEEN an
// empty interval and silently show an empty list. The screen shows an inline
// error instead and leaves the range unapplied.
function isRangeInverted(customFrom: Date | null, customTo: Date | null): boolean {
  return !!customFrom && !!customTo && customFromSec(customFrom) > customToSec(customTo);
}

function buildDateFilter(
  filterMode: FilterMode,
  customFrom: Date | null,
  customTo: Date | null,
): CycleFilter {
  if (filterMode !== 'custom') return {type: 'preset', preset: filterMode};
  if (isRangeInverted(customFrom, customTo)) {
    return {type: 'preset', preset: 'all'}; // not applied — UI shows the error
  }
  if (customFrom || customTo) {
    return {
      type: 'custom',
      from: customFrom ? customFromSec(customFrom) : RANGE_MIN_SEC,
      to: customTo ? customToSec(customTo) : RANGE_MAX_SEC,
    };
  }
  return {type: 'preset', preset: 'all'};
}

export function DataBrowserScreen({route, navigation}: Props) {
  const t = useTheme();
  const insets = useSafeAreaInsets();
  const mac = route.params?.mac;
  const isCrossDevice = !mac;

  // Cycles + filters
  const [cycles, setCycles] = useState<AnyCycle[]>([]);
  const [filterMode, setFilterMode] = useState<FilterMode>('all');
  const [customFrom, setCustomFrom] = useState<Date | null>(null);
  const [customTo, setCustomTo] = useState<Date | null>(null);
  const [showFromPicker, setShowFromPicker] = useState(false);
  const [showToPicker, setShowToPicker] = useState(false);

  // Cross-device pickers
  const [allDevices, setAllDevices] = useState<DeviceOption[]>([]);
  const [allSites, setAllSites] = useState<string[]>([]);
  const [selectedSite, setSelectedSite] = useState<string | null>(null);
  const [selectedDevice, setSelectedDevice] = useState<DeviceOption | null>(null);
  const [showSitePicker, setShowSitePicker] = useState(false);
  const [showDevicePicker, setShowDevicePicker] = useState(false);

  // Selection
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [selectMode, setSelectMode] = useState(false);

  // Single-device header info
  const [deviceInfo, setDeviceInfo] = useState<{deviceId: string; siteId: string; firmware: string} | null>(null);

  // View state
  const [view, setView] = useState<ViewMode>(route.params?.view ?? 'list');
  const [trendSubmode, setTrendSubmode] = useState<TrendSubmode>('metrics');
  const [metric, setMetric] = useState<Metric>('flux');

  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);

  const filteredDevices = selectedSite
    ? allDevices.filter(d => d.siteId === selectedSite)
    : allDevices;

  const loadCycles = useCallback(async () => {
    const dateFilter = buildDateFilter(filterMode, customFrom, customTo);
    if (isCrossDevice) {
      const rows = await getAllCyclesFiltered({
        dateFilter,
        deviceId: selectedDevice?.deviceId,
        siteId: selectedSite ?? undefined,
      });
      setCycles(rows);
    } else {
      const rows = await getCyclesFiltered(mac!, dateFilter);
      setCycles(rows);
    }
  }, [isCrossDevice, mac, filterMode, customFrom, customTo, selectedSite, selectedDevice]);

  useFocusEffect(
    useCallback(() => {
      loadCycles().catch(() => {});
      loadSettings().then(setSettings).catch(() => {});
      if (isCrossDevice) {
        getDistinctDevicesAndSites()
          .then(({devices, sites}) => {
            setAllDevices(devices);
            setAllSites(sites);
          })
          .catch(() => {});
      } else {
        getDevice(mac!)
          .then(dev => {
            if (dev) {
              setDeviceInfo({
                deviceId: dev.device_id,
                siteId: dev.site_id,
                firmware: dev.firmware_version || '?',
              });
            }
          })
          .catch(() => {});
      }
    }, [loadCycles, isCrossDevice, mac]),
  );

  // Clear selection if mode flips (defensive — see design doc §3 "selection state crossing the mode boundary")
  useEffect(() => {
    setSelected(new Set());
    setSelectMode(false);
  }, [isCrossDevice]);

  const handlePress = useCallback(
    (cycle: AnyCycle) => {
      const targetMac = isCrossDeviceCycle(cycle) ? cycle.deviceMac : mac!;
      if (selectMode) {
        const key = cycleKey(cycle, targetMac);
        setSelected(prev => {
          const next = new Set(prev);
          if (next.has(key)) next.delete(key);
          else next.add(key);
          return next;
        });
      } else {
        navigation.navigate('CycleChart', {mac: targetMac, cycleNumber: cycle.cycleNumber, cycleId: cycle.id});
      }
    },
    [selectMode, mac, navigation],
  );

  const handleLongPress = useCallback(
    (cycle: AnyCycle) => {
      const targetMac = isCrossDeviceCycle(cycle) ? cycle.deviceMac : mac!;
      setSelectMode(true);
      setSelected(new Set([cycleKey(cycle, targetMac)]));
    },
    [mac],
  );

  // Single exit point for select mode: clears the selection so it can never
  // outlive a filter change. Called from the Cancel button AND from
  // every filter mutation (date pill, custom-range apply, site/device chips).
  const exitSelect = useCallback(() => {
    setSelectMode(false);
    setSelected(new Set());
  }, []);

  const handleSelectAll = useCallback(() => {
    if (selectMode && selected.size === cycles.length) {
      exitSelect();
      return;
    }
    setSelectMode(true);
    setSelected(
      new Set(
        cycles.map(c => {
          const targetMac = isCrossDeviceCycle(c) ? c.deviceMac : mac!;
          return cycleKey(c, targetMac);
        }),
      ),
    );
  }, [selectMode, selected.size, cycles, exitSelect, mac]);

  const handleExport = useCallback(async () => {
    if (selected.size === 0) return;
    try {
      const exportSettings = await loadSettings();
      const selectedCycles = cycles.filter(c => {
        const targetMac = isCrossDeviceCycle(c) ? c.deviceMac : mac!;
        return selected.has(cycleKey(c, targetMac));
      });
      const csvInputs: CycleCsvInput[] = [];
      // Current device ID per exported mac, the label for a calibration
      // stored without one.
      const currentIds = new Map<string, string>();

      for (const cycle of selectedCycles) {
        const targetMac = isCrossDeviceCycle(cycle) ? cycle.deviceMac : mac!;
        const dev = await getDevice(targetMac);
        currentIds.set(targetMac, dev?.device_id || targetMac);
        // The geometry this cycle's flux was computed with (its deployment's).
        const volumeMl = cycle.chamberVolumeMl ?? 0;
        const areaCm2 = cycle.chamberAreaCm2 ?? 0;

        const rawSamples = await getSamplesTyped(cycle.id);
        const baselineSamples = rawSamples.filter((s: any) => s.phase === 'baseline');
        const burstSamples = rawSamples.filter((s: any) => s.phase === 'burst');

        const {deviceId, siteId} = cycleLabels(cycle, dev);

        csvInputs.push({
          deviceId,
          siteId,
          firmware: dev?.firmware_version || '?',
          cycleNumber: cycle.cycleNumber,
          statusFlags: cycle.statusFlags,
          extFlags: cycle.extFlags,
          crcValid: cycle.crcValid,
          baselineSamples,
          burstSamples,
          chamberVolumeMl: volumeMl,
          chamberAreaCm2: areaCm2,
          file: cycle,
          settings: exportSettings,
        });
      }

      const calibrations: ExportCalibration[] = (
        await getCalibrationsForDevices([...currentIds.keys()])
      ).map(c => ({
        deviceId: c.deviceId || currentIds.get(c.deviceMac) || c.deviceMac,
        record: c,
      }));

      const csv = csvInputs.length === 1
        ? buildCycleCsv(csvInputs[0], calibrations)
        : buildMultiCycleCsv(csvInputs, calibrations);

      const base64 = Buffer.from(csv, 'utf-8').toString('base64');
      const titleSuffix = isCrossDevice ? '' : ` — ${deviceInfo?.deviceId ?? ''}`;
      const filename = isCrossDevice
        ? 'fluxbot-cycles-export'
        : `fluxbot-${deviceInfo?.deviceId ?? 'cycles'}-cycles`;

      await Share.open({
        title: `Fluxbot Export${titleSuffix}`,
        url: `data:text/csv;base64,${base64}`,
        type: 'text/csv',
        filename,
        failOnCancel: false,
        useInternalStorage: true,
      } as any);
      exitSelect();
    } catch (e: any) {
      if (!e?.message?.includes('User did not share') && !String(e).includes('cancelled')) {
        Alert.alert('Export Failed', String(e));
      }
    }
  }, [selected, cycles, mac, isCrossDevice, deviceInfo, exitSelect]);

  const headerTitle = isCrossDevice
    ? 'Local database'
    : (deviceInfo?.deviceId ?? 'Data');

  const headerSubtitle = isCrossDevice
    ? undefined
    : deviceInfo?.siteId;

  const headerActions = selectMode ? (
    <View style={styles.headerActionsRow}>
      <FxButton variant="ghost" size="sm" onPress={exitSelect} testID="cancel-select-button">
        Cancel
      </FxButton>
      <FxButton variant="primary" size="sm" onPress={handleExport} testID="export-button">
        {`Export ${selected.size}`}
      </FxButton>
    </View>
  ) : undefined;

  const renderItem = useCallback(
    ({item}: {item: AnyCycle}) => (
      <CycleListItem
        cycle={item}
        onPress={() => handlePress(item)}
        onLongPress={() => handleLongPress(item)}
        selected={selected.has(cycleKey(item, isCrossDeviceCycle(item) ? item.deviceMac : mac!))}
        deviceLabel={isCrossDeviceCycle(item) ? item.deviceId : undefined}
      />
    ),
    [handlePress, handleLongPress, selected, mac],
  );

  const deviceCount = useMemo(() => {
    if (!isCrossDevice) return 1;
    return new Set(
      cycles.map(c => (isCrossDeviceCycle(c) ? `${c.deviceId}|${c.siteId}` : '')),
    ).size;
  }, [cycles, isCrossDevice]);

  const showTrend = view === 'trend';
  const showList = view === 'list';

  // Build cycles for the trend chart. The metric chart accepts a unified shape;
  // CycleTrendView requires CrossDeviceCycleSummary[].
  const trendCycles = useMemo(() => {
    return cycles.map(c => {
      if (isCrossDeviceCycle(c)) {
        return {...c, deviceMac: c.deviceMac};
      }
      return {
        ...c,
        deviceMac: mac!,
        deviceId: deviceInfo?.deviceId ?? mac!,
        siteId: deviceInfo?.siteId ?? '',
      } as CrossDeviceCycleSummary;
    });
  }, [cycles, mac, deviceInfo]);

  // The samples overlay leaves out test and lid-drifted cycles, as the
  // metric chart does; it already drops untrusted samples one by one.
  const overlayCycles = useMemo(
    () => trendCycles.filter(c => ((c.extFlags ?? 0) & TREND_EXCLUDED_EXT) === 0),
    [trendCycles],
  );

  // X-axis window for the Samples spanning chart. Matches whatever the date
  // filter is set to — so "30 days" actually shows the last 30 days, instead
  // of auto-fitting to data that may have stray timestamps.
  const xRangeSec = useMemo<[number, number] | undefined>(() => {
    const nowSec = Math.floor(Date.now() / 1000);
    if (filterMode === '7d') return [nowSec - 7 * 86400, nowSec];
    if (filterMode === '30d') return [nowSec - 30 * 86400, nowSec];
    if (filterMode === 'custom' && !isRangeInverted(customFrom, customTo)) {
      if (customFrom && customTo) return [customFromSec(customFrom), customToSec(customTo)];
      // From-only: window runs to now. To-only has no natural left edge —
      // auto-fit handles it below.
      if (customFrom) return [customFromSec(customFrom), nowSec];
    }
    return undefined; // 'all', empty/inverted/To-only custom → auto-fit
  }, [filterMode, customFrom, customTo]);

  const rangeInverted = filterMode === 'custom' && isRangeInverted(customFrom, customTo);
  const singleEndedHint =
    filterMode === 'custom' && !rangeInverted && (!!customFrom !== !!customTo)
      ? customFrom
        ? `Showing cycles from ${format(customFrom, 'yyyy-MM-dd')}`
        : `Showing cycles until ${format(customTo!, 'yyyy-MM-dd')}`
      : null;

  const trendDisabled = selectMode;

  return (
    <View style={[styles.container, {backgroundColor: t.bg, paddingTop: insets.top}]}>
      <FxScreenHeader
        title={selectMode ? `${selected.size} selected` : headerTitle}
        subtitle={selectMode ? undefined : headerSubtitle}
        onBack={() => navigation.goBack()}
        actions={headerActions}
      />

      {/* View segmented */}
      <View style={[styles.section, trendDisabled && styles.disabledRow]} pointerEvents={trendDisabled ? 'none' : 'auto'}>
        <FxSegmented<ViewMode>
          value={view}
          onChange={setView}
          options={[
            ['list', 'List'],
            ['trend', 'Trend'],
          ]}
        />
      </View>

      {/* Date filter pills */}
      <View style={styles.filterBar}>
        {(['7d', '30d', 'all', 'custom'] as FilterMode[]).map(p => {
          const active = filterMode === p;
          return (
            <TouchableOpacity
              key={p}
              testID={`date-filter-${p}`}
              onPress={() => {
                exitSelect();
                setFilterMode(p);
              }}
              style={[
                styles.filterPill,
                {
                  backgroundColor: active ? t.brand500 : t.bgRaised,
                  borderColor: active ? t.brand500 : t.line,
                  borderRadius: t.radii.pill,
                },
              ]}>
              <Text style={[
                t.uiMedium,
                styles.filterText,
                {color: active ? t.brandFg : t.ink2},
              ]}>
                {p === '7d' ? '7 days' : p === '30d' ? '30 days' : p === 'all' ? 'All' : 'Custom'}
              </Text>
            </TouchableOpacity>
          );
        })}
      </View>

      {filterMode === 'custom' && (
        <View style={styles.customRange}>
          <TouchableOpacity
            testID="date-from-button"
            style={[styles.dateBtn, {backgroundColor: t.bgSunk, borderColor: t.line, borderRadius: t.radii.sm}]}
            onPress={() => setShowFromPicker(true)}>
            <Text style={[t.monoMedium, styles.dateBtnText, {color: t.ink2}]}>
              {customFrom ? format(customFrom, 'yyyy-MM-dd') : 'From'}
            </Text>
          </TouchableOpacity>
          <Text style={[t.monoMedium, {color: t.ink3}]}>→</Text>
          <TouchableOpacity
            testID="date-to-button"
            style={[styles.dateBtn, {backgroundColor: t.bgSunk, borderColor: t.line, borderRadius: t.radii.sm}]}
            onPress={() => setShowToPicker(true)}>
            <Text style={[t.monoMedium, styles.dateBtnText, {color: t.ink2}]}>
              {customTo ? format(customTo, 'yyyy-MM-dd') : 'To'}
            </Text>
          </TouchableOpacity>
          {showFromPicker && (
            <DateTimePicker
              value={customFrom ?? new Date()}
              mode="date"
              display="default"
              onChange={(_evt, date) => {
                setShowFromPicker(false);
                if (date) {
                  exitSelect();
                  setCustomFrom(date);
                }
              }}
            />
          )}
          {showToPicker && (
            <DateTimePicker
              value={customTo ?? new Date()}
              mode="date"
              display="default"
              onChange={(_evt, date) => {
                setShowToPicker(false);
                if (date) {
                  exitSelect();
                  setCustomTo(date);
                }
              }}
            />
          )}
        </View>
      )}

      {rangeInverted && (
        <Text
          testID="custom-range-error"
          style={[t.uiMedium, styles.rangeCaption, {color: t.red}]}>
          From is after To — range not applied
        </Text>
      )}
      {singleEndedHint && (
        <Text
          testID="custom-range-hint"
          style={[t.uiMedium, styles.rangeCaption, {color: t.ink3}]}>
          {singleEndedHint}
        </Text>
      )}

      {/* Cross-device site/device chips */}
      {isCrossDevice && (
        <View style={styles.filterBar}>
          <TouchableOpacity
            testID="site-filter-button"
            style={[
              styles.filterPill,
              {
                backgroundColor: selectedSite ? t.brand500 : t.bgRaised,
                borderColor: selectedSite ? t.brand500 : t.line,
                borderRadius: t.radii.pill,
              },
            ]}
            onPress={() => setShowSitePicker(true)}>
            <Text style={[t.uiMedium, styles.filterText, {color: selectedSite ? t.brandFg : t.ink2}]}>
              {selectedSite ?? 'All sites'}
            </Text>
          </TouchableOpacity>
          <TouchableOpacity
            testID="device-filter-button"
            style={[
              styles.filterPill,
              {
                backgroundColor: selectedDevice ? t.brand500 : t.bgRaised,
                borderColor: selectedDevice ? t.brand500 : t.line,
                borderRadius: t.radii.pill,
              },
            ]}
            onPress={() => setShowDevicePicker(true)}>
            <Text style={[t.monoMedium, styles.filterText, {color: selectedDevice ? t.brandFg : t.ink2}]}>
              {selectedDevice ? selectedDevice.deviceId : 'All devices'}
            </Text>
          </TouchableOpacity>
        </View>
      )}

      {/* Trend submode + metric pills (only when trend is shown) */}
      {showTrend && (
        <View style={[styles.section, trendDisabled && styles.disabledRow]} pointerEvents={trendDisabled ? 'none' : 'auto'}>
          <FxSegmented<TrendSubmode>
            value={trendSubmode}
            onChange={setTrendSubmode}
            options={[
              ['metrics', 'Metrics'],
              ['samples', 'Samples'],
            ]}
          />
        </View>
      )}

      {showTrend && trendSubmode === 'metrics' && (
        <View style={styles.metricPillsRow}>
          {(['flux', 'slope', 'r2'] as Metric[]).map(m => {
            const active = metric === m;
            return (
              <TouchableOpacity
                key={m}
                testID={`metric-pill-${m}`}
                onPress={() => setMetric(m)}
                style={[
                  styles.metricPill,
                  active ? {backgroundColor: t.bgSunk} : styles.metricPillInactive,
                  {
                    borderColor: active ? t.ink2 : t.line,
                    borderRadius: t.radii.pill,
                  },
                ]}>
                <Text style={[
                  t.uiMedium,
                  styles.filterText,
                  {color: active ? t.ink : t.ink3},
                ]}>
                  {m === 'flux' ? 'Flux' : m === 'slope' ? 'Slope' : 'R²'}
                </Text>
              </TouchableOpacity>
            );
          })}
        </View>
      )}

      {/* Trend body */}
      {showTrend && trendSubmode === 'metrics' && (
        <CycleMetricChart cycles={trendCycles} metric={metric} />
      )}
      {showTrend && trendSubmode === 'samples' && (
        <View style={styles.sampleTrendWrap}>
          <CycleTrendView cycles={overlayCycles} settings={settings} xRangeSec={xRangeSec} />
        </View>
      )}

      {/* Summary row + Select All */}
      {showList && (
        <View style={styles.summaryRow}>
          <Text style={[t.monoMedium, styles.summary, {color: t.ink3}]}>
            {cycles.length} cycle{cycles.length !== 1 ? 's' : ''}
            {isCrossDevice ? ` · ${deviceCount} device${deviceCount !== 1 ? 's' : ''}` : (deviceInfo?.siteId ? ` · ${deviceInfo.siteId}` : '')}
          </Text>
          {cycles.length > 0 && (
            <TouchableOpacity onPress={handleSelectAll} testID="select-all-button">
              <Text style={[t.uiSemiBold, styles.selectAllText, {color: t.brand500}]}>
                {selectMode && selected.size === cycles.length ? 'Deselect All' : 'Select All'}
              </Text>
            </TouchableOpacity>
          )}
        </View>
      )}

      {/* List */}
      {showList && (
        <FlatList
          style={styles.listFlex}
          data={cycles}
          keyExtractor={item => cycleKey(item, isCrossDeviceCycle(item) ? item.deviceMac : mac!)}
          renderItem={renderItem}
          contentContainerStyle={styles.list}
        />
      )}

      {/* Site picker modal */}
      <Modal visible={showSitePicker} transparent animationType="fade">
        <TouchableOpacity
          style={styles.modalOverlay}
          activeOpacity={1}
          onPress={() => setShowSitePicker(false)}>
          <FxCard padding={16} style={styles.modalContent}>
            <Text style={[t.uiSemiBold, styles.modalTitle, {color: t.ink}]}>Filter by Site</Text>
            <TouchableOpacity
              testID="site-option-all"
              onPress={() => {
                exitSelect();
                setSelectedSite(null);
                setSelectedDevice(null);
                setShowSitePicker(false);
              }}>
              <Text style={[t.uiMedium, styles.modalOption, {color: !selectedSite ? t.brand500 : t.ink2}]}>
                All sites
              </Text>
            </TouchableOpacity>
            {allSites.map(site => (
              <TouchableOpacity
                key={site}
                testID={`site-option-${site}`}
                onPress={() => {
                  exitSelect();
                  setSelectedSite(site);
                  setSelectedDevice(null);
                  setShowSitePicker(false);
                }}>
                <Text style={[t.uiMedium, styles.modalOption, {color: selectedSite === site ? t.brand500 : t.ink2}]}>
                  {site}
                </Text>
              </TouchableOpacity>
            ))}
          </FxCard>
        </TouchableOpacity>
      </Modal>

      {/* Device picker modal */}
      <Modal visible={showDevicePicker} transparent animationType="fade">
        <TouchableOpacity
          style={styles.modalOverlay}
          activeOpacity={1}
          onPress={() => setShowDevicePicker(false)}>
          <FxCard padding={16} style={styles.modalContent}>
            <Text style={[t.uiSemiBold, styles.modalTitle, {color: t.ink}]}>Filter by Device</Text>
            <TouchableOpacity
              testID="device-option-all"
              onPress={() => {
                exitSelect();
                setSelectedDevice(null);
                setShowDevicePicker(false);
              }}>
              <Text style={[t.uiMedium, styles.modalOption, {color: !selectedDevice ? t.brand500 : t.ink2}]}>
                All devices
              </Text>
            </TouchableOpacity>
            {filteredDevices.map(dev => {
              const isSelected =
                selectedDevice?.deviceId === dev.deviceId &&
                selectedDevice?.siteId === dev.siteId;
              const key = `${dev.deviceId}|${dev.siteId}`;
              return (
                <TouchableOpacity
                  key={key}
                  testID={`device-option-${dev.deviceId}`}
                  onPress={() => {
                    exitSelect();
                    setSelectedDevice(dev);
                    setShowDevicePicker(false);
                  }}>
                  <Text style={[t.uiMedium, styles.modalOption, {color: isSelected ? t.brand500 : t.ink2}]}>
                    {dev.deviceId}{dev.siteId ? ` · ${dev.siteId}` : ''}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </FxCard>
        </TouchableOpacity>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {flex: 1},
  section: {paddingHorizontal: 16, paddingVertical: 6},
  disabledRow: {opacity: 0.4},
  filterBar: {flexDirection: 'row', paddingHorizontal: 16, paddingBottom: 8, gap: 6},
  filterPill: {paddingHorizontal: 12, paddingVertical: 6, borderWidth: 1},
  filterText: {fontSize: 12},
  customRange: {flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingBottom: 8, gap: 8},
  rangeCaption: {fontSize: 11, paddingHorizontal: 16, paddingBottom: 8},
  dateBtn: {flex: 1, paddingHorizontal: 10, paddingVertical: 8, alignItems: 'center', borderWidth: 1},
  dateBtnText: {fontSize: 13},
  metricPillsRow: {flexDirection: 'row', paddingHorizontal: 16, paddingBottom: 6, gap: 6},
  metricPill: {flex: 1, paddingHorizontal: 10, paddingVertical: 6, alignItems: 'center', borderWidth: 1},
  metricPillInactive: {backgroundColor: 'transparent'},
  sampleTrendWrap: {flex: 1, paddingHorizontal: 16, paddingBottom: 8},
  summaryRow: {flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingBottom: 8},
  summary: {flex: 1, fontSize: 11},
  selectAllText: {fontSize: 13},
  list: {paddingBottom: 16},
  listFlex: {flex: 1},
  headerActionsRow: {flexDirection: 'row', gap: 8},
  modalOverlay: {flex: 1, backgroundColor: 'rgba(0,0,0,0.6)', justifyContent: 'center', alignItems: 'center'},
  modalContent: {minWidth: 260, maxHeight: '60%'},
  modalTitle: {fontSize: 16, marginBottom: 12},
  modalOption: {paddingVertical: 10, paddingHorizontal: 4, fontSize: 14},
});
