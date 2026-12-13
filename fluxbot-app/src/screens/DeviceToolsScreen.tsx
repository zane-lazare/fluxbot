import React, {ReactNode, useCallback, useRef, useState} from 'react';
import {ActivityIndicator, Alert, ScrollView, View, Text, Pressable, StyleSheet} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {NativeStackScreenProps} from '@react-navigation/native-stack';
import {
  Settings, Disc3, Play, Crosshair, Clock, ListChecks, DownloadCloud, ChevronRight, Terminal, Power, FilePlus2,
} from 'lucide-react-native';
import {RootStackParamList} from '../navigation/AppNavigator';
import {FxScreenHeader} from '../components/ui';
import {useTheme, Theme} from '../theme';
import {getBLE} from '../ble/instance';
import {isCharacteristicMissingError, isProcedureInProgressError} from '../ble/FluxbotBLE';
import {
  NEW_FILE_TITLE,
  NEW_FILE_UNCONFIRMED_MESSAGE,
  NewFileCheck,
  checkNewDataFile,
  hasNewDataFile,
  newDataFileMessage,
  startNewDataFile,
} from '../ble/newDataFile';
import {FileKey} from '../ble/fileList';
import {holdSession} from '../ble/SessionLifecycle';
import * as db from '../data/database';
import {cycleCountdown} from '../models/schedule';
import {
  POWER_OFF_BUSY_MESSAGE,
  POWER_OFF_TITLE,
  POWER_OFF_UNSUPPORTED_MESSAGE,
  PowerOffState,
  offerDownloadFirst,
  powerOffMessage,
} from '../models/powerOff';

type Props = NativeStackScreenProps<RootStackParamList, 'DeviceTools'>;

type ToolTarget =
  | 'Config'
  | 'ServoCalibration'
  | 'TestCycle'
  | 'CO2Calibration'
  | 'SyncTime'
  | 'RawStatus'
  | 'FirmwareUpdate'
  | 'DevGatt';

interface ToolEntry {
  key: string;
  title: string;
  description: string;
  Icon: typeof Settings;
  target: ToolTarget | null;
  disabled: boolean;
}

const TOOLS: ToolEntry[] = [
  {key: 'config',   title: 'Configuration',     description: 'Device ID, site, passkey, wake schedule', Icon: Settings,       target: 'Config',           disabled: false},
  {key: 'servo',    title: 'Servo Calibration', description: 'Position slider, hold toggle, save positions', Icon: Disc3,    target: 'ServoCalibration', disabled: false},
  {key: 'test',     title: 'Test Cycle',        description: 'Run compressed test with live streaming', Icon: Play,           target: 'TestCycle',        disabled: false},
  {key: 'co2cal',   title: 'CO₂ Calibration',   description: 'Background calibration trigger',          Icon: Crosshair,      target: 'CO2Calibration',   disabled: false},
  {key: 'sync',     title: 'Sync Time',         description: 'Set device RTC to phone time',            Icon: Clock,          target: 'SyncTime',         disabled: false},
  {key: 'raw',      title: 'Raw Status',        description: 'Status flags, firmware, debug info',      Icon: ListChecks,     target: 'RawStatus',        disabled: false},
  {key: 'firmware', title: 'Firmware Update',   description: 'Over-the-air firmware update',            Icon: DownloadCloud,  target: 'FirmwareUpdate',   disabled: false},
  {key: 'poweroff', title: 'Switch off',        description: 'Close the lid and power down until a reed swipe', Icon: Power, target: null,           disabled: false},
];

// Firmware 0.23.0 and later only.
const NEW_FILE_TOOL: ToolEntry = {
  key: 'newfile', title: 'Start a new data file', description: 'Archive the current file and count cycles from 1', Icon: FilePlus2, target: null, disabled: false,
};

const DEV_TOOLS: ToolEntry[] = __DEV__
  ? [{key: 'devgatt', title: 'Dev GATT', description: 'Raw characteristic read / write / notify (debug build)', Icon: Terminal, target: 'DevGatt', disabled: false}]
  : [];

export function DeviceToolsScreen({route, navigation}: Props) {
  const {mac} = route.params;
  const insets = useSafeAreaInsets();
  const t = useTheme();
  const ble = getBLE();
  const switchingOff = useRef(false);
  const newFileOpen = useRef(false);
  // The card work takes a few seconds, up to about 25 s when it goes wrong.
  const [startingFile, setStartingFile] = useState(false);

  // Fresh counters and clock for the confirm dialog: what is still on the
  // card, and whether a baseline is running (it is lost on power-off).
  const readPowerOffState = useCallback(async (): Promise<PowerOffState> => {
    const cycleCount = await ble.readCycleCount(mac);
    const lastCollected = await ble.readLastCollected(mac);
    await ble.readDeviceTime(mac); // refreshes the cached clock drift
    const pendingCycles =
      cycleCount === null || lastCollected === null ? null : cycleCount - lastCollected;
    const phase = cycleCountdown(ble.getCachedDevice(mac), Date.now())?.phase ?? null;
    return {pendingCycles, phase};
  }, [ble, mac]);

  const switchOff = useCallback(async () => {
    try {
      // On success the unit drops the link and the device page's disconnect
      // alert ("Unit switched off") takes over.
      await ble.powerOff(mac);
    } catch (e) {
      if (isProcedureInProgressError(e)) {
        Alert.alert('Unit busy', POWER_OFF_BUSY_MESSAGE);
      } else if (isCharacteristicMissingError(e)) {
        Alert.alert('Switch off not available', POWER_OFF_UNSUPPORTED_MESSAGE);
      } else {
        Alert.alert('Switch off failed', e instanceof Error ? e.message : String(e));
      }
    } finally {
      switchingOff.current = false;
    }
  }, [ble, mac]);

  const onSwitchOff = useCallback(async () => {
    if (switchingOff.current) return;
    switchingOff.current = true;
    let state: PowerOffState;
    try {
      state = await readPowerOffState();
    } catch {
      state = {pendingCycles: null, phase: null};
    }
    const release = () => { switchingOff.current = false; };
    Alert.alert(
      POWER_OFF_TITLE,
      powerOffMessage(state),
      [
        {text: 'Cancel', style: 'cancel', onPress: release},
        ...(offerDownloadFirst(state)
          ? [{text: 'Download first', onPress: () => { release(); navigation.navigate('DataDownload', {mac}); }}]
          : []),
        {text: 'Switch off', style: 'destructive' as const, onPress: () => { switchOff(); }},
      ],
      {cancelable: true, onDismiss: release},
    );
  }, [readPowerOffState, switchOff, navigation, mac]);

  const startFile = useCallback(async (old: FileKey) => {
    setStartingFile(true);
    const release = holdSession(); // the app may go to the background meanwhile
    try {
      const result = await startNewDataFile(ble, db, mac, old);
      if (result.kind === 'started') {
        const kept = result.archive
          ? ` The old file is on the card as ${result.archive} and is listed on the download screen.`
          : '';
        Alert.alert('New data file started', `The next cycle is number 1.${kept}`);
      } else if (result.kind === 'refused') {
        Alert.alert('No new data file', result.message);
      } else {
        Alert.alert('Not confirmed', NEW_FILE_UNCONFIRMED_MESSAGE);
      }
    } catch (e) {
      console.error('New data file:', e);
      Alert.alert('Not confirmed', NEW_FILE_UNCONFIRMED_MESSAGE);
    } finally {
      release();
      newFileOpen.current = false;
      setStartingFile(false);
    }
  }, [ble, mac]);

  const onNewFile = useCallback(async () => {
    if (newFileOpen.current) return;
    newFileOpen.current = true;
    const release = () => { newFileOpen.current = false; };
    let check: NewFileCheck;
    try {
      check = await checkNewDataFile(ble, db, mac);
    } catch (e) {
      check = {kind: 'refused', message: e instanceof Error ? e.message : String(e)};
    }
    if (check.kind === 'refused') {
      release();
      Alert.alert('No new data file', check.message);
      return;
    }
    const {state} = check;
    Alert.alert(
      NEW_FILE_TITLE,
      newDataFileMessage(state),
      [
        {text: 'Cancel', style: 'cancel', onPress: release},
        ...(state.pendingCycles === 0
          ? []
          : [{text: 'Download first', onPress: () => { release(); navigation.navigate('DataDownload', {mac}); }}]),
        {text: 'Start new file', onPress: () => { startFile(state.key); }},
      ],
      {cancelable: true, onDismiss: release},
    );
  }, [ble, startFile, navigation, mac]);

  const showNewFile = startingFile || hasNewDataFile(ble.getCachedDevice(mac)?.firmwareVersion);
  const tools = [...TOOLS, ...(showNewFile ? [NEW_FILE_TOOL] : []), ...DEV_TOOLS];

  return (
    <View style={[styles.container, {backgroundColor: t.bg, paddingTop: insets.top}]}>
      <FxScreenHeader
        title="Device tools"
        subtitle={mac}
        onBack={() => navigation.goBack()}
      />
      <ScrollView contentContainerStyle={styles.list}>
        {tools.map(tool => (
          <ToolRow
            key={tool.key}
            title={tool.title}
            description={
              tool.key === 'newfile' && startingFile
                ? 'Waiting for the unit; keep the phone near it'
                : tool.description
            }
            Icon={tool.Icon}
            disabled={tool.disabled}
            busy={tool.key === 'newfile' && startingFile}
            t={t}
            onPress={() => {
              if (tool.key === 'poweroff') {
                onSwitchOff();
              } else if (tool.key === 'newfile') {
                onNewFile();
              } else if (tool.target) {
                navigation.navigate(tool.target, {mac});
              }
            }}
          />
        ))}
      </ScrollView>
    </View>
  );
}

interface ToolRowProps {
  title: string;
  description: string;
  Icon: typeof Settings;
  disabled: boolean;
  busy: boolean;
  t: Theme;
  onPress: () => void;
}

function ToolRow({title, description, Icon, disabled, busy, t, onPress}: ToolRowProps): ReactNode {
  const displayTitle = disabled ? `${title} · soon` : title;
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled || busy}
      testID={`tool-card-${title}`}
      style={({pressed}) => [
        styles.row,
        {
          backgroundColor: t.bgRaised,
          borderColor: t.line,
          borderRadius: t.radii.md,
          opacity: disabled ? 0.4 : pressed ? 0.85 : 1,
        },
      ]}>
      <View
        style={[
          styles.iconFrame,
          {backgroundColor: t.bgSunk, borderColor: t.line, borderRadius: t.radii.sm},
        ]}>
        <Icon size={18} color={t.brand500} />
      </View>
      <View style={styles.content}>
        <Text style={[t.uiSemiBold, styles.title, {color: t.ink}]}>{displayTitle}</Text>
        <Text style={[t.uiMedium, styles.description, {color: t.ink3}]}>
          {description}
        </Text>
      </View>
      {busy ? (
        <ActivityIndicator size="small" color={t.brand500} />
      ) : (
        !disabled && <ChevronRight size={18} color={t.ink3} />
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  container: {flex: 1},
  list: {padding: 16, gap: 6, paddingBottom: 100},
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    padding: 12,
    borderWidth: 1,
  },
  iconFrame: {
    width: 38,
    height: 38,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
  },
  content: {flex: 1, minWidth: 0},
  title: {fontSize: 14, lineHeight: 17, marginBottom: 2},
  description: {fontSize: 12, lineHeight: 16},
});
