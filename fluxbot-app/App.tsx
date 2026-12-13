import React, {useEffect, useState} from 'react';
import {StatusBar, View, Text, ActivityIndicator, StyleSheet} from 'react-native';
import {SafeAreaProvider} from 'react-native-safe-area-context';
import {KeyboardProvider} from 'react-native-keyboard-controller';
import {AppNavigator} from './src/navigation/AppNavigator';
import {open} from '@op-engineering/op-sqlite';
import {setDriver, init} from './src/data/database';
import {loadSettings, setSettingsDriver} from './src/data/settings';
import {installUpdateCheck} from './src/data/updateCheck';
import {ThemeProvider} from './src/theme';
import {getBLE} from './src/ble/instance';
import {installSessionLifecycle} from './src/ble/SessionLifecycle';
import {DataTransferManager} from './src/ble/DataTransferManager';

function App() {
  const [dbState, setDbState] = useState<'pending' | 'ready' | 'error'>('pending');
  // The walkthrough opens once, until it has been closed (walkthroughSeen).
  const [showWalkthrough, setShowWalkthrough] = useState(false);

  useEffect(() => {
    async function initDb() {
      try {
        const db = open({name: 'fluxbot.db'});
        const execFn = async (sql: string, params?: any[]) => {
          await db.execute(sql, params);
        };
        const queryFn = async (sql: string, params?: any[]) => {
          const result = await db.execute(sql, params);
          return result.rows ?? [];
        };
        const batchFn = async (commands: [string, any[]][]) => {
          await db.executeBatch(commands);
        };
        setDriver(execFn, queryFn, batchFn);
        await init();
        setSettingsDriver(execFn, queryFn);
        const settings = await loadSettings().catch(() => null);
        setShowWalkthrough(settings !== null && !settings.walkthroughSeen);
        setDbState('ready');
      } catch (e) {
        console.error('Database init failed:', e);
        setDbState('error');
      }
    }
    initDb();
  }, []);

  useEffect(() => {
    if (dbState !== 'ready') return;
    return installSessionLifecycle(getBLE(), {
      isTransferActive: () => DataTransferManager.isAnyActive(),
    });
  }, [dbState]);

  // The check's record is in the settings table, so it waits for the database.
  useEffect(() => {
    if (dbState !== 'ready') return;
    return installUpdateCheck();
  }, [dbState]);

  return (
    <SafeAreaProvider>
      <ThemeProvider>
        <KeyboardProvider>
          <StatusBar />
          {dbState === 'ready' ? (
            <AppNavigator startWithWalkthrough={showWalkthrough} />
          ) : dbState === 'error' ? (
            <View style={styles.loading}>
              <Text style={styles.errorTitle}>Storage failed to initialize</Text>
              <Text style={styles.loadingText}>
                Restart the app. If this keeps happening, free up storage space
                or reinstall — collected data may need to be re-downloaded.
              </Text>
            </View>
          ) : (
            <View style={styles.loading}>
              <ActivityIndicator size="large" />
              <Text style={styles.loadingText}>Initializing...</Text>
            </View>
          )}
        </KeyboardProvider>
      </ThemeProvider>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  loading: {flex: 1, justifyContent: 'center', alignItems: 'center', paddingHorizontal: 32},
  loadingText: {marginTop: 12, fontSize: 14, textAlign: 'center'},
  errorTitle: {fontSize: 17, fontWeight: '600'},
});

export default App;
