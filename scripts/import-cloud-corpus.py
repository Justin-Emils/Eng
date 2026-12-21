# -*- coding: utf-8 -*-
"""
云端文章库 · 直连导入(psycopg2)。

为什么要直连:建表与写入需要 service_role / 数据库权限,而客户端只有 publishable key
(RLS 只给了 select)。Supabase 控制台手动粘贴 21 个 SQL 文件太慢,直连只需一次密码。

用法:
  python scripts/import-cloud-corpus.py --password <密码>
  python scripts/import-cloud-corpus.py --password <密码> --dry-run   # 只连库看状态

安全:
  · 密码只用于本次连接,不写入任何文件;
  · 跑完在控制台重置密码是个好习惯(不影响 App,App 用的是 publishable key)。
"""
import argparse
import io
import json
import os
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SCHEMA_SQL = ROOT / "docs" / "cloud" / "00-schema.sql"
CORPUS_JSON = ROOT / ".artifacts" / "cloud" / "corpus.json"

HOST = "db.saqgqexmcrygpyyndknt.supabase.co"
PORT = 5432
DBNAME = "postgres"
USER = "postgres"


def read_corpus():
    if not CORPUS_JSON.exists():
        print(f"缺 {CORPUS_JSON},先跑 node scripts/gen-cloud-corpus.mjs")
        sys.exit(1)
    return json.load(io.open(CORPUS_JSON, encoding="utf-8"))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--password", required=True)
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    import psycopg2
    from psycopg2.extras import execute_values

    corpus = read_corpus()
    print(f"· 本地待导入 {len(corpus)} 篇")

    conn = psycopg2.connect(
        host=HOST, port=PORT, dbname=DBNAME, user=USER,
        password=args.password, sslmode="require", connect_timeout=20,
    )
    conn.autocommit = False
    cur = conn.cursor()

    cur.execute("select version()")
    print("· 已连接:", cur.fetchone()[0].split(" on ")[0])

    # 表是否已存在
    cur.execute(
        "select to_regclass('public.cloud_articles') is not null"
    )
    exists = cur.fetchone()[0]
    print(f"· cloud_articles 表{'已存在' if exists else '不存在'}")

    if args.dry_run:
        if exists:
            cur.execute("select count(*) from public.cloud_articles")
            print(f"· 现有行数: {cur.fetchone()[0]}")
        conn.close()
        return

    # 1) 建表(幂等)
    schema = SCHEMA_SQL.read_text(encoding="utf-8")
    cur.execute(schema)
    print("· 建表完成(00-schema.sql)")

    # 2) 灌数据:分批,单批 100 行,on conflict 幂等
    rows = [
        (
            a["id"], a["title"], a["summary"], a["level"], int(a["vocab"]),
            a["topicTags"], json.dumps(a["paragraphs"], ensure_ascii=False),
            a.get("credit"), int(a["words"]),
        )
        for a in corpus
    ]
    sql = """
        insert into public.cloud_articles
            (id, title, summary, level, vocab, topics, paragraphs, credit, word_count)
        values %s
        on conflict (id) do update set
            title = excluded.title, summary = excluded.summary,
            level = excluded.level, vocab = excluded.vocab,
            topics = excluded.topics, paragraphs = excluded.paragraphs,
            credit = excluded.credit, word_count = excluded.word_count,
            updated_at = now()
    """
    total = 0
    BATCH = 100
    for i in range(0, len(rows), BATCH):
        chunk = rows[i:i + BATCH]
        execute_values(
            cur, sql, chunk,
            template="(%s,%s,%s,%s,%s,%s::text[],%s::jsonb,%s,%s)",
            page_size=BATCH,
        )
        total += len(chunk)
        print(f"\r· 已写入 {total}/{len(rows)}", end="")
    print()
    conn.commit()

    # 3) 校验
    cur.execute("select count(*) from public.cloud_articles")
    count = cur.fetchone()[0]
    cur.execute(
        "select level, count(*) from public.cloud_articles group by level order by level"
    )
    print(f"· 库内共 {count} 行")
    for lv, n in cur.fetchall():
        print(f"    {lv}: {n}")

    cur.execute(
        "select id, title, level, vocab from public.cloud_articles order by vocab limit 3"
    )
    print("· 抽样(最简单 3 篇):")
    for r in cur.fetchall():
        print(f"    {r[0][:32]:<34} {r[1][:30]:<32} {r[2]:<3} {r[3]}")

    conn.close()
    print("✓ 导入完成")


if __name__ == "__main__":
    main()