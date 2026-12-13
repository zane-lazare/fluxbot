import React from 'react';
import {View, Text, StyleSheet} from 'react-native';
import {FxButton} from './ui';
import {useTheme} from '../theme';

interface Props {
  onRetry: () => void;
  message?: string;
  testID?: string;
}

/**
 * Inline failed state for BLE reads that resolved to null. Renders the
 * failure explicitly with a Retry affordance instead of letting a screen
 * fall back to fabricated zeros (1970 timestamps, 0-filled forms).
 */
export function ReadFailedNotice({
  onRetry,
  message = "Couldn't read from the device",
  testID = 'read-failed',
}: Props) {
  const t = useTheme();
  return (
    <View style={styles.row} testID={testID}>
      <Text style={[t.uiMedium, styles.text, {color: t.ink2}]}>{message}</Text>
      <FxButton
        variant="ghost"
        size="sm"
        onPress={onRetry}
        testID={`${testID}-retry`}>
        Retry
      </FxButton>
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  text: {fontSize: 13, flex: 1},
});
