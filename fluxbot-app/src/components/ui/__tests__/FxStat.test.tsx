import React from 'react';
import {getDefaultNormalizer} from '@testing-library/react-native';
import {renderWithTheme} from '../../../test-utils/renderWithTheme';
import {FxStat, BLANK_UNIT} from '../FxStat';

describe('FxStat', () => {
  it('renders label, value, unit', () => {
    const {getByText} = renderWithTheme(<FxStat label="CO2" value="482" unit="ppm" />);
    expect(getByText('CO2')).toBeTruthy();
    expect(getByText('482')).toBeTruthy();
    expect(getByText('ppm')).toBeTruthy();
  });

  it('renders error icon when error=true', () => {
    const {getByText, queryByText} = renderWithTheme(
      <FxStat label="CO2" value="482" unit="ppm" error />,
    );
    expect(getByText('⚠')).toBeTruthy();
    expect(queryByText('482')).toBeNull();
  });

  it('keeps a blank unit line without a unit and on error, so tiles match in height', () => {
    // The default normalizer trims whitespace, which would empty the blank.
    const exact = {normalizer: getDefaultNormalizer({trim: false}), includeHiddenElements: true};
    const noUnit = renderWithTheme(<FxStat label="Lid" value="Open" />);
    expect(noUnit.getByText(BLANK_UNIT, exact)).toBeTruthy();
    const onError = renderWithTheme(<FxStat label="CO2" value="482" unit="ppm" error />);
    expect(onError.getByText(BLANK_UNIT, exact)).toBeTruthy();
    expect(onError.queryByText('ppm')).toBeNull();
  });

  it('renders all five tones', () => {
    for (const tone of ['default', 'green', 'amber', 'red', 'grey'] as const) {
      const {toJSON} = renderWithTheme(<FxStat label="x" value="1" tone={tone} />);
      expect(toJSON()).not.toBeNull();
    }
  });
});
