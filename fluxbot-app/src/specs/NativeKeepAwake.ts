import {TurboModuleRegistry} from 'react-native';
import type {TurboModule} from 'react-native';

export interface Spec extends TurboModule {
  activate(): void;
  deactivate(): void;
}

export default TurboModuleRegistry.getEnforcing<Spec>('KeepAwake');
