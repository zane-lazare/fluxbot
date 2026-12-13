import React from 'react';

const MockComponent = (name: string) =>
  React.forwardRef((props: any, ref: any) =>
    React.createElement(name, {...props, ref}),
  );

export const CartesianChart = MockComponent('CartesianChart');
export const Line = MockComponent('Line');
export const CartesianAxis = MockComponent('CartesianAxis');
