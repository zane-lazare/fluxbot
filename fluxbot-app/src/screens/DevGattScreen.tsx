import React, {useCallback, useEffect, useRef, useState} from 'react';
import {ScrollView, View, Text, StyleSheet} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {FxScreenHeader, FxSectionLabel, FxCard, FxInput, FxButton} from '../components/ui';
import {useTheme} from '../theme';
import {getBLE} from '../ble/instance';
import {runDevGattAction, DevGattParams, DevGattState} from './devGattActions';

interface Props {
  route: {params: DevGattParams};
  navigation: {goBack: () => void};
}

/**
 * Debug-only raw GATT console. Reached by deep link
 * (fluxbot://dev/gatt/<mac>?action=…) or the Dev GATT card on Device Tools.
 * Replaces nRF Connect on the bench: per-characteristic notify control,
 * arbitrary writes, reads, and a bare link with no live stream unless
 * hold-stream is on. Every step is one DEVGATT line, on screen and in logcat.
 */
export function DevGattScreen({route, navigation}: Props) {
  const {mac} = route.params;
  const insets = useSafeAreaInsets();
  const t = useTheme();

  const [lines, setLines] = useState<string[]>([]);
  const [char, setChar] = useState(route.params.char ?? '');
  const [hex, setHex] = useState(route.params.hex ?? '');
  const stateRef = useRef<DevGattState>({releaseStream: null});

  const log = useCallback((line: string) => {
    console.log(line);
    setLines(prev => [...prev, line]);
  }, []);

  // getBLE() is called inside so `run` stays stable even when a test mock
  // returns a fresh object per call; a `ble` dependency here would re-fire
  // the mount effect on every render.
  const run = useCallback(
    (params: DevGattParams) => runDevGattAction(getBLE(), params, log, stateRef.current),
    [log],
  );

  // Run the route's action on mount and whenever a new deep link lands
  // (singleTask activity -> onNewIntent -> same screen, new params). The
  // deps are primitives, so an identical URI does not re-run; callers add
  // &n=<nonce> to repeat an action.
  const {action, char: pChar, hex: pHex, on: pOn, n: pN} = route.params;
  useEffect(() => {
    if (action) {
      run({mac, action, char: pChar, hex: pHex, on: pOn});
    }
  }, [run, mac, action, pChar, pHex, pOn, pN]);

  useEffect(() => {
    const state = stateRef.current;
    return () => {
      state.releaseStream?.();
      state.releaseStream = null;
    };
  }, []);

  return (
    <View style={[styles.container, {backgroundColor: t.bg, paddingTop: insets.top}]}>
      <FxScreenHeader title="Dev GATT" subtitle={mac} onBack={() => navigation.goBack()} />
      <ScrollView contentContainerStyle={styles.body}>
        <FxSectionLabel>Characteristic</FxSectionLabel>
        <FxCard>
          <FxInput label="Short id (4 hex)" value={char} onChangeText={setChar} mono placeholder="0028" testID="devgatt-char" />
          <FxInput label="Hex to write" value={hex} onChangeText={setHex} mono placeholder="2C01" testID="devgatt-hex" />
          <View style={styles.row}>
            <FxButton size="sm" onPress={() => run({mac, action: 'connect'})} testID="devgatt-connect">Connect</FxButton>
            <FxButton size="sm" onPress={() => run({mac, action: 'read', char})} testID="devgatt-read">Read</FxButton>
            <FxButton size="sm" onPress={() => run({mac, action: 'write', char, hex})} testID="devgatt-write">Write</FxButton>
          </View>
          <View style={styles.row}>
            <FxButton size="sm" onPress={() => run({mac, action: 'notify', char, on: '1'})} testID="devgatt-notify-on">Notify on</FxButton>
            <FxButton size="sm" onPress={() => run({mac, action: 'notify', char, on: '0'})} testID="devgatt-notify-off">Notify off</FxButton>
          </View>
          <View style={styles.row}>
            <FxButton size="sm" variant="secondary" onPress={() => run({mac, action: 'hold-stream', on: stateRef.current.releaseStream ? '0' : '1'})} testID="devgatt-hold-stream">
              {stateRef.current.releaseStream ? 'Release stream' : 'Hold stream'}
            </FxButton>
            <FxButton size="sm" variant="secondary" onPress={() => run({mac, action: 'disconnect'})} testID="devgatt-disconnect">Disconnect</FxButton>
          </View>
        </FxCard>

        <FxSectionLabel>Log</FxSectionLabel>
        <FxCard>
          <View testID="devgatt-log">
            {lines.map((l, i) => (
              <Text key={i} testID={`devgatt-line-${i}`} style={[t.monoMedium, styles.line, {color: t.ink}]}>
                {l}
              </Text>
            ))}
          </View>
        </FxCard>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {flex: 1},
  body: {padding: 16, gap: 12},
  row: {flexDirection: 'row', gap: 8, marginTop: 8, flexWrap: 'wrap'},
  line: {fontSize: 12, lineHeight: 18},
});
