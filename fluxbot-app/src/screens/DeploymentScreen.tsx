import React, {useCallback, useEffect, useMemo, useState} from 'react';
import {Alert, StyleSheet, Text, View} from 'react-native';
import {KeyboardAwareScrollView} from 'react-native-keyboard-controller';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {NativeStackScreenProps} from '@react-navigation/native-stack';
import {format} from 'date-fns';
import {RootStackParamList} from '../navigation/AppNavigator';
import {
  FxScreenHeader,
  FxCard,
  FxSectionLabel,
  FxButton,
  FxInput,
  FxSegmented,
} from '../components/ui';
import {ReadFailedNotice} from '../components/ReadFailedNotice';
import {useTheme} from '../theme';
import {getBLE} from '../ble/instance';
import {loadSettings} from '../data/settings';
import {getCyclesFiltered, getSamplesTyped} from '../data/database';
import {computeFluxResult} from '../data/fluxCalc';
import {
  applyRangeChange,
  getDeploymentChanges,
  getOpenDeployment,
  Deployment,
  DeploymentChange,
} from '../data/deployments';
import {validateDeviceId, validateSiteId} from '../models/configValidation';
import {CycleSummary} from '../models/types';
import {cylinderDimensions, cylinderGeometry} from '../models/chamber';

type Props = NativeStackScreenProps<RootStackParamList, 'Deployment'>;
type Mode = 'geometry' | 'labels';

// The firmware's compiled defaults: a card reporting exactly these has no
// geometry of its own.
const FIRMWARE_DEFAULT_GEOMETRY = {volumeMl: 5000, areaCm2: 314};

export {cylinderDimensions, cylinderGeometry};

const positive = (s: string) => {
  const v = parseFloat(s);
  return /^\s*\d+(\.\d+)?\s*$/.test(s) && v > 0 ? v : null;
};

const day = (ts: number) => format(new Date(ts * 1000), 'yyyy-MM-dd HH:mm');

// A data file among the stored cycles: cycle numbers restart in each file,
// so a range names its file first.
const fileOf = (c: CycleSummary) => `${c.fileWriter}|${c.fileCreated}`;

interface Preview {
  cycleNumber: number;
  // Number of the cycle's data file in the picker (shown with several files).
  file: number;
  oldFlux: number | null;
  newFlux: number | null;
}

/**
 * The unit's chamber geometry and labels over time. One action for both
 * corrections: pick a range of stored cycles (from cycle N, to cycle M or
 * onwards) and set the geometry (flux is recomputed) or the device and site
 * IDs for it. Every change is logged below.
 */
export function DeploymentScreen({route, navigation}: Props) {
  const {mac} = route.params;
  const insets = useSafeAreaInsets();
  const t = useTheme();

  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [cycles, setCycles] = useState<CycleSummary[]>([]);
  const [open, setOpen] = useState<Deployment | null>(null);
  const [changes, setChanges] = useState<DeploymentChange[]>([]);
  const [suggestions, setSuggestions] = useState<Array<{label: string; d: number; h: number}>>([]);

  const [mode, setMode] = useState<Mode>('geometry');
  // The data file the range's cycle numbers belong to (fileOf key).
  const [fileSel, setFileSel] = useState('');
  const [fromText, setFromText] = useState('');
  const [toText, setToText] = useState('');
  const [diameterText, setDiameterText] = useState('');
  const [heightText, setHeightText] = useState('');
  const [deviceIdText, setDeviceIdText] = useState('');
  const [siteIdText, setSiteIdText] = useState('');
  const [preview, setPreview] = useState<Preview[]>([]);
  const [applying, setApplying] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadFailed(false);
    try {
      const all = (await getCyclesFiltered(mac, {type: 'preset', preset: 'all'}))
        .slice()
        .sort((a, b) => a.startTimestamp - b.startTimestamp);
      const dep = await getOpenDeployment(mac);
      setCycles(all);
      setOpen(dep);
      setChanges(await getDeploymentChanges(mac));
      const first = all.find(c => !dep || c.startTimestamp >= dep.startTs) ?? all[0];
      setFileSel(first ? fileOf(first) : '');
      setFromText(first ? String(first.cycleNumber) : '');
      setToText('');
      setDeviceIdText(dep?.deviceId ?? '');
      setSiteIdText(dep?.siteId ?? '');
      if (dep && dep.volumeMl !== null && dep.areaCm2 !== null) {
        const dims = cylinderDimensions(dep.volumeMl, dep.areaCm2);
        setDiameterText(String(dims.diameterMm));
        setHeightText(String(dims.heightMm));
      }
    } catch {
      setLoadFailed(true);
    } finally {
      setLoading(false);
    }
  }, [mac]);

  useEffect(() => {
    load();
  }, [load]);

  // Starting suggestions, never applied without the user: the card's
  // config.txt geometry (when not the firmware default), then the app's
  // default chamber from Settings.
  useEffect(() => {
    (async () => {
      const out: Array<{label: string; d: number; h: number}> = [];
      try {
        const ble = getBLE();
        const v = await ble.readChamberVolume(mac);
        const a = await ble.readChamberArea(mac);
        const isDefault = v === FIRMWARE_DEFAULT_GEOMETRY.volumeMl && a === FIRMWARE_DEFAULT_GEOMETRY.areaCm2;
        if (v && a && !isDefault) {
          const dims = cylinderDimensions(v, a);
          out.push({label: `From the card, unverified (${v} mL, ${a} cm²)`, d: dims.diameterMm, h: dims.heightMm});
        }
      } catch {}
      try {
        const s = await loadSettings();
        if (s.chamberDiameterMm > 0 && s.chamberHeightMm > 0) {
          out.push({label: `App default (${s.chamberDiameterMm} × ${s.chamberHeightMm} mm)`,
            d: s.chamberDiameterMm, h: s.chamberHeightMm});
        }
      } catch {}
      setSuggestions(out);
    })();
  }, [mac]);

  // The data files among the stored cycles, oldest first, numbered for the
  // picker (a unit's files never share a created time).
  const files = useMemo(() => {
    const seen = new Map<string, CycleSummary>();
    for (const c of cycles) if (!seen.has(fileOf(c))) seen.set(fileOf(c), c);
    return [...seen.entries()]
      .sort((a, b) => a[1].fileCreated - b[1].fileCreated)
      .map(([key, c], i) => ({key, n: i + 1, created: c.fileCreated, rtc: c.fileCreatedRtcSet, writer: c.fileWriter}));
  }, [cycles]);
  const fileNumber = useCallback(
    (c: CycleSummary) => files.find(f => f.key === fileOf(c))?.n ?? 0,
    [files],
  );
  const selectedFile = files.find(f => f.key === fileSel) ?? null;

  // Range: from cycle N (inclusive) to cycle M (inclusive) or onwards, both
  // numbered in the chosen file; the change applies by start time.
  const range = useMemo(() => {
    const fromN = parseInt(fromText, 10);
    const inFile = cycles.filter(c => fileOf(c) === fileSel);
    const from = inFile.find(c => c.cycleNumber === fromN);
    if (!from) return {error: 'Pick a stored cycle of the chosen file to start from'};
    let toTs: number | null = null;
    if (toText.trim() !== '') {
      const to = inFile.find(c => c.cycleNumber === parseInt(toText, 10));
      if (!to) return {error: 'Pick a stored cycle of the chosen file to end at, or leave it blank for onwards'};
      if (to.startTimestamp < from.startTimestamp) return {error: 'The end cycle is before the start'};
      toTs = to.startTimestamp + 1;
    }
    const inRange = cycles.filter(
      c => c.startTimestamp >= from.startTimestamp && (toTs === null || c.startTimestamp < toTs),
    );
    return {fromTs: from.startTimestamp, toTs, inRange};
  }, [cycles, fileSel, fromText, toText]);

  const diameter = positive(diameterText);
  const height = positive(heightText);
  const geometry = diameter && height ? cylinderGeometry(diameter, height) : null;
  const deviceIdValid = validateDeviceId(deviceIdText);
  // Upper-cased here and when applied, never in the field per keystroke.
  const siteIdOut = siteIdText.toUpperCase();
  const siteIdValid = validateSiteId(siteIdOut);
  const valuesValid = mode === 'geometry' ? geometry !== null : deviceIdValid.valid && siteIdValid.valid;
  const canApply = !('error' in range) && range.inRange.length > 0 && valuesValid && !applying;

  // Old → new flux for the first and last cycle in range (geometry only).
  useEffect(() => {
    let cancelled = false;
    setPreview([]);
    if (mode !== 'geometry' || !geometry || 'error' in range || range.inRange.length === 0) return;
    const ends = [range.inRange[0], range.inRange[range.inRange.length - 1]]
      .filter((c, i, a) => a.indexOf(c) === i);
    (async () => {
      const out: Preview[] = [];
      for (const c of ends) {
        const burst = (await getSamplesTyped(c.id)).filter((s: any) => s.phase === 'burst');
        const fr = c.crcValid && burst.length >= 2
          ? computeFluxResult(burst, geometry.volumeMl, geometry.areaCm2)
          : null;
        out.push({cycleNumber: c.cycleNumber, file: fileNumber(c), oldFlux: c.fluxUmol, newFlux: fr?.flux ?? null});
      }
      if (!cancelled) setPreview(out);
    })().catch(() => {});
    return () => {
      cancelled = true;
    };
    // geometry is derived from the two numbers below
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, geometry?.volumeMl, geometry?.areaCm2, range, mac]);

  const handleApply = useCallback(() => {
    if (!canApply || 'error' in range) return;
    // With several data files, each end names its file (numbers restart).
    const label = (c: CycleSummary) =>
      files.length > 1 ? `${c.cycleNumber} (file ${fileNumber(c)})` : String(c.cycleNumber);
    const first = label(range.inRange[0]);
    const last = label(range.inRange[range.inRange.length - 1]);
    const what = mode === 'geometry'
      ? `geometry ${geometry!.volumeMl} mL, ${geometry!.areaCm2} cm² (flux is recomputed)`
      : `device ${deviceIdText}, site ${siteIdOut}`;
    const span = range.toTs === null ? `cycle ${first} onwards` : `cycles ${first}–${last}`;
    Alert.alert(
      'Apply change',
      `Set ${what} for ${range.inRange.length} stored ${range.inRange.length === 1 ? 'cycle' : 'cycles'} (${span}). The change is logged.`,
      [
        {text: 'Cancel', style: 'cancel'},
        {
          text: 'Apply',
          onPress: async () => {
            setApplying(true);
            try {
              const change = mode === 'geometry'
                ? {kind: 'geometry' as const, volumeMl: geometry!.volumeMl, areaCm2: geometry!.areaCm2}
                : {kind: 'labels' as const, deviceId: deviceIdText, siteId: siteIdOut};
              const n = await applyRangeChange(mac, range.fromTs, range.toTs, change);
              Alert.alert('Done', `${n} ${n === 1 ? 'cycle' : 'cycles'} changed.`);
              await load();
            } catch (e) {
              Alert.alert('Change failed', `Nothing was changed. ${e instanceof Error ? e.message : ''}`);
            } finally {
              setApplying(false);
            }
          },
        },
      ],
    );
  }, [canApply, range, mode, geometry, deviceIdText, siteIdOut, mac, load, files, fileNumber]);

  const openText = open
    ? open.volumeMl !== null && open.areaCm2 !== null
      ? `${open.volumeMl} mL · ${open.areaCm2} cm²`
      : 'Not set'
    : 'No cycles downloaded yet';

  return (
    <View style={[styles.container, {backgroundColor: t.bg, paddingTop: insets.top}]}>
      <FxScreenHeader title="Chamber and labels" subtitle={mac} onBack={() => navigation.goBack()} />
      {loadFailed ? (
        <View style={styles.pad}>
          <FxCard>
            <ReadFailedNotice onRetry={load} testID="deployment-load-failed" />
          </FxCard>
        </View>
      ) : (
        <KeyboardAwareScrollView contentContainerStyle={styles.pad} bottomOffset={60}>
          <FxCard padding={12}>
            <Text style={[t.uiMedium, styles.note, {color: t.ink3}]}>Current deployment</Text>
            <Text
              testID="deployment-open-geometry"
              style={[t.monoMedium, styles.value, {color: open?.volumeMl != null ? t.ink : t.amber}]}>
              {loading ? '…' : openText}
            </Text>
            {open && (
              <Text style={[t.monoMedium, styles.note, {color: t.ink3}]}>
                {open.deviceId || '—'} · {open.siteId || '—'} · since {day(open.startTs)}
              </Text>
            )}
          </FxCard>

          <FxSectionLabel>Change a range of cycles</FxSectionLabel>
          <FxCard padding={12}>
            <FxSegmented<Mode>
              value={mode}
              onChange={setMode}
              options={[['geometry', 'Geometry'], ['labels', 'Device and site']]}
            />
            {files.length > 1 && (
              <View style={styles.fileWrap}>
                <FxSegmented<string>
                  value={fileSel}
                  onChange={setFileSel}
                  options={files.map(f => [f.key, `File ${f.n}`] as [string, string])}
                />
                {selectedFile !== null && (
                  <Text testID="deployment-file" style={[t.monoMedium, styles.note, {color: t.ink3}]}>
                    {`Cycle numbers restart in each data file. File ${selectedFile.n}: created ${selectedFile.rtc ? day(selectedFile.created) : '(clock not set)'}${selectedFile.writer.toUpperCase() === mac.toUpperCase() ? '' : `, written by ${selectedFile.writer}`}`}
                  </Text>
                )}
              </View>
            )}
            <View style={styles.row}>
              <View style={styles.cell}>
                <FxInput label="From cycle" mono value={fromText} onChangeText={setFromText}
                  keyboardType="numeric" testID="deployment-from" />
              </View>
              <View style={styles.cell}>
                <FxInput label="To cycle" mono value={toText} onChangeText={setToText}
                  placeholder="onwards" keyboardType="numeric" testID="deployment-to" />
              </View>
            </View>
            <Text testID="deployment-range" style={[t.monoMedium, styles.note,
              {color: 'error' in range ? t.red : t.ink3}]}>
              {'error' in range
                ? range.error
                : `${range.inRange.length} stored ${range.inRange.length === 1 ? 'cycle' : 'cycles'}, from ${day(range.fromTs)}${range.toTs === null ? ' onwards, and later downloads' : ''}`}
            </Text>

            {mode === 'geometry' ? (
              <>
                <View style={styles.row}>
                  <View style={styles.cell}>
                    <FxInput label="Inner diameter" mono suffix="mm" value={diameterText}
                      onChangeText={setDiameterText} keyboardType="numeric" testID="deployment-diameter" />
                  </View>
                  <View style={styles.cell}>
                    <FxInput label="Height" mono suffix="mm" value={heightText}
                      onChangeText={setHeightText} keyboardType="numeric" testID="deployment-height" />
                  </View>
                </View>
                <Text testID="deployment-computed" style={[t.monoMedium, styles.note, {color: t.ink3}]}>
                  {geometry ? `${geometry.areaCm2} cm² · ${geometry.volumeMl} mL` : 'Enter both dimensions'}
                </Text>
                {suggestions.map(sg => (
                  <FxButton key={sg.label} variant="ghost" size="sm" onPress={() => {
                    setDiameterText(String(sg.d));
                    setHeightText(String(sg.h));
                  }}>
                    {`Use: ${sg.label}`}
                  </FxButton>
                ))}
                {preview.map(p => (
                  <Text key={`${p.file}-${p.cycleNumber}`} testID="deployment-preview"
                    style={[t.monoMedium, styles.note, {color: t.ink3}]}>
                    {`Cycle ${p.cycleNumber}${files.length > 1 ? ` (file ${p.file})` : ''}: flux ${p.oldFlux === null ? '—' : p.oldFlux.toFixed(2)} → ${p.newFlux === null ? '—' : p.newFlux.toFixed(2)}`}
                  </Text>
                ))}
              </>
            ) : (
              <View style={styles.row}>
                <View style={styles.cell}>
                  <FxInput label="Device ID" value={deviceIdText} onChangeText={setDeviceIdText}
                    autoCapitalize="characters" autoCorrect={false} spellCheck={false}
                    state={deviceIdValid.valid ? 'default' : 'error'}
                    hint={deviceIdValid.valid ? undefined : deviceIdValid.error} testID="deployment-device-id" />
                </View>
                <View style={styles.cell}>
                  <FxInput label="Site ID" value={siteIdText} onChangeText={setSiteIdText}
                    autoCapitalize="characters" autoCorrect={false} spellCheck={false}
                    state={siteIdValid.valid ? 'default' : 'error'}
                    hint={siteIdValid.valid ? undefined : siteIdValid.error} testID="deployment-site-id" />
                </View>
              </View>
            )}

            <View style={styles.action}>
              <FxButton variant="primary" full disabled={!canApply} onPress={handleApply} testID="deployment-apply">
                {applying ? 'Applying…' : 'Apply to these cycles'}
              </FxButton>
            </View>
          </FxCard>

          <FxSectionLabel>Change log</FxSectionLabel>
          <FxCard padding={12}>
            {changes.length === 0 ? (
              <Text style={[t.uiMedium, styles.note, {color: t.ink3}]}>No changes yet.</Text>
            ) : (
              changes.map(c => (
                <View key={c.id} style={styles.logRow} testID="deployment-change">
                  <Text style={[t.monoMedium, styles.note, {color: t.ink}]}>
                    {`${day(c.changedAt)} · ${c.field === 'geometry' ? 'Geometry' : 'Device and site'} · ${c.cycleCount} ${c.cycleCount === 1 ? 'cycle' : 'cycles'}`}
                  </Text>
                  <Text style={[t.monoMedium, styles.note, {color: t.ink3}]}>
                    {`${c.oldValue ?? '—'} → ${c.newValue}; from ${day(c.rangeStart)}${c.rangeEnd === null ? ' onwards' : ` to ${day(c.rangeEnd)}`}`}
                  </Text>
                </View>
              ))
            )}
          </FxCard>
        </KeyboardAwareScrollView>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {flex: 1},
  pad: {paddingHorizontal: 16, paddingBottom: 40},
  row: {flexDirection: 'row', gap: 10, marginTop: 10},
  fileWrap: {marginTop: 10},
  cell: {flex: 1},
  note: {fontSize: 12, marginTop: 6},
  value: {fontSize: 16, marginTop: 4},
  action: {marginTop: 12},
  logRow: {paddingVertical: 6},
});
