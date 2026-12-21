/**
 * 删除墓碑(最近删除 + 撤销)。
 *
 * 报告缺口:「删词、批量删、答错都**不可撤销**」。
 *
 * 做法:把被删的词原样存进墓碑(最多 50 条 / 7 天),界面上给一次"撤销"机会;
 * 超期或超出数量后自动清掉,不占空间。
 *
 * 为什么不整份快照:生词本可能上千条,每次删除存一整份会让 AsyncStorage 写入放大,
 * 这里只存**被删掉的那几条**,恢复时按 id 插回。
 */

import AsyncStorage from '@react-native-async-storage/async-storage';

import { now } from '@/domain/clock';
import type { WordItem } from '@/types';

const KEY = 'readingapp.trash.v1';
/** 最多保留条数 */
const MAX_ENTRIES = 50;
/** 保留时长(7 天) */
const TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface TrashEntry {
  word: WordItem;
  deletedAt: number;
}

async function read(): Promise<TrashEntry[]> {
  try {
    const raw = await AsyncStorage.getItem(KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as TrashEntry[];
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((e) => e && e.word && typeof e.word.id === 'string');
  } catch {
    return [];
  }
}

/** 清掉过期条目 */
function prune(entries: TrashEntry[]): TrashEntry[] {
  const cutoff = now() - TTL_MS;
  return entries.filter((e) => typeof e.deletedAt === 'number' && e.deletedAt >= cutoff).slice(0, MAX_ENTRIES);
}

/**
 * 记一笔删除(可多条,批量删除时一次写入)。
 * 只记录,不负责真删 —— 真删由 storage/words 完成。
 */
export async function pushTrash(words: WordItem[]): Promise<void> {
  if (words.length === 0) return;
  try {
    const current = await read();
    const at = now();
    // 同一个词重复删除时,保留最新一条
    const ids = new Set(words.map((w) => w.id));
    const kept = current.filter((e) => !ids.has(e.word.id));
    const next = prune([...words.map((w) => ({ word: w, deletedAt: at })), ...kept]);
    await AsyncStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    // 记不下就算了,不影响删除本身
  }
}

/** 最近一次删除(用于"撤销"提示);没有则 null */
export async function peekLastTrash(): Promise<TrashEntry | null> {
  const entries = prune(await read());
  return entries[0] ?? null;
}

/** 取最近一次删除涉及的全部词(批量删除后一次撤销) */
export async function peekLastBatch(sinceMs = 5000): Promise<WordItem[]> {
  const entries = prune(await read());
  if (entries.length === 0) return [];
  const latest = entries[0].deletedAt;
  return entries.filter((e) => latest - e.deletedAt <= sinceMs).map((e) => e.word);
}

/** 从墓碑里移除(撤销成功后调用,避免重复恢复) */
export async function removeFromTrash(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  try {
    const set = new Set(ids);
    const next = (await read()).filter((e) => !set.has(e.word.id));
    await AsyncStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    // 忽略
  }
}

/** 墓碑里的条数(设置页展示"最近删除"入口时用) */
export async function trashCount(): Promise<number> {
  return prune(await read()).length;
}

export async function clearTrash(): Promise<void> {
  try {
    await AsyncStorage.removeItem(KEY);
  } catch {
    // 忽略
  }
}