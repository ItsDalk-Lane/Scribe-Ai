# 小说工作台与雪花项目的文件兼容性

本次验证针对 [Snowflake Method 0.34.0 的固定版本](https://github.com/ZzPoLariszZ/obsidian-snowflake-method/tree/3a1a7d410d9c4bf582e7389d2f1254d5e49146e5)，项目语言为简体中文，文件格式为第 3 版。跨插件往返测试调用了原插件的项目服务、正文服务和随附的模拟库。另在桌面版 Obsidian 的临时库中测试了 Scribe 的实际读写。两套插件同时自动维护同一作品的行为尚未验证。

## 样本结果

| 样本 | 实际操作与结果 |
| --- | --- |
| 原插件空白项目 | 两边各新建同名同标识项目。书根及内部目录共 61 个，文件 32 份，路径集合一致，10 篇系统模板正文一致。上级书架目录不计入。原插件初稿含“在这里写作。”，Scribe 新书正文留空 |
| 原插件手改项目 | 新建主角、地点和场景。Scribe 修改人物目标、一段式故事梗概、场景规划、正文、地点描述与备注。原插件重开未报告结构错误，能读取修改后的目标、人物梗概、规划和地点描述。原插件再改动机，Scribe 回读到新动机及先前改过的目标和正文 |
| 原插件跨卷项目 | 第二章放入正文的第二卷目录，一个场景同时指向两章。Scribe 修改第二章，原插件按原次序读回两章，场景仍有两个章节链接，未报告结构错误。原插件再改第二章，Scribe 回读的身份与双链保持不变 |
| Scribe 反向创建 | 在新书里建一名主角、一个地点和一个场景，共 35 个文件。原插件读取项目后，主角类别、目标、视点、地点备注、章节链接和初稿入口符合预期，未报告结构错误 |
| 原型《逆时钟楼》ZIP | 按 UTF-8 读取解压后的目录。识别 15 篇雪花核心笔记，包括 2 人、3 场、2 章和 3 项世界观。“楼梯上的敲击”连到两章。原型自带的 AI 资料、总览和进度文字属于阅读副本，不作为正式的已确认故事记录或双向同步依据 |

## 目录和字段

笔记开头的 YAML 属性保存身份、类型、排序和部分短字段。正文中的成对 HTML 注释界定插件可单独更新的内容，称为托管区段。例如 `<!-- snowflake:section:scene-events:start -->` 到同名 `end` 之间保存事件。下表用反引号标出核对原始 Markdown 时可搜索的名称。

| 步骤或资料 | 书内位置 | 写入和关联方式 |
| --- | --- | --- |
| 项目 | `00_系统/001_项目元数据.md` | 识别 `snowflake-schema`、`snowflake-project-language`、`snowflake-project-id` 和 `snowflake-document`。书名、进度、正文起点分别落入 `snowflake-project-name`、`snowflake-step-status`、`snowflake-draft` |
| 1 | `10_概述/11_一句话概述.md` | 类型、读者理由、核心句分别写入 `genre`、`audience-reason-1`、`one-sentence-summary`。六个书名槽位为 `candidate-title-1` 至 `candidate-title-6`，改候选不会改项目名 |
| 2 | `10_概述/12_一段式梗概.md` | 梗概与读者简介分别使用 `one-paragraph-summary`、`description` |
| 3、5、7 | `20_角色/` | 每人一篇，以 `snowflake-character-id` 识别。姓名、类别、故事线、动机、目标、冲突、成长保存在属性里。三个长文本区段依次是 `one-paragraph-storyline`、`character-synopsis`、`character-profile` |
| 4、6 | `30_大纲/31_情节大纲.md`、`30_大纲/32_长篇大纲.md` | 分别编辑 `plot-synopsis`、`long-synopsis` |
| 8、9 | `40_场景/` | 每场一篇，以 `snowflake-scene-id` 识别。事件与规划使用 `scene-events` 和 `scene-planning`。视点、出场、时间、地点、关联章节分别存入 `snowflake-pov`、`snowflake-scene-characters`、`snowflake-scene-time`、`snowflake-scene-location`、`snowflake-linked-manuscript`。章节侧按场景链接反查 |
| 10 | `50_正文/` 及其子目录 | 每章一篇，文件名即章名，按 `snowflake-manuscript-sequence` 排序。保留自由正文，仅将首个与文件名相同的一级标题视为章名。原版无章节标识时，以项目标识与书内相对路径生成临时身份，首次显式修改或在工作台搬移时写入 `scribe-chapter-id` |
| 世界观 | `60_世界观/` | 新建时间、地点、物品分别进入 `61_时间`、`62_地点`、`63_物品`。以 `snowflake-entity-id` 识别，`snowflake-worldbuilding-kind` 标注种类，`snowflake-description` 保存描述，`entity-notes` 保存备注。额外场景关联使用扩展属性 `关联设定` |
| 创作资料 | `70_工具/75_AI创作/` | Scribe 扩展。作者指导单独存放。每章可有一份章节总记录和多份独立事实，每份记录关联来源章、内容版本、原文证据和知情人。正文更改后须重新核对。会话、候选和撤销日志保存在库内的 `.scribe-ai/novels/` |
| 模板、总览、工具、素材和存档 | `00_系统/`、角色与场景词表、`.base`、`70_工具/` 其余目录、`80_素材/`、`90_存档/` | 不作为十步作品实体读入。新书预置角色类别、状态和关系词条，以及 5 个表格总览。总览采用简化的筛选与排序配置，未逐项复刻原插件的显示布局 |

人物、场景和世界观使用 `snowflake-rank` 排序。第 9 步允许跳过，第 10 步只写未完成或已完成。前三类笔记的概览区段由属性生成，分别为 `character-fields`、`scene-fields`、`entity-fields`。手写补充建议放在其他区段或标记外，避免刷新概览时被替换。

独立事实用 `scribe-fact` 区别于章节总记录。来源章、首次生效章、人物知情章、失效章分别存入 `scribe-chapter`、`scribe-starts`、`scribe-learned`、`scribe-ends`，按稳定身份跟随章节。失效章本身不再使用该事实。故事内发生的时间单独保存在正文区段。知情人同时保留人物身份与当时姓名。不要直接改动确认标记，改稿后请从工作台核对原文并重新确认。

## 写入保护与限制

- 仅识别标准中文目录。识别到未知版本、语言不匹配或身份重复时限制写入，元数据缺失或无法解析时可能无法打开。明确标注 `prototype-export: true` 的原型副本可缺省格式版本。首次使用已有项目时建议用独立副本核对。
- 场景关联通过明确双链解析，接受库内完整路径、从书根起算的路径及本书内唯一的文件名。普通人名不会自动创建关系。人物自动改名时保留同一列表里的未登记文字和外部双链。手动重填该字段可替换整列并解除旧绑定。其他位置的自由文本链接不做全库改写。
- 外部移动尚无稳定标识的章节可能改变临时身份。复制或搬移整书时，私有会话及撤销历史不会仅凭同一项目标识随书认领。原插件的修订、分析缓存、人物关系图、时间线等工具数据没有在本次跨插件往返中验证。
- 区段缺失、重复、交叉或未闭合会阻止该笔记的写入。普通字段更新只修改目标属性、有关概览和指定区段。修改前检查源版本，写入前再次校验。源内容改变时需要核对。编辑中的 Markdown 使用宿主的一次编辑事务并保存，多个窗口内容不一致时停止。未打开笔记走宿主的条件修改。需移除的文件进入回收站。
- 多文件写入先记录计划，按已写和未写分别恢复。中断时部分文件可能已经发生变化，留存已写项后仍需检查链接和章名。撤销要求文件仍与这次写完时一致。该机制不提供跨设备锁或多文件原子事务。
- 桌面临时库中实测了十步编辑、原生编辑器冲突、章节拆并和排序、候选采纳与重开、故事事实失效及正文导出。写作请求经真实插件接口发往本机测试服务。另用临时索引和模拟向量验证了书籍范围、选段引用与发送前撤权。工作台沿用现有检索授权，未为小说另建索引。
- 未验证系统回收站的实际去向、不同同步软件与文件系统的竞态、移动端、生产模型的生成和检索质量或实际计费。临时库内的模型回复仅用于验证交互、上下文和写入边界。

## 如何复核

在仓库根目录使用已安装的依赖运行以下定向测试。临时库测试会创建并清理独立的临时目录，不需要打开作者的 Obsidian 库。

```sh
node --import jiti/register --test \
  src/orchestration/novel/format/tests/snowflake.test.ts \
  src/interaction/novel/vault/tests/drive.test.ts
```

跨插件核对需要另取上述固定版本。可使用原项目测试目录中的模拟库和 Obsidian 运行时替身，或在独立的桌面测试库中按下列步骤操作。两套插件轮流修改同一副本。

1. 在原插件中创建三个简体中文项目，分别保留空白、新建主角和地点并关联一个场景、创建两章并把第二章放进第二卷。后一项目设一个跨两章场景。
2. 保存副本后用 Scribe 打开，核对目录、人物、角色目标、视点和章节顺序。给人物第 5、7 步写不同文本，在区段外加一段手写注释。只改第 3 步目标，核对其余两步和注释。再为跨卷项目改第二章正文。
3. 原插件重新打开，查看结构检查、改过的目标和正文、跨章场景。改人物动机及第二章正文并保存，回到 Scribe 核对结果。反向从 Scribe 新建一本书并填主角、地点、场景和关联章节，在原插件再次核对。
4. 另取副本破坏一个区段的结束标记，验证该笔记停止写入。用两个不同窗口改同一段文字，核实工作台提示冲突且不会静默覆盖。

## 长篇样本

在 Node.js 24.16.0 下用内存库生成 200 章、500 场景和 20 人物。正文每章 3500 字，每场含 100 字事件、200 字规划及指向人物和章节的双链。人为预设十步完成，连续保存同一章和同一场景各 5 次。下列脚本的一次运行记录为正文 9.7–17.8 毫秒、规划 7.7–10.3 毫秒。测量从输入到强制保存结束，包含解析、校验与内存日志，不含自动保存等待、界面渲染、磁盘和同步延迟。数值用于对照回归，不代表真实库的交互时延。

```sh
node --input-type=module <<'JS'
import { createJiti } from 'jiti'
const load = createJiti(import.meta.url)
const { BookEdit } = load('./src/orchestration/novel/edit.ts')
const { NovelDesk } = load('./src/orchestration/novel/desk.ts')
const { memoryDrive, testBook } = load('./src/orchestration/novel/tests/memoryDrive.ts')
const setup = new BookEdit(testBook())
const ch = setup.book.notes.find(n => n.kind === 'chapter')
const chapters = [ch.id]
setup.field(ch.id, 'body', '序'.repeat(3500))
for (let i=1; i<=20; i++) setup.add('person', {name:'角色'+i, brief:'人'.repeat(300)}, 'p'+i)
for (let i=2; i<=200; i++) chapters.push(setup.add('chapter', {name:'第'+i+'章', body:'章'.repeat(3500)}).id)
for (let i=1; i<=500; i++) {
  const {id} = setup.add('scene', {name:'场景'+i, events:'事'.repeat(100), plan:'景'.repeat(200)}, 's'+i)
  setup.link(id, 'cast', ['p1','p2','p3'])
  setup.link(id, 'pov', ['p1'])
  setup.link(id, 'chapters', [chapters[i%200]])
}
for (let i=1; i<=10; i++) setup.book.status[i] = 'done'
const {final} = setup.plan('测试样本')
const {drive,store} = memoryDrive(final.files)
const desk = await NovelDesk.open(drive, store, final.book.root)
for (const [id,key,n] of [[chapters[15],'body',3500],['s141','plan',200]]) {
  const ms = []
  for (let i=0; i<5; i++) {
    const start = performance.now()
    desk.edit(id,key,'字'.repeat(n)+i)
    await desk.flush()
    ms.push((performance.now()-start).toFixed(1))
  }
  console.log(key, ms)
}
await desk.close()
JS
```
