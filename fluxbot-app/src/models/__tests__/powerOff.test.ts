import {offerDownloadFirst, powerOffMessage} from '../powerOff';

describe('powerOffMessage', () => {
  it('says the lid closes and a reed swipe wakes the unit', () => {
    const msg = powerOffMessage({pendingCycles: 0, phase: 'idle'});
    expect(msg).toMatch(/closes its lid/);
    expect(msg).toMatch(/reed switch/);
    expect(msg).not.toMatch(/not been downloaded/);
    expect(msg).not.toMatch(/baseline/);
  });

  it('names the cycles still on the card', () => {
    expect(powerOffMessage({pendingCycles: 12, phase: 'idle'})).toMatch(
      /12 cycles have not been downloaded/,
    );
    expect(powerOffMessage({pendingCycles: 1, phase: 'idle'})).toMatch(
      /1 cycle has not been downloaded/,
    );
  });

  it('says when the counters could not be read', () => {
    expect(powerOffMessage({pendingCycles: null, phase: null})).toMatch(/could not be read/);
  });

  it('warns that a baseline in progress is lost, and only then', () => {
    expect(powerOffMessage({pendingCycles: 0, phase: 'baseline'})).toMatch(
      /baseline is in progress; that cycle is lost/,
    );
    expect(powerOffMessage({pendingCycles: 0, phase: 'burst'})).not.toMatch(/baseline/);
    expect(powerOffMessage({pendingCycles: 0, phase: null})).not.toMatch(/baseline/);
  });
});

describe('offerDownloadFirst', () => {
  it('offers it when cycles wait or the count is unknown', () => {
    expect(offerDownloadFirst({pendingCycles: 3, phase: null})).toBe(true);
    expect(offerDownloadFirst({pendingCycles: null, phase: null})).toBe(true);
    expect(offerDownloadFirst({pendingCycles: 0, phase: null})).toBe(false);
  });
});
