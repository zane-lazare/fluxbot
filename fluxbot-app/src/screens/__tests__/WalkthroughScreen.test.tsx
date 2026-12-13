import React from 'react';
import {fireEvent} from '@testing-library/react-native';
import {renderWithTheme} from '../../test-utils/renderWithTheme';
import {PAGES, WalkthroughScreen} from '../WalkthroughScreen';

const mockSaveSetting = jest.fn().mockResolvedValue(undefined);
jest.mock('../../data/settings', () => ({
  saveSetting: (...a: unknown[]) => mockSaveSetting(...a),
}));

const navigation = {
  goBack: jest.fn(),
  navigate: jest.fn(),
  canGoBack: jest.fn().mockReturnValue(true),
};
const render = () =>
  renderWithTheme(<WalkthroughScreen navigation={navigation as any} route={{} as any} />);
const selected = (utils: ReturnType<typeof render>) =>
  PAGES.findIndex((_, i) => utils.getByTestId(`walkthrough-dot-${i}`).props.accessibilityState?.selected);

beforeEach(() => jest.clearAllMocks());

describe('WalkthroughScreen', () => {
  it('has 7–8 captioned pages, each with a heading', () => {
    expect(PAGES.length).toBeGreaterThanOrEqual(7);
    expect(PAGES.length).toBeLessThanOrEqual(8);
    const {getByText} = render();
    for (const p of PAGES) expect(getByText(p.title)).toBeTruthy();
  });

  it('Next steps through the pages and the last one offers Done instead of Skip', () => {
    const utils = render();
    expect(selected(utils)).toBe(0);
    expect(utils.getByText('Next')).toBeTruthy();
    for (let i = 1; i < PAGES.length; i++) {
      fireEvent.press(utils.getByTestId('walkthrough-next'));
      expect(selected(utils)).toBe(i);
    }
    expect(utils.getByText('Done')).toBeTruthy();
    expect(utils.queryByTestId('walkthrough-skip')).toBeNull();
    expect(mockSaveSetting).not.toHaveBeenCalled();
  });

  it('Skip marks it seen and closes it', () => {
    const {getByTestId} = render();
    fireEvent.press(getByTestId('walkthrough-skip'));
    expect(mockSaveSetting).toHaveBeenCalledWith('walkthroughSeen', true);
    expect(navigation.goBack).toHaveBeenCalled();
  });

  it('Done on the last page marks it seen and closes it', () => {
    const {getByTestId} = render();
    for (let i = 1; i < PAGES.length; i++) fireEvent.press(getByTestId('walkthrough-next'));
    fireEvent.press(getByTestId('walkthrough-next'));
    expect(mockSaveSetting).toHaveBeenCalledWith('walkthroughSeen', true);
    expect(navigation.goBack).toHaveBeenCalled();
  });

  it('closing it with the back button marks it seen too', () => {
    const {unmount} = render();
    unmount();
    expect(mockSaveSetting).toHaveBeenCalledWith('walkthroughSeen', true);
  });

  it('each screenshot has an accessible label', () => {
    const {getByTestId, getByLabelText} = render();
    PAGES.forEach((p, i) => {
      if (!p.shot) return;
      fireEvent(getByTestId(`walkthrough-shot-${i}`), 'layout', {
        nativeEvent: {layout: {width: 300, height: 400}},
      });
      expect(getByLabelText(p.shot.alt)).toBeTruthy();
    });
  });
});
