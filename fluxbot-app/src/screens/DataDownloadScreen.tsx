import React, {useCallback, useEffect, useRef, useState} from 'react';
import {Alert, Pressable, Text, View, StyleSheet} from 'react-native';
import {KeyboardAwareScrollView} from 'react-native-keyboard-controller';
import {NativeStackScreenProps} from '@react-navigation/native-stack';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {Download} from 'lucide-react-native';

import {RootStackParamList} from '../navigation/AppNavigator';
import {TransferState, ReconnectObserverState, CycleResult} from '../models/types';
import {CARD_SWAP_MESSAGE} from '../data/cycleRestart';
import {getBLE} from '../ble/instance';
import {DataTransferManager, DownloadTarget} from '../ble/DataTransferManager';
import {
  CYCLE_TO_END,
  DataFileEntry,
  DataFileList,
  FILE_LIST_FAILED_MESSAGE,
  FileKind,
  UPDATE_FIRMWARE_MESSAGE,
  entryKey,
  entryName,
  lostFilesAllHeld,
  notDownloadableReason,
} from '../ble/fileList';
import * as db from '../data/database';
import {geometryForCycles} from '../data/deployments';
import {useCycleCountdown} from '../hooks/useCycleCountdown';
import {useKeepAwake} from '../hooks/useKeepAwake';
import {countdownLine, cycleCountdown, downloadNote} from '../models/schedule';

import {DownloadProgress} from '../components/DownloadProgress';
import {ReadFailedNotice} from '../components/ReadFailedNotice';
import {
  FxScreenHeader,
  FxSectionLabel,
  FxCard,
  FxButton,
  FxInput,
  FxBotAvatar,
} from '../components/ui';
import {useTheme, blend, Theme} from '../theme';

type Props = NativeStackScreenProps<RootStackParamList, 'DataDownload'>;

export function DataDownloadScreen({route, navigation}: Props) {
  const insets = useSafeAreaInsets();
  const t = useTheme();
  const {mac} = route.params;
  const ble = getBLE();

  // null = the device read failed (or hasn't happened yet) — rendered as an
  // explicit unknown, never a fake 0.
  const [cycleCount, setCycleCount] = useState<number | null>(null);
  const [deviceLastCollected, setDeviceLastCollected] = useState<number | null>(null);
  // The unit's data files (0x002C); null when the read failed, with the
  // reason in listRefusal.
  const [fileList, setFileList] = useState<DataFileList | null>(null);
  const [listRefusal, setListRefusal] = useState<string | null>(null);
  // The list index of the chosen file; a file is chosen before the range.
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null);
  // Cycles 1..n of the chosen file already held CRC-valid (files other than
  // the unit's current one, whose progress is last_collected).
  const [fileProgress, setFileProgress] = useState<number>(0);
  // After a set-aside file's download: whether the data-loss alarm was
  // acknowledged, or why it stays.
  const [alarmNote, setAlarmNote] = useState<string | null>(null);
  const [startCycle, setStartCycle] = useState('');
  const [endCycle, setEndCycle] = useState('');
  const [loading, setLoading] = useState(true);
  const [transferState, setTransferState] = useState<TransferState | null>(null);
  const [estCycleBytes, setEstCycleBytes] = useState(0);
  const [reconnectState, setReconnectState] = useState<ReconnectObserverState | null>(null);
  const managerRef = useRef<DataTransferManager | null>(null);
  const reconnectSubRef = useRef<{remove: () => void} | null>(null);

  useKeepAwake(transferState?.status === 'downloading');

  // Shown only before a download, beside the range.
  const countdown = useCycleCountdown(ble.getCachedDevice(mac), transferState === null);
  // Set when Download is pressed with a slot close or due; kept for that download.
  const [cycleNote, setCycleNote] = useState<string | null>(null);

  const loadDeviceState = useCallback(async () => {
    setLoading(true);
    try {
      const count = await ble.readCycleCount(mac);
      const devLast = await ble.readLastCollected(mac);
      const read = await ble.readDataFiles(mac);

      setCycleCount(count);
      setDeviceLastCollected(devLast);
      if (read.kind === 'ok') {
        setFileList(read.list);
        setListRefusal(null);
        const current = read.list.entries.find(
          (e: DataFileEntry) => e.kind === FileKind.Current && e.downloadable,
        );
        setSelectedIndex(current ? current.index : null);
      } else {
        setFileList(null);
        setSelectedIndex(null);
        setListRefusal(
          read.kind === 'card-swap'
            ? CARD_SWAP_MESSAGE
            : read.kind === 'missing'
              ? UPDATE_FIRMWARE_MESSAGE
              : FILE_LIST_FAILED_MESSAGE,
        );
      }

      const dev = await db.getDevice(mac);
      if (dev?.baseline_duration_min && dev?.baseline_interval_sec) {
        const baseSamples = Math.floor(
          (dev.baseline_duration_min * 60) / dev.baseline_interval_sec,
        );
        const burstSamples =
          dev.burst_duration_min && dev.burst_interval_sec
            ? Math.floor((dev.burst_duration_min * 60) / dev.burst_interval_sec)
            : 0;
        setEstCycleBytes(10 + (baseSamples + burstSamples) * 13 + 4);
      }

    } catch {
      Alert.alert('Error', 'Could not read device state');
    } finally {
      setLoading(false);
    }
    // ble is a module singleton — depending on it would re-run the effect
    // every render when a test mock returns a fresh object per getBLE() call.
  }, [mac]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    loadDeviceState();
  }, [loadDeviceState]);

  const selected: DataFileEntry | null =
    fileList?.entries.find(e => e.index === selectedIndex) ?? null;
  const selectedIsOwnCurrent =
    selected !== null &&
    selected.kind === FileKind.Current &&
    selected.writerAddr?.toUpperCase() === mac.toUpperCase();
  // The chosen file's count: the unit's own count for its current file,
  // otherwise the list's (null until the unit has scanned the file).
  const selectedCount: number | null = selected
    ? selectedIsOwnCurrent
      ? cycleCount
      : selected.cycleCount
    : null;

  // Prefill the range from the chosen file's progress: last_collected for
  // the unit's current file, the cycles already held for any other.
  useEffect(() => {
    let live = true;
    setStartCycle('');
    setEndCycle('');
    setFileProgress(0);
    if (!selected) return;
    (async () => {
      let done: number | null;
      if (selectedIsOwnCurrent) {
        done = deviceLastCollected;
      } else {
        const key = entryKey(selected);
        done = key ? await db.contiguousCyclesInFile(key).catch(() => null) : null;
      }
      if (!live || done === null) return;
      setFileProgress(done);
      const count = selectedIsOwnCurrent ? cycleCount : selected.cycleCount;
      if (count === null || done + 1 <= count) {
        setStartCycle(String(done + 1));
        setEndCycle(count === null ? '' : String(count));
      }
    })();
    return () => {
      live = false;
    };
    // Keyed on the identity of the selection and the reads behind it.
  }, [selectedIndex, fileList, cycleCount, deviceLastCollected]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleReconnectState = useCallback((state: ReconnectObserverState) => {
    setReconnectState(state.status === 'idle' ? null : state);

    // Hold the chunk timer while the reconnect runs, so its outcome (resume
    // or partial save) decides how the transfer ends, not a chunk timeout.
    if (state.status === 'reconnecting' && managerRef.current) {
      managerRef.current.setReconnectPending(true);
    }
    if (state.status === 'idle' && managerRef.current) {
      managerRef.current.setReconnectPending(false);
    }
    if (state.status === 'connected' && managerRef.current) {
      const resumed = managerRef.current.resume();
      if (!resumed) setReconnectState(null);
    }
    if (state.status === 'failed' && managerRef.current) {
      managerRef.current.savePartial();
      setReconnectState(null);
    }
  }, []);

  useEffect(() => {
    const sub = ble.onReconnectState(handleReconnectState);
    reconnectSubRef.current = sub;
    return () => {
      sub.remove();
      if (reconnectSubRef.current === sub) {
        reconnectSubRef.current = null;
      }
    };
  }, [ble, handleReconnectState]);

  // Back-out = cancel (design decision): leaving the screen stops the
  // transfer instead of letting it run headless; the next sync resumes
  // from last_collected.
  useEffect(() => {
    return () => {
      managerRef.current?.cancel();
      managerRef.current = null;
      reconnectSubRef.current?.remove();
      reconnectSubRef.current = null;
    };
  }, []);

  useEffect(() => {
    const isComplete = transferState?.status === 'complete';
    if (!isComplete) return;

    (async () => {
      try {
        const count = await ble.readCycleCount(mac);
        const devLast = await ble.readLastCollected(mac);
        setCycleCount(count);
        setDeviceLastCollected(devLast);
        // Counts are known once the unit has scanned a file.
        const read = await ble.readDataFiles(mac);
        if (read.kind !== 'ok') return;
        setFileList(read.list);
        await settleLostAlarm(read.list);
      } catch (err) {
        console.error('Failed to refresh summary after download:', err);
      }
    })();
    // settleLostAlarm reads only refs and module singletons.
  }, [transferState?.status, ble, mac]); // eslint-disable-line react-hooks/exhaustive-deps

  // After a set-aside (LOST) file's download, acknowledge the data-loss
  // alarm only when every set-aside file is held whole in the app.
  const downloadedKindRef = useRef<number | null>(null);
  const settleLostAlarm = async (list: DataFileList) => {
    if (downloadedKindRef.current !== FileKind.Lost) return;
    const alarm = await ble.readAlarm(mac);
    if (!alarm || alarm.flags === 0) return;
    const held = await lostFilesAllHeld(list, alarm.flags, async (key, count) =>
      (await db.countValidCyclesInFile(key, count)) === count,
    );
    if (held) {
      await ble.ackAlarm(mac);
      setAlarmNote('Data-loss alarm acknowledged: every set-aside file is held in the app');
    } else {
      const left = list.entries.filter(e => e.kind === FileKind.Lost).map(entryName);
      setAlarmNote(
        `The data-loss alarm stays until every set-aside file is held whole; on the card: ${left.join(', ')}`,
      );
    }
  };

  const readFailed = cycleCount === null || deviceLastCollected === null;
  // Downloads run from the file chosen in the unit's list; the transfer
  // re-reads the list at start and finds the file by identity.
  const identityBlocked = listRefusal !== null || selected === null;

  const start = parseInt(startCycle, 10) || 0;
  // A blank end on a file whose count is not known yet means "to the end".
  const toEnd = selectedCount === null && endCycle.trim() === '';
  const end = toEnd ? CYCLE_TO_END : parseInt(endCycle, 10) || 0;
  const range = toEnd ? 0 : Math.max(0, end - start + 1);
  const rangeValid =
    selected !== null &&
    start > 0 &&
    end >= start &&
    (selectedCount === null ? true : end <= selectedCount);
  const isTransferring = transferState?.status === 'downloading';
  const isComplete =
    transferState?.status === 'complete' ||
    transferState?.status === 'error' ||
    transferState?.status === 'cancelled';

  const handleDownload = useCallback(async () => {
    const key = selected ? entryKey(selected) : null;
    if (!selected || !key) return;
    const target: DownloadTarget =
      selected.kind === FileKind.Current ? {kind: 'current'} : {kind: 'file', key};
    downloadedKindRef.current = selected.kind;
    setAlarmNote(null);
    const slot = cycleCountdown(ble.getCachedDevice(mac), Date.now());
    setCycleNote(slot && downloadNote(slot));
    const mgr = new DataTransferManager(
      ble,
      db,
      mac,
      newState => {
        setTransferState(newState);
      },
      geometryForCycles,
    );
    managerRef.current = mgr;
    // A prior cancel detached the reconnect handler — re-attach for this run.
    if (!reconnectSubRef.current) {
      reconnectSubRef.current = ble.onReconnectState(handleReconnectState);
    }
    await mgr.start(start, end, target);
  }, [ble, mac, start, end, selected, handleReconnectState]);

  // Cancel means cancelled: drop the manager and detach the reconnect
  // handler so a reconnect success arriving later cannot silently restart
  // the download.
  const handleCancel = useCallback(() => {
    managerRef.current?.cancel();
    managerRef.current = null;
    reconnectSubRef.current?.remove();
    reconnectSubRef.current = null;
    setReconnectState(null);
  }, []);

  const pending =
    cycleCount !== null && deviceLastCollected !== null
      ? Math.max(0, cycleCount - deviceLastCollected)
      : null;
  const pct =
    transferState && transferState.totalCycles > 0
      ? Math.round((transferState.completedCycles / transferState.totalCycles) * 100)
      : 0;

  if (loading) {
    return (
      <View style={[styles.container, {backgroundColor: t.bg, paddingTop: insets.top}]}>
        <FxScreenHeader title="Download data" onBack={() => navigation.goBack()} />
        <View style={styles.center}>
          <Text style={[t.uiMedium, styles.loadingText, {color: t.ink3}]}>
            Reading device state...
          </Text>
        </View>
      </View>
    );
  }

  const kbEst =
    rangeValid && !toEnd && estCycleBytes > 0
      ? ((range * estCycleBytes) / 1024).toFixed(1)
      : null;
  const secondsEst = rangeValid && !toEnd ? Math.ceil(range * 0.18) : 0;

  const saved = transferState?.savedCycles ?? 0;
  const completeTitle =
    transferState?.status === 'complete'
      ? `${saved} ${saved === 1 ? 'cycle' : 'cycles'} saved`
      : transferState?.status === 'cancelled'
        ? `Cancelled — ${saved} ${saved === 1 ? 'cycle' : 'cycles'} saved`
        : transferState?.status === 'error'
          ? 'Download failed'
          : '';
  // Last-write-wins per cycleNumber so a successful retry displaces the
  // earlier failure entry before counting errors.
  const latestByCycle = new Map<number, CycleResult>();
  for (const r of transferState?.cycleResults ?? []) {
    latestByCycle.set(r.cycleNumber, r);
  }
  const latest = [...latestByCycle.values()];
  const badCrcCount = latest.filter(r => !r.crcValid).length;
  const notSavedCount = latest.filter(r => !r.stored).length;
  const corruptOnCard = latest
    .filter(r => r.stored && r.corruptOnCard)
    .map(r => r.cycleNumber)
    .sort((a, b) => a - b);
  // Warnings under the summary line, in red: cycles not written locally, a
  // device pointer which did not move, and cycles corrupt on the card.
  const completeWarnings: string[] = [];
  if (transferState && transferState.status !== 'error') {
    if (notSavedCount > 0) {
      completeWarnings.push(
        `${notSavedCount} ${notSavedCount === 1 ? 'cycle' : 'cycles'} not saved`,
      );
    }
    if (corruptOnCard.length > 0) {
      const list = corruptOnCard.join(', ');
      completeWarnings.push(
        corruptOnCard.length === 1
          ? `Cycle ${list} is corrupt on the card; kept as CRC invalid and skipped`
          : `Cycles ${list} are corrupt on the card; kept as CRC invalid and skipped`,
      );
    }
    if (transferState.foreignWriter) {
      completeWarnings.push(
        `Written by another unit (${transferState.foreignWriter}): stored under that unit with no deployment, so flux is blank until the cycles are assigned`,
      );
    }
    if (transferState.wrongIndexChunks) {
      completeWarnings.push(
        `${transferState.wrongIndexChunks} ${transferState.wrongIndexChunks === 1 ? 'chunk' : 'chunks'} for another file dropped`,
      );
    }
    if (transferState.geometryNotSet) {
      completeWarnings.push(
        "Chamber geometry not set for this device; flux is blank until it is set on the device's Chamber row",
      );
    }
    if (transferState.pointerNotUpdated) {
      completeWarnings.push(
        'Device pointer not updated; the next sync will offer these cycles again',
      );
    }
  }
  const completeSub =
    transferState?.status === 'error'
      ? transferState.errorMessage ?? 'Unknown error'
      : transferState
        ? `${(transferState.bytesReceived / 1024).toFixed(1)} KB · ${
            badCrcCount === 0
              ? 'all CRCs valid'
              : `${badCrcCount} CRC ${badCrcCount === 1 ? 'error' : 'errors'}`
          }`
        : '';
  const completeSubColor =
    transferState?.status === 'error' ? t.red : t.ink3;

  return (
    <View style={[styles.container, {backgroundColor: t.bg, paddingTop: insets.top}]}>
      <FxScreenHeader
        title="Download data"
        subtitle={mac}
        onBack={() => navigation.goBack()}
      />

      <KeyboardAwareScrollView
        style={styles.scroll}
        contentContainerStyle={styles.scrollContent}
        bottomOffset={60}>
        <View style={styles.cardWrap}>
          <FxCard padding={14}>
            <View style={styles.summaryRow}>
              <Stat3 t={t} label="Total" value={cycleCount} />
              <Stat3 t={t} label="Collected" value={deviceLastCollected} />
              <Stat3 t={t} label="Pending" value={pending} tone={t.brand500} />
            </View>
          </FxCard>
        </View>

        {!transferState && identityBlocked && (
          <View style={styles.cardWrap}>
            <FxCard padding={12}>
              <Text
                testID="download-identity-notice"
                style={[t.uiMedium, styles.completeSub, {color: t.red}]}>
                {listRefusal ?? 'Choose a file to download from'}
              </Text>
            </FxCard>
          </View>
        )}

        {!transferState && readFailed && (
          <>
            <FxSectionLabel>Cycle range</FxSectionLabel>
            <View style={styles.cardWrap}>
              <FxCard padding={12}>
                <ReadFailedNotice
                  onRetry={loadDeviceState}
                  testID="download-read-failed"
                />
              </FxCard>
            </View>
          </>
        )}

        {!transferState && fileList !== null && (
          <>
            <FxSectionLabel>Data files</FxSectionLabel>
            <View style={styles.cardWrap}>
              <FxCard padding={4}>
                {fileList.entries.length === 0 && (
                  <Text style={[t.uiMedium, styles.fileLine, {color: t.ink3}]}>
                    No data files on the card
                  </Text>
                )}
                {fileList.entries.map(e => (
                  <FileRow
                    key={e.index}
                    t={t}
                    entry={e}
                    mac={mac}
                    count={
                      e.kind === FileKind.Current &&
                      e.writerAddr?.toUpperCase() === mac.toUpperCase()
                        ? cycleCount
                        : e.cycleCount
                    }
                    selected={e.index === selectedIndex}
                    onSelect={() => setSelectedIndex(e.index)}
                  />
                ))}
                {fileList.truncated && (
                  <Text style={[t.monoMedium, styles.fileLine, {color: t.amber}]}>
                    The card holds more than 16 data files; only the first 16 are listed
                  </Text>
                )}
              </FxCard>
            </View>
          </>
        )}

        {!transferState && !readFailed && selected !== null && (
          <>
            <FxSectionLabel>{`Cycle range · ${entryName(selected)}`}</FxSectionLabel>
            <View style={styles.cardWrap}>
              <FxCard padding={12}>
                <View style={styles.rangeRow}>
                  <View style={styles.rangeInputWrap}>
                    <FxInput
                      mono
                      value={startCycle}
                      onChangeText={setStartCycle}
                      keyboardType="numeric"
                      placeholder="Start"
                    />
                  </View>
                  <Text style={[t.monoMedium, styles.rangeDash, {color: t.ink3}]}>–</Text>
                  <View style={styles.rangeInputWrap}>
                    <FxInput
                      mono
                      value={endCycle}
                      onChangeText={setEndCycle}
                      keyboardType="numeric"
                      placeholder="End"
                    />
                  </View>
                </View>
                {kbEst !== null && (
                  <Text style={[t.monoMedium, styles.estimate, {color: t.ink3}]}>
                    ~{kbEst} KB · {range} {range === 1 ? 'cycle' : 'cycles'} · ~{secondsEst}s
                  </Text>
                )}
                {countdown && (
                  <Text
                    testID="cycle-countdown"
                    style={[t.monoMedium, styles.estimate, {color: t.ink3}]}>
                    {countdownLine(countdown)}
                  </Text>
                )}
                {selectedCount === null && (
                  <Text style={[t.monoMedium, styles.estimate, {color: t.ink3}]}>
                    Count not known until the unit scans the file; leave End blank to download to the end
                  </Text>
                )}
                {!selectedIsOwnCurrent && fileProgress > 0 && (
                  <Text style={[t.monoMedium, styles.estimate, {color: t.ink3}]}>
                    Cycles 1–{fileProgress} already held
                  </Text>
                )}
                {!rangeValid && (startCycle !== '' || endCycle !== '') && (
                  <Text style={[t.monoMedium, styles.estimate, {color: t.red}]}>
                    {selectedCount === null
                      ? 'Start must be 1 or more, and End blank or ≥ Start'
                      : `Range must be 1–${selectedCount} and start ≤ end`}
                  </Text>
                )}
              </FxCard>
            </View>

            <View style={styles.ctaWrap}>
              <FxButton
                variant="primary"
                size="lg"
                full
                disabled={!rangeValid || identityBlocked}
                icon={<Download size={18} color={t.brandFg} />}
                onPress={handleDownload}
                testID="download-button">
                {rangeValid
                  ? toEnd
                    ? `Download from cycle ${start} to the end`
                    : `Download ${range} ${range === 1 ? 'cycle' : 'cycles'}`
                  : 'Download'}
              </FxButton>
            </View>
          </>
        )}

        {isTransferring && transferState && (
          <>
            <View style={styles.runningHero}>
              <FxBotAvatar pose="busy" size={64} />
              <View style={styles.runningBody}>
                <Text style={[t.uiSemiBold, styles.runningTitle, {color: t.ink}]}>
                  Cycle #{transferState.completedCycles + 1}
                </Text>
                <Text style={[t.monoMedium, styles.runningMeta, {color: t.ink3}]}>
                  {transferState.totalCycles > 0
                    ? `${transferState.completedCycles} of ${transferState.totalCycles}`
                    : `${transferState.completedCycles} so far`}{' '}·{' '}
                  {(transferState.bytesReceived / 1024).toFixed(1)} KB
                </Text>
              </View>
              <Text style={[t.monoSemiBold, styles.runningPct, {color: t.brand500}]}>
                {transferState.totalCycles > 0 ? `${pct}%` : ''}
              </Text>
            </View>

            <View style={styles.cardWrap}>
              <DownloadProgress state={transferState} />
              {cycleNote !== null && (
                <Text
                  testID="download-cycle-note"
                  style={[t.uiMedium, styles.cycleNote, {color: t.amber}]}>
                  {cycleNote}
                </Text>
              )}
            </View>

            {reconnectState?.status === 'reconnecting' && (
              <View style={styles.cardWrap}>
                <View style={[
                  styles.reconnectBox,
                  {
                    backgroundColor: blend(t.amberAccent, t.bgRaised, 0.18),
                    borderColor: t.amber,
                    borderRadius: t.radii.sm,
                  },
                ]}>
                  <Text style={[t.monoMedium, styles.reconnectText, {color: t.amber}]}>
                    Reconnecting · attempt {reconnectState.attempt}/
                    {reconnectState.maxAttempts}
                  </Text>
                </View>
              </View>
            )}

            <View style={styles.ctaWrap}>
              <FxButton variant="ghost" full onPress={handleCancel} testID="cancel-button">
                Cancel
              </FxButton>
            </View>
          </>
        )}

        {isComplete && transferState && (
          <>
            <View style={styles.cardWrap}>
              <FxCard>
                <View style={styles.completeRow}>
                  <FxBotAvatar
                    pose={transferState.status === 'complete' ? 'sniff' : 'idle'}
                    size={68}
                  />
                  <View style={styles.completeBody}>
                    <Text style={[t.uiSemiBold, styles.completeTitle, {color: t.ink}]}>
                      {completeTitle}
                    </Text>
                    {completeSub !== '' && (
                      <Text style={[t.monoMedium, styles.completeSub, {color: completeSubColor}]}>
                        {completeSub}
                      </Text>
                    )}
                    {alarmNote !== null && (
                      <Text
                        testID="download-alarm-note"
                        style={[t.monoMedium, styles.completeSub, {color: t.ink3}]}>
                        {alarmNote}
                      </Text>
                    )}
                    {completeWarnings.map(w => (
                      <Text
                        key={w}
                        testID="download-warning"
                        style={[t.monoMedium, styles.completeSub, {color: t.red}]}>
                        {w}
                      </Text>
                    ))}
                  </View>
                </View>
              </FxCard>
            </View>

            <View style={styles.completeActions}>
              <View style={styles.completeAction}>
                <FxButton
                  variant="ghost"
                  full
                  onPress={() => navigation.goBack()}
                  testID="done-button">
                  Done
                </FxButton>
              </View>
              <View style={styles.completeAction}>
                <FxButton
                  variant="primary"
                  full
                  onPress={() => navigation.navigate('DataBrowser', {mac})}>
                  Browse
                </FxButton>
              </View>
            </View>
          </>
        )}
      </KeyboardAwareScrollView>
    </View>
  );
}

interface FileRowProps {
  t: Theme;
  entry: DataFileEntry;
  mac: string;
  count: number | null;
  selected: boolean;
  onSelect: () => void;
}

function formatCreated(ts: number): string {
  return new Date(ts * 1000).toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

// One data file: its name, writer, created date and count, or why it cannot
// be downloaded. Only a downloadable file can be chosen.
function FileRow({t, entry, mac, count, selected, onSelect}: FileRowProps) {
  const reason = notDownloadableReason(entry);
  const parts: string[] = [];
  if (entry.writerAddr !== null) {
    parts.push(
      entry.writerAddr.toUpperCase() === mac.toUpperCase()
        ? 'this unit'
        : `written by ${entry.writerAddr}`,
    );
  }
  if (entry.createdTimestamp !== null) {
    parts.push(
      entry.createdRtcSet
        ? `created ${formatCreated(entry.createdTimestamp)}`
        : 'created (clock not set)',
    );
  }
  if (reason === null) {
    parts.push(count === null ? 'count not known' : `${count} ${count === 1 ? 'cycle' : 'cycles'}`);
  }
  return (
    <Pressable
      testID={`download-file-${entry.index}`}
      accessibilityRole="radio"
      accessibilityState={{selected, disabled: reason !== null}}
      disabled={reason !== null}
      onPress={onSelect}
      style={[
        styles.fileRow,
        {borderRadius: t.radii.sm},
        selected && {backgroundColor: blend(t.brand500, t.bgRaised, 0.12)},
      ]}>
      <Text style={[t.monoSemiBold, styles.fileName, {color: reason === null ? t.ink : t.ink3}]}>
        {entryName(entry)}
      </Text>
      {parts.length > 0 && (
        <Text style={[t.monoMedium, styles.fileLine, {color: t.ink3}]}>{parts.join(' · ')}</Text>
      )}
      {reason !== null && (
        <Text style={[t.monoMedium, styles.fileLine, {color: t.amber}]}>{reason}</Text>
      )}
    </Pressable>
  );
}

interface Stat3Props {
  t: Theme;
  label: string;
  value: number | null; // null = read failed — rendered as an explicit unknown
  tone?: string;
}

function Stat3({t, label, value, tone}: Stat3Props) {
  return (
    <View style={statStyles.cell}>
      <Text style={[t.monoMedium, statStyles.label, {color: t.ink3}]}>
        {label.toUpperCase()}
      </Text>
      <Text style={[t.monoSemiBold, statStyles.value, {color: tone ?? t.ink}]}>
        {value === null ? '—' : value}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {flex: 1},
  scroll: {flex: 1},
  scrollContent: {paddingTop: 8, paddingBottom: 32},
  center: {flex: 1, justifyContent: 'center', alignItems: 'center'},
  loadingText: {fontSize: 14},
  cardWrap: {paddingHorizontal: 16, paddingTop: 8},
  ctaWrap: {paddingHorizontal: 16, paddingTop: 16},
  summaryRow: {flexDirection: 'row', gap: 8},
  rangeRow: {flexDirection: 'row', alignItems: 'center', gap: 8},
  rangeInputWrap: {flex: 1},
  rangeDash: {fontSize: 16, paddingHorizontal: 4},
  estimate: {fontSize: 11, marginTop: 8},
  cycleNote: {fontSize: 12, marginTop: 8},
  fileRow: {paddingHorizontal: 10, paddingVertical: 8},
  fileName: {fontSize: 13},
  fileLine: {fontSize: 11, marginTop: 2},
  runningHero: {
    paddingHorizontal: 16,
    paddingTop: 14,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
  },
  runningBody: {flex: 1},
  runningTitle: {fontSize: 16},
  runningMeta: {fontSize: 12, marginTop: 2},
  runningPct: {fontSize: 24},
  reconnectBox: {padding: 10, borderWidth: 1},
  reconnectText: {fontSize: 12},
  completeRow: {flexDirection: 'row', alignItems: 'center', gap: 14},
  completeBody: {flex: 1},
  completeTitle: {fontSize: 18, letterSpacing: -0.2},
  completeSub: {fontSize: 12, marginTop: 4},
  completeActions: {flexDirection: 'row', gap: 8, paddingHorizontal: 16, paddingTop: 14},
  completeAction: {flex: 1},
});

const statStyles = StyleSheet.create({
  cell: {flex: 1},
  label: {fontSize: 10, letterSpacing: 0.8, marginBottom: 4},
  value: {fontSize: 22},
});
