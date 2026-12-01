# 云端文章库(导入说明)

App 的文章来源分三层:

| 来源 | 数量 | 说明 |
|---|---|---|
| 内置原创短文 | 22 | 随 App 打包,离线可用 |
| 每日公版更新 | 每天 3–12 篇 | App 运行时从 Gutenberg 抓,自动合并到本地 |
| **云端文章库(本次新增)** | **1000 篇** | 一次性导入 Supabase,App 按需下载 |

## 为什么要有云端库

本地只有 22 篇内置 + 几十篇公版,实测**最贴合的一篇认识率也只有 80.7%**(目标区间 93–96%),
于是首页出现"为你挑选"配"太难"的自相矛盾。云端库把可选范围从 58 篇扩到 1000+ 篇,
推荐才有可能真的命中目标区间。

## 内容与许可

- 全部来自 **Project Gutenberg**(公有领域),镜像 `gutenberg.pglaf.org`
- 每篇 220–600 词,取自一本书的一到数个片段;标题用书名(同书多段标「节选 N」)
- 难度/词汇量/话题用 **App 自己的 `src/domain` 代码**标注(与本地口径完全一致)
- 分布:B1 21 / B2 539 / C1 300 / C2 140

## 导入步骤(约 5 分钟)

1. 打开 Supabase 项目 → **SQL Editor**
2. 先执行 `00-schema.sql`(建表 + 只读策略)
3. 再依次执行 `01-seed-001.sql` … `01-seed-020.sql`(每个文件 50 篇,约 200 KB)
   - 每片都是 `insert … on conflict do update`,**重复执行是安全的**
   - 中途失败只需重跑那一片
4. 验证:

```sql
select count(*) as 总篇数,
       level,
       count(*) as 每档
from public.cloud_articles
group by level
order by level;
```

预期:1000 行,B1/B2/C1/C2 四档。

## 客户端行为

| 时机 | 行为 |
|---|---|
| 首页聚焦 | 后台同步**清单**(1000 行 × 约 150 字节 ≈ 150 KB,6 小时节流),再按"词汇量最接近用户"下载 24 篇正文 |
| 文章库 | 顶部新增「云端文章库」区块,列出未下载的条目;点一下 → 下载 → 直接进入阅读页 |
| 下载后 | 正文写进本地文章仓库(与每日更新同一份),于是查找、推荐、生词来源全部自动生效 |
| 断网 / 没建表 | 清单为空,App 完全按本地内容运行(不报错、不阻塞) |

## 重新生成

```powershell
# 1) 抓取 + 标注 + 切分(输出 .artifacts/cloud/corpus.json 与 docs/cloud/*.sql)
node scripts/gen-cloud-corpus.mjs --limit 1000 --books 120 --concurrency 4

# 2) 只想改分片大小/格式时,从 corpus.json 重新出 SQL
python .artifacts/rechunk-sql.py
```

生成器会**复用 App 的实现**(`annotateBlock` / `chunkParagraphs` / `stripGutenbergBoilerplate`),
不另写一套难度公式 —— 否则云端文章的"难度"和本机推荐会用两个口径。
