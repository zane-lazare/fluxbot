import {useSyncExternalStore} from 'react';
import {AppState, Platform} from 'react-native';
import {AppRelease} from '../models/types';
import {loadSettings, saveSetting} from './settings';
import {version as appVersion} from '../../package.json';

// Looks for a newer app release on the public GitHub repo: at launch and on
// return to the foreground, at most once a day. Without a network, or when
// GitHub refuses (60 requests an hour per address without a login), nothing
// is shown and the next try waits an hour.

// Every release rather than /releases/latest: the latest one may be a
// firmware release, which carries no app.
export const RELEASES_URL =
  'https://api.github.com/repos/zane-lazare/fluxbot/releases?per_page=100';
const ASSET_PREFIX = 'https://github.com/zane-lazare/fluxbot/releases/download/';
const ASSET_NAME = 'Fluxbot.apk';

export const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const RETRY_INTERVAL_MS = 60 * 60 * 1000;
export const CHECK_TIMEOUT_MS = 10_000;

type Version = [number, number, number];

function parseVersion(text: string): Version | null {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(text);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** True when `a` is a later version than `b`; false when either is not "x.y.z". */
export function isNewer(a: string, b: string): boolean {
  const va = parseVersion(a);
  const vb = parseVersion(b);
  if (!va || !vb) return false;
  for (let i = 0; i < 3; i++) {
    if (va[i] !== vb[i]) return va[i] > vb[i];
  }
  return false;
}

/**
 * The highest published app release in a GitHub releases list which carries
 * the APK, or null when there is none. Throws when the body is not a list.
 */
export function newestAppRelease(body: unknown): AppRelease | null {
  if (!Array.isArray(body)) throw new Error('not a releases list');
  let best: AppRelease | null = null;
  for (const r of body) {
    if (!r || r.draft || r.prerelease || typeof r.tag_name !== 'string') continue;
    if (!r.tag_name.startsWith('app-v')) continue;
    const version = r.tag_name.slice('app-v'.length);
    if (!parseVersion(version)) continue;
    const assets: any[] = Array.isArray(r.assets) ? r.assets : [];
    const url = assets.find(a => a?.name === ASSET_NAME)?.browser_download_url;
    if (typeof url !== 'string' || !url.startsWith(ASSET_PREFIX)) continue;
    if (best === null || isNewer(version, best.version)) best = {version, url};
  }
  return best;
}

// --- What the screens show ---

export interface AvailableUpdate extends AppRelease {
  /** The user dismissed the Scan banner for this version. */
  dismissed: boolean;
}

let available: AvailableUpdate | null = null;
const listeners = new Set<() => void>();

function publish(release: AppRelease | null, dismissedVersion: string | undefined): void {
  // A release found by an older app may be the one now installed.
  available =
    release && isNewer(release.version, appVersion)
      ? {...release, dismissed: release.version === dismissedVersion}
      : null;
  listeners.forEach(l => l());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The newer app release, if one is known; null otherwise. */
export function useAvailableUpdate(): AvailableUpdate | null {
  return useSyncExternalStore(subscribe, () => available);
}

/** Hide the Scan banner for the version now offered; a later one shows again. */
export async function dismissUpdate(): Promise<void> {
  if (!available) return;
  const {version} = available;
  publish(available, version);
  await saveSetting('updateDismissedVersion', version);
}

// --- The check ---

async function fetchNewest(): Promise<AppRelease | null> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), CHECK_TIMEOUT_MS);
  try {
    const res = await fetch(RELEASES_URL, {
      headers: {Accept: 'application/vnd.github+json'},
      signal: abort.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return newestAppRelease(await res.json());
  } finally {
    clearTimeout(timer);
  }
}

// A time in the future (the phone's clock was set back) counts as elapsed.
function elapsed(since: number | null, interval: number, now: number): boolean {
  return since === null || now < since || now - since >= interval;
}

let running = false;

/** Show what the last check found, and check again when it is due. Never throws. */
export async function checkForUpdate(): Promise<void> {
  if (running) return;
  running = true;
  try {
    const saved = await loadSettings();
    const last = saved.updateCheck ?? {lastSuccess: null, lastAttempt: null, latest: null};
    publish(last.latest, saved.updateDismissedVersion);

    const now = Date.now();
    if (
      !elapsed(last.lastSuccess, CHECK_INTERVAL_MS, now) ||
      !elapsed(last.lastAttempt, RETRY_INTERVAL_MS, now)
    ) {
      return;
    }
    try {
      const latest = await fetchNewest();
      await saveSetting('updateCheck', {lastSuccess: now, lastAttempt: now, latest});
      // Read again: the banner may have been dismissed during the request.
      publish(latest, (await loadSettings()).updateDismissedVersion);
    } catch (e) {
      console.log('Update check failed:', e);
      await saveSetting('updateCheck', {...last, lastAttempt: now});
    }
  } catch (e) {
    console.log('Update check skipped:', e);
  } finally {
    running = false;
  }
}

/** Check now and on every return to the foreground. Returns the uninstall. */
export function installUpdateCheck(): () => void {
  // The release is an Android APK.
  if (Platform.OS !== 'android') return () => {};
  checkForUpdate();
  const sub = AppState.addEventListener('change', state => {
    if (state === 'active') checkForUpdate();
  });
  return () => sub.remove();
}
