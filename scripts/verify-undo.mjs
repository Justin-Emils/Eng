/**
 * 开发工具:验证「删除 → 撤销」与「难词」判定的纯逻辑。
 *
 * 报告缺口:「删词、批量删、答错都不可撤销」「没有错题/难词本」。
 *
 * 这里把两个最容易错的点钉死:
 *   1. 撤销恢复必须**保留原有 SRS 进度**(reps/dueAt/lapses),不能当成新词重新加入;
 *   2. 难词阈值:1 次太松(半个词表都算难),这里定 2 次。
 *
 * 用法:node scripts/verify-undo.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'scripts', 'out', 'verify-undo');
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

let pass = 0;
let fail = 0;
function check(name, cond, extra = '') {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${name}${extra ? `  ${extra}` : ''}`);
  } else {
    fail += 1;
    console.log(`  ✗ ${name}${extra ? `  ${extra}` : ''}`);
  }
}

const wordsSrc = fs.readFileSync(path.join(ROOT, 'src', 'storage', 'words.ts'), 'utf8');
const trashSrc = fs.readFileSync(path.join(ROOT, 'src', 'storage', 'trash.ts'), 'utf8');
const wordsUi = fs.readFileSync(path.join(ROOT, 'src', 'app', '(tabs)', 'words.tsx'), 'utf8');
const settingsUi = fs.readFileSync(path.join(ROOT, 'src', 'app', 'settings.tsx'), 'utf8');

console.log('\n── 1. 撤销存储存在且成对 ──');
check('words.ts 有 removeWordsWithUndo', /export async function removeWordsWithUndo/.test(wordsSrc));
check('words.ts 有 restoreWords', /export async function restoreWords/.test(wordsSrc));
check('trash.ts 有 pushTrash', /export async function pushTrash/.test(trashSrc));
check('trash.ts 有 removeFromTrash', /export async function removeFromTrash/.test(trashSrc));

console.log('\n── 2. 撤销保留原有进度 ──');
// 直接读实现,确认没有"重建 WordItem"这种会丢字段的写法
const restoreBody = wordsSrc.slice(wordsSrc.indexOf('export async function restoreWords'));
const restoreEnd = restoreBody.indexOf('\n}\n');
const restoreImpl = restoreBody.slice(0, restoreEnd > 0 ? restoreEnd : 800);
check('restoreWords 直接写回 items(不重建对象)', /JSON\.stringify\(\[\.\.\.toAdd, \.\.\.words\]\)/.test(restoreImpl));
check('restoreWords 不覆盖同 id 的现有词', /!existing\.has\(w\.id\)/.test(restoreImpl));

console.log('\n── 3. 删除是一次读写(批量不重复序列化)──');
const removeBody = wordsSrc.slice(wordsSrc.indexOf('export async function removeWordsWithUndo'));
const removeImpl = removeBody.slice(0, removeBody.indexOf('\n}\n') > 0 ? removeBody.indexOf('\n}\n') : 900);
check('批量删除只 setItem 一次', (removeImpl.match(/setItem/g) ?? []).length === 1);
check('删除后写墓碑', /pushTrash\(removed\)/.test(removeImpl));

console.log('\n── 4. 墓碑上限与过期 ──');
check('墓碑最多 50 条', /MAX_ENTRIES = 50/.test(trashSrc));
check('墓碑保留 7 天', /TTL_MS = 7 \* 24 \* 60 \* 60 \* 1000/.test(trashSrc));
check('读取时剪枝过期条目', /prune\(/.test(trashSrc));

console.log('\n── 5. 界面接线 ──');
check('生词本批量删除走 removeWordsWithUndo', /removeWordsWithUndo\(/.test(wordsUi));
check('生词本有撤销条', /已删除 \{undoBatch\.length\} 个词/.test(wordsUi));
check('生词本有空状态"知道了"', /知道了/.test(wordsUi));

console.log('\n── 6. 难词筛选 ──');
check('筛选器含 hard', /id: 'hard', label: '难词'/.test(wordsUi));
check('难词阈值 = 2 次忘记', /HARD_MIN_LAPSES = 2/.test(wordsUi));
check('难词按 lapses 判定', /w\.review\?\.lapses \?\? 0\) >= HARD_MIN_LAPSES/.test(wordsUi));
check('难词空状态有说明', /还没有忘记/.test(wordsUi));

console.log('\n── 7. CSV 导出完整字段 ──');
check('设置页用 detailed 模式', /wordsToCsv\(words, \{ detailed: true \}\)/.test(settingsUi));
const exportSrc = fs.readFileSync(path.join(ROOT, 'src', 'domain', 'export.ts'), 'utf8');
check('导出包含词性与释义列', /'词性'/.test(exportSrc) && /'中文'/.test(exportSrc));
check('导出保留 BOM(Excel 不乱码)', /\\uFEFF/.test(settingsUi));

console.log('\n========== 结论 ==========');
console.log(`通过 ${pass} 项,失败 ${fail} 项`);
process.exit(fail === 0 ? 0 : 1);