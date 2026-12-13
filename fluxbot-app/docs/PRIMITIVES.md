# Fx Primitives

> Stone-port primitive layer.

All primitives live in `src/components/ui/` and are re-exported from `src/components/ui/index.ts`. All primitives consume `useTheme()` — they require a `ThemeProvider` mounted (or `renderWithTheme` in tests).

## FxButton

Variants: `primary` | `secondary` | `ghost` | `danger`. Sizes: `sm` | `md` (default) | `lg`.
Props: `onPress`, `disabled`, `full` (full-width), `icon`, `style`, `testID`.
Primary uses `brand500`; pressed state goes to `brand600`. Secondary uses tinted brand. Ghost is bordered transparent. Danger uses `redAccent` with `brandFg` text.

## FxChip

Tones: `green` | `amber` | `red` | `brand` | `grey` (default) | `outlined`.
`outlined` is a no-fill, ink2-bordered chip with JetBrains Mono uppercase text — used for the TEST cycle badge.
`dot` prop renders a small leading dot in the tone's accent color.

## FxInput

States: `default` | `valid` | `error`. Border darkens to `brand500` on focus.
Props: `value` + `onChangeText`, `label` (rendered uppercase mono), `hint` (color follows state), `suffix` (mono), `mono` flag for monospaced input value.

## FxStat

Card-style stat block. Tones: `default` | `green` | `amber` | `red` | `grey`.
`error` prop replaces value with ⚠ in amber — used in LiveReadingPanel cells when `SAMPLE_FLAG_*_ERROR` is set.

## FxCard

Bordered raised surface with default `padding: 14`. `padding={0}` for cards that contain their own row dividers.

## FxScreenHeader

Stack-screen top bar. `title` (always shown), `subtitle` (optional, mono uppercase), `onBack` (chevron-left when present, FluxLogo when absent), `actions` (right-side ReactNode).

## FxSectionLabel

Mono uppercase section heading with optional right-aligned secondary text. `right` accepts a string (auto-uppercased) or any ReactNode.

## FxBotAvatar

Framed FluxBot tile (size + 12 px square frame). Defaults to size 44, pose 'idle' (orange beacon).

## FxSegmented

Generic typed segmented control: `<FxSegmented<K> value onChange options={[[k, label], ...]} />`.
**Layout note:** uses `alignSelf: 'stretch'` so it fills column-direction parents. Don't wrap in extra flex containers unless you need to constrain width.

## Helpers

- `useTheme(): Theme` — `src/theme/useTheme.ts`
- `blend(fg, bg, ratio): string` — `src/theme/colorMath.ts`, replaces CSS `color-mix(in oklab, ...)`
- `renderWithTheme(ui, {theme})` — `src/test-utils/renderWithTheme.tsx`, wraps in ThemeContext for tests

## Patterns established by the pilot port

`RawStatusScreen` demonstrated a few composition patterns worth knowing:

- **Section structure**: `FxSectionLabel` outside the section's container, then a horizontal-padded `<View>` wrapping an `FxCard padding={0}` for cards with internal dividers.
- **KV rows**: simple `flexDirection: 'row', justifyContent: 'space-between'` with mono label on the left, mono value on the right. Inline if used in only one place — promote to a primitive only when 3+ screens repeat the pattern.
- **Stat grid**: `flexDirection: 'row', flexWrap: 'wrap', gap: 8` with each `FxStat` in a `flex: 1, minWidth: '30%'` cell. Lets 3-up grids reflow gracefully on narrow widths.

## Primitives observed but not added

- `FxBitChip` (mono fixed-width "SET"/"clear" status pill with square corners and bordered fill) — currently inlined in `RawStatusScreen.BitRow`. Promote if any other diagnostic screen needs the same pattern.
- `FxKvRow` (label/value mono row inside a card) — currently inlined in `RawStatusScreen.KVRow`. Promote when a second screen needs it.

## Reanimated lessons

- **Jest setup needs three changes, not one**: `jest.config.js` adds `react-native-reanimated` + `react-native-worklets` to `transformIgnorePatterns` AND sets `resolver: 'react-native-worklets/jest/resolver.js'`; `__tests__/setup.ts` adds `jest.mock('react-native-reanimated', () => require('react-native-reanimated/mock'))`.
- **Worklets can't dereference `useTheme()`** from the worklet thread. Pass the resolved theme (or just the colors used) as a prop — see `ScanPulse({t}: {t: Theme})` in `ScanScreen.tsx`.
