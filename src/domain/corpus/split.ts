/**
 * 语料自动管线 · 文本切分(纯函数)。
 * 输入:任意长文本(如 Gutenberg 公版书全文);
 * 输出:若干"可读文章候选",每篇 = { paragraphs }(段落数组),
 * 词数控制在目标区间,便于按词汇量筛选与入库。
 */

/** 每篇目标词数区间 */
export const TARGET_MIN_WORDS = 220;
export const TARGET_MAX_WORDS = 600;

/**
 * 去 Gutenberg 头尾样板:
 * 1. 有 START/END 标记的(现代文件)只保留标记之间的正文;
 * 2. 没有标记的老书,用头部特征行(Release Date / Language / Produced by 等)
 *    定位正文起点,并在 "End of ... Project Gutenberg" 处截断;
 * 3. 最后再丢掉开头残留的许可声明 / 目录段落,避免把版权声明当成文章。
 */
export function stripGutenbergBoilerplate(fullText: string): string {
  const startRe = /\*\*\*\s*START OF (?:THE|THIS) PROJECT GUTENBERG EBOOK.*?\*\*\*/i;
  const endRe = /\*\*\*\s*END OF (?:THE|THIS) PROJECT GUTENBERG EBOOK.*?\*\*\*/i;
  const startMatch = startRe.exec(fullText);
  const endMatch = endRe.exec(fullText);

  let body: string;
  if (startMatch) {
    const from = startMatch.index + startMatch[0].length;
    const to = endMatch && endMatch.index > from ? endMatch.index : fullText.length;
    body = fullText.slice(from, to);
  } else {
    // 老书没有标记:按头部特征找正文起点(头部通常在前 12k 字符内)
    const headerRe =
      /^.*(?:Release Date|Posting Date|Language:\s|Character set encoding|Produced by|E-?[Tt]ext prepared by|Updated editions)[^\n]*$/gm;
    const limit = Math.min(fullText.length, 12000);
    let last: RegExpExecArray | null = null;
    let m: RegExpExecArray | null;
    while ((m = headerRe.exec(fullText)) !== null) {
      if (m.index >= limit) break;
      last = m;
    }
    body = last ? fullText.slice(last.index + last[0].length) : fullText;
    const endAlt = /End of (?:the )?Project Gutenberg/i.exec(body);
    if (endAlt) body = body.slice(0, endAlt.index);
  }

  return dropLeadingBoilerplateParagraphs(body);
}

/** 丢掉正文开头的许可声明/目录等噪声段落(只处理开头,不动正文中段) */
function dropLeadingBoilerplateParagraphs(text: string): string {
  const paras = text.split(/\n\s*\n/);
  /** 只看开头这些段,避免误伤正文 */
  const scanLimit = Math.min(paras.length, 30);
  const kept: string[] = [];
  for (let i = 0; i < paras.length; i += 1) {
    if (i < scanLimit && isBoilerplateParagraph(paras[i])) continue;
    kept.push(paras[i]);
  }
  return kept.join('\n\n');
}

/** 判断某段是不是许可声明 / 目录这类噪声(不是正文) */
function isBoilerplateParagraph(p: string): boolean {
  const trimmed = p.trim();
  if (trimmed.length < 60) return true;
  if (
    trimmed.length < 700 &&
    /project gutenberg|gutenberg\.org|gutenberg\.net|copyright|public domain|this ebook|ebook is for|isbn|transcriber|character set|encoding|release date|posting date|produced by|table of contents|^contents\b|list of illustrations|updated editions/i.test(
      trimmed,
    )
  ) {
    return true;
  }
  // 目录特征:多次出现 CHAPTER,或大量"短行且行尾无标点"(目录/插图清单)
  const lines = trimmed
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const chapterHits = (trimmed.match(/\bchapter\b|\bcontents\b/gi) ?? []).length;
  if (chapterHits >= 3) return true;
  if (lines.length >= 4) {
    const avgLen = lines.reduce((s, l) => s + l.length, 0) / lines.length;
    const endsWithPunct = lines.filter((l) => /[.!?"'”’]$/.test(l)).length;
    if (avgLen < 46 && endsWithPunct === 0) return true;
  }
  return false;
}

/** 按空行把正文切成段落,清洗缩进/多余空白 */
/**
 * 去掉 Gutenberg 正文里的非正文块。
 *
 * 实测混进文章正文的有三类(都在《爱丽丝》原文里出现过):
 *   · `[Illustration]` / `[Illustration: ...]` —— 插图占位;
 *   · 目录:`CHAPTER I. Down the Rabbit-Hole CHAPTER II. The Pool of Tears …`
 *     (整块都是大写章名,没有完整句子);
 *   · 页眉页脚残留:`Transcriber's Note`、`Produced by …`。
 *
 * 判断依据用"结构"而不是关键词列表:去掉标记后如果一段里几乎没有句末标点,
 * 且大写字母占比很高,那它就是标题/目录/清单,不该进阅读页。
 */
function isNonProse(p: string): boolean {
  if (/^\[(illustration|image|figure)[^\]]*\]/i.test(p)) return true;
  if (/^(transcriber'?s note|produced by|end of (the )?project)/i.test(p)) return true;
  const letters = p.replace(/[^A-Za-z]/g, '');
  if (letters.length === 0) return true;
  const upperRatio = (p.match(/[A-Z]/g)?.length ?? 0) / letters.length;
  const sentences = (p.match(/[.!?](\s|$)/g) ?? []).length;
  // 大写占比高 + 几乎没有句末标点 → 标题/目录
  return upperRatio > 0.5 && sentences <= 2;
}

export function splitParagraphs(text: string): string[] {
  const raw = text
    .split(/\n\s*\n/)
    .map((block) =>
      block
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .join(' '),
    )
    .map((p) => p.replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  /**
   * 合并"碎片段"。
   *
   * Gutenberg 的原文经常把一句话拆成独立行(对白尤其常见),例如:
   *     Oh!
   *     (空行)
   *     to think that he should actually let her come as near to him as that!
   *
   * 以前这里直接 `filter(p => p.length > 40)` —— 短段被**丢弃**,
   * 于是长句成为独立段落,阅读页出现 "Oh" 单独一段 + 满屏空行(实机截图确认)。
   *
   * 现在改成:短段(不足 40 字)向后并入下一段,而不是丢掉;
   * 连续并入的结果仍然太短(整块是目录/诗歌)时,交给上层按词数过滤。
   */
  const merged: string[] = [];
  let carry = '';
  for (const p of raw) {
    const piece = carry ? (carry + ' ' + p) : p;
    if (piece.length < 120) {
      // 还没到"像个完整段落"的长度,继续攒
      carry = piece;
      continue;
    }
    merged.push(piece);
    carry = '';
  }
  if (carry.trim()) {
    // 末尾残段:并进上一段,而不是另起一段
    if (merged.length > 0) merged[merged.length - 1] += ' ' + carry.trim();
    else merged.push(carry.trim());
  }
  return merged
    .map((p) => p.replace(/\s+/g, ' ').trim())
    .filter((p) => p.length > 40 && !isNonProse(p));
}

function countWords(text: string): number {
  const m = text.match(/[A-Za-z]+(?:['’-][A-Za-z]+)*/g);
  return m ? m.length : 0;
}

/**
 * 把段落流贪心拼成"篇":每篇目标 TARGET_MIN..MAX 词,不跨句硬切。
 * 返回 { paragraphs }[];太短的尾块丢弃。
 */
export function chunkParagraphs(paragraphs: string[]): { paragraphs: string[] }[] {
  const result: { paragraphs: string[] }[] = [];
  let current: string[] = [];
  let currentWords = 0;

  const flush = () => {
    if (currentWords >= TARGET_MIN_WORDS) {
      result.push({ paragraphs: [...current] });
    }
    current = [];
    currentWords = 0;
  };

  for (const p of paragraphs) {
    const w = countWords(p);
    // 单个超长段:本身就是一"长文",单独成篇(>MAX 由上层截段)
    if (w > TARGET_MAX_WORDS) {
      flush();
      result.push({ paragraphs: [p] });
      continue;
    }
    current.push(p);
    currentWords += w;
    if (currentWords >= TARGET_MAX_WORDS) flush();
  }
  flush();
  return result;
}

/**
 * 主入口:全文 → 文章候选。
 * 可选把超长单段按句再拆成多个可读段。
 */
export function fullTextToCandidates(fullText: string): { paragraphs: string[] }[] {
  const body = stripGutenbergBoilerplate(fullText);
  const paragraphs = splitParagraphs(body);
  return chunkParagraphs(paragraphs);
}
