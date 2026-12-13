import type {LinkingOptions} from '@react-navigation/native';
import type {RootStackParamList} from './AppNavigator';

/**
 * Deep links for bench automation. Debug builds only: AppNavigator passes
 * this to NavigationContainer when __DEV__, and the fluxbot:// intent
 * filter lives in android/app/src/debug/AndroidManifest.xml. Drive with
 *   adb shell am start -W -a android.intent.action.VIEW -d "fluxbot://config/<mac>" org.openfluxbot.app.debug
 * MACs contain colons; React Navigation
 * passes path segments through verbatim.
 */
export const linking: LinkingOptions<RootStackParamList> = {
  prefixes: ['fluxbot://'],
  config: {
    screens: {
      Scan: 'scan',
      Settings: 'settings',
      DeviceDetail: 'device/:mac',
      DeviceTools: 'tools/:mac',
      Config: 'config/:mac',
      ServoCalibration: 'servo/:mac',
      SyncTime: 'sync-time/:mac',
      RawStatus: 'raw-status/:mac',
      CO2Calibration: 'co2-cal/:mac',
      FirmwareUpdate: 'firmware-update/:mac',
      DataDownload: 'download/:mac',
      TestCycle: 'test-cycle/:mac',
      DataBrowser: 'browse/:mac?',
      CycleChart: {
        path: 'cycle/:mac/:cycleNumber',
        parse: {cycleNumber: Number},
      },
      DevGatt: 'dev/gatt/:mac',
    },
  },
};
