import React from 'react';
import {render, fireEvent, act} from '@testing-library/react-native';
import {PasskeyChangeDialog} from '../PasskeyChangeDialog';

describe('PasskeyChangeDialog', () => {
  it('does not render content when visible=false', () => {
    const {queryByText} = render(
      <PasskeyChangeDialog
        visible={false}
        onDismiss={jest.fn()}
        onSubmit={jest.fn()}
      />,
    );
    expect(queryByText('Change Passkey')).toBeNull();
  });

  it('renders all 3 input fields when visible', () => {
    const {getByTestId} = render(
      <PasskeyChangeDialog
        visible={true}
        onDismiss={jest.fn()}
        onSubmit={jest.fn()}
      />,
    );
    expect(getByTestId('current-passkey')).toBeTruthy();
    expect(getByTestId('new-passkey')).toBeTruthy();
    expect(getByTestId('confirm-passkey')).toBeTruthy();
  });

  it('shows warning text about needing new passkey', () => {
    const {getByText} = render(
      <PasskeyChangeDialog
        visible={true}
        onDismiss={jest.fn()}
        onSubmit={jest.fn()}
      />,
    );
    expect(
      getByText('You will need the new passkey on next connection.'),
    ).toBeTruthy();
  });

  it('Cancel button calls onDismiss', () => {
    const onDismiss = jest.fn();
    const {getByText} = render(
      <PasskeyChangeDialog
        visible={true}
        onDismiss={onDismiss}
        onSubmit={jest.fn()}
      />,
    );
    fireEvent.press(getByText('Cancel'));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('Change button is disabled when fields are empty', () => {
    const onSubmit = jest.fn();
    const {getByText} = render(
      <PasskeyChangeDialog
        visible={true}
        onDismiss={jest.fn()}
        onSubmit={onSubmit}
      />,
    );
    // With empty fields, pressing Change should not call onSubmit
    fireEvent.press(getByText('Change'));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('Change button is disabled when passkeys do not match', () => {
    const onSubmit = jest.fn();
    const {getByTestId, getByText} = render(
      <PasskeyChangeDialog
        visible={true}
        onDismiss={jest.fn()}
        onSubmit={onSubmit}
      />,
    );
    fireEvent.changeText(getByTestId('current-passkey'), '123456');
    fireEvent.changeText(getByTestId('new-passkey'), '654321');
    fireEvent.changeText(getByTestId('confirm-passkey'), '111111');
    fireEvent.press(getByText('Change'));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('Change button calls onSubmit with correct values when all valid', async () => {
    const onSubmit = jest.fn().mockResolvedValue(undefined);
    const {getByTestId, getByText} = render(
      <PasskeyChangeDialog
        visible={true}
        onDismiss={jest.fn()}
        onSubmit={onSubmit}
      />,
    );
    fireEvent.changeText(getByTestId('current-passkey'), '123456');
    fireEvent.changeText(getByTestId('new-passkey'), '654321');
    fireEvent.changeText(getByTestId('confirm-passkey'), '654321');
    fireEvent.press(getByText('Change'));
    expect(onSubmit).toHaveBeenCalledWith('123456', '654321');
    // Let the submit promise settle inside act so the submitting-state
    // reset doesn't fire outside the test.
    await act(async () => {});
  });

  it('resets all fields when reopened', () => {
    const props = {onDismiss: jest.fn(), onSubmit: jest.fn()};
    const {getByTestId, rerender} = render(
      <PasskeyChangeDialog visible={true} {...props} />,
    );
    fireEvent.changeText(getByTestId('current-passkey'), '123456');
    fireEvent.changeText(getByTestId('new-passkey'), '654321');
    fireEvent.changeText(getByTestId('confirm-passkey'), '654321');

    rerender(<PasskeyChangeDialog visible={false} {...props} />);
    rerender(<PasskeyChangeDialog visible={true} {...props} />);

    expect(getByTestId('current-passkey').props.value).toBe('');
    expect(getByTestId('new-passkey').props.value).toBe('');
    expect(getByTestId('confirm-passkey').props.value).toBe('');
  });

  it('ignores a second press while a submit is in flight', async () => {
    let resolveSubmit: () => void = () => {};
    const onSubmit = jest.fn(
      () => new Promise<void>(resolve => {
        resolveSubmit = resolve;
      }),
    );
    const {getByTestId, getByText} = render(
      <PasskeyChangeDialog
        visible={true}
        onDismiss={jest.fn()}
        onSubmit={onSubmit}
      />,
    );
    fireEvent.changeText(getByTestId('current-passkey'), '123456');
    fireEvent.changeText(getByTestId('new-passkey'), '654321');
    fireEvent.changeText(getByTestId('confirm-passkey'), '654321');

    fireEvent.press(getByText('Change'));
    expect(onSubmit).toHaveBeenCalledTimes(1);

    // Second press while in flight must not double-write.
    fireEvent.press(getByText('Changing…'));
    expect(onSubmit).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveSubmit();
    });
  });

  it('shows "Passkeys don\'t match" error when confirm !== new', () => {
    const {getByTestId, getByText} = render(
      <PasskeyChangeDialog
        visible={true}
        onDismiss={jest.fn()}
        onSubmit={jest.fn()}
      />,
    );
    fireEvent.changeText(getByTestId('new-passkey'), '654321');
    fireEvent.changeText(getByTestId('confirm-passkey'), '111111');
    expect(getByText("Passkeys don't match")).toBeTruthy();
  });
});
