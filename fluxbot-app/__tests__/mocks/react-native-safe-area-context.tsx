import React from 'react';

const insets = {top: 0, bottom: 0, left: 0, right: 0};
const frame = {width: 320, height: 640, x: 0, y: 0};

export const SafeAreaInsetsContext = React.createContext(insets);
export const SafeAreaFrameContext = React.createContext(frame);

export const useSafeAreaInsets = () => insets;
export const useSafeAreaFrame = () => frame;

export const SafeAreaProvider = ({children}: any) => (
  <SafeAreaFrameContext.Provider value={frame}>
    <SafeAreaInsetsContext.Provider value={insets}>
      {children}
    </SafeAreaInsetsContext.Provider>
  </SafeAreaFrameContext.Provider>
);
export const SafeAreaView = ({children}: any) => children;
export const initialWindowMetrics = {frame, insets};
