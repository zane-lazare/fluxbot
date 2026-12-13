import React from 'react';
import {render} from '@testing-library/react-native';
import {CycleStatusBadge} from '../CycleStatusBadge';

describe('CycleStatusBadge', () => {
  it('shows CRC OK for valid CRC', () => {
    const {getByText} = render(<CycleStatusBadge crcValid={true} />);
    expect(getByText('CRC OK')).toBeTruthy();
  });

  it('shows CRC FAIL for invalid CRC', () => {
    const {getByText} = render(<CycleStatusBadge crcValid={false} />);
    expect(getByText('CRC FAIL')).toBeTruthy();
  });
});
