import {blend} from '../colorMath';

describe('blend', () => {
  it('returns fg unchanged at ratio 1', () => {
    expect(blend('#FF0000', '#000000', 1)).toBe('#ff0000');
  });
  it('returns bg unchanged at ratio 0', () => {
    expect(blend('#FF0000', '#000000', 0)).toBe('#000000');
  });
  it('mixes 50/50', () => {
    expect(blend('#FFFFFF', '#000000', 0.5)).toBe('#808080');
  });
});
