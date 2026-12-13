import {isCardSwapReloadError} from '../cycleRestart';

describe('isCardSwapReloadError', () => {
  it('matches ATT 0x81 and nothing else', () => {
    expect(isCardSwapReloadError(new Error('Error writing 464c5558-0008 status=129'))).toBe(true);
    expect(isCardSwapReloadError(new Error('Error reading 464c5558-002a status=129'))).toBe(true);
    expect(isCardSwapReloadError(new Error('Write failed status=19'))).toBe(false);
    expect(isCardSwapReloadError(new Error('Write failed status=1290'))).toBe(false);
  });
});
