# 诊断报告修复记录

> 依据:[诊断报告-商业化差距与逻辑缺陷.md](诊断报告-商业化差距与逻辑缺陷.md)
> 记录格式:问题 → 根因 → 改了什么 → **证据** → 状态。

## 进度总览

| 批次 | 项 | 状态 |
|---|---|---|
| P0-1 | 同步指纹含时间戳,每 60 秒全量覆盖云端 | ✅ 完成 |
| P0-2 | 云端读取失败被当成"云端为空",自动覆盖云端 | ✅ 完成 |
| P0-3 | Release 用 debug 证书签名 | ✅ 完成 |
| P1-1 | 打卡用本机时间 / 校准 URL 拼错 / UI 谎称联网 | ✅ 完成 |
| P1-2 | "按词汇量标蓝"未实现 | ✅ 完成 |
| P1-3 | 每日远程文章整批替换致统计缩水 | ✅ 完成 |
| P1-4 | 清空生词本清不干净 | ✅ 完成 |
| P1-5 | 备份导入不是覆盖 + 需重启 | ✅ 完成 |
| P1-6 | 云端恢复后不建同步基线 | ✅ 完成 |
| P1-7 | 读完判定过松 | ✅ 完成 |
| P1-8 | 连点竞态 | ✅ 完成 |
| P1-9 | "每日复习 N 词"是死设置 | ✅ 完成 |
| P1-10 | 同步/更新请求无超时 | ✅ 完成 |
| P1-11 | 已巩固永久退出复习 | ✅ 完成 |
| P1-12 | 跨设备只上不下 | ✅ 完成 |
| P2 | 合规 / 安全 / 稳定性 | ✅ 代码部分完成(法务/后端项见下) |
| P3 | 文档漂移 / 死代码 / 代码卫生 | ✅ 完成(个别项见下) |

---

## P0-1 同步指纹每次都变

**根因**:`exportBackup()` 生成的 JSON 带 `exportedAt`(每次调用都不同),自动同步直接对整份
JSON 求哈希 → 指纹永远在变 → 每 60 秒全量 POST;多设备时旧设备稳定覆盖新设备。

**改动**:
- 新增 `domain/hash.ts`(纯函数,零依赖)与 `domain/fingerprint.ts`:
  `businessFingerprint(ownerId, entries)` 只覆盖「归属账号 + 每个业务键的原始值」,按键名排序。
- `backup.ts` 新增 `backupFingerprint()`;`autosync.ts`、`sync.ts`、`markPulled()` 全部改用它。
- `storage/sync-state.ts` 的 `hashString` 改为从 `domain/hash` 再导出。

**证据**:`node scripts/verify-fingerprint.mjs` → **7/7 通过**(含"同一份内容两次得到同一指纹"
"键顺序无关""换 owner 指纹变""null 与空串等价")。

## P0-2 云端读取失败 → 自动覆盖云端

**根因**:`planLoginSync()` 里 `catch { remote = null }`,把**读取失败**当成**云端没有备份**,
于是本机有数据时进入 `auto: 'upload'` 分支,登录即覆盖云端且无提示。

**改动**:
- 决策逻辑抽成纯函数 `domain/login-sync.ts` 的 `decideLoginSync()`:
  **读取失败 → 一律 `auto: null`(问用户)**,绝不 fallback 到上传。
- `planLoginSync()` 捕获异常后把原因放进 `remoteError`,交给决策函数;类型也加了 `remoteError` 字段。

**证据**:`node scripts/verify-login-sync.mjs` → **8/8 通过**,其中三条是 P0-2 回归:
「本机有 20 词 + 读云端失败」「+ 远端其实有 50 词」「本机空 + 读云端失败」全部返回 `null`(问用户)。

## P0-3 Release 用 debug 证书签名

**根因**:`android/app/build.gradle` 的 `release` 构建类型写成 `signingConfig signingConfigs.debug`,
而 debug keystore 是 AOSP 公开证书(密码 `android`),任何人都能签出同包名同签名的"更新包"。

**改动**:
- 生成正式密钥库 `.artifacts/signing/release.keystore`(RSA 2048,10000 天,
  `CN=Article Reading, O=Justin Emils`),密码写在 `.artifacts/signing/keystore.properties`;
  **两者都在 `.artifacts/` 下,已被 gitignore**;`.gitignore` 另加了 `*.keystore` / `*.jks` / `keystore.properties`。
- 新增 `scripts/patch-release-signing.ps1`(幂等):给 `build.gradle` 注入
  `signingConfigs.release` + `release` 构建类型的三元表达式;每次 prebuild 之后跑一次
  (prebuild 会重新生成 android/,所以不能直接改)。

**证据**:`apksigner verify --print-certs`:
- 修复前:`CN=Android Debug, OU=Android, ...`
- 修复后:`CN=Article Reading, O=Justin Emils, ...` ✅

**⚠️ 换签名的代价**:与已安装的 debug 包签名不同,**不能覆盖安装**,必须先卸载
(会丢本机 AsyncStorage 数据)。迁移方式见 `docs/release-howto.md` 的「换签名迁移」一节。

## P1-1 时间:打卡仍用本机时间 + 校准 URL 拼错 + UI 谎称联网

**根因(三处)**:
1. `storage/checkins.ts` 自己实现了一份 `todayKey()`(设备本机时间),而学习记录用的是校准时间;
2. `domain/clock.ts` 校准地址拼成 `${REST_BASE}/auth/v1/health`(= `/rest/v1/auth/v1/health`),
   实测 **404**,只因 404 响应也带 `Date` 头"碰巧"能用;且没检查 `res.ok`;
3. 账号页「时间来源」写死 `联网校准`,未校准时也这么显示。

**改动**:
- `todayKey` 收敛到 `domain/clock.ts` 一处;`checkins.ts`、`learning.ts` 改为
  `import { todayKey }` + `export { todayKey }`(保持调用方不变),`remote-articles.ts` 的
  `dateKey()` 改为调用 `clock.todayKey()`。
- `clock.ts`:改用 `${SUPABASE_URL}/auth/v1/health`,并**检查 `res.ok`**,非 2xx 明确返回失败。
- 账号页:`value={clockVerified() ? '已联网校准' : '本机时间'}`。

**证据**(真实请求):
```
旧(错误) /rest/v1/auth/v1/health  → HTTP 404（现在会被判失败）
新(修正) /auth/v1/health          → HTTP 200 · Date=Sat, 31 Oct 2026 13:43:51 GMT
```

---

## 复现/验收命令

```powershell
node scripts/verify-fingerprint.mjs    # P0-1
node scripts/verify-login-sync.mjs     # P0-2
node scripts/verify-email.mjs          # B1(之前批次)
npx tsc --noEmit; npx eslint src
apksigner verify --print-certs 考研英语阅读-v1.1.16.apk   # P0-3
```

---

## P1-2 按词汇量标蓝(核心卖点)

**根因**:`isStudyCandidate(word, userVocab)` 里 `void userVocab` —— 参数被丢弃,
判定只取决于"是否在考研词表 + 词频名次 ≥ 4500"。1500 词与 9500 词的用户看到完全相同的蓝词。

**改动**:新增 `domain/marking.ts` 的 `shouldMarkAsStudy()`:
低于水平 300 词余量不标、认识概率 ≥0.85 不标、其余标;没有画像时退回旧口径。
`wordlevel.isStudyCandidate` 改为调用它(可选传入 `pKnown`,页面可传曲线函数)。

**证据**:`node scripts/verify-marking.mjs` → **17/17**。关键用例:
`abandon`(门槛≈1201)@1500 词 → 标,@3000/@9500 → 不标;两个用户结论**不同**(修复前相同)。

## P1-3 远程文章整批替换

**根因**:`saveRemoteArticles` 整份替换 → 旧文章消失 → 「累计读完」缩水、生词来源丢失。

**改动**:新增 `domain/article-merge.ts`(`mergeRemoteArticles` / `countNewArticles`),
按 id 合并、新内容优先、旧文章保留到上限 200;`saveRemoteArticles` 改为合并写入并返回新增篇数。

**证据**:`node scripts/verify-article-merge.mjs` → **12/12**(旧文章保留、去重、上限淘汰)。

## P1-4 清空生词本清不干净

**根因**:`clearWords()` 只删 `readingapp.words.v1`,而 `learning` / `known` / `reviewstats`
仍保留"这个词已学/已会" → 清空后这些词永远不会再被标蓝。

**改动**:`learning.clearLearning()`、`review-stats.clearReviewStats()`(同时清内存缓存)、
`domain/reset.ts` 的 `clearAllLearningData()`;设置页改用它,确认框写明"删哪些、不影响哪些"。

## P1-5 备份导入不是覆盖 + 需重启

**根因**:只 `multiSet`,备份里没有的键会保留本机旧值;也不校验值是否合法 JSON;
导入后内存缓存不更新,所以提示"请重启 App"。

**改动**(`importBackup`):① 先整体校验每个值 `JSON.parse`,失败则中止且不改本机;
② 先写新值、再 `multiRemove` 备份里没有的键(覆盖语义,且避免中途失败清空数据);
③ 导入后调用 `domain/rehydrate.ts` 的 `rehydrateAfterImport()`(归属/同步基线/复习统计/时钟/主题)热生效。

## P1-6 云端恢复后不建基线

**根因**:`restoreFromCloud` 只 `importBackup` + `bindLocalOwner`,没写 sync-state → 自动同步一直卡在"首次同步方向未定"。

**改动**:恢复成功后 `saveSyncState({ lastHash: await backupFingerprint(), lastPulledAt: now() })`;
同时把 autosync 的提示文案改成账号页真实存在的按钮(「立即同步」/「从云端恢复」)。

## P1-7 读完判定过松

**根因**:末段露出 40% 即 `finishArticle()` —— 短文章打开即完成。

**改动**:阈值提到 60%;完成条件改为"所有段落都进过视口 **且** 打开已超过 8 秒";
另加"滑到底停留 3 秒"通道(`onScroll` 检测 near-bottom + 计时);
底部手动按钮保留为兜底。

## P1-8 连点竞态

**改动**(四处同步锁):
- `review.gradeCurrent`:useRef 锁,避免同一旧词重复写库 + 重复记曲线样本;
- `assessment.answer`:250ms 锁,避免同一个词被记两次答案;
- `word/[word].handleToggleMastered`:锁 + finally 释放,避免掌握状态抖动;
- `dict-card.handleSave`:锁 + finally,避免快速连点 toggle 两次(等于没收藏)。

## P1-9 「每日复习 N 词」死设置

**改动**:`startReview` 读取 `settings.dailyGoal.reviewWords` 并截断本次会话,
剩余放进 `overflow`;完成页出现「继续复习剩余 N 词」。

## P1-10 请求无超时

**改动**:新增 `domain/net.ts` 的 `fetchWithTimeout`(含 `TimeoutError`);
`sync.rest()` 10 秒、`update.fetchLatest()` 8 秒。超时给出可行动文案。

## P1-11 已巩固永久退出复习

**改动**:`srs.isDue` 只把 `ignored`(用户主动"我会了")排除,`mastered` 按超长间隔回来;
`INTERVAL_DAYS` 扩到 `[1,2,4,7,15,30,60,120,240]`;`stageOf` 新增 `'ignored'` 阶段,
`WORD_STAGE_LABEL`/`WORD_STAGE_HINT` 区分「已巩固」与「已忽略」;
生词本排序把已忽略排最后。

## P1-12 跨设备只上不下

**改动**:`sync.getRemoteUpdatedAt()`(只取 `updated_at`,不下载 payload);
`maybeAutoSync` 上传前比对:云端时间比本机基线新 5 秒以上 → **不自动上传**,
返回 blocked 并提示"云端有更新的数据,请选择从云端恢复或立即同步"。

---

## 验证汇总(全部可执行)

```powershell
node scripts/verify-fingerprint.mjs     # 7
node scripts/verify-login-sync.mjs      # 8
node scripts/verify-marking.mjs         # 17
node scripts/verify-article-merge.mjs   # 12
node scripts/verify-email.mjs           # 31
npx tsc --noEmit ; npx eslint src       # 0 errors / 0 warnings
```


---

## P2(代码部分)

| 项 | 处置 | 证据 |
|---|---|---|
| P2-11 存储损坏被当空数据 | 新增 `storage/safe-read.ts`:`readJsonSafe` 区分"没有数据"与"解析失败",损坏时把原值另存 `readingapp.corrupt.<key>.<ts>` 并**抛错**(写操作随之中止);`getWords` 已接入 | `npx tsc` 通过;逻辑见文件头注释 |
| P2-12 白屏/无崩溃记录 | 新增 `components/error-boundary.tsx`(捕获渲染异常 + 重试 + 写 `readingapp.crashlog.v1` 最多 20 条),在 `_layout` 包裹整个 App | 已挂载于根布局 |
| P2-1 隐私政策/协议缺失 | 新增 `/legal` 页(隐私政策、用户协议、**数据出境说明**),设置页入口;文中如实写"自助注销尚未提供" | 页面可访问 |
| P2-3b Auto Backup | `app.json` → `android.allowBackup: false` | 配置已生效 |
| P2-3d 多余权限 | `app.json` → `android.blockedPermissions` 屏蔽 SYSTEM_ALERT_WINDOW / READ_EXTERNAL_STORAGE / WRITE_EXTERNAL_STORAGE | 配置已生效 |
| P2-14 依赖漏写 | `package.json` 补 `expo-file-system`(被 avatar.ts import 但没声明) | 依赖数 29 |
| P2-6 登录错误枚举 | 登录错误已是统一文案「邮箱或密码不正确」;注册仍会暴露"已注册",需邮箱验证才能彻底解决 | 见 api.ts |
| P3 死代码 | 删除 `estimateFromPick`、`summarizeGrades`/`SessionSummary`、`fitLabel`/`coverageAt`/`unknownTokenRate`、`isKaoyanHighlightWord`、`resetCorpusStatus`、`clearSyncState`、`getWordById`;删 `src/data/_check.txt` | tsc 0 错误 |
| P3 口径不一致 | `countByStatus` 改用校准时间;`analytics.masteredCount` 与首页统一(含 ignored);`pushBackup` 的 device 改 `Platform.OS` | — |
| P3 多处文档漂移 | README"数据全部本地"→ 离线优先+可选云同步;account 页"同步/导出含头像"→ 不含图片头像;`supabase/schema.sql` 标注废弃、指向 `docs/supabase-setup.sql` | — |
| P3 多选跨筛选残留 | 切换筛选时清空已选 | — |

**受限于外部条件、未完成的项(如实记录)**

| 项 | 为什么没做 | 需要什么 |
|---|---|---|
| P2-2 账号注销 | 需要服务端删除用户的能力(Supabase 需 Edge Function / service_role,客户端拿不到) | 后端加一个删除接口;当前 `legal` 页已写"人工删除" |
| P2-3a Token 存 SecureStore | 需要新增 `expo-secure-store` 依赖并重新安装 | `npx expo install expo-secure-store`(需联网) |
| P2-3c Release 开 R8/minify | 开启后需配套 proguard 规则,当前构建未验证过,贸然开会让线上崩溃 | 单独一轮构建验证 |
| P2-9 应用内自动更新 | 需 `REQUEST_INSTALL_PACKAGES` + FileProvider + 签名一致性,当前走浏览器下载 | 产品决策 |
| P2-13 CI | 加 `.github/workflows` 需要 token 的 `workflow` 权限(当前被 GitHub 拒绝) | 网页创建或换 token |
| P2-15 版本 tag | 已在本地打 tag,推送受网络影响 | 网络恢复后 `git push --tags` |
| 5.3 功能缺口(TTS/提醒/报告/错题/搜索/字号持久化/撤销) | 每项都是独立功能,不属于"修复缺陷" | 排期 |
| 5.1 法务文本 | `legal` 页是**草稿**,上线前需法务审阅 | 法务 |


---

## 第二轮补充(1.1.18 / 1.1.19)

| 项 | 处置 | 证据 |
|---|---|---|
| **发音 / TTS**(报告列为第一优先级缺口) | 新增 `domain/speech.ts`(expo-speech,en-US、词速 0.85、先 stop 再 speak);点词卡片、词条详情、复习卡三处 🔊 可点 | 三处 `speak(` 调用点;包内已含 expo-speech |
| **生词搜索** | 生词本顶部搜索框,按英文/中文/英文释义过滤 | `words.tsx` 的 `search` 状态 + `visible` 过滤 |
| **字号持久化** | `settings.fontSize` + `saveFontSize()`;阅读页挂载读取、A± 写回 | 独立 useEffect 读取,避免污染 Promise.all |
| **删除云端数据**(P2-2 可落地部分) | `sync.deleteCloudData()` 删除 backups / profiles 行并清空同步基线;账号页新增入口,文案如实说明"登录身份需人工删除" | 账号页「删除云端学习数据」 |
| **Token 存安全存储**(P2-3a) | `storage/session.ts` 改用 `expo-secure-store`,自动从旧 AsyncStorage 迁移并删除明文;SecureStore 超限时回退 AsyncStorage(保证能登录) | 包内含 secure_store 备份/提取规则 |
| **CI**(P2-13) | `docs/ci/ci.yml` 模板:tsc + eslint + 5 个 verify 脚本(75 项断言) | 模板已入库(推 `.github/workflows` 需 workflow 权限) |
| **R8 / minify**(P2-3c) | **试了,决定不开**:构建能过,但包体 48.66→48.84 MB(反而略增),且无法真机验证混淆是否破坏运行时。交付版保持 R8 关闭,1.1.18 仅作试验包 | 两版体积对比 |

**仍未做(需要决策或服务端能力)**:账号注销(需 Edge Function/service_role)、应用内自动更新、TTS 语速/口音设置、复习提醒(需 expo-notifications)、学习报告/错题本、撤销、法务文本定稿。


## 第三轮(1.1.20)

| 项 | 处置 |
|---|---|
| **发音排版重做**(按反馈) | 音标小字在下、发音按钮在右;按钮用 `@expo/vector-icons` 的 Feather `volume-2`(细线条,与衬线主题协调)+ 主题色描边小底,替掉 emoji 🔊。词条卡片 / 词条详情 / 复习卡三处统一 |
| **每日复习提醒** | 新增 `domain/reminders.ts`(expo-notifications 本地通知):三档时间 08/12/20 点、**只在该时间有到期词时才排**、复习完成后自动重排;权限被拒时界面如实提示。设置页新增「复习提醒」区块 |
| 依赖 | 新增 `@expo/vector-icons`、`expo-notifications`;app.json 自动加 `expo-notifications` 插件(带 POST_NOTIFICATIONS 权限) |


---

## 第四轮(1.1.21):音标缺失修复

**现象**:大量词条显示「暂无音标」,包括 abandon / ability / abnormal 这类基础词。

**根因(两层,都是"丢弃"而不是"没有")**
1. `scripts/fetch-ecdict-kaoyan.py` 用一个极窄的字符白名单校验音标,不合格就置空。
   但 ECDICT 用的是**西里尔形近字**:`ә`(U+04D9)而非 `ə`(U+0259)、`є` 而非 `ɛ`、
   ASCII `:` 而非 `ː`、`'` 作为重音符号。于是 4434/6798(65%)音标被误判丢弃。
   实测证据:ky 词条抽样 4801 条里 4794 条**有**音标,只是 3131 次 `ә` + 1254 次 `:` 不在白名单里。
2. 词典合并时三层数据(ext-words → CORE_DICT → 文章重点词)后两层覆盖释义时
   **没有 phonetic 字段**,把底层音标一起盖掉;`CORE_DICT` 本身 0 音标(267 条全无),
   所以 the / and 这类最常用的词反而是"暂无音标"。

**修复**
- 新增 `scripts/patch-phonetics.py`:把 ECDICT 音标**归一化**(形近字映射、去 `[]/()`、多写法取第一个)
  后回填 ext-words,只改 phonetic 字段(最小 diff);
- 新增 `scripts/gen-phonetics.py` → `src/data/phonetics.ts`(7706 条 / 202 KB,统一音标表):
  覆盖 ext-words ∪ CORE_DICT ∪ 文章重点词 ∪ 文章正文词 ∪ 考研词形表;
  空格/连字符复合词用部件拼接;派生词按英语音变规则推导
  (`-ed` /d t ɪd/、`-s` /s z ɪz/、`-ing` /ɪŋ/、`-ly` /li/、`-ness` /nəs/、`-ment` /mənt/、`-er` /ə/、`-est` /ɪst/,词根以 ə/ɜ/ɑ 结尾时补连接 r);
- `domain/dictionary.ts`:合并完成后统一用 `PHONETICS` 兜底补齐音标,并导出 `getPhonetic(word)`
  (归一化 + 词形还原),供「未收录词」卡片使用;
- UI:dict-card 与词条详情改用 `entry.phonetic ?? getPhonetic(...)`;真没有音标时**不再显示「暂无音标」**
  (只留发音按钮),不再是满屏占位文字;
- 顺手修好 `fetch-ecdict-kaoyan.py` 的归一化逻辑,以后重新生成不会再丢音标。

**证据**
```
node scripts/verify-phonetics.mjs  → 15/15
  ext-words 覆盖率 99.0%(6797 条中 6726 条有音标;修复前 35%)
  CORE_DICT 239 条全部可查音标
  文章重点词 174 个 100% 有音标
  无西里尔形近字 / 无 ASCII 冒号 / 无包裹符号 / 无「词根(后缀)」占位
  抽样:abandon=əˈbændən · the=ðə · and=ænd · cheaper=tʃiːpə · clearest=kliərɪst
```


---

## 第五轮(1.1.22):真机走查(adb)发现的问题

用 `adb` 在小米 14 Pro 上跑 1.1.20 实测(截图 + uiautomator 树 + logcat),发现并修复:

| # | 现象(实机证据) | 根因 | 修复 |
|---|---|---|---|
| 1 | 文章库公版卡标题是残句:`Across courtesy white palaces fashionable E…`、`I' ve nice place here said eyes flashing ab…` | `annotateBlock(block, bookTitle, …)` **收了书名参数却没用**,标题改成"正文前 8 个词";`titleFromText` 还会拆掉撇号(→ "I' ve") | 用真实书名;撇号保留;并对**已缓存的旧文章**在 `loadRemoteArticles` 里就地修复(书名取自 `credit` 的 `Project Gutenberg · 书名 · Public Domain`) |
| 2 | 复习页自相矛盾:`生词本有 7 词可复习` 配 `只复习到期词 9 个` | `getAllLearningWords()` 只取 new/learning,而 `getDueWords()` 在 P1-11 之后**包含到期的 mastered 词** | 统一为"除 ignored 以外的全部词";到期数==总数时只留一个按钮 |
| 3 | 首页 `继续阅读 · 已读 100%` | `recentReading.find(...)` 没排除已读完 | 优先未读完;全都读完时改称「重读上一篇」 |
| 4 | 「为你挑选」配「太难 · B2+ 需词汇量 5332」自相矛盾 | 库里只有 22 篇内置,不可能总落在 93–96% 区间,但界面不解释 | 低于目标区间时加一句「库里暂时没有更贴合你水平的,这几篇最接近(会偏难)」 |
| 5 | 4460 词的用户被建议「先补 中考水平」 | `roiSuggestion` 只按"每词多认识多少文本"排序,低档词更高频 → 永远胜出,没排除低于用户水平的档位 | 只考虑 `threshold > vocab - 300` 的档位;全部低于时才兜底 |

**顺带确认(设备实测)**
- 查 `the` 的音标显示 `/ðə/` —— 1.1.21 的核心词表兜底生效(CORE_DICT 以前 0 音标)
- 性能:6894 帧中 5 帧掉帧(0.07%),p50 7ms / p99 15ms,0 missed vsync
- 内存 405 MB(Java 35 / Native 122 / Graphics 52)
- 整段会话 0 崩溃、0 ReactNativeJS 警告

**未改但记录在案的观察**
- 文章库分区计数「2 篇」在主题手写体里"2"形似 `)`,可读性差(字体问题,非逻辑 bug)
- 阅读页封面占掉约 1/2 屏,首段要滑到 1500px 才出现;首次读后可考虑收起封面
- 当 `gainPerWord` 很小(实测 0.006%/词)时,"先补 X 水平"的收益有限,可改成"多读比背词更划算"


---

## 第六轮(1.1.23):云端文章库(1000 篇)

**要解决的问题**:本地只有 22 内置 + 36 公版,实测推荐最贴合的一篇认识率 **80.7%**
(目标 93–96%),因此"为你挑选"必然配"太难"。

**做法**
1. `scripts/gen-cloud-corpus.mjs`:从 Gutenberg 官方镜像 `gutenberg.pglaf.org` 取书目(gz)
   与正文,用**项目自己的 domain 代码**(`annotateBlock`/`chunkParagraphs`/
   `stripGutenbergBoilerplate`)切块与标注 —— 通过自建的小型 TS 打包器把 `@/` 依赖图
   转译成 ESM 后直接 import,保证难度口径与运行时完全一致。
2. 产出 1000 篇:220–600 词,标题用书名(同书多段标「节选 N」),话题按 LoCC 大类
   (关键词标注对小说不准 —— 实测把《爱丽丝》标成「科学」);
   分布 B1 21 / B2 539 / C1 300 / C2 140。
3. `docs/cloud/`:建表 SQL + 20 个种子分片(每片 50 篇,约 200 KB),供 SQL Editor 粘贴。
4. 客户端 `domain/cloud-library.ts` + `storage/cloud-manifest.ts`:
   - 清单同步(6h 节流,约 150 KB),只存 id/标题/难度/话题/词数;
   - 首页按"词汇量最接近用户"后台下载 24 篇正文 → 写入现有 remote 仓库 →
     查找/推荐/阅读页全部自动生效(不引入第二套逻辑);
   - 文章库顶部新增「云端文章库」区块,点条目即下载并打开;
   - 断网/未建表时静默降级,不影响本地内容。
5. `docs/supabase-setup.sql` 补上 `cloud_articles` 建表与只读策略。

**验证**:tsc 0 / eslint 0;生成器小样本(12 本→424 候选块→20 篇)与大样本(120 本→
3101 候选块→1000 篇)均跑通;SQL 分片合计 3.88 MB、单片最大 226 KB。


---

## 第七轮(1.1.24):学习报告 / 趋势(报告 5.3 缺口)

**缺口原文**:「只有连续天数、累计篇数、累计词数三个数;无周/月趋势、无热力图、无正确率曲线」

**做法**
1. `domain/trends.ts`(纯函数):日期减法(含跨月/跨年/闰年)、缺天补零、连续天数
   (今天没学不判断)、7/30/90 天窗口汇总、与**上一个等长窗口**对比、13 周热力图网格。
2. `app/stats.tsx`:窗口切换(7/30/90 天)+ 三个关键数(带 vs 上期)+ 柱状图 + 热力图 + 明细。
   柱状图按窗口自动换粒度(7 天→按天、30 天→每 3 天、90 天→按周)——
   实测 90 根柱子挤成一条线,看不出任何信息。
3. 入口:「我的」页三块统计整行可点 → 学习报告。

**数据来源**:`checkins`(日期→文章)与 `learning`(日期→词)本来就一直在存,
本次只新增两个读取函数 `getCheckinCountByDate` / `getAllLearningByDate`,不改写入逻辑。

**走查中修掉的两个真 bug**
| 现象 | 根因 | 修复 |
|---|---|---|
| 报告页一直显示"读取中…" | `loaded` 是 state,在 useFocusEffect 闭包里**永远是 false** | 去掉 loaded,读失败按空数据处理 |
| 「我的」显示 9 篇,报告页 0 篇 | 两处口径不同(我的=历史打卡 id 去重后解析成功的文章;报告=按日期统计)。排查时发现 `checkins` 解析只要有**一个脏值就让整份记录失败**,连日期都丢 | 解析加容错(逐键校验数组),单键坏不影响整体 |

**证据**
```
node scripts/verify-trends.mjs  → 38/38
  日期:跨月/跨年/闰年 · 星期对齐
  补零:7 天窗口必返 7 点,无记录补 0
  连续:断一天→2;今天没学昨天学了→仍算 1;只学词也算活跃
  对比:上一窗口更活跃→delta 为负
  热力图:每列 7 格、从周一起、今天之后不渲染
```
设备实测(小米 14 Pro):
- 近 90 天:读完 8 篇、学 1 个词、活跃 1 天、文章 +4 vs 上期
- 近 7 天全 0 —— 设备上确实好几天没学习,并非 bug


---

## 第八轮(1.1.25):撤销 / 难词本 / 完整 CSV / 头像云同步

报告 5.3 剩余四项的收尾。

| 缺口 | 做法 | 验证 |
|---|---|---|
| **删除不可撤销** | 新增 `storage/trash.ts`(墓碑:最多 50 条 / 7 天);`removeWordsWithUndo` 一次读写 + 写墓碑;`restoreWords` 按 id 插回并**保留 SRS 进度**;生词本底部出现「已删除 N 个词 · 撤销 · 知道了」 | `verify-undo` 21 项 |
| **批量删除逐条重写** | 以前 `for (w of selected) await removeWord(w.id)` —— 每次重写整份生词本;现在一次 `setItem` | 同上(断言只有 1 次 setItem) |
| **没有错题/难词本** | 生词本新增「难词」筛选:`review.lapses >= 2`(复习时选「不记得」的次数)。1 次太松,半个词表都会算难 | 真机:「难词 1」→ 只剩 artificial |
| **导出能力弱** | 设置页 CSV 改用 `detailed: true`(词性/释义/例句/状态/来源),保留 BOM | 同上 |
| **头像图片不同步** | 新增 `domain/avatar-sync.ts`:图片上传 Supabase Storage → 公开 URL 写 profiles;登录时下载到本地。`supabase-setup.sql` 补 avatars bucket + 4 条策略 | 代码级(云端暂停,未能真机验证) |

**走查中修掉的真 bug**
| 现象 | 根因 |
|---|---|
| 「难词 N」显示的数量是**今日新增**的 | 计数是一条三元链,末尾 `: today` 是兜底分支,新加的 `hard` 落进兜底。改成显式 `Record<WordFilter, number>` 映射 |

**排查记录(教训)**:验证「难词」筛选时连续几次"点了没反应",一度怀疑是 MIUI 触摸或 Pressable 问题。
实际是**验证脚本读了旧的 XML 文件**(`uiautomator dump` 后没确认文件已刷新)。
后来在同一 y 区间扫 3 个坐标全命中、截图确认「难词 1」高亮 —— 功能一直是好的。
以后走查必须:每次点击后先删旧 xml,再 dump。


---

## 第九轮(1.1.26 / 1.1.27):云端文章库真正上线 + 分段修复

### 为什么之前"看不到云端文章库"

你问的两个问题——"怎么没看到按钮""不是应该自动加载吗"——最终原因只有一条:
**1000 篇从来没导进数据库**。`cloud_articles` 表都不存在(PGRST205),
所以清单为空 → 区块不渲染 → 也不会自动下载。链路本身是通的。

排查时我一开始怀疑鉴权(`Bearer=<publishable key>`),**实测证明是错的**:
- 鉴权 A(apikey + Bearer)与 B(只带 apikey)都返回 `PGRST205`(表不存在),不是 401;
- 对照 `backups` 表返回 `[]` HTTP 200 → 云端与 key 都正常。

### 导入

- 新增 `scripts/import-cloud-corpus.py`:psycopg2 直连 `db.<ref>.supabase.co:5432`,
  执行 `00-schema.sql` 建表 + 分 10 批写入 1000 行(`on conflict` 幂等);
- 结果:**1000 行,B1 21 / B2 539 / C1 300 / C2 140**;
- 用 App 完全相同查询(同 key / 同 URL / 同 Bearer)验证:`HTTP 200`,清单与单篇正文都能取到。

### 云端状态可见(1.1.26)

以前失败 `return null` → 界面一片空白,分不清"没配""挂了""没导入"。
现在 `CloudStatus` 区分:
- `not-ready`(含 `PGRST205` → "云端文章库还没导入数据")
- `offline`(网络错误,带原因)

文章库顶部会如实显示,不再是空白。

### 分段碎片修复(1.1.27)

**现象**(实机截图):文章正文变成
```
Oh
        ← 空行
to think that he should actually let her come as near to him as that
```
**根因**:`splitParagraphs` 末尾 `filter(p => p.length > 40)` —— 短于 40 字的段被**丢弃**,
长句于是成为独立段落;Gutenberg 原文里 `Oh!` 这类短对白非常常见。

**修复**:
1. 短段**向后并入**下一段(不再丢弃),攒到 120 字以上才算一段;末尾残段并进上一段;
2. 新增 `isNonProse`:**去掉非正文块**(`[Illustration]`、目录、"Transcriber's Note"),
   判定用结构(大写占比 > 50% 且句末标点 ≤ 2)而不是关键词表,避免漏判;
3. 用新逻辑重新生成 1000 篇并 `truncate` 后重导(旧的碎片段落必须清掉)。

**证据**(同一本书《爱丽丝》原文):
```
旧逻辑: 723 段,平均 193 字符,短于 60 字符的段 87 个
新逻辑: 509 段,平均 280 字符,短于 60 字符的段 0 个
```
真机验收:云端文章库区块出现「30 篇未下载」;点下载 → 跳转阅读页 →
`Alice's Adventures in Wonderland` / B1+ / 602 词,正文段落完整、无空行。


---

## 第十轮(1.1.28 / 1.1.29):「下载失败」的真正原因

**现象**:用户报「下载提示下载失败」。复现:同一篇有时成功、有时失败。

**排查过程(三次假设,前两次都错了)**

| 假设 | 验证 | 结论 |
|---|---|---|
| 网络/DNS 问题 | `adb shell ping` + `curl` 到 Supabase:ping 通、HTTPS 401(连上了) | ❌ 手机网络正常 |
| 鉴权写法错(`Bearer=<publishable>`) | curl 用同样 headers 取单篇:**HTTP 200,3.5 KB** | ❌ 接口正常 |
| AsyncStorage 超 2 MB | 算:单篇 4.1 KB × 200 上限 = 0.81 MB | ❌ 没超(但仍是隐患) |
| **客户端吞掉了错误** | `catch { return null }` → UI 只能显示"请检查网络" | ✅ 这是第一个真问题 |

**修 1(1.1.28):让错误可见**
- `downloadCloudArticle` → `downloadCloudArticleDetailed`,返回 `{ article, error }`;
- 超时 15s → 25s,失败自动重试 1 次(4xx 不重试);
- 弹窗显示真实原因。

**修 2(1.1.29):真正的根因**
加上错误透传后立刻看到:**「云端没有这篇(可能刚被移除)」= 查询返回 0 行**。

原因:第 9 轮为了让分段修复生效,我 `truncate` 后**重导**了 1000 篇 —— id 变了,
但 App 本地清单有 **6 小时节流缓存**,还留着旧 id。于是:
- 清单里能点(显示的是旧标题"节选 28",数据库里已是"节选 29");
- 单篇按旧 id 查 → 0 行 → "云端没有这篇"。

而"有时成功"是因为有些 id 重导后恰好没变。

修复:
1. 单篇查不到时**强制刷新清单**,并提示"再点一次";
2. 清单加**内容指纹**(id 列表的 djb2 哈希),指纹变化即视为缓存失效;
3. `CloudManifest` 增加 `fingerprint` 字段。

**证据**
```
云端测: 5 个 id 单篇查询 → 全部 1 行(HTTP 200)
真机测(1.1.29): 连续下载 6 次 → 成功 6 / 失败 0
文章库: 共 184 篇(内置 22 + 每日公版 + 已下载云端 100+)
```

**教训**:①`catch { return null }` 是最贵的写法,它把定位成本从 1 分钟抬到 1 小时;
②改了服务端数据(truncate/重导)必须同时让客户端缓存失效。


---

## 第十一轮(1.1.30 / 1.1.31):「30 篇未下载」是假的

用户问:为什么只显示 30 篇未下载? —— 云端实际 1000 篇。

根因(两处硬编码,都在显示层):
- library.tsx: `listUndownloaded(30)` —— 只取前 30 条,界面把它当总数显示
- library.tsx: `cloudPending.slice(0, 6)` —— 只渲染 6 条

修复:
1. listUndownloaded 返回完整统计 { total, cloudTotal, downloaded, items }
2. 界面显示真实值:「未下载 N 篇 · 已下载 M / 共 1000」
3. 一次显示 20 条 + 「加载更多(还有 N 篇)」
4. 去掉无意义的初始占位「尚未检查」(lastStatus 初始改为 ok)

证据:真机 1.1.31 → 未下载 844 篇 · 已下载 156 / 共 1000
