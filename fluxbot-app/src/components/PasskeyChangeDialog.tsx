import React, {useEffect, useState} from 'react';
import {
  Modal,
  View,
  Text,
  TextInput,
  TouchableOpacity,
  StyleSheet,
} from 'react-native';
import {validatePasskey} from '../models/configValidation';
import {useTheme} from '../theme';

interface PasskeyChangeDialogProps {
  visible: boolean;
  onDismiss: () => void;
  onSubmit: (currentPasskey: string, newPasskey: string) => Promise<void>;
}

export function PasskeyChangeDialog({
  visible,
  onDismiss,
  onSubmit,
}: PasskeyChangeDialogProps) {
  const t = useTheme();
  const [currentPasskey, setCurrentPasskey] = useState('');
  const [newPasskey, setNewPasskey] = useState('');
  const [confirmPasskey, setConfirmPasskey] = useState('');
  const [submitting, setSubmitting] = useState(false);

  // Every open starts with blank fields — stale passkeys from a previous
  // open must never survive into a new session.
  useEffect(() => {
    if (visible) {
      setCurrentPasskey('');
      setNewPasskey('');
      setConfirmPasskey('');
      setSubmitting(false);
    }
  }, [visible]);

  const mismatch =
    newPasskey.length > 0 &&
    confirmPasskey.length > 0 &&
    confirmPasskey !== newPasskey;

  const isValid =
    validatePasskey(currentPasskey).valid &&
    validatePasskey(newPasskey).valid &&
    confirmPasskey === newPasskey;

  const handleChange = () => {
    if (!isValid || submitting) {
      return;
    }
    setSubmitting(true);
    // onSubmit is async; the caller (ConfigScreen) surfaces errors via Alert.
    // Attach a no-op catch here so a rejection does not become an unhandled
    // promise rejection in the RN runtime.
    onSubmit(currentPasskey, newPasskey)
      .catch(() => {})
      .finally(() => setSubmitting(false));
  };

  if (!visible) {
    return null;
  }

  const disabled = !isValid || submitting;
  const inputBg = t.mode === 'dark' ? t.bgSunk : t.bg;

  return (
    <Modal transparent visible={visible} animationType="fade">
      <View style={styles.overlay}>
        <View style={[styles.dialog, {backgroundColor: t.bgRaised, borderColor: t.line}]}>
          <Text style={[styles.title, {color: t.ink}]}>Change Passkey</Text>

          <Text style={[styles.fieldLabel, {color: t.ink3}]}>Current passkey</Text>
          <TextInput
            style={[styles.input, {backgroundColor: inputBg, borderColor: t.line2, color: t.ink}]}
            value={currentPasskey}
            onChangeText={setCurrentPasskey}
            keyboardType="numeric"
            maxLength={6}
            secureTextEntry
            testID="current-passkey"
            placeholderTextColor={t.ink4}
          />

          <Text style={[styles.fieldLabel, {color: t.ink3}]}>New passkey</Text>
          <TextInput
            style={[styles.input, {backgroundColor: inputBg, borderColor: t.line2, color: t.ink}]}
            value={newPasskey}
            onChangeText={setNewPasskey}
            keyboardType="numeric"
            maxLength={6}
            secureTextEntry
            testID="new-passkey"
            placeholderTextColor={t.ink4}
          />

          <Text style={[styles.fieldLabel, {color: t.ink3}]}>Confirm new passkey</Text>
          <TextInput
            style={[
              styles.input,
              {backgroundColor: inputBg, borderColor: mismatch ? t.redAccent : t.line2, color: t.ink},
            ]}
            value={confirmPasskey}
            onChangeText={setConfirmPasskey}
            keyboardType="numeric"
            maxLength={6}
            secureTextEntry
            testID="confirm-passkey"
            placeholderTextColor={t.ink4}
          />

          {mismatch ? (
            <Text style={[styles.errorText, {color: t.red}]}>Passkeys don't match</Text>
          ) : null}

          <Text style={[styles.warning, {color: t.amber}]}>
            You will need the new passkey on next connection.
          </Text>

          <View style={styles.buttonRow}>
            <TouchableOpacity style={styles.cancelButton} onPress={onDismiss}>
              <Text style={[styles.cancelText, {color: t.ink3}]}>Cancel</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[
                styles.changeButton,
                {backgroundColor: disabled ? t.line2 : t.brand500},
              ]}
              onPress={handleChange}
              disabled={disabled}>
              <Text style={[styles.changeText, {color: disabled ? t.ink4 : t.brandFg}]}>
                {submitting ? 'Changing…' : 'Change'}
              </Text>
            </TouchableOpacity>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.7)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: 24,
  },
  dialog: {
    borderRadius: 12,
    padding: 24,
    width: '100%',
    borderWidth: 1,
  },
  title: {
    fontSize: 18,
    fontWeight: '700',
    marginBottom: 20,
  },
  fieldLabel: {
    fontSize: 13,
    marginBottom: 4,
  },
  input: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 12,
    paddingVertical: 8,
    fontSize: 15,
    marginBottom: 12,
    letterSpacing: 4,
  },
  errorText: {
    fontSize: 12,
    marginBottom: 8,
    marginTop: -8,
  },
  warning: {
    fontSize: 13,
    marginVertical: 12,
  },
  buttonRow: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 12,
    marginTop: 4,
  },
  cancelButton: {
    paddingHorizontal: 16,
    paddingVertical: 10,
  },
  cancelText: {
    fontSize: 15,
  },
  changeButton: {
    paddingHorizontal: 20,
    paddingVertical: 10,
    borderRadius: 6,
  },
  changeText: {
    fontSize: 15,
    fontWeight: '600',
  },
});
