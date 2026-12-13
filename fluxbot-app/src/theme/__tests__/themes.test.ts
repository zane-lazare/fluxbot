import {BRAND, BEACON} from '../colors';
import {lightTheme, darkTheme, type Theme} from '../themes';

describe('brand constants', () => {
  it('exposes stone brand 500/600/300/fg', () => {
    expect(BRAND[500]).toBe('#3F6C87');
    expect(BRAND[600]).toBe('#2B5068');
    expect(BRAND[300]).toBe('#7FA3B6');
    expect(BRAND.fg).toBe('#FFFFFF');
  });

  it('exposes beacon orange', () => {
    expect(BEACON).toBe('#F57C28');
  });
});

describe('light theme', () => {
  it('uses paper background', () => {
    expect(lightTheme.bg).toBe('#F7F5F1');
    expect(lightTheme.bgRaised).toBe('#FFFFFF');
    expect(lightTheme.bgSunk).toBe('#EEEAE2');
  });

  it('uses dark ink for text', () => {
    expect(lightTheme.ink).toBe('#1B1A17');
  });

  it('exposes both saturated and dark variants of semantic colors', () => {
    expect(lightTheme.greenAccent).toBe('#3F9D5C');
    expect(lightTheme.green).toBe('#246B3A');
    expect(lightTheme.amberAccent).toBe('#D98B1E');
    expect(lightTheme.amber).toBe('#925B12');
    expect(lightTheme.redAccent).toBe('#D14545');
    expect(lightTheme.red).toBe('#8D2C2C');
  });

  it('mode is light', () => {
    expect(lightTheme.mode).toBe('light');
  });
});

describe('dark theme', () => {
  it('uses dark surfaces', () => {
    expect(darkTheme.bg).toBe('#15140F');
    expect(darkTheme.bgRaised).toBe('#1F1D17');
    expect(darkTheme.bgSunk).toBe('#0E0D0A');
  });

  it('uses paper ink for text', () => {
    expect(darkTheme.ink).toBe('#F4EFE4');
  });

  it('uses lighter semantic variants for text-on-dark', () => {
    expect(darkTheme.green).toBe('#77C48C');
    expect(darkTheme.amber).toBe('#E6A958');
    expect(darkTheme.red).toBe('#E8807F');
  });

  it('mode is dark', () => {
    expect(darkTheme.mode).toBe('dark');
  });
});

describe('Theme type', () => {
  it('light and dark have same key shape', () => {
    expect(Object.keys(lightTheme).sort()).toEqual(Object.keys(darkTheme).sort());
  });

  // Type-only check: assignment fails to compile if either theme drifts from Theme.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const _typeCheck: [Theme, Theme] = [lightTheme, darkTheme];
});

describe('fonts', () => {
  it('exposes ui style fragments for Inter Tight', () => {
    expect(lightTheme.uiRegular).toEqual({fontFamily: 'InterTight', fontWeight: '400'});
    expect(lightTheme.uiMedium).toEqual({fontFamily: 'InterTight', fontWeight: '500'});
    expect(lightTheme.uiSemiBold).toEqual({fontFamily: 'InterTight', fontWeight: '600'});
    expect(lightTheme.uiBold).toEqual({fontFamily: 'InterTight', fontWeight: '700'});
  });

  it('exposes mono style fragments for JetBrains Mono', () => {
    expect(lightTheme.monoRegular).toEqual({fontFamily: 'JetBrainsMono', fontWeight: '400'});
    expect(lightTheme.monoMedium).toEqual({fontFamily: 'JetBrainsMono', fontWeight: '500'});
    expect(lightTheme.monoSemiBold).toEqual({fontFamily: 'JetBrainsMono', fontWeight: '600'});
  });
});

describe('radii', () => {
  it('exposes pill, lg, md, sm', () => {
    expect(lightTheme.radii.pill).toBe(999);
    expect(lightTheme.radii.lg).toBe(14);
    expect(lightTheme.radii.md).toBe(10);
    expect(lightTheme.radii.sm).toBe(6);
  });
});
