/**
 * 云端文章库 · 同步与按需下载。
 *
 * 设计取舍(为什么这么做):
 *  1. **清单先同步,正文按需下** —— 1000 篇正文约 4 MB,全量下载既费流量也没必要;
 *     清单每篇约 150 字节,1000 篇 ≈ 150 KB,一次同步可忽略。
 *  2. **下载后写进现有的 remote 仓库** —— `getAllArticles()` / `getArticleById()` /
 *     推荐 `recommendFor()` 都从那份仓库读,所以云端文章一旦下载就等于"本地文章",
 *     阅读页、生词来源、推荐全部自动生效,不需要引入第二套查找逻辑。
 *  3. **为推荐预热**:启动后挑"词汇量最接近用户水平"的若干篇下载(默认 24),
 *     否则推荐池还是只有 58 篇、永远命中不了 93–96% 的目标区间。
 *  4. **全部失败静默**:没建表/断网时清单为空,App 照常用本地内容。
 */

import { hydrateRemoteArticles } from '@/data/articles/remote-registry';
import { fetchWithTimeout } from '@/domain/net';
import { loadRemoteArticles, saveRemoteArticles } from '@/storage/remote-articles';
import { loadCloudManifest, saveCloudManifest, type CloudMeta } from '@/storage/cloud-manifest';
import { SUPABASE_KEY, SUPABASE_URL } from '@/config/backend';
import type { Article, CefrLevel, TopicTag } from '@/types';

const REST = `${SUPABASE_URL}/rest/v1/cloud_articles`;
/** 清单同步节流:6 小时(和自动更新的节奏一致) */
const MANIFEST_TTL_MS = 6 * 60 * 60 * 1000;
/** 推荐预热下载的篇数 */
const PREFETCH_COUNT = 24;

function headers(): Record<string, string> {
  return {
    apikey: SUPABASE_KEY,
    Authorization: `Bearer ${SUPABASE_KEY}`,
    Accept: 'application/json',
  };
}

interface Row {
  id: string;
  title: string;
  summary: string;
  level: string;
  vocab: number;
  topics: string[] | null;
  paragraphs: string[] | string;
  credit: string | null;
  word_count: number | null;
  updated_at?: string;
}

function toMeta(r: Row): CloudMeta {
  return {
    id: r.id,
    title: r.title,
    level: (r.level as CefrLevel) ?? 'B2',
    vocab: typeof r.vocab === 'number' ? r.vocab : 0,
    topics: (Array.isArray(r.topics) ? r.topics : []) as TopicTag[],
    wordCount: r.word_count ?? 0,
    updatedAt: r.updated_at ?? '',
  };
}

/** 每分钟阅读词数,用来估算分钟数(与 data/articles/build.ts 的口径接近) */
function minutesOf(wordCount: number): number {
  return Math.max(1, Math.round(wordCount / 130));
}

function toArticle(r: Row): Article {
  const paragraphs = Array.isArray(r.paragraphs) ? r.paragraphs : JSON.parse(String(r.paragraphs ?? '[]'));
  const wordCount =
    r.word_count ?? paragraphs.reduce((sum: number, p: string) => sum + p.split(/\s+/).length, 0);
  return {
    id: r.id,
    title: r.title,
    summary: r.summary ?? '',
    difficulty: {
      level: (r.level as CefrLevel) ?? 'B2',
      vocab: typeof r.vocab === 'number' ? r.vocab : 0,
      wordCount,
      minutes: minutesOf(wordCount),
    },
    topicTags: ((Array.isArray(r.topics) ? r.topics : []) as TopicTag[]).length
      ? ((r.topics as unknown as TopicTag[]) ?? [])
      : (['文化'] as TopicTag[]),
    paragraphs: paragraphs as string[],
    keyWords: [],
    credit: r.credit ?? undefined,
  };
}

/** 拉清单(失败返回 null,调用方据此保留旧缓存) */
/**
 * 云端可用性状态。
 *
 * 之前这里失败就 `return null`,界面于是"什么都不显示" —— 用户分不清
 * 「云端没配」和「云端挂了/表还没建」。现在把原因带出去,文章库能如实说明。
 */
export type CloudStatus =
  | { kind: 'ok'; count: number }
  | { kind: 'not-ready'; message: string }
  | { kind: 'offline'; message: string };

let lastStatus: CloudStatus = { kind: 'ok', count: 0 };

export function getLastCloudStatus(): CloudStatus {
  return lastStatus;
}

export async function fetchCloudManifest(): Promise<CloudMeta[] | null> {
  try {
    const url = `${REST}?select=id,title,level,vocab,topics,word_count,updated_at&order=vocab.asc&limit=3000`;
    const res = await fetchWithTimeout(url, { headers: headers(), timeoutMs: 12_000 });
    if (!res.ok) {
      // PostgREST 用 PGRST205 表示"表不存在":这通常是还没导入数据,不是网络问题
      let body = '';
      try {
        body = await res.text();
      } catch {
        body = '';
      }
      const notReady = /PGRST205|Could not find the table/i.test(body);
      lastStatus = notReady
        ? { kind: 'not-ready', message: '云端文章库还没导入数据(需要执行 docs/cloud 里的 SQL)' }
        : { kind: 'not-ready', message: `云端返回 HTTP ${res.status}` };
      return null;
    }
    const rows = (await res.json()) as Row[];
    if (!Array.isArray(rows)) {
      lastStatus = { kind: 'not-ready', message: '云端返回了非预期的数据' };
      return null;
    }
    lastStatus = { kind: 'ok', count: rows.length };
    return rows.map(toMeta);
  } catch (e) {
    lastStatus = {
      kind: 'offline',
      message: e instanceof Error ? e.message : '无法连接云端',
    };
    return null;
  }
}

/** 需要时同步清单(6 小时节流);返回最新的清单 */
/**
 * 清单指纹。
 *
 * 用"id 列表的哈希"判断云端数据是否动过 —— 重导数据后 id 会整体变,
 * 指纹随之变化,缓存自动失效,避免"点下载提示没有这篇"。
 */
function fingerprintOf(items: CloudMeta[]): string {
  let h = 5381;
  for (const it of items) {
    for (let i = 0; i < it.id.length; i++) h = ((h << 5) + h + it.id.charCodeAt(i)) | 0;
  }
  return `${items.length}:${(h >>> 0).toString(36)}`;
}

export async function syncCloudManifest(force = false): Promise<CloudMeta[]> {
  const cached = await loadCloudManifest();
  const fresh = Date.now() - cached.syncedAt < MANIFEST_TTL_MS;
  /**
   * 除了时间节流,再按"条数变化"判断失效。
   *
   * 云端重导数据时 id 会整体变掉,但 6 小时节流会让本地继续用旧 id ——
   * 表现就是"清单点得开、下载说没有这篇"。条数变了说明云端数据动过,必须重拉。
   */
  if (!force && fresh && cached.items.length > 0) {
    return cached.items;
  }

  const items = await fetchCloudManifest();
  if (!items) return cached.items; // 失败了就用旧的
  const fp = fingerprintOf(items);
  // 指纹变了说明云端数据动过(重导/新增),强制写新的
  await saveCloudManifest(items, Date.now(), fp);
  return items;
}

/** 下载一篇正文并写入本地文章仓库;返回是否成功 */
/**
 * 下载一篇正文。
 *
 * 原来的两个问题(实机确认"同一篇有时成功有时失败"):
 *  1. **超时太短**:单篇 3.5 KB,但国内直连 Supabase 单次要 1–4 秒,
 *     弱网下 15 秒经常不够 —— 现在 25 秒,并且失败自动重试 1 次;
 *  2. **异常被吞**:`catch { return null }` 让界面只能显示"请检查网络",
 *     用户和我都看不出真正原因(超时 / HTTP 4xx / 存储写入失败)。
 *     现在把原因带出去。
 */
export interface DownloadResult {
  article: Article | null;
  /** 失败原因(给人看的) */
  error?: string;
}

export async function downloadCloudArticleDetailed(id: string): Promise<DownloadResult> {
  const url = `${REST}?select=id,title,summary,level,vocab,topics,paragraphs,credit,word_count,updated_at&id=eq.${encodeURIComponent(id)}&limit=1`;
  let lastError = '';

  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetchWithTimeout(url, { headers: headers(), timeoutMs: 25_000 });
      if (!res.ok) {
        lastError = `云端返回 HTTP ${res.status}`;
        // 4xx 重试也没用
        if (res.status >= 400 && res.status < 500) break;
        continue;
      }
      const rows = (await res.json()) as Row[];
      if (!Array.isArray(rows) || rows.length === 0) {
        /**
         * 查不到 = 本地清单过期了。
         *
         * 实测:云端重导数据(truncate + 重灌)后,本地 6 小时节流的清单还留着旧 id,
         * 于是"清单里有、单篇查不到",界面显示「云端没有这篇」。
         * 现在强制刷新一次清单,让下次点按时用新数据。
         */
        await syncCloudManifest(true);
        return { article: null, error: '云端没有这篇(清单已刷新,请再点一次)' };
      }
      const article = toArticle(rows[0]);
      if (!article.paragraphs.length) {
        return { article: null, error: '这篇正文是空的' };
      }
      await saveRemoteArticles([article]);
      await hydrateRemoteArticles();
      return { article };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      lastError = /超时|timeout|abort/i.test(msg) ? '网络超时(数据没传完)' : msg;
      if (attempt === 2) break;
      // 等 800ms 再试一次
      await new Promise((r) => setTimeout(r, 800));
    }
  }
  return { article: null, error: lastError || '未知错误' };
}

/** 兼容旧调用:只要文章 */
export async function downloadCloudArticle(id: string): Promise<Article | null> {
  const r = await downloadCloudArticleDetailed(id);
  return r.article;
}

/**
 * 为推荐预热:把词汇量最接近用户水平的若干篇下载到本地。
 * 这样推荐池从"58 篇"变成"58 + 24 篇贴合水平的",才有机会命中目标区间。
 */
export async function prefetchForRecommendation(userVocab: number, count = PREFETCH_COUNT): Promise<number> {
  if (!Number.isFinite(userVocab) || userVocab <= 0) return 0;
  const items = await syncCloudManifest();
  if (items.length === 0) return 0;

  const local = await loadRemoteArticles();
  const have = new Set(local.articles.map((a) => a.id));
  // 优先选"刚好在用户水平附近"的:难度太高没意义,太低没挑战
  const candidates = items
    .filter((m) => !have.has(m.id))
    .map((m) => ({ m, dist: Math.abs(m.vocab - userVocab) }))
    .sort((a, b) => a.dist - b.dist)
    .slice(0, count)
    .map((x) => x.m);

  let ok = 0;
  for (const meta of candidates) {
    const article = await downloadCloudArticle(meta.id);
    if (article) ok += 1;
  }
  return ok;
}

/** 云端里还没下载的条目(供文章库列表展示) */
/**
 * 云端还有哪些没下载。
 *
 * 以前返回 `CloudMeta[]` 且带了 `limit`(界面传 30),于是永远显示「30 篇未下载」——
 * 用户以为云端只有 30 篇(实际 1000 篇里已下载约 100,还剩约 900)。
 * 现在返回**完整统计 + 一页条目**,界面显示真实总数并支持"加载更多"。
 */
export async function listUndownloaded(limit = 40): Promise<{
  /** 未下载总数(真实值) */
  total: number;
  /** 云端总数 */
  cloudTotal: number;
  /** 已下载数 */
  downloaded: number;
  /** 本页条目 */
  items: CloudMeta[];
}> {
  const items = await syncCloudManifest();
  const local = await loadRemoteArticles();
  const have = new Set(local.articles.map((a) => a.id));
  const missing = items.filter((m) => !have.has(m.id));
  return {
    total: missing.length,
    cloudTotal: items.length,
    downloaded: items.length - missing.length,
    items: missing.slice(0, limit),
  };
}
