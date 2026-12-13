import React from 'react';
import {renderWithTheme} from '../../test-utils/renderWithTheme';
import {DownloadProgress} from '../DownloadProgress';
import {TransferState} from '../../models/types';

function makeState(overrides: Partial<TransferState> = {}): TransferState {
  return {
    status: 'downloading',
    startCycle: 1,
    endCycle: 10,
    currentCycle: 3,
    totalCycles: 10,
    completedCycles: 2,
    savedCycles: 2,
    receivedCycles: 2,
    bytesReceived: 2758,
    cycleResults: [
      {cycleNumber: 1, crcValid: true, sampleCount: 105, stored: true},
      {cycleNumber: 2, crcValid: true, sampleCount: 105, stored: true},
    ],
    ...overrides,
  };
}

describe('DownloadProgress', () => {
  it('shows progress text', () => {
    const {getByText} = renderWithTheme(<DownloadProgress state={makeState()} />);
    expect(getByText(/2 of 10/)).toBeTruthy();
  });

  it('shows bytes received', () => {
    const {getByText} = renderWithTheme(<DownloadProgress state={makeState()} />);
    expect(getByText(/2\.7 KB/)).toBeTruthy();
  });

  it('shows CRC badges for cycle results', () => {
    const state = makeState({
      cycleResults: [
        {cycleNumber: 1, crcValid: true, sampleCount: 105, stored: true},
        {cycleNumber: 2, crcValid: false, sampleCount: 0, stored: false},
      ],
    });
    const {getAllByText} = renderWithTheme(<DownloadProgress state={state} />);
    expect(getAllByText('CRC OK')).toHaveLength(1);
    expect(getAllByText('CRC FAIL')).toHaveLength(1);
  });

  it('renders one row per cycle keeping the latest attempt when a cycle was retried', () => {
    const state = makeState({
      cycleResults: [
        {cycleNumber: 1, crcValid: false, sampleCount: 0, stored: false},
        {cycleNumber: 2, crcValid: true, sampleCount: 105, stored: true},
        // Retry of cycle 1 — latest attempt wins.
        {cycleNumber: 1, crcValid: true, sampleCount: 105, stored: true},
      ],
    });
    const {getAllByText, queryAllByText} = renderWithTheme(
      <DownloadProgress state={state} />,
    );
    expect(getAllByText('#1')).toHaveLength(1);
    expect(getAllByText('#2')).toHaveLength(1);
    expect(getAllByText('CRC OK')).toHaveLength(2);
    expect(queryAllByText('CRC FAIL')).toHaveLength(0);
  });

  it('shows complete message when done', () => {
    const state = makeState({status: 'complete', completedCycles: 10, savedCycles: 10, totalCycles: 10});
    const {getByText} = renderWithTheme(<DownloadProgress state={state} />);
    expect(getByText(/complete/i)).toBeTruthy();
  });

  it('shows standard downloading text', () => {
    const state: TransferState = {
      status: 'downloading',
      startCycle: 1,
      endCycle: 100,
      currentCycle: 10,
      totalCycles: 100,
      completedCycles: 10,
      savedCycles: 10,
      receivedCycles: 10,
      bytesReceived: 5000,
      cycleResults: [],
    };
    const {getByText} = renderWithTheme(<DownloadProgress state={state} />);
    expect(getByText('Downloading cycle 10 of 100')).toBeTruthy();
  });

  it('shows resumed text when resumedFromCycle is set', () => {
    const state: TransferState = {
      status: 'downloading',
      startCycle: 1,
      endCycle: 100,
      currentCycle: 50,
      totalCycles: 100,
      completedCycles: 50,
      savedCycles: 50,
      receivedCycles: 50,
      bytesReceived: 25000,
      cycleResults: [],
      resumedFromCycle: 47,
    };
    const {getByText} = renderWithTheme(<DownloadProgress state={state} />);
    expect(getByText('Resumed — cycle 50 of 100')).toBeTruthy();
  });

  it('shows "Saving" text when receivedCycles is ahead of completedCycles', () => {
    const state: TransferState = {
      status: 'downloading',
      startCycle: 1,
      endCycle: 10,
      currentCycle: 10,
      totalCycles: 10,
      completedCycles: 6,
      savedCycles: 6,
      receivedCycles: 10,
      bytesReceived: 5000,
      cycleResults: [],
    };
    const {getByText} = renderWithTheme(<DownloadProgress state={state} />);
    expect(getByText('Saving 6 of 10')).toBeTruthy();
  });

  it('renders two progress fills with different widths when received > completed', () => {
    const state: TransferState = {
      status: 'downloading',
      startCycle: 1,
      endCycle: 10,
      currentCycle: 8,
      totalCycles: 10,
      completedCycles: 4,
      savedCycles: 4,
      receivedCycles: 8,
      bytesReceived: 5000,
      cycleResults: [],
    };
    const {UNSAFE_getAllByType} = renderWithTheme(<DownloadProgress state={state} />);
    // Expect three Views with a width style: the track (100%) and two fills.
    // The two fills should have distinct widths.
    const {View} = require('react-native');
    const views = UNSAFE_getAllByType(View);
    const fillWidths = views
      .map(v => {
        const style = Array.isArray(v.props.style)
          ? Object.assign({}, ...v.props.style.filter(Boolean))
          : v.props.style || {};
        return style.width;
      })
      .filter(w => typeof w === 'string' && w.endsWith('%') && w !== '100%');
    expect(fillWidths).toContain('40%');  // completedCycles / totalCycles
    expect(fillWidths).toContain('80%');  // receivedCycles / totalCycles
  });
});
