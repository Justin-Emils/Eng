/**
 * 持久化仓储层(模块 F)。
 * 业务读写统一走这里;页面/组件不直接碰 AsyncStorage,便于未来替换为
 * expo-sqlite 或远端 adapter(repository 只暴露 Promise 接口)。
 */

import AsyncStorage from '@react-native-async-storage/async-storage';

import { markLearned, unmarkLearnedToday } from '@/storage/learning';
import { now as clockNow } from '@/domain/clock';
import { readJsonSafe, StorageCorruptError } from '@/storage/safe-read';

import { makeWordItem, type NewWordInput } from '@/domain/words';
import { isDue } from '@/domain/srs';
import type { WordItem } from '@/types';

/** 存储版本号:结构变更时递增并写迁移钩子 */
export const STORAGE_VERSION = 1;
const WORDS_KEY = 'readingapp.words.v1';
const STORAGE_VERSION_KEY = 'readingapp.storage.version';

/** 读取全部生词(按加入时间倒序,新的在前) */
export async function getWords(): Promise<WordItem[]> {
  /**
   * **P2-11**:以前解析失败也 `return []`,而下一次保存是"先读再写" ——
   * 一次损坏就会把全量生词覆盖成"仅这一条"。现在损坏会**抛错**,
   * 写操作随之中止(宁可不写,也不毁数据),原始值已备份到 readingapp.corrupt.*。
   */
  const parsed = await readJsonSafe<WordItem[]>(WORDS_KEY);
  if (parsed == null) return [];
  if (!Array.isArray(parsed)) {
    throw new StorageCorruptError(WORDS_KEY, '结构不是数组');
  }
  return parsed.sort((a, b) => b.addedAt - a.addedAt);
}

/** 按 id 查一个生词 */

/** 保存一个生词(存在则覆盖同 id 条目) */
export async function saveWord(word: WordItem): Promise<void> {
  const words = await getWords();
  const idx = words.findIndex((w) => w.id === word.id);
  if (idx >= 0) {
    words[idx] = word;
  } else {
    words.unshift(word);
  }
  await AsyncStorage.setItem(WORDS_KEY, JSON.stringify(words));
}

/** 删除一个生词 */
/**
 * 批量删除并从墓碑做撤销支持(报告缺口:删除不可撤销)。
 *
 * 一次读、一次写,避免批量删除时反复序列化整份生词本;
 * 被删的词同时进 `storage/trash`,界面可以给"撤销"。
 */
export async function removeWordsWithUndo(ids: string[]): Promise<WordItem[]> {
  if (ids.length === 0) return [];
  const set = new Set(ids);
  const words = await getWords();
  const removed = words.filter((w) => set.has(w.id));
  if (removed.length === 0) return [];
  const next = words.filter((w) => !set.has(w.id));
  await AsyncStorage.setItem(WORDS_KEY, JSON.stringify(next));
  const { pushTrash } = await import('@/storage/trash');
  await pushTrash(removed);
  return removed;
}

/** 撤销删除:把词按 id 插回(保留原有 SRS 进度) */
export async function restoreWords(items: WordItem[]): Promise<number> {
  if (items.length === 0) return 0;
  const words = await getWords();
  const existing = new Set(words.map((w) => w.id));
  const toAdd = items.filter((w) => !existing.has(w.id));
  if (toAdd.length === 0) return 0;
  await AsyncStorage.setItem(WORDS_KEY, JSON.stringify([...toAdd, ...words]));
  const { removeFromTrash } = await import('@/storage/trash');
  await removeFromTrash(toAdd.map((w) => w.id));
  return toAdd.length;
}

export async function removeWord(id: string): Promise<void> {
  const words = await getWords();
  const next = words.filter((w) => w.id !== id);
  await AsyncStorage.setItem(WORDS_KEY, JSON.stringify(next));
}

/** 某词是否已在生词本(按 headword 判断,跨来源去重) */
export async function isWordSaved(headword: string): Promise<boolean> {
  const words = await getWords();
  return words.some((w) => w.headword === headword.toLowerCase());
}

/** 到期可复习的词(按到期时间升序;mastered/ignored 不计入) */
export async function getDueWords(now = clockNow()): Promise<WordItem[]> {
  const words = await getWords();
  return words.filter((w) => isDue(w, now)).sort((a, b) => a.review.dueAt - b.review.dueAt);
}

/** 全部"学习中的词"(new/learning),忽略到期时间——用于"立即复习" */
export async function getAllLearningWords(): Promise<WordItem[]> {
  /**
   * "可复习"= 除 ignored(用户点过"我会了")以外的全部词。
   *
   * 以前只取 new/learning,但 `getDueWords` 在 P1-11 之后**包含到期的 mastered 词**
   * (已巩固的词按 60/120/240 天间隔回来),于是出现"生词本有 7 词可复习 / 只复习到期词 9 个"
   * 这种自相矛盾的界面(实机截图确认)。两处口径必须一致。
   */
  const words = await getWords();
  return words
    .filter((w) => w.status !== 'ignored')
    .sort((a, b) => a.review.dueAt - b.review.dueAt);
}

/** 更新一个词的调度/状态(复习结果写入) */
export async function updateWordReview(word: WordItem): Promise<void> {
  const words = await getWords();
  const idx = words.findIndex((w) => w.id === word.id);
  if (idx >= 0) {
    words[idx] = { ...word };
    await AsyncStorage.setItem(WORDS_KEY, JSON.stringify(words));
  }
}

/** 直接设置某词状态(标记掌握/忽略),不触碰调度字段 */
export async function setWordStatus(id: string, status: WordItem['status']): Promise<void> {
  const words = await getWords();
  const idx = words.findIndex((w) => w.id === id);
  if (idx < 0) return;
  words[idx] = { ...words[idx], status };
  await AsyncStorage.setItem(WORDS_KEY, JSON.stringify(words));
}

/** 统计各状态数量(复习角标等用) */
export async function countByStatus(): Promise<{
  due: number;
  learning: number;
  mastered: number;
  total: number;
}> {
  const words = await getWords();
  // 与 getDueWords 一致：统一用校准时间，否则同一时刻两处到期数可能不同
  const now = clockNow();
  return {
    due: words.filter((w) => isDue(w, now)).length,
    learning: words.filter((w) => w.status === 'learning' || w.status === 'new').length,
    mastered: words.filter((w) => w.status === 'mastered').length,
    total: words.length,
  };
}

/**
 * 切换收藏:未收藏 → 加入;已收藏 → 移除该词全部条目。
 * 返回切换后的最新收藏态。
 */
export async function toggleWordSave(input: NewWordInput): Promise<boolean> {
  const headword = input.headword.toLowerCase();
  const wasSaved = await isWordSaved(headword);
  const words = await getWords();
  if (wasSaved) {
    const next = words.filter((w) => w.headword !== headword);
    await AsyncStorage.setItem(WORDS_KEY, JSON.stringify(next));
    // 移出时撤销今日的"今日新学"记录(只撤今天,不动历史)
    await unmarkLearnedToday(headword);
    return false;
  }
  const item = makeWordItem(input);
  await AsyncStorage.setItem(WORDS_KEY, JSON.stringify([item, ...words]));

  /**
   * **加入生词本 = 今日新学 +1**(反馈明确要求绑定)。
   *
   * 以前是两套:CSS 卡片上有个「今日学习」按钮走 learning 存储,「＋ 生词本」走 words 存储,
   * 互不相干 —— 于是"今日新学"只是一个没有痕迹的计数,同一个词第二天还能再标一次。
   * 现在统一由"加入生词本"这一个动作驱动:
   *   · 今日新学计数 = 今天加入的词(learned-today 集合,供首页计数与阅读页标蓝用);
   *   · 痕迹 = 生词本本身(能看到自己收了什么,而不是数字闪过就没了)。
   * 注:WordItem 已有 addedAt 字段,将来若想彻底去掉 learning 存储,
   * 可直接按 addedAt 派生"今日新学";这里保留 learning 是因为它还承担
   * "已学过的词不再标蓝"的判定,换源需要一起改阅读页。
   */
  await markLearned(headword);
  return true;
}

/** 清空生词本(二次确认由 UI 层负责) */
export async function clearWords(): Promise<void> {
  await AsyncStorage.removeItem(WORDS_KEY);
}

// 迁移钩子(暂为空实现):未来 STORAGE_VERSION 提升时在此迁移旧结构
export async function migrateStorageIfNeeded(): Promise<void> {
  try {
    const rawVersion = await AsyncStorage.getItem(STORAGE_VERSION_KEY);
    const currentVersion = rawVersion ? Number(rawVersion) : 0;
    if (Number.isFinite(currentVersion) && currentVersion >= STORAGE_VERSION) return;

    // Version 1 already uses the current keys. Record the version without
    // touching user data so future migrations have a stable starting point.
    await AsyncStorage.setItem(STORAGE_VERSION_KEY, String(STORAGE_VERSION));
  } catch {
    // Storage failures should not prevent the app from opening.
  }
}
