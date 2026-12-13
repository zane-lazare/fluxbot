import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {
  FlatList,
  PermissionsAndroid,
  Platform,
  Text,
  Pressable,
  View,
  StyleSheet,
  Alert,
} from 'react-native';
import Animated, {
  useSharedValue,
  useAnimatedStyle,
  withRepeat,
  withTiming,
  cancelAnimation,
} from 'react-native-reanimated';
import BleManager from 'react-native-ble-manager';
import {NativeStackScreenProps} from '@react-navigation/native-stack';
import {useFocusEffect} from '@react-navigation/native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {SlidersHorizontal, Bluetooth, Square, Database} from 'lucide-react-native';
import {formatDistanceToNow} from 'date-fns';
import {RootStackParamList} from '../navigation/AppNavigator';
import {CachedDevice, ConnectedDevice, ScannedDevice} from '../models/types';
import {getBLE} from '../ble/instance';
import {DeviceCard} from '../components/DeviceCard';
import {FluxBot} from '../components/FluxBot';
import {UpdateBanner} from '../components/UpdateNotice';
import {FxScreenHeader, FxButton, FxChip} from '../components/ui';
import {useTheme, Theme} from '../theme';
import {getAllDevices, getDownloadedCycleCount, forgetDevice} from '../data/database';
import {version as appVersion} from '../../package.json';

type Props = NativeStackScreenProps<RootStackParamList, 'Scan'>;

type DisplayDevice = {
  mac: string;
  isLive: boolean;
  // ConnectedDevice for the connected row (post-connect snapshot overlay)
  scanned?: ScannedDevice | ConnectedDevice;
  cached?: CachedDevice;
  isConnected?: boolean;
};

const SCAN_TIMEOUT_MS = 30_000;

function getStatusText(scanning: boolean, hasScanned: boolean, count: number): string {
  if (scanning) return 'Scanning nearby…';
  if (!hasScanned) return 'Ready to scan';
  if (count === 0) return 'No devices in range';
  return `${count} ${count === 1 ? 'device' : 'devices'} found`;
}

async function requestPermissions(): Promise<boolean> {
  if (Platform.OS !== 'android') return true;
  const granted = await PermissionsAndroid.requestMultiple([
    PermissionsAndroid.PERMISSIONS.BLUETOOTH_SCAN,
    PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT,
    PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION,
  ]);
  return Object.values(granted).every(v => v === PermissionsAndroid.RESULTS.GRANTED);
}

export function ScanScreen({navigation}: Props) {
  const insets = useSafeAreaInsets();
  const t = useTheme();
  const [devices, setDevices] = useState<Map<string, ScannedDevice>>(new Map());
  const [cachedDevices, setCachedDevices] = useState<CachedDevice[]>([]);
  const [scanning, setScanning] = useState(false);
  const [btEnabled, setBtEnabled] = useState(true);
  const [hasScanned, setHasScanned] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isFocusedRef = useRef(false);
  const ble = getBLE();
  const [hasCycles, setHasCycles] = useState(false);

  useEffect(() => {
    BleManager.checkState().then(state => setBtEnabled(state === 'on'));
    const listener = (BleManager as any).addListener(
      'BleManagerDidUpdateState',
      (args: any) => setBtEnabled(args.state === 'on'),
    );
    return () => listener.remove();
  }, []);

  useEffect(() => {
    const listener = (BleManager as any).addListener(
      'BleManagerDisconnectPeripheral',
      (args: {peripheral: string}) => {
        setDevices(prev => {
          if (!prev.has(args.peripheral)) return prev;
          const next = new Map(prev);
          next.delete(args.peripheral);
          return next;
        });
      },
    );
    return () => listener.remove();
  }, []);

  const handleForget = useCallback((mac: string, label: string) => {
    Alert.alert(
      'Forget device',
      `Remove ${label} from your scan list?\n\nDownloaded cycle data stays available in the Data Browser.`,
      [
        {text: 'Cancel', style: 'cancel'},
        {
          text: 'Forget',
          style: 'destructive',
          onPress: async () => {
            try {
              await forgetDevice(mac);
              const fresh = await getAllDevices();
              setCachedDevices(fresh);
            } catch (e) {
              Alert.alert('Error', String(e));
            }
          },
        },
      ],
    );
  }, []);

  const startScan = useCallback(async () => {
    const ok = await requestPermissions();
    if (!isFocusedRef.current) return;
    if (!ok) {
      Alert.alert(
        'Permissions Required',
        'Bluetooth and location permissions are needed to scan for devices.',
      );
      return;
    }
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    try { await ble.stopScan(); } catch {}

    setDevices(new Map());
    setScanning(true);
    setHasScanned(true);

    ble.startScan(
      device => {
        setDevices(prev => {
          const next = new Map(prev);
          next.set(device.mac, device);
          return next;
        });
      },
      error => {
        console.error('Scan error:', error);
        setScanning(false);
      },
    );

    timerRef.current = setTimeout(async () => {
      try {
        await ble.stopScan();
      } catch (e) {
        console.error('Scan stop error:', e);
      }
      setScanning(false);
    }, SCAN_TIMEOUT_MS);
  }, [ble]);

  const stopScan = useCallback(async () => {
    await ble.stopScan();
    setScanning(false);
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, [ble]);

  useFocusEffect(
    useCallback(() => {
      isFocusedRef.current = true;
      getAllDevices().then(setCachedDevices).catch(() => {});
      getDownloadedCycleCount().then(count => setHasCycles(count > 0)).catch(() => {});
      if (btEnabled) startScan();
      return () => {
        isFocusedRef.current = false;
        stopScan().catch(() => {});
      };
    }, [btEnabled, startScan, stopScan]),
  );

  const handleEnableBluetooth = useCallback(async () => {
    try {
      await BleManager.enableBluetooth();
    } catch {
      Alert.alert('Bluetooth Required', 'Please enable Bluetooth in Settings to scan for devices.');
    }
  }, []);

  useEffect(() => {
    if (btEnabled && isFocusedRef.current) startScan();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [btEnabled]);

  const connectedMac = ble.connectedMac;
  const connectedDeviceCache = connectedMac ? ble.getCachedDevice(connectedMac) : null;
  const sortedDevices = useMemo(() => {
    const result: DisplayDevice[] = [];
    const liveMacs = new Set(devices.keys());
    if (connectedMac) {
      // Once connected, the post-connect snapshot is the source of truth for
      // identity fields the user reads on the card (name, firmwareVersion):
      // the firmware's DIS read returns the canonical "0.17.1+0" while the
      // ad-payload's compact "1.1" is just the bytes that fit in the advert.
      // Overlay the live scan's transient fields (rssi) so signal strength
      // still updates as the radio sees new packets.
      if (connectedDeviceCache) {
        const live = liveMacs.has(connectedMac) ? devices.get(connectedMac) : undefined;
        const scanned = live
          ? {...connectedDeviceCache, rssi: live.rssi, lastSeen: live.lastSeen}
          : connectedDeviceCache;
        result.push({mac: connectedMac, isLive: true, scanned});
      } else if (liveMacs.has(connectedMac)) {
        result.push({mac: connectedMac, isLive: true, scanned: devices.get(connectedMac)!});
      } else {
        const cached = cachedDevices.find(c => c.mac === connectedMac);
        if (cached) result.push({mac: connectedMac, isLive: false, cached, isConnected: true});
      }
    }
    const liveEntries = Array.from(devices.values())
      .filter(d => d.mac !== connectedMac)
      .sort((a, b) => b.rssi - a.rssi);
    for (const scanned of liveEntries) {
      result.push({mac: scanned.mac, isLive: true, scanned});
    }
    const cachedOnly = cachedDevices
      .filter(c => !liveMacs.has(c.mac) && c.mac !== connectedMac)
      .sort((a, b) => b.lastSeen.getTime() - a.lastSeen.getTime());
    for (const cached of cachedOnly) {
      result.push({mac: cached.mac, isLive: false, cached});
    }
    return result;
  }, [devices, cachedDevices, connectedMac, connectedDeviceCache]);

  const showSleepingEmpty = !hasScanned && sortedDevices.length === 0;
  // "Found" means heard in this scan, or connected: a connected unit stops
  // advertising. Saved units listed from the database do not count.
  const foundCount = sortedDevices.filter(d => d.isLive || d.isConnected).length;
  const statusText = getStatusText(scanning, hasScanned, foundCount);

  return (
    <View style={[styles.container, {backgroundColor: t.bg, paddingTop: insets.top}]}>
      <FxScreenHeader
        title="Fluxbot Scanner"
        subtitle={`v${appVersion}`}
        actions={
          <Pressable
            onPress={() => navigation.navigate('Settings')}
            testID="settings-button"
            accessibilityLabel="Settings"
            style={[styles.gearBtn, {borderRadius: t.radii.sm}]}>
            <SlidersHorizontal size={20} color={t.ink3} />
          </Pressable>
        }
      />

      <UpdateBanner />

      {!btEnabled && (
        <Pressable
          onPress={handleEnableBluetooth}
          testID="bt-banner"
          style={[styles.btBanner, {backgroundColor: t.redAccent, borderRadius: t.radii.sm}]}>
          <Text style={[t.uiSemiBold, styles.btBannerText, {color: t.brandFg}]}>Bluetooth is off</Text>
          <Text style={[t.uiMedium, styles.btBannerAction, {color: t.brandFg}]}>Tap to enable</Text>
        </Pressable>
      )}

      <View style={[styles.statusRow, {borderBottomColor: t.line}]}>
        <View style={styles.statusIconWrap}>
          {scanning && <ScanPulse t={t} />}
          <Bluetooth size={22} color={t.brand500} />
        </View>
        <Text style={[t.uiSemiBold, styles.statusText, {color: t.ink}]}>{statusText}</Text>
        <FxButton
          variant={scanning ? 'secondary' : 'primary'}
          size="sm"
          icon={scanning ? <Square size={14} color={t.brand500} /> : undefined}
          onPress={!btEnabled ? handleEnableBluetooth : scanning ? stopScan : startScan}
          testID="scan-button">
          {!btEnabled ? 'BT Off' : scanning ? 'Stop' : 'Scan'}
        </FxButton>
      </View>

      <FlatList
        data={sortedDevices}
        keyExtractor={item => item.mac}
        renderItem={({item}) => {
          if (item.isLive && item.scanned) {
            return (
              <View testID="device-row-live">
                <DeviceCard
                  device={item.scanned}
                  isConnected={ble.connectedMac === item.mac}
                  siteId={cachedDevices.find(c => c.mac === item.mac)?.siteId}
                  onPress={() => {
                    if (!btEnabled) {
                      handleEnableBluetooth();
                      return;
                    }
                    navigation.navigate('DeviceDetail', {mac: item.mac});
                  }}
                  onLongPress={() => handleForget(
                    item.mac,
                    item.scanned?.name ?? item.cached?.deviceId ?? item.mac,
                  )}
                />
              </View>
            );
          }
          const cached = item.cached!;
          const isConn = item.isConnected === true;
          const siteIsKnown = cached.siteId !== undefined && cached.siteId !== 'UNKNOWN';
          return (
            <Pressable
              testID={isConn ? `device-row-connected-${item.mac}` : `device-row-cached-${item.mac}`}
              onPress={() => {
                if (!btEnabled) {
                  handleEnableBluetooth();
                  return;
                }
                navigation.navigate('DeviceDetail', {mac: item.mac});
              }}
              onLongPress={() => handleForget(item.mac, cached.deviceId ?? item.mac)}
              delayLongPress={500}
              style={[styles.cachedRow, !isConn && styles.cachedRowDim, {
                backgroundColor: t.bgRaised,
                borderColor: isConn ? t.brand500 : t.line,
                borderRadius: t.radii.md,
              }]}>
              <View style={[styles.cachedDot, {backgroundColor: isConn ? t.brand500 : t.ink4}]} />
              <View style={styles.flex}>
                <View style={styles.cachedTopRow}>
                  <Text style={[t.uiSemiBold, styles.cachedDeviceId, {color: isConn ? t.ink : t.ink2}]}>
                    {cached.deviceId}
                  </Text>
                  {isConn ? (
                    <FxChip tone="brand">Connected</FxChip>
                  ) : (
                    <Text style={[t.monoMedium, styles.cachedLastSeen, {color: t.ink3}]}>
                      {formatDistanceToNow(cached.lastSeen, {addSuffix: true})}
                    </Text>
                  )}
                </View>
                <Text style={[t.uiMedium, siteIsKnown ? styles.cachedSite : styles.cachedSiteEmpty, {color: t.ink3}]}>
                  {siteIsKnown ? cached.siteId : 'No site assigned'}
                </Text>
              </View>
            </Pressable>
          );
        }}
        ListEmptyComponent={
          showSleepingEmpty ? (
            <View style={styles.empty}>
              <View style={[styles.emptyFrame, {backgroundColor: t.bgSunk, borderColor: t.line, borderRadius: t.radii.lg}]}>
                <FluxBot pose="sleep" size={120} withGround />
                <Text style={[t.monoMedium, styles.zzz, {color: t.ink4}]}>Z Z Z</Text>
              </View>
              <Text style={[t.uiSemiBold, styles.emptyTitle, {color: t.ink}]}>No devices yet</Text>
              <Text style={[t.uiMedium, styles.emptyHelp, {color: t.ink3}]}>
                Activate a sensor with the reed switch to make it visible. Keep your phone within 10 m.
              </Text>
            </View>
          ) : null
        }
        contentContainerStyle={styles.list}
      />

      {hasCycles && (
        <View style={[styles.actions, {borderTopColor: t.line}]}>
          <FxButton
            variant="primary"
            full
            icon={<Database size={16} color={t.brandFg} />}
            onPress={() => navigation.navigate('DataBrowser', {})}
            testID="browse-data-button">
            Browse Data
          </FxButton>
        </View>
      )}
    </View>
  );
}

function ScanPulse({t}: {t: Theme}) {
  const scale = useSharedValue(1);
  const opacity = useSharedValue(0.6);

  useEffect(() => {
    scale.value = withRepeat(
      withTiming(1.6, {duration: 1200}),
      -1,
      false,
    );
    opacity.value = withRepeat(
      withTiming(0, {duration: 1200}),
      -1,
      false,
    );
    return () => {
      cancelAnimation(scale);
      cancelAnimation(opacity);
    };
  }, [opacity, scale]);

  const animatedStyle = useAnimatedStyle(() => ({
    transform: [{scale: scale.value}],
    opacity: opacity.value,
  }));

  return (
    <Animated.View
      pointerEvents="none"
      style={[
        styles.pulse,
        {borderColor: t.brand500},
        animatedStyle,
      ]}
    />
  );
}

const styles = StyleSheet.create({
  container: {flex: 1},
  flex: {flex: 1},
  gearBtn: {
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  btBanner: {
    paddingVertical: 10,
    paddingHorizontal: 16,
    marginHorizontal: 16,
    marginBottom: 8,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  btBannerText: {fontSize: 14},
  btBannerAction: {fontSize: 13},
  statusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: 1,
  },
  statusIconWrap: {
    position: 'relative',
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pulse: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    borderWidth: 2,
    borderRadius: 22,
  },
  statusText: {flex: 1, fontSize: 15},
  list: {paddingTop: 8, paddingBottom: 32},
  empty: {
    alignItems: 'center',
    paddingHorizontal: 32,
    paddingTop: 32,
  },
  emptyFrame: {
    width: 168,
    height: 168,
    alignItems: 'center',
    justifyContent: 'center',
    position: 'relative',
    borderWidth: 1,
    overflow: 'hidden',
  },
  zzz: {
    position: 'absolute',
    top: 10,
    left: 10,
    fontSize: 10,
    letterSpacing: 1.5,
  },
  emptyTitle: {fontSize: 22, marginTop: 24, marginBottom: 8, textAlign: 'center'},
  emptyHelp: {fontSize: 14, lineHeight: 20, textAlign: 'center', maxWidth: 300},
  cachedRow: {
    padding: 12,
    marginHorizontal: 16,
    marginBottom: 8,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  cachedRowDim: {opacity: 0.7},
  cachedDot: {width: 10, height: 10, borderRadius: 5},
  cachedTopRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 8,
  },
  cachedDeviceId: {fontSize: 15},
  cachedSite: {fontSize: 12, marginTop: 2},
  cachedSiteEmpty: {fontSize: 12, marginTop: 2, fontStyle: 'italic'},
  cachedLastSeen: {fontSize: 11},
  actions: {
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderTopWidth: 1,
  },
});
