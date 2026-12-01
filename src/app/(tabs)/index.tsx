import { useFocusEffect, useRouter } from 'expo-router';
import { useCallback, useMemo, useState } from 'react';
import { Pressable, RefreshControl, ScrollView, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { ArticleCover } from '@/components/article-cover';
import { EmptyState } from '@/components/empty-state';
import { Enter } from '@/components/motion';
import { Star } from '@/components/ornaments';
import { RecommendCard } from '@/components/recommend-card';
import { SkeletonList } from '@/components/skeleton';
import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { BottomTabInset, MaxContentWidth, Spacing } from '@/constants/theme';
import { getArticleById, getAllArticles } from '@/data/articles';
import { hydrateRemoteArticles } from '@/data/articles/remote-registry';
import { bandLabelOf, CEFR_REPRESENTATIVE_VOCAB } from '@/domain/levels';
import { recommendFor } from '@/domain/recommend';
import { curveForLevel } from '@/domain/knowledge';
import { prefetchForRecommendation } from '@/domain/cloud-library';
import { getReviewStatsSync } from '@/storage/review-stats';
import { computeStreak } from '@/domain/stats';
import { useCompletedArticleIds } from '@/hooks/use-completed-articles';
import { useTheme, useThemeSkin } from '@/hooks/use-theme';
import { getCheckinDateKeys, getCheckedArticleIdsOn, todayKey } from '@/storage/checkins';
import { getAllKnown, getAllLearned, getLearnedToday } from '@/storage/learning';
import { getRecentReadingProgress } from '@/storage/progress';
import { getSettings } from '@/storage/settings';
import { DEFAULT_USER_LEVEL, getUserLevel } from '@/storage/user';
import { getDueWords, getWords } from '@/storage/words';
import type { Article, ReadingProgress, UserLevel } from '@/types';

/** 按时间给一句问候 */
function greeting(now = new Date()): string {
  const h = now.getHours();
  if (h < 6) return '夜深了';
  if (h < 11) return '早上好';
  if (h < 14) return '中午好';
  if (h < 18) return '下午好';
  return '晚上好';
}

function todayLabel(now = new Date()): string {
  const week = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][now.getDay()];
  return `${now.getMonth() + 1} 月 ${now.getDate()} 日 · ${week}`;
}

/**
 * 首页「今日」= 学习仪表盘:
 * - 顶部问候 + 连续打卡;
 * - 今日目标(已读篇数 / 今日新学词 / 待复习 + 进度);
 * - 继续阅读(上次没读完的文章,一键续读);
 * - 为你挑选(按你的水平高 1 档的 2 篇);
 * - 快捷入口(待复习 / 生词本 / 我的水平)。
 * 含加载骨架、空状态与下拉刷新。
 */
export default function TodayScreen() {
  const insets = useSafeAreaInsets();
  const theme = useTheme();
  const skin = useThemeSkin();
  const router = useRouter();
  const completedIds = useCompletedArticleIds();

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [nickname, setNickname] = useState('');
  const [streak, setStreak] = useState(0);
  const [todayRead, setTodayRead] = useState(0);
  const [goalArticles, setGoalArticles] = useState(1);
  const [learnedTodayCount, setLearnedTodayCount] = useState(0);
  const [dueCount, setDueCount] = useState(0);
  const [wordCount, setWordCount] = useState(0);
  /** 已掌握(含"我会了")的词数:首页要同时显示"还要学多少"和"已经拿下多少" */
  const [masteredCount, setMasteredCount] = useState(0);
  const [continueReading, setContinueReading] = useState<{
    article: Article;
    progress: ReadingProgress;
  } | null>(null);
  /** 最近一篇已读完时,卡片改称「重读上一篇」(否则会出现"继续阅读 · 已读 100%") */
  const [continueIsReread, setContinueIsReread] = useState(false);
  /**
   * 推荐池快照。
   *
   * `getAllArticles()` 读的是模块级数组,不是 React state —— 云端文章下载完
   * 数组变了但组件不会重渲染。这里存一份快照,下载完/水化完再更新它。
   */
  const [pool, setPool] = useState<Article[]>(() => getAllArticles());
  const [userLevel, setUserLevel] = useState<UserLevel>(DEFAULT_USER_LEVEL);
  const [learned, setLearned] = useState<ReadonlySet<string>>(new Set());
  const [known, setKnown] = useState<ReadonlySet<string>>(new Set());

  const load = useCallback(async () => {
    const [
      todayIds,
      settings,
      level,
      learnedAll,
      knownAll,
      learnedTodaySet,
      dueWords,
      allWords,
      dateKeys,
      recentReading,
    ] = await Promise.all([
      getCheckedArticleIdsOn(todayKey()),
      getSettings(),
      getUserLevel(),
      getAllLearned(),
      getAllKnown(),
      getLearnedToday(),
      getDueWords(),
      getWords(),
      getCheckinDateKeys(),
      getRecentReadingProgress(),
    ]);

    setNickname(settings.nickname ?? '');
    setTodayRead(todayIds.length);
    setGoalArticles(settings.dailyGoal.articles);
    setUserLevel(level);
    setLearned(learnedAll);
    setKnown(knownAll);
    setLearnedTodayCount(learnedTodaySet.size);
    setDueCount(dueWords.length);
    /**
     * 首页「生词本」计数**只算未掌握的词**。
     * 以前直接取 allWords.length,于是首页显示 20、点进去发现 20 个全是已掌握。
     * 已掌握/已忽略的词仍留在生词本里(词汇资产),只是不计入「还要学的量」。
     */
    setWordCount(
      allWords.filter((w) => w.status !== 'mastered' && w.status !== 'ignored').length,
    );
    setMasteredCount(allWords.filter((w) => w.status === 'mastered' || w.status === 'ignored').length);
    setStreak(computeStreak(dateKeys));

    /**
     * 最近读过的一篇;若该篇已下架,则继续往前找一篇还在的。
     *
     * 优先取**没读完**的:以前会拿刚读完的那篇,于是首页出现
     * "继续阅读 · 已读 100%"(实机截图确认),语义上很怪。
     * 全都读完时保留最近一篇,但标签改成「重读」。
     */
    const available = recentReading.filter((p) => getArticleById(p.articleId));
    const firstUnfinished = available.find((p) => !p.completed);
    const first = firstUnfinished ?? available[0];
    const article = first ? getArticleById(first.articleId) : undefined;
    setContinueReading(first && article ? { article, progress: first } : null);
    setContinueIsReread(Boolean(first && !firstUnfinished));
  }, []);

  useFocusEffect(
    useCallback(() => {
      let active = true;
      void (async () => {
        // 先把本地远程文章装进注册表,再算首页数据(否则首帧推荐少一半)
        await hydrateRemoteArticles().catch(() => {});
        await load().catch(() => {});
        if (active) {
          setLoading(false);
          setPool(getAllArticles());
        }

        /**
         * 云端文章库预热。
         *
         * 本地只有 22 内置 + 几十篇公版,实测最贴合的一篇认识率也只有 80.7%
         * (目标 93–96%)。这里在后台按"词汇量最接近用户水平"下载若干篇云端文章,
         * 下完再触发一次推荐重算 —— 用户无感,但推荐池大了一倍。
         */
        const lv = await getUserLevel().catch(() => null);
        if (!lv || !active) return;
        const vocab = lv.assessed ? lv.vocab : CEFR_REPRESENTATIVE_VOCAB[lv.level];
        const got = await prefetchForRecommendation(
          vocab ?? CEFR_REPRESENTATIVE_VOCAB[lv.level],
        ).catch(() => 0);
        if (got > 0 && active) setPool(getAllArticles());
      })();
      return () => {
        active = false;
      };
    }, [load]),
  );

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await hydrateRemoteArticles();
      await load();
    } finally {
      setRefreshing(false);
    }
  }, [load]);

  const userVocab = useMemo(
    () =>
      (userLevel.assessed ? userLevel.vocab : undefined) ??
      CEFR_REPRESENTATIVE_VOCAB[userLevel.level],
    [userLevel],
  );

  /** 掌握概率曲线:用评估各档实测正确率拟合,推荐按概率加权理解率匹配 */
  const curve = useMemo(() => curveForLevel(userLevel, userVocab, getReviewStatsSync()), [userLevel, userVocab]);

  const picks = useMemo(
    () =>
      recommendFor({
        articles: pool,
        userVocab,
        curve,
        learned,
        known,
        count: 2,
        excludeIds: completedIds,
      }),
    [pool, userVocab, curve, learned, known, completedIds],
  );

  const goalPercent =
    goalArticles > 0 ? Math.min(100, Math.round((todayRead / goalArticles) * 100)) : 0;
  const remaining = Math.max(0, goalArticles - todayRead);

  /**
   * 继续阅读进度:
   * - 已读完 → 100%(读完后这张卡仍指向刚读完的那篇,进度不能被"回退"到别的文章);
   * - 未读完 → 已到达段数占比,上限 99%(既然没读完就不该显示 100%)。
   */
  const continuePercent = !continueReading
    ? 0
    : continueReading.progress.completed
      ? 100
      : Math.min(
          99,
          Math.round(
            ((continueReading.progress.paragraphIndex + 1) /
              Math.max(1, continueReading.article.paragraphs.length)) *
              100,
          ),
        );

  return (
    <ThemedView style={styles.flex}>
      <ScrollView
        contentContainerStyle={[
          styles.content,
          {
            paddingTop: insets.top + Spacing.three,
            paddingBottom: insets.bottom + BottomTabInset + Spacing.four,
          },
        ]}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => void onRefresh()}
            tintColor={theme.accent}
            colors={[theme.accent]}
          />
        }>
        {/* 问候 + 连续打卡 */}
        <View style={styles.greetRow}>
          <View style={styles.greetText}>
            <ThemedText type="subtitle" style={styles.greet}>
              {greeting()}
              {nickname ? `,${nickname}` : ''}
            </ThemedText>
            <ThemedText type="label" themeColor="textSecondary">
              {todayLabel()}
            </ThemedText>
          </View>
          {streak > 0 ? (
            <ThemedView
              type="backgroundSelected"
              radius="chip"
              style={[styles.streakBadge, { borderColor: theme.gold }]}>
              <View style={styles.streakInner}>
                {skin.motifs ? <Star size={6} /> : null}
                <ThemedText type="smallBold" themeColor="accent">
                  {skin.motifs ? `连续 ${streak} 天` : `🔥 连续 ${streak} 天`}
                </ThemedText>
              </View>
            </ThemedView>
          ) : null}
        </View>

        {/* 未评估引导 */}
        {!userLevel.assessed ? (
          <Pressable
            onPress={() => router.push('/assessment')}
            style={({ pressed }) => pressed && styles.pressed}>
            <ThemedView type="backgroundSelected" style={styles.assessBanner}>
              <ThemedText type="smallBold" themeColor="accent">
                先花 1 分钟做个水平评估 →
              </ThemedText>
              <ThemedText type="caption" themeColor="textSecondary" style={styles.bannerSub}>
                评估后按「比你高 1 档」推荐;现在按 {bandLabelOf(userVocab)} 估计
              </ThemedText>
            </ThemedView>
          </Pressable>
        ) : null}

        {loading ? (
          <SkeletonList count={3} />
        ) : (
          <>
            {/* 今日目标 */}
            <Enter step={0}>
            <ThemedView type="backgroundElement" frame="playbill" style={styles.card}>
              <View style={styles.cardHead}>
                <ThemedText type="label" themeColor="textSecondary">
                  今日目标
                </ThemedText>
                <ThemedText type="smallBold" themeColor="accent">
                  {todayRead} / {goalArticles} 篇
                </ThemedText>
              </View>
              <View style={styles.statRow}>
                {/*
                  「今日新学词」可点:点进去就是生词本的「今日新增」筛选(B3)。
                  以前这个数字只是个数 —— 第二天清零,谁也看不到昨天学了什么。
                */}
                <Pressable
                  onPress={() =>
                    router.push({ pathname: '/(tabs)/words', params: { filter: 'today' } })
                  }
                  style={({ pressed }) => [styles.stat, pressed && styles.pressed]}>
                  <ThemedText type="numeric">{learnedTodayCount}</ThemedText>
                  <ThemedText type="caption" themeColor="textSecondary">
                    今日新学词 ›
                  </ThemedText>
                </Pressable>
                <View style={styles.stat}>
                  <ThemedText type="numeric">{dueCount}</ThemedText>
                  <ThemedText type="caption" themeColor="textSecondary">
                    待复习
                  </ThemedText>
                </View>
                <View style={styles.statProgress}>
                  <View style={styles.goalRow}>
                    {skin.motifs && remaining === 0 ? <Star size={5} /> : null}
                    <ThemedText type="caption" themeColor="textSecondary">
                      {remaining > 0
                        ? `还差 ${remaining} 篇完成目标`
                        : skin.motifs
                          ? '今日目标已达成'
                          : '🎉 今日目标已达成'}
                    </ThemedText>
                  </View>
                  <View
                    style={[
                      styles.track,
                      { borderRadius: skin.radiusChip, backgroundColor: theme.backgroundSelected },
                    ]}>
                    <View
                      style={[
                        styles.fill,
                        {
                          width: `${goalPercent}%`,
                          borderRadius: skin.radiusChip,
                          backgroundColor: theme.accent,
                        },
                      ]}
                    />
                  </View>
                </View>
              </View>
            </ThemedView>
            </Enter>

            {/* 继续阅读 */}
            {continueReading ? (
              <Enter step={1}>
              <Pressable
                onPress={() => router.push(`/article/${continueReading.article.id}`)}
                style={({ pressed }) => pressed && styles.pressed}>
                <ThemedView type="backgroundElement" frame="playbill" style={styles.card}>
                  <ThemedText type="label" themeColor="textSecondary" style={styles.cardHead2}>
                    {continueIsReread ? '重读上一篇' : '继续阅读'}
                  </ThemedText>
                  <View style={styles.continueRow}>
                    <View style={styles.continueCover}>
                      <ArticleCover article={continueReading.article} size="thumb" />
                    </View>
                    <View style={styles.continueBody}>
                      <ThemedText type="heading" numberOfLines={2}>
                        {continueReading.article.title}
                      </ThemedText>
                      <ThemedText type="caption" themeColor="textSecondary">
                        已读 {continuePercent}% · 约 {continueReading.article.difficulty.minutes} 分钟
                      </ThemedText>
                      <View
                    style={[
                      styles.track,
                      { borderRadius: skin.radiusChip, backgroundColor: theme.backgroundSelected },
                    ]}>
                        <View
                          style={[
                            styles.fill,
                            {
                              width: `${continuePercent}%`,
                              borderRadius: skin.radiusChip,
                              backgroundColor: theme.accent,
                            },
                          ]}
                        />
                      </View>
                    </View>
                  </View>
                </ThemedView>
              </Pressable>
              </Enter>
            ) : null}

            {/* 为你挑选 */}
            <View style={styles.sectionHead}>
              <ThemedText type="heading">为你挑选</ThemedText>
              <Pressable onPress={() => router.push('/(tabs)/library')}>
                <ThemedText type="caption" themeColor="textSecondary">
                  按你的 {userVocab} 词 · 查看更多 ›
                </ThemedText>
              </Pressable>
            </View>

            {/**
              * 库里只有 22 篇内置 + 每日公版,不可能总是命中 93%–96% 的目标区间。
              * 当最靠前的一篇也低于下限时,卡片会标「太难」——如果不解释,
              * 就会出现"为你挑选"配"太难"的自相矛盾(实机截图确认)。
              */}
            {picks.length > 0 && picks[0].coverage < 0.93 ? (
              <ThemedText type="caption" themeColor="textSecondary" style={styles.pickHint}>
                库里暂时没有更贴合你水平的,下面这几篇是最接近的(会偏难,先靠高亮词补)
              </ThemedText>
            ) : null}

            {picks.length === 0 ? (
              <EmptyState
                emoji="🎉"
                title="文章都读完了"
                description="公版短文每天自动更新,也可以去文章库挑一篇新的"
                actionLabel="去文章库"
                onAction={() => router.push('/(tabs)/library')}
              />
            ) : (
              picks.map((p, i) => (
                <Enter key={p.article.id} step={2 + i}>
                <RecommendCard
                  key={p.article.id}
                  data={{
                    article: p.article,
                    bandId: p.bandLabel.split(' ')[0],
                    requiredVocab: p.requiredVocab,
                    coverage: p.coverage,
                    fit: p.fit,
                    learnableCount: p.learnableCount,
                    sampleNewWords: p.sampleNewWords,
                  }}
                />
                </Enter>
              ))
            )}

            {/* 快捷入口 */}
            <View style={styles.quickRow}>
              <QuickTile
                value={String(dueCount)}
                label="待复习"
                onPress={() => router.push('/(tabs)/review')}
              />
              <QuickTile
                value={String(wordCount)}
                label={masteredCount > 0 ? `生词本 · 已掌握 ${masteredCount}` : '生词本'}
                onPress={() => router.push('/(tabs)/words')}
              />
              <QuickTile
                value={bandLabelOf(userVocab).split(' ')[0]}
                label="我的水平"
                onPress={() => router.push('/(tabs)/profile')}
              />
            </View>
          </>
        )}
      </ScrollView>
    </ThemedView>
  );
}

function QuickTile({
  value,
  label,
  onPress,
}: {
  value: string;
  label: string;
  onPress: () => void;
}) {
  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [styles.quickTileWrap, pressed && styles.pressed]}>
      <ThemedView type="backgroundElement" style={styles.quickTile}>
        {/*
          数值与说明都限制为一行:以前生词本那格写的是「12 / 8」,文本宽度会把
          这一格撑得比左右两格宽,三个盒子就不一样大了。现在数值只放一个数
          (未掌握),已掌握的数挪到说明行里。
        */}
        <ThemedText type="heading" numberOfLines={1}>
          {value}
        </ThemedText>
        <ThemedText type="caption" themeColor="textSecondary" numberOfLines={1}>
          {label}
        </ThemedText>
      </ThemedView>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: {
    alignSelf: 'center',
    width: '100%',
    maxWidth: MaxContentWidth,
    paddingHorizontal: Spacing.four,
    gap: Spacing.three,
  },
  greetRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: Spacing.three,
  },
  greetText: { flex: 1, gap: Spacing.one },
  greet: { fontSize: 24, lineHeight: 32 },
  streakBadge: {
    paddingHorizontal: Spacing.three,
    paddingVertical: Spacing.one + 2,
    borderWidth: 1,
  },
  streakInner: { flexDirection: 'row', alignItems: 'center', gap: Spacing.one + 2 },
  goalRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.one + 2 },
  assessBanner: {
    padding: Spacing.three,
    gap: Spacing.half,
  },
  bannerSub: { lineHeight: 18 },
  card: {
    padding: Spacing.three,
    gap: Spacing.two,
  },
  cardHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  cardHead2: { marginBottom: Spacing.half },
  statRow: { flexDirection: 'row', alignItems: 'flex-end', gap: Spacing.four },
  stat: { gap: 1 },
  statProgress: { flex: 1, gap: Spacing.one, paddingBottom: 2 },
  track: { height: 6, overflow: 'hidden' },
  fill: { height: '100%' },
  continueRow: { flexDirection: 'row', gap: Spacing.three, alignItems: 'center' },
  continueCover: { width: 72 },
  continueBody: { flex: 1, gap: Spacing.one },
  sectionHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: Spacing.one,
  },
  quickRow: { flexDirection: 'row', gap: Spacing.two + 2, marginTop: Spacing.one },
  /** minWidth:0 是关键:flex:1 的子项默认按内容撑宽,长文本会让三格不等宽 */
  quickTileWrap: { flex: 1, minWidth: 0 },
  quickTile: {
    paddingVertical: Spacing.three,
    paddingHorizontal: Spacing.one,
    alignItems: 'center',
    gap: 2,
  },
  pickHint: {
    marginTop: -4,
    marginBottom: 2,
    lineHeight: 19,
  },
  pressed: { opacity: 0.85 },
});
