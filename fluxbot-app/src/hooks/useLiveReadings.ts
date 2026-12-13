import {useEffect, useState} from 'react';
import {getBLE} from '../ble/instance';
import type {LiveReading} from '../models/types';

export interface LiveReadingsState {
  reading: LiveReading | null;
  lastUpdated: number | null;
}

/**
 * Subscribes to the session-scoped LIVE_READINGS_STREAM emitter on FluxbotBLE
 * and re-renders the calling component whenever a new reading arrives.
 *
 * This hook owns the subscription's lifetime through FluxbotBLE's holder
 * count: it acquires the live stream on mount and releases it on unmount.
 * The underlying CCC notification stays open as long as at least one mount
 * holds it, so multiple components may use this hook concurrently — sharing
 * one native subscription — without either one tearing it down early.
 *
 * Returns the latest reading and the wall-clock timestamp (ms epoch) when it
 * was received. Both are null before the first reading arrives in a session.
 */
export function useLiveReadings(): LiveReadingsState {
  const ble = getBLE();
  const [state, setState] = useState<LiveReadingsState>(() => ({
    reading: ble.getLatestLiveReadings(),
    lastUpdated: ble.getLatestLiveReadingsUpdatedAt(),
  }));

  useEffect(() => {
    const handler = (reading: LiveReading) => {
      setState({reading, lastUpdated: Date.now()});
    };
    ble.onLiveReadings(handler);
    // Hold the stream open for as long as this hook is mounted. The last
    // holder releasing stops the CCC subscription, so the firmware idle
    // timer runs whenever no screen shows live readings.
    const release = ble.acquireLiveStream();
    return () => {
      release();
      ble.offLiveReadings(handler);
    };
  }, [ble]);

  return state;
}
