/**
 * 云端文章库 · 清单缓存（本地）。
 *
 * 为什么要清单和正文分开:
 * 云端有 1000+ 篇,但正文合计 4 MB 左右 —— 全量下载既浪费流量也没必要。
 * 这里只缓存"目录"(id/标题/难度/话题/词数,每篇约 150 字节),正文按需下载后
 * 写进**现有的远程文章仓库**(storage/remote-articles),这样查找、推荐、
 * 阅读页都不需要改逻辑。
 */

import AsyncStorage from '@react-native-async-storage/async-storage';

import type { CefrLevel, TopicTag } from '@/types';

const KEY = 'readingapp.cloud.manifest.v1';

export interface CloudMeta {
  id: string;
  title: string;
  level: CefrLevel;
  /** 需要的词汇量 */
  vocab: number;
  topics: TopicTag[];
  wordCount: number;
  /** 云端 updated_at(ISO) */
  updatedAt: string;
}

export interface CloudManifest {
  /** 上次成功同步的时间(ms) */
  syncedAt: number;
  items: CloudMeta[];
  /**
   * 内容指纹:云端数据一变(重导/新增)就对不上,用于让缓存自动失效。
   * 实测问题:云端 truncate 重灌后本地还留着旧 id,点下载提示"没有这篇"。
   */
  fingerprint?: string;
}

const EMPTY: CloudManifest = { syncedAt: 0, items: [] };

export async function loadCloudManifest(): Promise<CloudManifest> {
  try {
    const raw = await AsyncStorage.getItem(KEY);
    if (!raw) return EMPTY;
    const parsed = JSON.parse(raw) as CloudManifest;
    if (!Array.isArray(parsed.items)) return EMPTY;
    return {
      syncedAt: typeof parsed.syncedAt === 'number' ? parsed.syncedAt : 0,
      items: parsed.items,
      fingerprint: typeof parsed.fingerprint === 'string' ? parsed.fingerprint : undefined,
    };
  } catch {
    return EMPTY;
  }
}

export async function saveCloudManifest(
  items: CloudMeta[],
  syncedAt = Date.now(),
  fingerprint?: string,
): Promise<void> {
  try {
    await AsyncStorage.setItem(KEY, JSON.stringify({ syncedAt, items, fingerprint }));
  } catch {
    // 缓存失败不影响使用(下次再拉)
  }
}

export async function clearCloudManifest(): Promise<void> {
  try {
    await AsyncStorage.removeItem(KEY);
  } catch {
    // 忽略
  }
}
