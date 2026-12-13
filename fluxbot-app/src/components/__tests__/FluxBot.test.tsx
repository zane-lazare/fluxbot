import React from 'react';
import {renderWithTheme} from '../../test-utils/renderWithTheme';
import {FluxBot} from '../FluxBot';
import {FluxLogo} from '../FluxLogo';

describe('FluxBot', () => {
  it('renders without crashing in default pose', () => {
    const {toJSON} = renderWithTheme(<FluxBot />);
    expect(toJSON()).not.toBeNull();
  });

  it('accepts pose prop', () => {
    const {toJSON} = renderWithTheme(<FluxBot pose="sniff" />);
    expect(toJSON()).not.toBeNull();
  });

  it('accepts size prop', () => {
    const {toJSON} = renderWithTheme(<FluxBot size={100} />);
    expect(toJSON()).not.toBeNull();
  });
});

describe('FluxLogo', () => {
  it('renders without crashing', () => {
    const {toJSON} = renderWithTheme(<FluxLogo />);
    expect(toJSON()).not.toBeNull();
  });
});
