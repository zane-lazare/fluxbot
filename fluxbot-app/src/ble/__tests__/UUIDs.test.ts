import {UUIDS} from '../UUIDs';

describe('UUIDs', () => {
  it('all Fluxbot UUIDs follow the base format', () => {
    const fluxPattern = /^464C5558-[0-9A-F]{4}-1000-8000-00805F9B34FB$/;
    const disKeys = ['DIS_SERVICE', 'DIS_FW_REV'];
    Object.entries(UUIDS).forEach(([key, uuid]) => {
      if (!disKeys.includes(key)) {
        expect(uuid).toMatch(fluxPattern);
      }
    });
  });

  it('SERVICE UUID uses suffix 0001', () => {
    expect(UUIDS.SERVICE).toBe('464C5558-0001-1000-8000-00805F9B34FB');
  });

  it('has no duplicate UUIDs', () => {
    const values = Object.values(UUIDS);
    expect(new Set(values).size).toBe(values.length);
  });
});
