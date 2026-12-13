import React from 'react';
import {Alert, Linking, StyleSheet, Text, View} from 'react-native';
import {FxButton, FxCard, FxSectionLabel} from './ui';
import {useTheme} from '../theme';
import {dismissUpdate, useAvailableUpdate} from '../data/updateCheck';

// The browser downloads the APK; the user then taps it to install, as for
// the first install.
function openDownload(url: string): void {
  Linking.openURL(url).catch(() =>
    Alert.alert('Could not open the download', `Open this address in a browser:\n${url}`),
  );
}

/** Scan screen: a newer app version, until it is dismissed. */
export function UpdateBanner() {
  const t = useTheme();
  const update = useAvailableUpdate();
  if (!update || update.dismissed) return null;
  return (
    <View
      testID="update-banner"
      style={[
        styles.banner,
        {backgroundColor: t.bgRaised, borderColor: t.brand500, borderRadius: t.radii.sm},
      ]}>
      <Text style={[t.uiSemiBold, styles.text, {color: t.ink}]}>
        App version {update.version} is available
      </Text>
      <View style={styles.actions}>
        <FxButton size="sm" onPress={() => openDownload(update.url)} testID="update-download">
          Download
        </FxButton>
        <FxButton
          size="sm"
          variant="ghost"
          onPress={() => {
            dismissUpdate().catch(() => {});
          }}
          testID="update-dismiss">
          Dismiss
        </FxButton>
      </View>
    </View>
  );
}

/** Settings screen: the same version, dismissed or not. */
export function UpdateSettingsRow() {
  const t = useTheme();
  const update = useAvailableUpdate();
  if (!update) return null;
  return (
    <>
      <FxSectionLabel>App update</FxSectionLabel>
      <View style={styles.cardWrap}>
        <FxCard>
          <View style={styles.row}>
            <Text style={[t.uiMedium, styles.text, {color: t.ink}]}>
              Version {update.version} is available
            </Text>
            <FxButton
              size="sm"
              variant="ghost"
              onPress={() => openDownload(update.url)}
              testID="settings-update-download">
              Download
            </FxButton>
          </View>
        </FxCard>
      </View>
    </>
  );
}

const styles = StyleSheet.create({
  banner: {
    borderWidth: 1,
    paddingVertical: 10,
    paddingHorizontal: 16,
    marginHorizontal: 16,
    marginBottom: 8,
    gap: 10,
  },
  text: {fontSize: 14, flexShrink: 1},
  actions: {flexDirection: 'row', gap: 8},
  cardWrap: {paddingHorizontal: 16},
  row: {flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10},
});
