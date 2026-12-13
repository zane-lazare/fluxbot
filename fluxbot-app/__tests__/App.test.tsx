import React from 'react';
import {render} from '@testing-library/react-native';
import {SafeAreaProvider} from 'react-native-safe-area-context';
import App from '../App';

// Rows the settings table returns; the walkthrough opens until it holds
// walkthroughSeen.
let mockSettingsRows: Array<{key: string; value: string}> = [];
jest.mock('@op-engineering/op-sqlite', () => ({
  open: jest.fn(() => ({
    execute: jest.fn((sql: string) =>
      Promise.resolve({rows: /FROM settings/.test(sql) ? mockSettingsRows : []}),
    ),
    executeBatch: jest.fn().mockResolvedValue({rowsAffected: 0}),
    close: jest.fn(),
  })),
}));

// App init uses async useEffect with chained awaits; global fake timers
// (jest.config.js) block promise resolution. Switch to real timers so
// the db init promise chain can complete.
beforeEach(() => {
  jest.useRealTimers();
  mockSettingsRows = [];
});

test('renders without crashing; once the walkthrough is seen it opens on Scan', async () => {
  mockSettingsRows = [{key: 'walkthroughSeen', value: 'true'}];
  const {findByText, queryByTestId} = render(
    <SafeAreaProvider>
      <App />
    </SafeAreaProvider>,
  );

  expect(await findByText('Fluxbot Scanner', {}, {timeout: 10000})).toBeTruthy();
  expect(queryByTestId('walkthrough')).toBeNull();
}, 15000);

test('first launch opens the walkthrough over the Scan screen', async () => {
  const {findByTestId, findByText} = render(
    <SafeAreaProvider>
      <App />
    </SafeAreaProvider>,
  );
  expect(await findByTestId('walkthrough', {}, {timeout: 10000})).toBeTruthy();
  expect(await findByText('Welcome to Fluxbot')).toBeTruthy();
}, 15000);
