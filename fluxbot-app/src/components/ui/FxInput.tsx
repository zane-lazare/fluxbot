import React, {useState} from 'react';
import {
  View, Text, TextInput, KeyboardTypeOptions, StyleSheet, ViewStyle, TextStyle, TextInputProps,
} from 'react-native';
import {useTheme} from '../../theme';

type State = 'default' | 'valid' | 'error';

interface Props {
  value: string;
  onChangeText: (v: string) => void;
  label?: string;
  hint?: string;
  state?: State;
  suffix?: string;
  mono?: boolean;
  placeholder?: string;
  keyboardType?: KeyboardTypeOptions;
  // For identifiers: let the keyboard produce capitals instead of rewriting
  // the value per keystroke (which makes predictive Android keyboards re-send
  // their composing text), and turn suggestions off (autoCorrect={false} sets
  // no-suggestions on Android).
  autoCapitalize?: TextInputProps['autoCapitalize'];
  autoCorrect?: boolean;
  spellCheck?: boolean;
  testID?: string;
  onBlur?: () => void;
  onSubmitEditing?: () => void;
}

export function FxInput({
  value, onChangeText, label, hint, state = 'default',
  suffix, mono, placeholder, keyboardType, autoCapitalize, autoCorrect, spellCheck, testID,
  onBlur, onSubmitEditing,
}: Props) {
  const t = useTheme();
  const [focused, setFocused] = useState(false);

  const borderCol =
    state === 'valid' ? t.greenAccent :
    state === 'error' ? t.redAccent :
    focused ? t.brand500 : t.line2;

  const hintCol =
    state === 'error' ? t.red :
    state === 'valid' ? t.green :
    t.ink3;

  const fieldStyle: ViewStyle = {
    backgroundColor: t.mode === 'dark' ? t.bgSunk : t.bg,
    borderWidth: focused ? 2 : 1,
    borderColor: borderCol,
    borderRadius: t.radii.sm,
  };

  const labelStyle: TextStyle = {
    color: t.ink3,
  };

  const inputStyle: TextStyle = {
    color: t.ink,
  };

  const hintStyle: TextStyle = {
    color: hintCol,
  };

  return (
    <View style={styles.wrap}>
      {label && (
        <Text style={[t.monoMedium, styles.label, labelStyle]}>
          {label.toUpperCase()}
        </Text>
      )}
      <View style={[styles.field, fieldStyle]}>
        <TextInput
          testID={testID}
          value={value}
          placeholder={placeholder}
          placeholderTextColor={t.ink4}
          onChangeText={onChangeText}
          onFocus={() => setFocused(true)}
          onBlur={() => {
            setFocused(false);
            onBlur?.();
          }}
          onSubmitEditing={onSubmitEditing}
          keyboardType={keyboardType}
          autoCapitalize={autoCapitalize}
          autoCorrect={autoCorrect}
          spellCheck={spellCheck}
          style={[
            mono ? t.monoMedium : t.uiMedium,
            styles.input,
            inputStyle,
          ]}
        />
        {suffix && (
          <Text style={[t.monoMedium, styles.suffix, {color: t.ink3}]}>
            {suffix}
          </Text>
        )}
      </View>
      {hint && (
        <Text style={[styles.hint, hintStyle]}>
          {hint}
        </Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {minWidth: 0},
  label: {fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.9, marginBottom: 6},
  field: {flexDirection: 'row', alignItems: 'center'},
  input: {flex: 1, paddingVertical: 10, paddingHorizontal: 12, fontSize: 15},
  suffix: {paddingHorizontal: 12, fontSize: 13},
  hint: {marginTop: 4, fontSize: 12, lineHeight: 16},
});
