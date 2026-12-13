import React from 'react';
import {NavigationContainer} from '@react-navigation/native';
import {createNativeStackNavigator} from '@react-navigation/native-stack';
import {ScanScreen} from '../screens/ScanScreen';
import {DeviceDetailScreen} from '../screens/DeviceDetailScreen';
import {DeviceToolsScreen} from '../screens/DeviceToolsScreen';
import {DeploymentScreen} from '../screens/DeploymentScreen';
import {ConfigScreen} from '../screens/ConfigScreen';
import {ServoCalibrationScreen} from '../screens/ServoCalibrationScreen';
import {SyncTimeScreen} from '../screens/SyncTimeScreen';
import {RawStatusScreen} from '../screens/RawStatusScreen';
import {CO2CalibrationScreen} from '../screens/CO2CalibrationScreen';
import {FirmwareUpdateScreen} from '../screens/FirmwareUpdateScreen';
import {DataDownloadScreen} from '../screens/DataDownloadScreen';
import {DataBrowserScreen} from '../screens/DataBrowserScreen';
import {CycleChartScreen} from '../screens/CycleChartScreen';
import {TestCycleScreen} from '../screens/TestCycleScreen';
import {SettingsScreen} from '../screens/SettingsScreen';
import {DevGattScreen} from '../screens/DevGattScreen';
import {WalkthroughScreen} from '../screens/WalkthroughScreen';
import {useTheme} from '../theme';
import {linking} from './linking';

export type RootStackParamList = {
  Scan: undefined;
  DeviceDetail: {mac: string};
  DeviceTools: {mac: string};
  Config: {mac: string};
  ServoCalibration: {mac: string};
  SyncTime: {mac: string};
  RawStatus: {mac: string};
  CO2Calibration: {mac: string};
  FirmwareUpdate: {mac: string};
  DataDownload: {mac: string};
  DataBrowser: {
    mac?: string;
    view?: 'list' | 'trend';
  };
  // cycleId (row id) picks the cycle when given; cycle numbers repeat across
  // data files, so without it the newest file's cycle of that number is shown.
  CycleChart: {mac: string; cycleNumber: number; cycleId?: number};
  TestCycle: {mac: string};
  Deployment: {mac: string};
  Settings: undefined;
  Walkthrough: undefined;
  DevGatt: {
    mac: string;
    action?: 'connect' | 'read' | 'write' | 'notify' | 'hold-stream' | 'disconnect';
    char?: string;
    hex?: string;
    on?: '0' | '1';
    /** Nonce. Two identical URIs in a row are one param change to React
     *  Navigation, so repeating an action needs `&n=<anything different>`. */
    n?: string;
  };
};

const Stack = createNativeStackNavigator<RootStackParamList>();

interface Props {
  // First launch: open on the walkthrough, with Scan beneath it.
  startWithWalkthrough?: boolean;
}

export function AppNavigator({startWithWalkthrough = false}: Props) {
  // App.tsx mounts AppNavigator inside ThemeProvider, so this tracks live
  // theme changes. A hardcoded dark contentStyle flashed dark between light
  // screens during stack transitions.
  const t = useTheme();
  return (
    <NavigationContainer
      linking={__DEV__ ? linking : undefined}
      initialState={
        startWithWalkthrough
          ? {index: 1, routes: [{name: 'Scan'}, {name: 'Walkthrough'}]}
          : undefined
      }>
      <Stack.Navigator
        screenOptions={{
          headerShown: false,
          contentStyle: {backgroundColor: t.bg},
        }}>
        <Stack.Screen name="Scan" component={ScanScreen} />
        <Stack.Screen name="DeviceDetail" component={DeviceDetailScreen} />
        <Stack.Screen name="DeviceTools" component={DeviceToolsScreen} />
        <Stack.Screen name="Deployment" component={DeploymentScreen} />
        <Stack.Screen name="Config" component={ConfigScreen} />
        <Stack.Screen name="ServoCalibration" component={ServoCalibrationScreen} />
        <Stack.Screen name="SyncTime" component={SyncTimeScreen} />
        <Stack.Screen name="RawStatus" component={RawStatusScreen} />
        <Stack.Screen name="CO2Calibration" component={CO2CalibrationScreen} />
        <Stack.Screen name="FirmwareUpdate" component={FirmwareUpdateScreen} />
        <Stack.Screen name="DataDownload" component={DataDownloadScreen} />
        <Stack.Screen name="DataBrowser" component={DataBrowserScreen} />
        <Stack.Screen name="CycleChart" component={CycleChartScreen} />
        <Stack.Screen name="TestCycle" component={TestCycleScreen} />
        <Stack.Screen name="Settings" component={SettingsScreen} />
        <Stack.Screen name="Walkthrough" component={WalkthroughScreen} />
        {__DEV__ && <Stack.Screen name="DevGatt" component={DevGattScreen} />}
      </Stack.Navigator>
    </NavigationContainer>
  );
}
