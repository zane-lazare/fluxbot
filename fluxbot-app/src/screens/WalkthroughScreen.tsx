import React, {useCallback, useEffect, useRef, useState} from 'react';
import {
  Image,
  ImageSourcePropType,
  LayoutChangeEvent,
  NativeScrollEvent,
  NativeSyntheticEvent,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from 'react-native';
import {NativeStackScreenProps} from '@react-navigation/native-stack';
import {useSafeAreaInsets} from 'react-native-safe-area-context';

import {RootStackParamList} from '../navigation/AppNavigator';
import {saveSetting} from '../data/settings';
import {FluxLogo} from '../components/FluxLogo';
import {FxButton, FxCard} from '../components/ui';
import {useTheme} from '../theme';

type Props = NativeStackScreenProps<RootStackParamList, 'Walkthrough'>;

interface Shot {
  source: ImageSourcePropType;
  // Pixel size of the image, for its aspect ratio.
  width: number;
  height: number;
  alt: string;
}

interface Page {
  title: string;
  lines: string[];
  shot?: Shot;
  steps?: string[];
  logo?: boolean;
}

// Screenshots of the real app against a bench unit (status bar cropped,
// Bluetooth address blurred), 720 px wide.
export const PAGES: Page[] = [
  {
    title: 'Welcome to Fluxbot',
    logo: true,
    lines: [
      'Fluxbot measures soil CO₂ flux: it closes a chamber over the soil on a schedule and logs how fast the CO₂ inside rises.',
      'This app connects to a unit over Bluetooth, downloads its measurement cycles and works out the flux.',
    ],
  },
  {
    title: 'Set up the unit',
    lines: ['Between visits the unit measures on its own schedule.'],
    steps: [
      'Press the collar into the soil.',
      'Mount the chamber on the collar.',
      "Swipe the magnet across the box lid to wake the unit's Bluetooth.",
    ],
  },
  {
    title: 'Find and connect',
    lines: [
      'Scan finds units nearby. Tap one to connect; the first time, enter its passkey (123456 unless it was changed).',
    ],
    shot: {
      source: require('../assets/walkthrough/scan.webp'),
      width: 720, height: 436,
      alt: 'Scan screen with one unit found, FLUX-000',
    },
  },
  {
    title: 'The device page',
    lines: [
      "The unit's status, settings and live readings. Before the lid closes for a measurement, the countdown line turns amber: disconnect then to keep that cycle's flux.",
    ],
    shot: {
      source: require('../assets/walkthrough/device.webp'),
      width: 720, height: 1056,
      alt: 'Device page with the lid status, the cycle countdown and the device info',
    },
  },
  {
    title: 'Download and browse',
    lines: [
      "Download on the device page copies the unit's new cycles to the phone. Browse lists the stored cycles by device and site.",
    ],
    shot: {
      source: require('../assets/walkthrough/browse.webp'),
      width: 720, height: 936,
      alt: 'List of downloaded measurement cycles',
    },
  },
  {
    title: 'Cycle chart',
    lines: [
      'Each cycle shows the CO₂ rise while the chamber is closed, its slope and the flux.',
      "Set the chamber on the device's Chamber row: the pipe's inside diameter, and as height the pipe below the adapter plate plus about 25 mm.",
    ],
    shot: {
      source: require('../assets/walkthrough/chart.webp'),
      width: 720, height: 856,
      alt: 'Cycle chart with the CO₂ rise during the burst, slope 1.6 ppm per minute',
    },
  },
  {
    title: 'Trend over time',
    lines: ['Trend plots flux, slope or R² across cycles, filtered by time, site and device.'],
    shot: {
      source: require('../assets/walkthrough/trend.webp'),
      width: 720, height: 486,
      alt: 'Trend view with its time, site, device and metric filters',
    },
  },
  {
    title: 'Firmware updates',
    lines: ["Update the unit's firmware over Bluetooth from Device tools, then Firmware update."],
    shot: {
      source: require('../assets/walkthrough/firmware.webp'),
      width: 720, height: 426,
      alt: 'Firmware update finished: updated to 0.21.2',
    },
  },
];

// Shown once on first launch (App.tsx reads the flag) and from Settings.
// Every way out (Skip, Done, the back button) marks it seen.
export function WalkthroughScreen({navigation}: Props) {
  const t = useTheme();
  const insets = useSafeAreaInsets();
  const {width} = useWindowDimensions();
  const [page, setPage] = useState(0);
  const scrollRef = useRef<ScrollView>(null);
  const last = page === PAGES.length - 1;

  useEffect(() => {
    return () => {
      saveSetting('walkthroughSeen', true).catch(() => {});
    };
  }, []);

  const close = useCallback(() => {
    saveSetting('walkthroughSeen', true).catch(() => {});
    if (navigation.canGoBack()) {
      navigation.goBack();
    } else {
      navigation.navigate('Scan');
    }
  }, [navigation]);

  const goTo = useCallback(
    (i: number) => {
      scrollRef.current?.scrollTo({x: i * width, animated: true});
      setPage(i);
    },
    [width],
  );

  const onScrollEnd = useCallback(
    (e: NativeSyntheticEvent<NativeScrollEvent>) => {
      const i = Math.round(e.nativeEvent.contentOffset.x / width);
      setPage(Math.max(0, Math.min(PAGES.length - 1, i)));
    },
    [width],
  );

  return (
    <View
      testID="walkthrough"
      style={[styles.container, {backgroundColor: t.bg, paddingTop: insets.top, paddingBottom: insets.bottom}]}>
      <View style={styles.topBar}>
        <Text style={[t.monoMedium, styles.counter, {color: t.ink3}]}>
          {`${page + 1} / ${PAGES.length}`}
        </Text>
        {!last && (
          <Pressable
            onPress={close}
            accessibilityRole="button"
            accessibilityLabel="Skip the walkthrough"
            hitSlop={12}
            testID="walkthrough-skip">
            <Text style={[t.uiSemiBold, styles.skip, {color: t.brand500}]}>Skip</Text>
          </Pressable>
        )}
      </View>

      <ScrollView
        ref={scrollRef}
        horizontal
        pagingEnabled
        showsHorizontalScrollIndicator={false}
        onMomentumScrollEnd={onScrollEnd}
        style={styles.pager}>
        {PAGES.map((p, i) => (
          <View key={p.title} style={[styles.page, {width}]} testID={`walkthrough-page-${i}`}>
            <PageBody page={p} index={i} />
          </View>
        ))}
      </ScrollView>

      <View style={styles.dots} accessibilityLabel={`Page ${page + 1} of ${PAGES.length}`}>
        {PAGES.map((p, i) => (
          <View
            key={p.title}
            testID={`walkthrough-dot-${i}`}
            accessibilityState={{selected: i === page}}
            style={[
              styles.dot,
              i === page ? styles.dotActive : null,
              {backgroundColor: i === page ? t.brand500 : t.line2},
            ]}
          />
        ))}
      </View>

      <View style={styles.bottomBar}>
        <FxButton
          variant="primary"
          size="lg"
          full
          onPress={last ? close : () => goTo(page + 1)}
          testID="walkthrough-next">
          {last ? 'Done' : 'Next'}
        </FxButton>
      </View>
    </View>
  );
}

function PageBody({page, index}: {page: Page; index: number}) {
  const t = useTheme();
  return (
    <View style={styles.body}>
      <View style={styles.visual}>
        {page.logo && (
          <View style={styles.center}>
            <FluxLogo size={140} />
          </View>
        )}
        {page.shot && <FitImage shot={page.shot} testID={`walkthrough-shot-${index}`} />}
        {page.steps && (
          <FxCard padding={16}>
            {page.steps.map((s, i) => (
              <View key={s} style={styles.step}>
                <Text style={[t.monoMedium, styles.stepNo, {color: t.brand500}]}>{i + 1}</Text>
                <Text style={[t.uiMedium, styles.stepText, {color: t.ink}]}>{s}</Text>
              </View>
            ))}
          </FxCard>
        )}
      </View>
      <Text style={[t.uiSemiBold, styles.title, {color: t.ink}]} accessibilityRole="header">
        {page.title}
      </Text>
      {page.lines.map(line => (
        <Text key={line} style={[t.uiMedium, styles.line, {color: t.ink2}]}>
          {line}
        </Text>
      ))}
    </View>
  );
}

// The screenshot at the largest size which fits the space, aspect kept.
function FitImage({shot, testID}: {shot: Shot; testID: string}) {
  const t = useTheme();
  const [box, setBox] = useState<{w: number; h: number} | null>(null);
  const onLayout = (e: LayoutChangeEvent) => {
    const {width: w, height: h} = e.nativeEvent.layout;
    setBox({w, h});
  };
  const ratio = shot.width / shot.height;
  const size = box
    ? box.w / box.h > ratio
      ? {width: box.h * ratio, height: box.h}
      : {width: box.w, height: box.w / ratio}
    : null;
  return (
    <View style={styles.fit} onLayout={onLayout} testID={testID}>
      {size && (
        <Image
          source={shot.source}
          accessible
          accessibilityRole="image"
          accessibilityLabel={shot.alt}
          resizeMode="contain"
          style={[size, styles.shot, {borderColor: t.line2, borderRadius: t.radii.sm}]}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {flex: 1},
  topBar: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 20,
    paddingVertical: 12,
    minHeight: 48,
  },
  counter: {fontSize: 12},
  skip: {fontSize: 15},
  pager: {flex: 1},
  page: {flex: 1},
  body: {flex: 1, paddingHorizontal: 24, paddingBottom: 8},
  visual: {flex: 1, justifyContent: 'center', alignItems: 'stretch', marginBottom: 16},
  center: {alignItems: 'center'},
  fit: {flex: 1, alignItems: 'center', justifyContent: 'center'},
  shot: {borderWidth: 1},
  step: {flexDirection: 'row', gap: 12, paddingVertical: 8},
  stepNo: {fontSize: 15, width: 16},
  stepText: {flex: 1, fontSize: 15, lineHeight: 21},
  title: {fontSize: 22, marginBottom: 8},
  line: {fontSize: 15, lineHeight: 21, marginBottom: 6},
  dots: {flexDirection: 'row', justifyContent: 'center', gap: 6, paddingVertical: 12},
  dot: {height: 6, width: 6, borderRadius: 3},
  dotActive: {width: 18},
  bottomBar: {paddingHorizontal: 20, paddingBottom: 16},
});
