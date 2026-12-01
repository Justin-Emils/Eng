/**
 * 云端文章库生成器(一次性工具,可重复运行)。
 *
 * 做什么:从 Project Gutenberg 官方镜像(pglaf)取书目与正文 → 按 App 自己的规则
 * 切块(220–600 词)→ 用 **App 自己的 domain 代码**标注难度/词汇量/话题 → 输出
 * 1) 一份 JSON(便于复查)2) 可直接在 Supabase SQL 控制台粘贴的分片 SQL。
 *
 * 为什么要复用 domain 代码:难度公式、CEFR 映射、话题关键词都在 `src/domain` 里,
 * 另写一份 Python 实现必然漂移 —— 那样"云端文章难度"和"本机推荐"会用两套口径。
 * 这里用 `typescript` 把依赖图逐文件转译成 .mjs(把 `@/` 改成相对路径),
 * 再直接 import,等于跑的就是 App 的那份实现。
 *
 * 用法:
 *   node scripts/gen-cloud-corpus.mjs --limit 1000
 *   node scripts/gen-cloud-corpus.mjs --limit 50 --books 12      # 小样本试跑
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ts = require('typescript');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(ROOT, 'scripts', 'out', 'cloud');
const CACHE = path.join(ROOT, '.artifacts', 'cloud');
const MIRROR = 'https://gutenberg.pglaf.org';
const UA = 'article-reading/cloud-corpus (self-use; contact: local)';

const args = process.argv.slice(2);
const argOf = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? Number(args[i + 1]) : fallback;
};
const LIMIT = argOf('limit', 1000);
const BOOKS = argOf('books', 500);
const CONCURRENCY = argOf('concurrency', 4);
/** 目标难度分布(按 CEFR),合计 1.0 */
const TARGET_MIX = { A2: 0.06, B1: 0.2, B2: 0.3, C1: 0.3, C2: 0.14 };

fs.mkdirSync(CACHE, { recursive: true });

/* ────────────────────────── 1. 迷你打包器 ────────────────────────── */

/**
 * 把 `@/x/y` 解析到 `src/x/y.ts|tsx`,逐文件转译成 .mjs,并把 import 改写成相对路径。
 * 只支持本项目用到的形式(具名导入、type-only 导入);遇到 npm 包直接原样保留。
 */
function bundle(startRel) {
  const modules = new Map(); // 绝对路径 → 输出文件名
  const queue = [path.join(ROOT, 'src', startRel)];

  const resolveImport = (spec, fromFile) => {
    if (spec.startsWith('@/')) {
      const base = path.join(ROOT, 'src', spec.slice(2));
      for (const ext of ['.ts', '.tsx', '/index.ts', '/index.tsx']) {
        const p = base + ext;
        if (fs.existsSync(p)) return p;
      }
      return null;
    }
    if (spec.startsWith('.')) {
      const base = path.resolve(path.dirname(fromFile), spec);
      for (const ext of ['.ts', '.tsx', '/index.ts', '/index.tsx']) {
        const p = base + ext;
        if (fs.existsSync(p)) return p;
      }
    }
    return null; // npm 包 / node: 内置
  };

  const keyOf = (abs) => path.relative(path.join(ROOT, 'src'), abs).replace(/\\/g, '/').replace(/\.(tsx?)$/, '');

  while (queue.length) {
    const file = queue.shift();
    if (modules.has(file)) continue;
    const outName = keyOf(file) + '.mjs';
    modules.set(file, outName);

    const src = fs.readFileSync(file, 'utf8');
    const js = ts.transpileModule(src, {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
        isolatedModules: true,
      },
      fileName: file,
    }).outputText;

    // 改写 import 路径
    const rewritten = js.replace(/(from\s+['"])([^'"]+)(['"])/g, (m, a, spec, c) => {
      const target = resolveImport(spec, file);
      if (!target) return m;
      if (!modules.has(target)) queue.push(target);
      const fromDir = path.posix.dirname(outName);
      let rel = path.posix.relative(fromDir, keyOf(target) + '.mjs');
      if (!rel.startsWith('.')) rel = './' + rel;
      return a + rel + c;
    });

    fs.mkdirSync(path.dirname(path.join(OUT_DIR, outName)), { recursive: true });
    fs.writeFileSync(path.join(OUT_DIR, outName), rewritten, 'utf8');
  }
  return path.join(OUT_DIR, keyOf(path.join(ROOT, 'src', startRel)) + '.mjs');
}

/* ────────────────────────── 2. 网络与解析 ────────────────────────── */

async function fetchText(url, timeoutMs = 120_000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return Buffer.from(await res.arrayBuffer());
  } finally {
    clearTimeout(timer);
  }
}

/** 极简 CSV 解析(处理引号与转义引号) */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (ch !== '\r') field += ch;
  }
  if (field || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

async function loadCatalog() {
  const gz = path.join(CACHE, 'pg_catalog.csv.gz');
  if (!fs.existsSync(gz)) {
    console.log('· 下载书目清单(5.6 MB)…');
    fs.writeFileSync(gz, await fetchText(`${MIRROR}/cache/epub/feeds/pg_catalog.csv.gz`));
  }
  const csv = zlib.gunzipSync(fs.readFileSync(gz)).toString('utf8');
  const [head, ...rows] = parseCsv(csv);
  const idx = Object.fromEntries(head.map((h, i) => [h.trim(), i]));
  const books = [];
  for (const r of rows) {
    const type = (r[idx['Type']] ?? '').trim();
    const lang = (r[idx['Language']] ?? '').trim();
    const title = (r[idx['Title']] ?? '').trim();
    const id = Number((r[idx['Text#']] ?? '').trim());
    if (type !== 'Text' || !Number.isFinite(id) || !title) continue;
    if (lang !== 'en' && !lang.startsWith('en,')) continue;
    books.push({
      id,
      title,
      authors: (r[idx['Authors']] ?? '').trim(),
      subjects: (r[idx['Subjects']] ?? '').trim(),
      locc: (r[idx['LoCC']] ?? '').trim(),
    });
  }
  console.log(`· 书目:${rows.length} 行 → 英文 Text 类 ${books.length} 本`);
  return books;
}


/** LoCC 分类号 → App 的话题标签(比关键词猜测稳,尤其对小说) */
function topicsFromLocc(locc) {
  const c = (locc || '').trim().toUpperCase();
  if (!c) return [];
  if (/^PZ/.test(c)) return ['故事'];
  if (/^PR|^PS|^PQ|^PT/.test(c)) return ['故事', '文化'];
  if (/^PN/.test(c)) return ['文化'];
  if (/^Q|^T/.test(c)) return ['科学', '科技'];
  if (/^H|^J/.test(c)) return ['社会'];
  if (/^L|^K/.test(c)) return ['教育'];
  if (/^R|^S/.test(c)) return ['生活'];
  if (/^G|^D|^E|^F/.test(c)) return ['历史'];
  return [];
}

/* ────────────────────────── 3. 主流程 ────────────────────────── */

async function main() {
  const entry = bundle('domain/corpus/annotate.ts');
  const annotate = await import(`file://${entry.replace(/\\/g, '/')}`);
  const split = await import(`file://${bundle('domain/corpus/split.ts').replace(/\\/g, '/')}`);
  console.log('· 已加载 App 的标注/切分实现(与运行时同一份代码)');

  const catalog = await loadCatalog();
  // 优先文学/随笔类(LoCC PR/PS/PZ 等),避免菜谱、年鉴这类不适合精读的文本
  const preferred = catalog.filter((b) => /^(PR|PS|PZ|PN|PQ|PT|DC|DA|E|F)/.test(b.locc));
  const pool = (preferred.length > BOOKS ? preferred : catalog).slice(0, BOOKS);
  console.log(`· 计划下载 ${pool.length} 本`);

  const collected = [];
  const stats = { books: 0, failed: 0, blocks: 0 };
  let cursor = 0;

  async function worker() {
    while (cursor < pool.length && collected.length < LIMIT * 3) {
      const book = pool[cursor++];
      const txt = path.join(CACHE, `${book.id}.txt`);
      try {
        if (!fs.existsSync(txt)) {
          fs.writeFileSync(txt, await fetchText(`${MIRROR}/cache/epub/${book.id}/pg${book.id}.txt`));
        }
      } catch (e) {
        stats.failed += 1;
        continue;
      }
      stats.books += 1;
      const raw = fs.readFileSync(txt, 'utf8');
      const body = split.stripGutenbergBoilerplate(raw);
      const paragraphs = split.splitParagraphs(body);
      if (paragraphs.length < 4) continue;
      const chunks = split.chunkParagraphs(paragraphs).slice(0, 30); // 单本最多 30 块,避免一本长篇垄断
      for (const [i, chunk] of chunks.entries()) {
        const article = annotate.annotateBlock(chunk, book.title, `gutenberg-${book.id}-${i}`);
        /**
         * 话题:先用 LoCC 大类覆盖,再退回关键词。
         * 关键词标注对小说很不准 —— 实测把《爱丽丝梦游仙境》标成了「科学」。
         */
        const loccTopics = topicsFromLocc(book.locc);
        if (loccTopics.length > 0) article.topicTags = loccTopics;
        collected.push({
          id: article.id,
          // 同一本书会有多个块:从第 2 块起标「节选 N」,否则列表里全是同名条目
          title: i === 0 ? article.title : `${article.title} · 节选 ${i + 1}`,
          summary: article.summary,
          level: article.level,
          vocab: article.vocab,
          topicTags: article.topicTags,
          paragraphs: article.paragraphs,
          credit: `Project Gutenberg · ${book.title} · Public Domain`,
          authors: book.authors,
          words: chunk.paragraphs.join(' ').split(/\s+/).length,
        });
        stats.blocks += 1;
      }
      process.stdout.write(`\r· 已处理 ${stats.books} 本 · 候选块 ${stats.blocks} 个`);
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  console.log('');

  // 按目标难度分布挑选
  const byLevel = new Map();
  for (const a of collected) {
    if (!byLevel.has(a.level)) byLevel.set(a.level, []);
    byLevel.get(a.level).push(a);
  }
  const picked = [];
  for (const [level, ratio] of Object.entries(TARGET_MIX)) {
    const want = Math.round(LIMIT * ratio);
    const poolL = (byLevel.get(level) ?? []).sort((x, y) => x.vocab - y.vocab);
    // 均匀抽样,保证同档内难度有梯度
    const step = poolL.length > want ? poolL.length / want : 1;
    for (let i = 0; i < want && i * step < poolL.length; i++) picked.push(poolL[Math.floor(i * step)]);
  }
  // 补足:某档不够时用其它档补(按难度最接近)
  const rest = collected.filter((a) => !picked.includes(a)).sort((x, y) => x.vocab - y.vocab);
  while (picked.length < LIMIT && rest.length) picked.push(rest.shift());

  const levelCount = {};
  for (const a of picked) levelCount[a.level] = (levelCount[a.level] ?? 0) + 1;
  console.log(`· 最终选取 ${picked.length} 篇:`, levelCount);

  fs.writeFileSync(path.join(CACHE, 'corpus.json'), JSON.stringify(picked, null, 1), 'utf8');
  console.log(`· 已写 ${path.relative(ROOT, path.join(CACHE, 'corpus.json'))}`);

  // ── SQL 分片 ──
  const sqlDir = path.join(ROOT, 'docs', 'cloud');
  fs.mkdirSync(sqlDir, { recursive: true });
  const q = (s) => "'" + String(s).replace(/'/g, "''") + "'";
  const sqlTags = (tags) => 'array[' + tags.map(q).join(',') + ']::text[]';

  const schema = `-- 云端文章库:建表 + 只读策略(在 Supabase SQL Editor 里执行一次)
create table if not exists public.cloud_articles (
  id          text primary key,
  title       text not null,
  summary     text not null,
  level       text not null,
  vocab       integer not null,
  topics      text[] not null default '{}',
  paragraphs  jsonb not null,
  credit      text,
  word_count  integer,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create index if not exists cloud_articles_vocab_idx on public.cloud_articles (vocab);
create index if not exists cloud_articles_level_idx on public.cloud_articles (level);

alter table public.cloud_articles enable row level security;

-- 任何登录/匿名用户都能读;写只能通过控制台/服务端,客户端不能写
drop policy if exists "cloud_articles_read_all" on public.cloud_articles;
create policy "cloud_articles_read_all" on public.cloud_articles
  for select using (true);
`;
  fs.writeFileSync(path.join(sqlDir, '00-schema.sql'), schema, 'utf8');

  const CHUNK = 100;
  let fileIndex = 1;
  for (let i = 0; i < picked.length; i += CHUNK) {
    const rows = picked.slice(i, i + CHUNK);
    const values = rows
      .map(
        (a) =>
          `  (${q(a.id)}, ${q(a.title)}, ${q(a.summary)}, ${q(a.level)}, ${a.vocab}, ${sqlTags(a.topicTags)}, ${q(
            JSON.stringify(a.paragraphs),
          )}::jsonb, ${q(a.credit)}, ${a.words})`,
      )
      .join(',\n');
    const sql = `-- 云端文章库 · 第 ${fileIndex} 片(${rows.length} 篇)
insert into public.cloud_articles (id, title, summary, level, vocab, topics, paragraphs, credit, word_count)
values
${values}
on conflict (id) do update set
  title = excluded.title,
  summary = excluded.summary,
  level = excluded.level,
  vocab = excluded.vocab,
  topics = excluded.topics,
  paragraphs = excluded.paragraphs,
  credit = excluded.credit,
  word_count = excluded.word_count,
  updated_at = now();
`;
    fs.writeFileSync(path.join(sqlDir, `01-seed-${String(fileIndex).padStart(3, '0')}.sql`), sql, 'utf8');
    fileIndex += 1;
  }
  console.log(`· 已写 ${fileIndex - 1} 个 SQL 分片到 docs/cloud/`);
}

main().catch((e) => {
  console.error('失败:', e);
  process.exit(1);
});
