import React from 'react';

export const KeyboardProvider = ({children}: any) => children;
export const KeyboardAwareScrollView = ({children, ...props}: any) =>
  React.createElement('ScrollView', props, children);
export const KeyboardToolbar = () => null;
export const KeyboardController = {
  dismiss: jest.fn(),
  setFocusTo: jest.fn(),
  setInputMode: jest.fn(),
};
