import React, {useCallback, useEffect, useState, ReactNode} from 'react';
import {View, Text, Alert, StyleSheet} from 'react-native';
import {KeyboardAwareScrollView, KeyboardToolbar} from 'react-native-keyboard-controller';
import {NativeStackScreenProps} from '@react-navigation/native-stack';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {RotateCcw} from 'lucide-react-native';
import {RootStackParamList} from '../navigation/AppNavigator';
import {
  FxScreenHeader,
  FxSectionLabel,
  FxCard,
  FxButton,
  FxInput,
  FxStat,
  FxSegmented,
} from '../components/ui';
import {UpdateSettingsRow} from '../components/UpdateNotice';
import {useTheme, useThemeMode} from '../theme';
import {AppSettings, CachedDevice, DEFAULT_SETTINGS} from '../models/types';
import {cylinderGeometry} from '../models/chamber';
import {loadSettings, saveSetting} from '../data/settings';
import {sqlExec, getHiddenDevices, unhideDevice} from '../data/database';
import {version as appVersion} from '../../package.json';

// Chamber dimensions in mm, to 0.1 mm (the default diameter is 103.6);
// NaN when the text is not a plain non-negative number.
function parseMm(text: string): number {
  if (!/^\s*\d+(\.\d*)?\s*$/.test(text)) return NaN;
  return Math.round(parseFloat(text) * 10) / 10;
}

type Props = NativeStackScreenProps<RootStackParamList, 'Settings'>;

export function SettingsScreen({navigation}: Props) {
  const insets = useSafeAreaInsets();
  const t = useTheme();
  const {themeMode, setThemeMode} = useThemeMode();

  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const [diameter, setDiameter] = useState(0);
  const [height, setHeight] = useState(0);
  const [geometryDirty, setGeometryDirty] = useState(false);
  const [hiddenDevices, setHiddenDevices] = useState<CachedDevice[]>([]);
  // Numeric fields keep the raw typed text so the field can be cleared or
  // mid-edit without desyncing from the committed value. Parsing happens on
  // blur/submit; a failed parse restores the last valid value into the field.
  const [diameterText, setDiameterText] = useState('0');
  const [heightText, setHeightText] = useState('0');
  const [driftText, setDriftText] = useState(
    String(DEFAULT_SETTINGS.clockDriftThresholdSec),
  );
  const [liveIntervalText, setLiveIntervalText] = useState(
    String(DEFAULT_SETTINGS.liveReadingIntervalSec),
  );

  const loadHidden = useCallback(async () => {
    const rows = await getHiddenDevices();
    setHiddenDevices(rows);
  }, []);

  useEffect(() => {
    loadHidden().catch(() => {});
  }, [loadHidden]);

  useEffect(() => {
    loadSettings().then(s => {
      setSettings(s);
      setDiameter(s.chamberDiameterMm);
      setHeight(s.chamberHeightMm);
      setDiameterText(String(s.chamberDiameterMm));
      setHeightText(String(s.chamberHeightMm));
      setDriftText(String(s.clockDriftThresholdSec));
      setLiveIntervalText(String(s.liveReadingIntervalSec));
    });
  }, []);

  const updateSetting = useCallback(
    async <K extends keyof AppSettings>(key: K, value: AppSettings[K]) => {
      setSettings(prev => ({...prev, [key]: value}));
      await saveSetting(key, value);
    },
    [],
  );

  const handleClearDatabase = useCallback(() => {
    Alert.alert(
      'Clear Database',
      'This will delete all downloaded cycles and device cache. This cannot be undone.',
      [
        {text: 'Cancel', style: 'cancel'},
        {
          text: 'Clear',
          style: 'destructive',
          onPress: async () => {
            try {
              await sqlExec('DELETE FROM samples');
              await sqlExec('DELETE FROM cycles');
              await sqlExec('DELETE FROM readings');
              await sqlExec('DELETE FROM connections');
              await sqlExec('DELETE FROM devices');
              Alert.alert('Done', 'Database cleared.');
            } catch (e) {
              Alert.alert('Error', String(e));
            }
          },
        },
      ],
    );
  }, []);

  const handleRestore = useCallback(
    async (mac: string) => {
      try {
        await unhideDevice(mac);
        await loadHidden();
      } catch (e) {
        Alert.alert('Error', String(e));
      }
    },
    [loadHidden],
  );

  const commitDiameter = useCallback(() => {
    const n = parseMm(diameterText);
    if (!isNaN(n) && n >= 0) {
      setDiameterText(String(n));
      if (n !== diameter) {
        setDiameter(n);
        setGeometryDirty(true);
      }
    } else {
      setDiameterText(String(diameter));
    }
  }, [diameterText, diameter]);

  const commitHeight = useCallback(() => {
    const n = parseMm(heightText);
    if (!isNaN(n) && n >= 0) {
      setHeightText(String(n));
      if (n !== height) {
        setHeight(n);
        setGeometryDirty(true);
      }
    } else {
      setHeightText(String(height));
    }
  }, [heightText, height]);

  const commitDrift = useCallback(() => {
    const n = parseInt(driftText, 10);
    if (!isNaN(n) && n >= 0) {
      setDriftText(String(n));
      if (n !== settings.clockDriftThresholdSec) {
        updateSetting('clockDriftThresholdSec', n);
      }
    } else {
      setDriftText(String(settings.clockDriftThresholdSec));
    }
  }, [driftText, settings.clockDriftThresholdSec, updateSetting]);

  const commitLiveInterval = useCallback(() => {
    const n = parseInt(liveIntervalText, 10);
    if (!isNaN(n) && n >= 0) {
      setLiveIntervalText(String(n));
      if (n !== settings.liveReadingIntervalSec) {
        updateSetting('liveReadingIntervalSec', n);
      }
    } else {
      setLiveIntervalText(String(settings.liveReadingIntervalSec));
    }
  }, [liveIntervalText, settings.liveReadingIntervalSec, updateSetting]);

  const handleSaveChamber = useCallback(async () => {
    // Commit any un-blurred edits first so Save can never persist a value
    // the field no longer shows.
    const dN = parseMm(diameterText);
    const hN = parseMm(heightText);
    const d = !isNaN(dN) && dN >= 0 ? dN : diameter;
    const h = !isNaN(hN) && hN >= 0 ? hN : height;
    setDiameter(d);
    setHeight(h);
    setDiameterText(String(d));
    setHeightText(String(h));
    const {areaCm2, volumeMl} = cylinderGeometry(d, h);
    await saveSetting('chamberDiameterMm', d);
    await saveSetting('chamberHeightMm', h);
    await saveSetting('chamberAreaCm2Default', areaCm2);
    await saveSetting('chamberVolumeMlDefault', volumeMl);
    setSettings(prev => ({
      ...prev,
      chamberDiameterMm: d,
      chamberHeightMm: h,
      chamberAreaCm2Default: areaCm2,
      chamberVolumeMlDefault: volumeMl,
    }));
    setGeometryDirty(false);
    Alert.alert('Saved', `Chamber: ${areaCm2} cm², ${volumeMl} mL`);
  }, [diameterText, heightText, diameter, height]);

  const {areaCm2: computedAreaCm2, volumeMl: computedVolumeMl} =
    diameter > 0 && height > 0 ? cylinderGeometry(diameter, height) : {areaCm2: 0, volumeMl: 0};

  return (
    <>
      <View style={[styles.container, {backgroundColor: t.bg, paddingTop: insets.top}]}>
        <FxScreenHeader title="Settings" onBack={() => navigation.goBack()} />
        <KeyboardAwareScrollView
          style={styles.flex}
          contentContainerStyle={styles.content}
          bottomOffset={60}>
          {/* Chamber */}
          <FxSectionLabel right="cylinder">Default chamber for new devices</FxSectionLabel>
          <View style={styles.cardWrap}>
            <FxCard>
              <View style={styles.row2}>
                <View style={styles.flex}>
                  <FxInput
                    label="Diameter"
                    value={diameterText}
                    onChangeText={setDiameterText}
                    onBlur={commitDiameter}
                    onSubmitEditing={commitDiameter}
                    suffix="mm"
                    mono
                    keyboardType="numeric"
                    testID="diameter-input"
                  />
                </View>
                <View style={styles.flex}>
                  <FxInput
                    label="Height"
                    value={heightText}
                    onChangeText={setHeightText}
                    onBlur={commitHeight}
                    onSubmitEditing={commitHeight}
                    suffix="mm"
                    mono
                    keyboardType="numeric"
                    testID="height-input"
                  />
                </View>
              </View>
              <View style={styles.statRow}>
                <View style={styles.flex}>
                  <FxStat label="Area" value={String(computedAreaCm2)} unit="cm²" />
                </View>
                <View style={styles.flex}>
                  <FxStat label="Volume" value={String(computedVolumeMl)} unit="mL" />
                </View>
              </View>
              <Text style={[t.uiMedium, styles.hint, {color: t.ink3}]}>
                Used in flux calculation. Empty values disable flux µmol output.
              </Text>
              <View style={styles.saveBtnWrap}>
                <FxButton
                  variant="primary"
                  full
                  disabled={!geometryDirty}
                  onPress={handleSaveChamber}>
                  Save Chamber Geometry
                </FxButton>
              </View>
            </FxCard>
          </View>

          {/* Defaults */}
          <FxSectionLabel>Defaults</FxSectionLabel>
          <View style={styles.cardWrap}>
            <FxCard>
              <FxInput
                label="Clock drift threshold"
                value={driftText}
                onChangeText={setDriftText}
                onBlur={commitDrift}
                onSubmitEditing={commitDrift}
                suffix="seconds"
                mono
                keyboardType="numeric"
                testID="clock-drift-input"
              />
              <View style={styles.gap} />
              <FxInput
                label="Live reading interval"
                value={liveIntervalText}
                onChangeText={setLiveIntervalText}
                onBlur={commitLiveInterval}
                onSubmitEditing={commitLiveInterval}
                suffix="seconds"
                mono
                keyboardType="numeric"
                testID="live-interval-input"
              />
              <Text style={[t.uiMedium, styles.hint, {color: t.ink3}]}>
                Each device's chamber is set on its Chamber row, for a range of its cycles. This default is only offered there as a suggestion; saving it changes no stored flux.
              </Text>
            </FxCard>
          </View>

          {/* Appearance */}
          <FxSectionLabel>Appearance</FxSectionLabel>
          <View style={styles.cardWrap}>
            <FxCard padding={12}>
              <SettingRow label="Theme">
                <FxSegmented
                  value={themeMode}
                  onChange={(v: 'system' | 'light' | 'dark') => setThemeMode(v)}
                  options={[
                    ['system', 'System'],
                    ['light', 'Light'],
                    ['dark', 'Dark'],
                  ]}
                />
              </SettingRow>
            </FxCard>
          </View>

          {/* Units */}
          <FxSectionLabel>Units</FxSectionLabel>
          <View style={styles.cardWrap}>
            <FxCard padding={12}>
              <SettingRow label="Temperature">
                <FxSegmented
                  value={settings.tempUnit}
                  onChange={v => updateSetting('tempUnit', v)}
                  options={[['C', '°C'], ['F', '°F']]}
                />
              </SettingRow>
              <Divider />
              <SettingRow label="Pressure">
                <FxSegmented
                  value={settings.pressureUnit}
                  onChange={v => updateSetting('pressureUnit', v)}
                  options={[
                    ['hPa', 'hPa'],
                    ['mbar', 'mbar'],
                    ['mmHg', 'mmHg'],
                  ]}
                />
              </SettingRow>
            </FxCard>
          </View>

          {/* Export */}
          <FxSectionLabel>Export</FxSectionLabel>
          <View style={styles.cardWrap}>
            <FxCard padding={12}>
              <SettingRow label="Timestamp">
                <FxSegmented
                  value={settings.timestampFormat}
                  onChange={v => updateSetting('timestampFormat', v)}
                  options={[['iso', 'ISO 8601'], ['unix', 'Unix']]}
                />
              </SettingRow>
              <Divider />
              <SettingRow label="CSV delimiter">
                <FxSegmented
                  value={settings.csvDelimiter}
                  onChange={v => updateSetting('csvDelimiter', v)}
                  options={[[',', 'Comma'], ['\t', 'Tab']]}
                />
              </SettingRow>
            </FxCard>
          </View>

          {/* Hidden Devices */}
          <FxSectionLabel>Hidden devices</FxSectionLabel>
          <View style={styles.cardWrap}>
            <FxCard padding={12}>
              {hiddenDevices.length === 0 ? (
                <Text style={[t.uiMedium, styles.emptyHint, {color: t.ink3}]}>
                  No hidden devices.
                </Text>
              ) : (
                hiddenDevices.map((dev, i) => (
                  <React.Fragment key={dev.mac}>
                    {i > 0 && <Divider />}
                    <View style={styles.hiddenRow}>
                      <View style={styles.flex}>
                        <Text style={[t.uiSemiBold, styles.hiddenName, {color: t.ink}]}>
                          {dev.deviceId || '(no name)'}
                        </Text>
                        <Text style={[t.monoMedium, styles.hiddenMac, {color: t.ink3}]}>
                          {dev.siteId || 'UNKNOWN'} · {dev.mac}
                        </Text>
                      </View>
                      <FxButton
                        variant="ghost"
                        size="sm"
                        icon={<RotateCcw size={14} color={t.ink2} />}
                        onPress={() => handleRestore(dev.mac)}
                        testID={`restore-${dev.mac}`}>
                        Restore
                      </FxButton>
                    </View>
                  </React.Fragment>
                ))
              )}
            </FxCard>
          </View>

          <UpdateSettingsRow />

          {/* Help */}
          <FxSectionLabel>Help</FxSectionLabel>
          <View style={styles.cardWrap}>
            <FxCard>
              <FxButton
                variant="ghost"
                full
                onPress={() => navigation.navigate('Walkthrough')}
                testID="settings-walkthrough">
                Show walkthrough
              </FxButton>
            </FxCard>
          </View>

          {/* Local data */}
          <FxSectionLabel>Local data</FxSectionLabel>
          <View style={styles.cardWrap}>
            <FxCard>
              <FxButton variant="danger" full onPress={handleClearDatabase}>
                Clear Local Database
              </FxButton>
            </FxCard>
          </View>

          {/* Footer */}
          <Text style={[t.monoMedium, styles.footer, {color: t.ink3}]}>
            Fluxbot Companion · v{appVersion}
          </Text>
        </KeyboardAwareScrollView>
      </View>
      <KeyboardToolbar />
    </>
  );
}

interface SettingRowProps {
  label: string;
  children: ReactNode;
}

function SettingRow({label, children}: SettingRowProps) {
  const t = useTheme();
  return (
    <View style={styles.settingRow}>
      <Text style={[t.uiMedium, styles.settingLabel, {color: t.ink}]}>{label}</Text>
      <View style={styles.settingControl}>{children}</View>
    </View>
  );
}

function Divider() {
  const t = useTheme();
  return <View style={[styles.divider, {backgroundColor: t.line}]} />;
}

const styles = StyleSheet.create({
  container: {flex: 1},
  flex: {flex: 1},
  content: {paddingBottom: 60},
  cardWrap: {paddingHorizontal: 16},
  row2: {flexDirection: 'row', gap: 10},
  statRow: {flexDirection: 'row', gap: 8, marginTop: 12},
  hint: {fontSize: 11, lineHeight: 15, marginTop: 10},
  saveBtnWrap: {marginTop: 12},
  gap: {height: 10},
  settingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    paddingVertical: 6,
  },
  settingLabel: {fontSize: 13},
  settingControl: {flex: 1},
  divider: {height: 1, marginVertical: 4},
  hiddenRow: {flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 6},
  hiddenName: {fontSize: 13, marginBottom: 2},
  hiddenMac: {fontSize: 11},
  emptyHint: {fontSize: 12, paddingVertical: 6, textAlign: 'center'},
  footer: {fontSize: 11, textAlign: 'center', marginTop: 18, marginHorizontal: 16},
});
