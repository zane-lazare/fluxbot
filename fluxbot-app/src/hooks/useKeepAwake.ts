import {useEffect} from 'react';
import NativeKeepAwake from '../specs/NativeKeepAwake';

export function useKeepAwake(active: boolean): void {
  useEffect(() => {
    if (active) {
      NativeKeepAwake.activate();
      return () => {
        NativeKeepAwake.deactivate();
      };
    }
  }, [active]);
}
