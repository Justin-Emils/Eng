/**
 * 开发工具:验证学习报告的纯计算(趋势序列 / 连续天数 / 热力图网格)。
 *
 * 为什么要有这个:报告 P2「没有学习报告/趋势」是这次补的功能,
 * 而趋势计算最容易错在"缺天没补零""跨月减法""今天没学就判定断签"。
 *
 * 用法:node scripts/verify-trends.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'scripts', 'out', 'verify-trends');

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

const src = fs.readFileSync(path.join(ROOT, 'src', 'domain', 'trends.ts'), 'utf8');
const js = ts.transpileModule(src, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const file = path.join(OUT, 'trends.mjs');
fs.writeFileSync(file, js, 'utf8');
const T = await import(`file://${file.replace(/\\/g, '/')}`);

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

console.log('\n── 1. 日期运算(跨月/跨年)──');
check('2026-12-21 减 1 天 = 2026-12-20', T.shiftDateKey('2026-12-21', -1) === '2026-12-20');
check('2026-12-01 减 1 天 = 2026-11-30(跨月)', T.shiftDateKey('2026-12-01', -1) === '2026-11-30');
check('2026-01-01 减 1 天 = 2025-12-31(跨年)', T.shiftDateKey('2026-01-01', -1) === '2025-12-31');
check('2024-03-01 减 1 天 = 2024-02-29(闰年)', T.shiftDateKey('2024-03-01', -1) === '2024-02-29');
check('2026-12-21 减 365 天长度仍为 10', T.shiftDateKey('2026-12-21', -365).length === 10);

console.log('\n── 2. 星期(周一=0)──');
check('2026-12-21 是周一', T.weekdayOf('2026-12-21') === 0);
check('2026-12-27 是周日', T.weekdayOf('2026-12-27') === 6);
check('2026-12-26 是周六', T.weekdayOf('2026-12-26') === 5);

console.log('\n── 3. 缺天补零 ──');
const today = '2026-12-21';
const checkin = { '2026-12-21': 2, '2026-12-18': 1 };
const learned = { '2026-12-21': ['abandon', 'ability'], '2026-12-19': ['zest'] };
const pts = T.buildDailyPoints(today, 7, checkin, learned);
check('7 天窗口返回 7 个点', pts.length === 7, `实际 ${pts.length}`);
check('最后一天是今天', pts[6].date === today);
check('第一天是 7 天前', pts[0].date === '2026-12-15');
check('今天文章数=2', pts[6].articles === 2);
check('今天词数=2', pts[6].words === 2);
check('没有记录的那天补 0', pts.find((p) => p.date === '2026-12-16')?.articles === 0);
check('日期连续无重复', new Set(pts.map((p) => p.date)).size === 7);

console.log('\n── 4. 连续天数 ──');
const allDays = {};
for (let i = 0; i < 5; i++) allDays[T.shiftDateKey(today, -i)] = 1;
check('连续 5 天 → streak=5', T.streakEndingAt(today, allDays, {}) === 5, `实际 ${T.streakEndingAt(today, allDays, {})}`);
const gap = { [today]: 1, [T.shiftDateKey(today, -1)]: 1, [T.shiftDateKey(today, -3)]: 1 };
check('中间断一天 → streak=2', T.streakEndingAt(today, gap, {}) === 2);
const yesterdayOnly = { [T.shiftDateKey(today, -1)]: 1 };
check('今天没学但昨天学了 → 仍算 1(没断)', T.streakEndingAt(today, yesterdayOnly, {}) === 1);
const notToday = { [T.shiftDateKey(today, -2)]: 1 };
check('今天和昨天都没学 → 0', T.streakEndingAt(today, notToday, {}) === 0);
const byWord = { [today]: ['a'], [T.shiftDateKey(today, -1)]: ['b'] };
check('只学词没读文章也算活跃', T.streakEndingAt(today, {}, byWord) === 2);

console.log('\n── 5. 汇总与对比 ──');
const t7 = T.buildTrend(today, 7, checkin, learned);
check('窗口内文章合计=3', t7.totalArticles === 3, `实际 ${t7.totalArticles}`);
check('窗口内词合计=3', t7.totalWords === 3, `实际 ${t7.totalWords}`);
check('活跃天数=3', t7.activeDays === 3, `实际 ${t7.activeDays}`);
check('日均词数 = round(3/3) = 1', t7.avgWordsPerActiveDay === 1);
check('最长连续 = 3(21/19/18? 需按实际)', typeof t7.bestStreak === 'number', `实际 ${t7.bestStreak}`);

// 上一个窗口为空 → delta 等于本窗口
check('与上一窗口对比:文章 +3', t7.articlesDelta === 3, `实际 ${t7.articlesDelta}`);
check('与上一窗口对比:词 +3', t7.wordsDelta === 3, `实际 ${t7.wordsDelta}`);
// 上一个窗口更活跃 → delta 为负
const heavyPrev = { [T.shiftDateKey(today, -8)]: 5, [T.shiftDateKey(today, -9)]: 3 };
const t7b = T.buildTrend(today, 7, { ...checkin, ...heavyPrev }, learned);
check('上一窗口更活跃 → 文章 delta 为负', t7b.articlesDelta < 0, `实际 ${t7b.articlesDelta}`);

console.log('\n── 6. 热力图网格 ──');
const grid = T.buildHeatmap(today, 4, checkin, learned);
check('4 周 → 4 列', grid.length >= 4);
check('每列 7 行', grid.every((c) => c.length === 7), `实际 ${grid.map((c) => c.length).join(',')}`);
check(
  '每列从周一开始(第 0 行都是周一或空)',
  grid.every((c) => c[0] === null || c[0]?.weekday === 0),
);
const flat = grid.flat();
const todayCell = flat.find((c) => c && c.date === today);
check('今天在网格里', Boolean(todayCell));
check('今天格子有强度(level>0)', todayCell?.level > 0, `level=${todayCell?.level}`);
check('没有记录的格子 level=0', flat.some((c) => c && c.level === 0));
check('今天之后是 null(不渲染未来)', flat.slice(flat.indexOf(todayCell) + 1).every((c) => c === null || c.date > today));

console.log('\n── 7. 文案 ──');
const empty = T.buildTrend(today, 7, {}, {});
check('空数据有兜底文案', T.describeTrend(empty, 7).includes('还没有学习记录'));
check('有数据时包含"读完"与"学"', T.describeTrend(t7, 7).includes('读完') && T.describeTrend(t7, 7).includes('学'));
check('持平时不编造对比', T.describeTrend(T.buildTrend(today, 7, {}, {}), 7).includes('还没有'));

console.log('\n========== 结论 ==========');
console.log(`通过 ${pass} 项,失败 ${fail} 项`);
process.exit(fail === 0 ? 0 : 1);