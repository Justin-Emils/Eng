/**
 * 学习报告 / 趋势(纯函数,可单测)。
 *
 * 报告指出的缺口:「只有连续天数、累计篇数、累计词数三个数;无周/月趋势、无热力图」
 * —— 但数据其实一直在存(checkins = 日期→文章,learning = 日期→词),
 * 只是从来没展示过。这里把它算成可渲染的序列。
 *
 * 设计取舍:
 *  · **纯函数**,输入就是两张 Record,输出固定 7/30/90 天窗口 —— 便于验证;
 *  · **缺天补零**,否则折线图会把"没学的日子"压缩掉,看不出断档;
 *  · **热力图用固定周网格**(column-major,周一打头),和 GitHub 贡献图一致;
 *  · 全部按 `dateKey`(YYYY-MM-DD)字符串运算,不碰时区 —— 日期键本身已由 clock 校准。
 */

export interface DayPoint {
  /** YYYY-MM-DD */
  date: string;
  /** 当天读完的文章数 */
  articles: number;
  /** 当天新学的词数 */
  words: number;
}

export interface HeatCell extends DayPoint {
  /** 星期几(0=周一 … 6=周日),用于网格对齐 */
  weekday: number;
  /** 强度档 0–4(0=没学),用于配色 */
  level: 0 | 1 | 2 | 3 | 4;
}

export interface TrendSummary {
  days: DayPoint[];
  /** 窗口内合计 */
  totalArticles: number;
  totalWords: number;
  /** 有学习记录的天数(articles>0 或 words>0) */
  activeDays: number;
  /** 当前连续天数(以 today 为锚) */
  streak: number;
  /** 最长连续天数(窗口内) */
  bestStreak: number;
  /** 窗口内日均词数(按活跃天算,更诚实) */
  avgWordsPerActiveDay: number;
  /** 与上一个等长窗口相比的文章数变化(可为负) */
  articlesDelta: number;
  wordsDelta: number;
}

/** 把 YYYY-MM-DD 减去 n 天 */
export function shiftDateKey(key: string, deltaDays: number): string {
  const [y, m, d] = key.split('-').map(Number);
  const t = Date.UTC(y, (m ?? 1) - 1, d ?? 1) + deltaDays * 86_400_000;
  const dt = new Date(t);
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

/** 0=周一 … 6=周日 */
export function weekdayOf(key: string): number {
  const [y, m, d] = key.split('-').map(Number);
  const day = new Date(Date.UTC(y, (m ?? 1) - 1, d ?? 1)).getUTCDay(); // 0=周日
  return (day + 6) % 7;
}

/**
 * 生成最近 `days` 天的数据点(含今天),缺天补零。
 * @param today 今天(用 clock 的 todayKey,避免时区漂移)
 */
export function buildDailyPoints(
  today: string,
  days: number,
  checkinByDate: Record<string, number>,
  learnedByDate: Record<string, string[]>,
): DayPoint[] {
  const out: DayPoint[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const date = shiftDateKey(today, -i);
    out.push({
      date,
      articles: checkinByDate[date] ?? 0,
      words: Array.isArray(learnedByDate[date]) ? learnedByDate[date].length : 0,
    });
  }
  return out;
}

/** 从某个日期往前数连续"有学习"的天数 */
export function streakEndingAt(
  today: string,
  checkinByDate: Record<string, number>,
  learnedByDate: Record<string, string[]>,
): number {
  const active = (d: string) =>
    (checkinByDate[d] ?? 0) > 0 || (learnedByDate[d] ?? []).length > 0;
  let n = 0;
  let d = today;
  // 今天还没学不算断(和 computeStreak 的"以今天或昨天为锚"一致)
  if (!active(d)) d = shiftDateKey(d, -1);
  while (active(d)) {
    n += 1;
    d = shiftDateKey(d, -1);
    if (n > 3650) break;
  }
  return n;
}

function maxStreak(points: DayPoint[]): number {
  let best = 0;
  let cur = 0;
  for (const p of points) {
    if (p.articles > 0 || p.words > 0) {
      cur += 1;
      best = Math.max(best, cur);
    } else {
      cur = 0;
    }
  }
  return best;
}

const sum = (ns: number[]) => ns.reduce((a, b) => a + b, 0);

export function buildTrend(
  today: string,
  windowDays: number,
  checkinByDate: Record<string, number>,
  learnedByDate: Record<string, string[]>,
): TrendSummary {
  const days = buildDailyPoints(today, windowDays, checkinByDate, learnedByDate);
  const prev = buildDailyPoints(
    shiftDateKey(today, -windowDays),
    windowDays,
    checkinByDate,
    learnedByDate,
  );
  const totalArticles = sum(days.map((d) => d.articles));
  const totalWords = sum(days.map((d) => d.words));
  const activeDays = days.filter((d) => d.articles > 0 || d.words > 0).length;

  return {
    days,
    totalArticles,
    totalWords,
    activeDays,
    streak: streakEndingAt(today, checkinByDate, learnedByDate),
    bestStreak: maxStreak(days),
    avgWordsPerActiveDay: activeDays > 0 ? Math.round(totalWords / activeDays) : 0,
    articlesDelta: totalArticles - sum(prev.map((d) => d.articles)),
    wordsDelta: totalWords - sum(prev.map((d) => d.words)),
  };
}

/**
 * 热力图网格:按周分列(每列 7 格,周一在上)。
 * 返回 `weeks` 列,每列 7 个格子;今天之后的格子为 null(不渲染)。
 */
export function buildHeatmap(
  today: string,
  weeks: number,
  checkinByDate: Record<string, number>,
  learnedByDate: Record<string, string[]>,
): (HeatCell | null)[][] {
  const totalDays = weeks * 7;
  const todayWeekday = weekdayOf(today);
  // 让今天落在最后一列的对应行,前面补 null
  const points = buildDailyPoints(today, totalDays, checkinByDate, learnedByDate);
  const maxWords = Math.max(1, ...points.map((p) => p.words));
  const cells: (HeatCell | null)[] = points.map((p) => {
    const w = p.words;
    const active = p.articles > 0 || w > 0;
    let level: 0 | 1 | 2 | 3 | 4 = 0;
    if (active) {
      const ratio = w / maxWords;
      if (p.articles > 0 && w === 0) level = 1;
      else if (ratio <= 0.25) level = 1;
      else if (ratio <= 0.5) level = 2;
      else if (ratio <= 0.8) level = 3;
      else level = 4;
    }
    return { ...p, weekday: weekdayOf(p.date), level };
  });

  // 首列前面补空,使每列从周一开始
  const lead = weekdayOf(points[0]?.date ?? today);
  const padded: (HeatCell | null)[] = [...Array.from({ length: lead }, () => null), ...cells];
  // 今天之后的补空
  const trail = 6 - todayWeekday;
  for (let i = 0; i < trail; i++) padded.push(null);

  const grid: (HeatCell | null)[][] = [];
  for (let i = 0; i < padded.length; i += 7) grid.push(padded.slice(i, i + 7));
  return grid;
}

/** 一句话总结(给报告页顶部) */
export function describeTrend(t: TrendSummary, windowDays: number): string {
  if (t.totalArticles === 0 && t.totalWords === 0) {
    return `最近 ${windowDays} 天还没有学习记录,读一篇或点几个词就会出现在这里。`;
  }
  const parts: string[] = [];
  parts.push(`最近 ${windowDays} 天读完 ${t.totalArticles} 篇、学 ${t.totalWords} 个词`);
  if (t.activeDays > 0) parts.push(`活跃 ${t.activeDays} 天`);
  if (t.avgWordsPerActiveDay > 0) parts.push(`学习日平均 ${t.avgWordsPerActiveDay} 词`);
  const sign = (n: number) => (n > 0 ? `+${n}` : `${n}`);
  const base = parts.join(` · `);
  if (t.articlesDelta === 0 && t.wordsDelta === 0) return `${base}。和上一个 ${windowDays} 天持平。`;
  return `${base}。相比上一个 ${windowDays} 天:文章 ${sign(t.articlesDelta)}、词 ${sign(t.wordsDelta)}。`;
}