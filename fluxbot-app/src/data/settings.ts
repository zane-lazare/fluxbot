import {AppSettings, DEFAULT_SETTINGS} from '../models/types';

type ExecFn = (sql: string, params?: any[]) => Promise<void>;
type QueryFn = (sql: string, params?: any[]) => Promise<any[]>;

let execFn: ExecFn | null = null;
let queryFn: QueryFn | null = null;

export function setSettingsDriver(exec: ExecFn, query: QueryFn): void {
  execFn = exec;
  queryFn = query;
}

function sqlExec(sql: string, params?: any[]): Promise<void> {
  if (!execFn) throw new Error('Settings not initialized — call setSettingsDriver() first');
  return execFn(sql, params);
}

function sqlQuery(sql: string, params?: any[]): Promise<any[]> {
  if (!queryFn) throw new Error('Settings not initialized — call setSettingsDriver() first');
  return queryFn(sql, params);
}

export async function loadSettings(): Promise<AppSettings> {
  const rows = await sqlQuery('SELECT key, value FROM settings');
  const stored: Record<string, any> = {};
  for (const row of rows) {
    try {
      stored[row.key] = JSON.parse(row.value);
    } catch {
      stored[row.key] = row.value;
    }
  }
  return {...DEFAULT_SETTINGS, ...stored};
}

export async function saveSetting(key: keyof AppSettings, value: any): Promise<void> {
  await sqlExec(
    'INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)',
    [key, JSON.stringify(value)],
  );
}

export async function resetSettings(): Promise<void> {
  // The per-device file fingerprints live in the same table but are not
  // settings; a reset must not forget which data file a unit was on.
  await sqlExec("DELETE FROM settings WHERE key NOT LIKE 'fileFingerprint:%'");
}
