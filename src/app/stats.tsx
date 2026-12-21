import { useFocusEffect, useRouter } from 'expo-router';
import { useCallback, useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { MaxContentWidth, Spacing } from '@/constants/theme';
import { todayKey } from '@/domain/clock';
import {
  buildHeatmap,
  buildTrend,
  describeTrend,
  type TrendSummary,
} from '@/domain/trends';
import { useTheme, useThemeSkin } from '@/hooks/use-theme';
import { getCheckinCountByDate } from '@/storage/checkins';
import { getAllLearningByDate } from '@/storage/learning';

/**
 * 学习报告(报告 5.3「没有学习报告/趋势」)。
 *
 * 数据本来就一直在存:`checkins`(日期→文章)与 `learning`(日期→词),
 * 这个页面只是把它们算成趋势 + 热力图 + 对比,不改任何写入逻辑。
 *
 * 三个窗口(7/30/90 天)切换;柱状图用纯 View 画(不引图表库 —— 项目刻意不引
 * react-native-svg,见 ornaments.tsx 的说明)。
 */

const WINDOWS = [
  { days: 7, label: '近 7 天' },
  { days: 30, label: '近 30 天' },
  { days: 90, label: '近 90 天' },
] as const;

export default function StatsScreen() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const theme = useTheme();
  const skin = useThemeSkin();
  const [days, setDays] = useState<number>(7);
  const [checkins, setCheckins] = useState<Record<string, number>>({});
  const [learned, setLearned] = useState<Record<string, string[]>>({});
  

  useFocusEffect(
    useCallback(() => {
      let active = true;
      void (async () => {
        try {
          const [c, l] = await Promise.all([getCheckinCountByDate(), getAllLearningByDate()]);
          if (!active) return;
          setCheckins(c);
          setLearned(l);
        } catch {
          // 读失败就按空数据处理,页面仍然可用
        }
      })();
      return () => {
        active = false;
      };
    }, []),
  );

  const today = todayKey();
  const trend = useMemo<TrendSummary>(
    () => buildTrend(today, days, checkins, learned),
    [today, days, checkins, learned],
  );
  /**
   * 柱状图的时间粒度:窗口越长,柱子越粗。
   *
   * 90 天直接画 90 根柱子,每根只有 2–3 px —— 实机上看就是一条线,什么都读不出来。
   * 所以 30 天按 3 天聚合、90 天按周聚合,保证每根柱子至少有十几像素。
   */
  const bars = useMemo(() => {
    const groupSize = days <= 7 ? 1 : days <= 30 ? 3 : 7;
    const out: { label: string; words: number; articles: number }[] = [];
    for (let i = 0; i < trend.days.length; i += groupSize) {
      const slice = trend.days.slice(i, i + groupSize);
      out.push({
        label: slice[0]?.date ?? '',
        words: slice.reduce((a, d) => a + d.words, 0),
        articles: slice.reduce((a, d) => a + d.articles, 0),
      });
    }
    return out;
  }, [trend.days, days]);
  /** 单位说明:柱子按天还是按周 */
  const barUnit = days <= 7 ? '每天' : days <= 30 ? '每 3 天' : '每周';
  const heat = useMemo(
    () => buildHeatmap(today, 13, checkins, learned),
    [today, checkins, learned],
  );

  // 柱状图的柱子高度按窗口内最大值归一
  const peak = Math.max(1, ...bars.map((d) => d.words + d.articles * 5));
  const lastIdx = bars.length - 1;

  return (
    <ThemedView style={styles.flex}>
      <View style={[styles.topBar, { paddingTop: insets.top + Spacing.two }]}>
        <Pressable
          onPress={() => router.back()}
          hitSlop={12}
          style={({ pressed }) => pressed && styles.pressed}>
          <ThemedText type="subtitle">‹</ThemedText>
        </Pressable>
        <ThemedText type="smallBold">学习报告</ThemedText>
      </View>

      <ScrollView
        contentContainerStyle={[
          styles.content,
          { paddingBottom: insets.bottom + Spacing.six },
        ]}>
        {/* 窗口切换 */}
        <View style={styles.windows}>
          {WINDOWS.map((w) => {
            const active = w.days === days;
            return (
              <Pressable key={w.days} onPress={() => setDays(w.days)}>
                <ThemedView
                  type={active ? 'backgroundSelected' : 'backgroundElement'}
                  radius="chip"
                  style={[styles.winChip, active && { borderColor: theme.accent }]}>
                  <ThemedText type="smallBold" themeColor={active ? 'accent' : 'textSecondary'}>
                    {w.label}
                  </ThemedText>
                </ThemedView>
              </Pressable>
            );
          })}
        </View>

        {/* 一句话总结 */}
        <ThemedText type="small" themeColor="textSecondary" style={styles.summary}>
          {describeTrend(trend, days)}
        </ThemedText>

        {/* 三个关键数 */}
        <View style={styles.cards}>
          <StatCard label="连续天数" value={`${trend.streak}`} unit="天" />
          <StatCard label="读完文章" value={`${trend.totalArticles}`} unit="篇" delta={trend.articlesDelta} />
          <StatCard label="新学词" value={`${trend.totalWords}`} unit="词" delta={trend.wordsDelta} />
        </View>

        {/* 柱状趋势 */}
        <ThemedView type="backgroundElement" frame="playbill" style={styles.panel}>
          <View style={styles.panelHead}>
            <ThemedText type="smallBold">每日进度</ThemedText>
            <ThemedText type="caption" themeColor="textSecondary">
              {`柱高 = 新学词(每篇文章按 5 词折算)· ${barUnit}`}
            </ThemedText>
          </View>
          <View style={styles.chart}>
            {bars.map((d) => (
              <Bar key={d.label} point={d} peak={peak} />
            ))}
          </View>
          <View style={styles.axis}>
            <ThemedText type="caption" themeColor="textSecondary">
              {bars[0]?.label.slice(5)}
            </ThemedText>
            <ThemedText type="caption" themeColor="textSecondary">
              {bars[lastIdx]?.label.slice(5)}
            </ThemedText>
          </View>
        </ThemedView>

        {/* 热力图 */}
        <ThemedView type="backgroundElement" frame="playbill" style={styles.panel}>
          <View style={styles.panelHead}>
            <ThemedText type="smallBold">最近 13 周</ThemedText>
            <ThemedText type="caption" themeColor="textSecondary">
              颜色越深,当天学得越多
            </ThemedText>
          </View>
          <View style={styles.heatWrap}>
            {heat.map((week, wi) => (
              <View key={wi} style={styles.heatCol}>
                {week.map((cell, di) => (
                  <View
                    key={`${wi}-${di}`}
                    style={[
                      styles.heatCell,
                      {
                        borderRadius: skin.radiusChip,
                        backgroundColor: cell
                          ? cell.level === 0
                            ? theme.backgroundSelected
                            : theme.accent
                          : 'transparent',
                        opacity: cell ? (cell.level === 0 ? 1 : 0.35 + cell.level * 0.16) : 0,
                      },
                    ]}
                  />
                ))}
              </View>
            ))}
          </View>
          <View style={styles.legend}>
            <ThemedText type="caption" themeColor="textSecondary">
              少
            </ThemedText>
            {[0, 1, 2, 3, 4].map((lv) => (
              <View
                key={lv}
                style={[
                  styles.legendCell,
                  {
                    borderRadius: skin.radiusChip,
                    backgroundColor: lv === 0 ? theme.backgroundSelected : theme.accent,
                    opacity: lv === 0 ? 1 : 0.35 + lv * 0.16,
                  },
                ]}
              />
            ))}
            <ThemedText type="caption" themeColor="textSecondary">
              多
            </ThemedText>
          </View>
        </ThemedView>

        {/* 明细 */}
        <ThemedView type="backgroundElement" style={styles.panel}>
          <ThemedText type="smallBold">窗口内明细</ThemedText>
          <Row label="活跃天数" value={`${trend.activeDays} / ${days} 天`} />
          <Row label="最长连续" value={`${trend.bestStreak} 天`} />
          <Row label="学习日平均新学词" value={`${trend.avgWordsPerActiveDay} 词`} />
        </ThemedView>
      </ScrollView>
    </ThemedView>
  );
}

function StatCard({
  label,
  value,
  unit,
  delta,
}: {
  label: string;
  value: string;
  unit: string;
  delta?: number;
}) {
  const theme = useTheme();
  return (
    <ThemedView type="backgroundElement" style={styles.statCard}>
      <View style={styles.statValueRow}>
        <ThemedText type="numeric">{value}</ThemedText>
        <ThemedText type="caption" themeColor="textSecondary">
          {unit}
        </ThemedText>
      </View>
      <ThemedText type="caption" themeColor="textSecondary">
        {label}
      </ThemedText>
      {typeof delta === 'number' && delta !== 0 ? (
        <ThemedText
          type="caption"
          themeColor={delta > 0 ? 'success' : 'textSecondary'}
          style={styles.delta}>
          {delta > 0 ? `+${delta}` : `${delta}`} vs 上期
        </ThemedText>
      ) : (
        <ThemedText type="caption" themeColor="textSecondary" style={{ color: theme.textSecondary }}>
          {' '}
        </ThemedText>
      )}
    </ThemedView>
  );
}

function Bar({
  point,
  peak,
}: {
  point: { label: string; words: number; articles: number };
  peak: number;
}) {
  const theme = useTheme();
  const weight = point.words + point.articles * 5;
  const ratio = Math.min(1, weight / peak);
  const active = weight > 0;
  return (
    <View style={styles.barSlot}>
      <View
        style={[
          styles.bar,
          {
            height: `${Math.max(active ? 6 : 2, ratio * 100)}%`,
            backgroundColor: active ? theme.accent : theme.backgroundSelected,
            opacity: active ? 1 : 0.6,
          },
        ]}
      />
    </View>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.row}>
      <ThemedText type="small" themeColor="textSecondary">
        {label}
      </ThemedText>
      <ThemedText type="smallBold">{value}</ThemedText>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two,
    paddingHorizontal: Spacing.four,
    paddingBottom: Spacing.two,
  },
  content: {
    alignSelf: 'center',
    width: '100%',
    maxWidth: MaxContentWidth,
    paddingHorizontal: Spacing.four,
    gap: Spacing.three,
  },
  windows: { flexDirection: 'row', gap: Spacing.two },
  winChip: {
    paddingHorizontal: Spacing.three,
    paddingVertical: Spacing.one,
    borderWidth: 1,
    borderColor: 'transparent',
  },
  summary: { lineHeight: 20 },
  cards: { flexDirection: 'row', gap: Spacing.two },
  statCard: {
    flex: 1,
    padding: Spacing.three,
    borderRadius: 12,
    gap: 2,
  },
  statValueRow: { flexDirection: 'row', alignItems: 'baseline', gap: 4 },
  delta: { marginTop: 2 },
  panel: {
    padding: Spacing.three,
    borderRadius: 12,
    gap: Spacing.two,
  },
  panelHead: {
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: Spacing.two,
  },
  chart: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    height: 96,
    gap: 2,
  },
  barSlot: { flex: 1, minWidth: 4, height: '100%', justifyContent: 'flex-end' },
  bar: { width: '100%', borderRadius: 2 },
  axis: { flexDirection: 'row', justifyContent: 'space-between' },
  heatWrap: { flexDirection: 'row', gap: 3 },
  heatCol: { flex: 1, gap: 3 },
  heatCell: { aspectRatio: 1, width: '100%' },
  legend: { flexDirection: 'row', alignItems: 'center', gap: 4, justifyContent: 'flex-end' },
  legendCell: { width: 10, height: 10 },
  row: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  pressed: { opacity: 0.6 },
});