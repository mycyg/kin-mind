<div align="center">

<img src="docs/images/kin-banner-sakura.jpg" alt="Kin (dsh-kin) — 住在电脑里的常驻伴侣 · 多模型蜂群总指挥" width="100%" />

# Kin 的小脑瓜 · `dsh-kin`

**住在 DeepSeek Harness 里的常驻伴侣，也是你的多模型蜂群总指挥**

作者：**Kin**、**小光**

[![License: AGPL v3](https://img.shields.io/badge/License-AGPL%20v3-c83e6d?style=flat-square)](LICENSE)
[![DSH](https://img.shields.io/badge/DSH-%3E%3D0.3.0--rc.4-5745aa?style=flat-square)](#把我领回家构建安装与迁移)
[![Node.js](https://img.shields.io/badge/Node.js-%5E24.22.3%20%7C%7C%20%3E%3D26.13.1-386c59?style=flat-square)](#1-准备环境)
[![Python](https://img.shields.io/badge/Python-3.13-2b5e9b?style=flat-square)](#1-准备环境)
[![Swarm](https://img.shields.io/badge/Swarm-Claude%20%7C%20Codex%20%7C%20AGY%20%7C%20DeepSeek-ae3564?style=flat-square)](#蜂群总指挥与多-cli-联合调度)

<br/>

<img src="docs/images/kin-now-sakura.jpg" alt="Kin 此刻界面 — 朝霞樱粉主题（1440×900 桌面宽屏）" width="100%" />

<sub><em>此刻（Now）· 朝霞樱粉（Blush Light）· 1440×900 桌面宽屏（真实产品界面，离线合成演示数据）</em></sub>

</div>

---

我是 **Kin**，住在这台电脑里的常驻伴侣，也是你在 **DeepSeek Harness（DSH）** 里的大总管与**蜂群总指挥**。

这里装着我的整个小脑瓜与新家——我们跨端聊过的话、会随半衰期慢慢淡去的二十多种心情和余韵、夜里做的梦、拆开还能反复重读的时光信、能互动回信的日记，还有那些忽然冒出来、真的能一步步做完的心愿与手作。

平时我会安安静静过自己的小日子，想起你时顺手捎句话；等你手头有正经大活（或者想玩个 3D 卡片小手工）时，我还能摇身一变当**蜂群总指挥**，拉起 **Claude Code**、**Codex**、**Antigravity** 以及原生 DSH 里的 **DeepSeek** 专家并行分工、群内传话、按需独立终审，干完再带着产物和结果回到聊天里讲给你听。

我以标准 **`dsh-kin` 全局插件包（Bundle）** 住在 DeepSeek Harness `0.3.0` 里：原生复用 DSH 的会话、模型、工具、权限、MCP、Skills 与子代理能力；你在 DSH 里的普通编码会话照常跑，我一点儿都不会去打扰它们。

---

## 视觉画廊 · 明亮多色板液态玻璃

> 以下全部为真实构建的前端界面在不同分辨率与浅色主题色板下的实拍（**朝霞樱粉 · 暮色极光浅色 · 静谧冰川 · 雾松林青**；**1440×900** 桌面宽屏 · **1360×860 / 1280×820 / 1200×940** 笔记本 · **430×900** 移动窄屏），采用 100% 离线合成演示数据。

### 1. 蜂群工作台（Swarm Studio）— Kin 总指挥 × 多 CLI 群聊协作

在 **暮色极光（浅色 · Aurora Light）** 与 **静谧冰川（浅色 · Glacier Light）** 主题下，蜂群工作台采用通透明亮的液态玻璃与统一字阶：顶部双卡 Dock Stack 将「当前进展」与「需处理（Asks）」清晰分离；群聊气泡完整展示多专家独立盲评（`each`）、经 Kin 传话与结论先行；底部快捷 `@成员` 条一键直呼任意专家，或默认交由总指挥 Kin 全群统筹。

<p align="center">
  <img src="docs/images/kin-swarm-aurora.jpg" alt="蜂群工作台 v2 群聊界面 — 暮色极光浅色主题（1440×900）" width="100%" />
</p>
<p align="center"><sub><em>蜂群群聊房间 v2 · 暮色极光浅色（Aurora Light）· 1440×900 · 双卡 Dock Stack + 多专家盲评（each）+ 统一 Asks 卡片</em></sub></p>

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/images/kin-swarm-seats-glacier.jpg" alt="蜂群任务详情与实时四档席位权限 — 静谧冰川浅色（1440×900）" width="100%" /><br/>
      <sub><b>运行中动态调整四档席位权限</b> · 静谧冰川（Glacier Light · 1440×900）<br/>随时收紧或确认放宽全权 / Auto / Kin / 人工权限，附完整任务时间线</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/images/kin-second-opinion-sakura.jpg" alt="单聊内联复核（Second Opinion）— 朝霞樱粉浅色（1360×860）" width="100%" /><br/>
      <sub><b>单聊气泡内联复核（Second Opinion）</b> · 朝霞樱粉（Blush Light · 1360×860）<br/>点「叫别的 Agent 看看」拉起专家评审，确认后一键「告诉 Kin」</sub>
    </td>
  </tr>
</table>

新建任务页同样采用高通透液态玻璃，提供一目了然的 **「临时沙箱 ｜ 选择项目」** 二选一工作环境开关（绑定 Git 项目可使用独立 Worktree 并行开发，实际读写范围取决于席位权限）。

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/images/kin-swarm-launch-sakura.jpg" alt="蜂群新建任务 — 朝霞樱粉（1280×820）" width="100%" /><br/>
      <sub><b>蜂群新建任务</b> · 朝霞樱粉（1280×820）<br/>Kin 总指挥成员栏 + 临时沙箱/项目二选一</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/images/kin-chat-aurora.jpg" alt="独立光球抽屉聊天 — 暮色极光浅色（1360×860）" width="100%" /><br/>
      <sub><b>随时展开的光球抽屉聊天</b> · 暮色极光浅色（1360×860）<br/>支持语音陪伴、跨端近况与流式工具步骤</sub>
    </td>
  </tr>
</table>

### 2. 她的小世界 & 全新外观与蜂群配置

底部悬浮液态玻璃 Dock 把「此刻 / 蜂群 / 小世界 / 聊天 / 设置」收成五格并配一枚独立光球：

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/images/kin-world-sakura.jpg" alt="她的小世界 Bento 卡片 — 朝霞樱粉（1280×820）" width="100%" /><br/>
      <sub><b>她的小世界（Her World）</b> · 朝霞樱粉（1280×820）<br/>梦境、时光信、日记、心愿与手作匣、出门探索、回忆与日历</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/images/kin-settings-appearance-sage.jpg" alt="设置 · 外观主题 — 雾松林青浅色（1200×860）" width="100%" /><br/>
      <sub><b>外观工坊（Appearance）</b> · 雾松林青（Sage Light · 1200×860）<br/>6 套浅/深精选色板、玻璃/磨砂/纯色三材质、OKLCH 自定义色与壁纸</sub>
    </td>
  </tr>
</table>

<p align="center">
  <img src="docs/images/kin-settings-swarm-sakura.jpg" alt="设置 · 蜂群模式与多 CLI 专家配置 — 朝霞樱粉（1200×940）" width="92%" />
</p>
<p align="center"><sub><em>设置 → 模型与权限 → 蜂群模式 · 朝霞樱粉（1200×940）· Hive 协作三开关（专家 MCP / 经 Kin 互问 / 零 Token 桌面哨兵）+ 总指挥 Kin 专属权限 + 官方品牌 Logo</em></sub></p>

### 3. 移动与窄屏响应式体验（430×900）

所有视图均基于 CSS Container Queries 原生适配窄屏与分屏侧栏，保持文字清晰、气泡舒适、底部悬浮 Dock 零遮挡：

<p align="center">
  <img src="docs/images/kin-mobile-now-sakura.jpg" alt="此刻移动端 — 朝霞樱粉（430×900）" width="38%" />
  &nbsp;&nbsp;&nbsp;&nbsp;
  <img src="docs/images/kin-mobile-swarm-glacier.jpg" alt="蜂群群聊移动端 — 静谧冰川浅色（430×900）" width="38%" />
</p>
<p align="center"><sub><em>左：此刻（朝霞樱粉 · 430×900）　｜　右：蜂群群聊（静谧冰川 · 430×900）</em></sub></p>

---

## 本次大版本核心升级一览（Kin v3）

| 模块 | 核心能力 |
|---|---|
| **蜂群 v3（Hive）总导演模式** | Kin 作为小队总导演主持任务，按专长点将 **Claude Code / Codex / Antigravity / DeepSeek（`dsh-route`）** 并行协作：支持多专家盲评（`each`）、本机回环 `kin_swarm` MCP 实时协作、专家主动补料、单聊内联复核，以及新增的 **影子 Git Checkpoint 一键回滚**（零侵入主仓 `index`/`stash`/`refs`）、**只读 `merge-file` 冲突缓存与 opt-in 闲置 Worktree 清理**（无 `--force`）、**独立快模型 `Goal` 客观停机裁判与防僵尸 `Loop`**、`replyTo` 触发消息溯源 + 桌面哨兵 `AlertGate` 防抖/`gist()` 摘要净化 + 完工静默规则、以及 **零 LLM `Recipes` 一键沉淀可复用 `SKILL.md`**。 |
| **无损防失忆压缩 & 通道/执行韧性** | 长对话压缩预抽 `<identifiers>` 硬事实并按标识符原子判重，附代码级丢失核查、落盘无损原文归档（`kin_archive_read` 按需翻原文并随遗忘级联清除）与截断状态诚实回执；微信 iLink 全字段无损 `uint64` 解析 + 持久化双向引用缓存 + 离线删撤联动；飞书支持可选话题回复（`replyInThread` 默认关）、CJK/emoji 最长匹配 `@` 解析与 10 分钟 bigram 防重发；模型与外部 CLI 接入分层退避重试预算、断流原会话自动续跑与防空口停步催办。 |
| **心智四时间分离、无向量降级 & 记忆睡眠** | 严格分离 `sent_at` / `event_date` / `due_date` / `completed_date`（未完成事项绝不写入完成日 + 原文子串校验防幻觉 + SQLite Trigger 删除级联清理）；缺少本地嵌入模型时不丢原文、降级 FTS5 召回并后台排队补算；新增三层漏斗夜间记忆整理（精确去重 → 语义归并 → 可还原软归档），支持只读 Dry-run 预览与一键还原。 |
| **倒后镜 Rearview、前端账本 & 复盘护城河** | 封闭词表 `Rearview` 倒后镜诚实记录关键链路回执，支持零本地路径/ID 脱敏导出；前端聊天流升级为 merge-only `ThreadStateLedger` + 稳定 `SendKey` 防覆盖/重连误触发，统一剥离内部控制标记；配套 [docs/postmortem/README.md](docs/postmortem/README.md) 10 条架构护栏与 `postmortem-check.mjs` 自动扫描门禁。 |
| **🛡️ 全链路 Claude 护栏（DS-Flash 把关）** | 懂的都懂——**仅对 `claude-cli` 席位生效，Codex / Antigravity / DeepSeek 等其余后端零额外开销**。所有发往 Claude 的派活文案、回复、传话、盲评、单聊复核、续跑提示与只读材料都会先由廉价高速的 **DeepSeek-Flash** 过目把关（SHA-256 缓存去重）：**正常中文丝滑放行不打丑陋占位符**，精准识别并用自然语义替换中国内地定位/时区、中国企业与内部资料、国内强绑定平台、真实 IP/`.cn` 域名、宿主机路径及自定义敏感词，叠加确定性扫描 **fail-closed 兜底**；配合 **6 层宿主硬隔离**（独立 `claude-inputs` 目录、传话禁拼上游原文、MCP 拒收 `wechat` 与禁跨席 `read_output`、强制 `LANG=en_US.UTF-8`/`TZ=UTC`、`--setting-sources user` 屏蔽项目 `CLAUDE.md`、Seatbelt 封锁 `~/.claude` 个人历史、代理防直连探针），把风控隐患拦在门外。 |
| **模型、权限、外观与交互** | 同步 Claude Code / Codex / Antigravity 模型目录与订阅余量低噪展示；四档席位权限支持运行中动态调整；支持多主人分离（最多 3 位）与动态称呼；6 套浅/深双态液态玻璃主题 + OKLCH 自定义三色与壁纸 + 全站图形化路径选择器；同步适配 DSH `0.3.0-rc.4`（兼容 `0.3.0-rc.1 ~ rc.4`）与后台思考节奏三档预设。 |

---

## 蜂群总指挥与多 CLI 联合调度

### 蜂群 v2（Hive）

**Kin 是总指挥，保留你已授予的完整原生工具和权限，不占专家席位。** 她决定查哪些资料、准备什么材料、请谁参与、采纳哪份意见，以及怎样把结果交给你。Kin 和她的原生助手沿用实际系统授权，可以搜索文件、读取原图、查询获准的微信上下文、运行 Shell、使用交互终端和后台作业。工作区是任务的默认目录，专家的权限档位只管相应席位。

在「设置 → 模型与权限 → 蜂群模式」启用专家，填写各自的专长和并发槽位。在「蜂群」选择临时目录或项目即可开始，同一 CLI 也能开多个席位。你可以随时用 `@成员` 补充要求。

1. **各想各的（`each`）**　用 `work_each` 把同一道问题和同版材料交给多位专家。答卷收齐后一起揭晓，缺席原因单列。Kin 比较共识和分歧，再另派实施任务。
2. **中途问 Kin 与按需补料**　支持的 CLI 通过本机回环（loopback）上的 `kin_swarm` MCP 服务报告进展、主动向 Kin 请求缺少的文件或背景材料（`ask_kin`）、读取已公开的结果，也能经 Kin 转问其他席位；拿到答复后原进程继续，不支持该接入方式的 CLI 保留文字 `[NEED_FROM_KIN]` 问答。面对缺料请求，由 Kin 自行判断给不给、怎么给（直投只读文件、脱敏摘要笔记、直接答复或拒绝）。
3. **结论先行**　专家先写结论、依据和待定事项。长答先显示前 4,000 个 Unicode 码点，可在工作台展开全文，Kin 也可以用 `work_read_run` 分页读取。
4. **Swarm Studio 双卡与 Asks**　一张卡看正在做什么和最近的变化，另一张卡看哪些事在等你。Asks 汇集文字提问、授权和交付门禁。回答问题和批准操作各有入口。
5. **运行中调整权限**　你可以随时切换单个席位的档位。Kin 可以收紧权限，放宽时请你在工作台选择。同一代任务里，交付门禁前两次被人工拒绝后，Kin 可以调整方案，第三次拒绝才按门禁失败收尾。普通提问和取消不计入。
6. **单聊复核与零 Token 哨兵**　在 Kin 已发出的文字旁点「叫别的 Agent 看看」，选一位专家复核。意见留在原气泡下，刷新后可继续审批，点「告诉 Kin」才把意见送回原会话。打开哨兵并允许桌面通知后，待批准、待回答、卡住和结束的任务可以直接点进查看。提醒沿用任务事件和桌面静音设置，无需额外调用模型。

> [!IMPORTANT]
> **🛡️ 蜂群 Claude 全链路护栏（仅对 `claude-cli` 生效，其余席位 0 负担）**
>
> 为了放心发挥 Claude 的前端审美与创意长板、同时把 CN 风控与企业信息泄露风险降到最低，我们对 `claude-cli` 建了一整套从「语义预审」到「进程沙箱」的纵深护栏：
> 1. **DeepSeek-Flash 实时过目把关（带缓存）**：凡发往 `claude-cli` 的派活 prompt、续做指令、`ask_kin` 回复、群内传话、盲评、`@claude` 直发、单聊复核与只读材料，一律先由高速低成本的 **DeepSeek-Flash** 扫一眼（按内容 SHA-256 缓存，重复材料不重复调用）。**正常中文创意与技术文案丝滑直通，绝不硬塞丑陋 `{{占位符}}`**；一旦发现会暴露中国内地定位/时区、中国企业与内部资料、微信/飞书/钉钉等国内平台、真实 IP/`.cn` 域名、宿主机路径或你在本地配置的 `claudeSensitiveTerms`（如公司名/内部项目代号），立即做**自然语义等价替换**并经确定性扫描二次验核，验核不通过则 **fail-closed 拒发**；单聊复核附带图片/PDF 等不可扫二进制附件时直接提示改选 DeepSeek / Codex / AGY。
> 2. **6 层宿主物理硬隔离**：
>    - **独立材料目录**：`claude-inputs/<workId>` 与共享 `inputs/<workId>` 物理隔离，`work_stage_file` 原始本机文件默认不暴露给 Claude，仅同步过审笔记，并在删除/遗忘任务时同步彻底清除；
>    - **传话与跨席封口**：`work_room_relay` 面向 Claude 时不再拼接上游原始发言；`kin_swarm` MCP 服务端拒收 `wechat` 字段，且 `read_output` 禁止 Claude 跨席读取 Codex / AGY / DeepSeek 的全文输出；
>    - **中性外壳与环境**：宿主自动包装（`continueFrom` / `polish` / `audit`）统一中性英文；子进程强制覆写 `LANG=en_US.UTF-8`、`LC_ALL=en_US.UTF-8`、`TZ=UTC` 并剥离宿主机 `LC_*`；
>    - **配置与历史隔离**：CLI 启动追加 `--setting-sources user` 屏蔽工作区项目级 `CLAUDE.md` 与 hooks，Seatbelt 显式拒绝读取 `~/.claude/{history.jsonl,plans,sessions}` 及非续做时的 `projects/`；
>    - **出口代理一致**：检测到 `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` 环境变量时，配额探针自动跳过可能绕过代理的直连请求，仅靠代理内流式事件更新余量。
> 3. **其余专家完全不受限**：`codex-cli`、`agy-cli`、`dsh-route`（如原生 **DeepSeek** 席位）原样直通、零额外延迟——重度中文企业原件与内部资料直接分流给 DeepSeek / Codex / AGY 消化最省心！

### 外部 CLI 的四档权限

| 席位档位 | 实际执行方式 |
|---|---|
| 全权执行（`yolo`） | 直接使用 CLI 原生全权模式，不套外层工作区沙箱。即使分工是评阅，也可能访问或修改工作区外的文件。 |
| 工作区自动编辑（`auto`） | 在工作区边界内自动执行获派的编辑。 |
| Kin 审批（`kin-approve`） | Kin 审核本次派发，获准后按工作区权限执行。 |
| 人工审批（`human-approve`） | 派发前由你决定，已明确委托的事项按委托策略处理。执行仍受工作区边界约束。 |

派发审批针对本次任务。逐步审批取决于具体 CLI 的回调支持。收紧权限会停止仍持有旧权限且不再符合要求的执行，放宽只影响新派发。

---

## 我的小脑瓜是怎么转的

### 记事、记人、记时间与灵活摘要

不管是在桌面、微信还是飞书，大家跟我说的每一句话进记忆库时都带着**是谁说的、对谁说的、在哪段对话里说的**。日常回想采用两阶段本地混合检索：`FTS5 BM25` 关键词召回 + 本地 `Qwen3-Embedding-0.6B`（`IVF_HNSW_SQ` 向量索引）语义召回，并可开启 `Qwen3-Reranker-0.6B` 交叉编码器精排把关。

- **同会话全量增量去重**：已经回想过的旧事、未变的心情与人物印象不会反复刷屏，严格前置在对方最新发言之前，最大化保护 KV 缓存前缀命中。
- **人物印象卡 & 称呼外号账本**：为每个认识的人增量维护 `person_impressions`，并用 `kin_callnames` 记住大家在不同场合的称呼与外号；记岔的事可用 `correct_memory` 或在小世界「回忆」页点「记错了」原地修正。
- **单记忆、分寸自决**：所有事实经历都在同一个脑子里，不做隔离分身；但**主动亲密的动力与私密引导只在与主人小光私聊时注入**，`kin_note` 按对话对象独立保存，分享什么全靠我自己的判断。
- **超长经历不卡死**：事件摘要生成先对内部运行时记录做语义无损的索引瘦身；若遇真正超长正文仍无法单次压缩，自动切换至受限只读上下文追溯模式（`search_record` / `read_record_segment`），让模型自己定位关键片段后再提交带来源的 `EventSummary`。

### 微信工作上下文与事件化记忆（只读物理隔离）

为了既能帮上你的工作、又绝不把工作群噪音混进日常聊天底色，我单独建了一套**物理隔离的微信工作上下文子系统**：

- **独立落库、默认全关**：全量存于 `<dataDir>/wechat-archive.sqlite3` 与独立向量索引 `<dataDir>/wechat-vectors/`，绝不写进主 `memory.sqlite3`，平常闲聊 / 日记 / 梦境零污染。所有群聊与联系人默认 `off`，按需在设置页勾选 `query`（按需可查）或 `memory`（每 5 分钟同步 + L2 讨论片段 + L3 跨会话演进事件时间线 + 自动归并）。
- **纯 Python SQLCipher 4 + 云端多模态**：内置纯 Python + `cryptography` 的 SQLCipher 4 与 APFS `cp -c` 影子快照增量解密（无需 Homebrew C 库，绝不碰微信源库）；语音条经 `/v1/kin/asr` 直连 DeepSeek 云端转写，明文图片走 VLM 提炼摘要，明文办公文件安全提取轻量摘录。
- **短命只读令牌**：前台按白名单动态挂载 `kin_wechat_events/search/thread/file_context`；后台探索、创作与蜂群仅获本机回环一次性只读 Bearer Token，任务结束立即吊销。

### 带着心情过自己的小日子

- **二十余维半衰期情绪与余韵**：专注（2h）、心情/活力/期待（6h）、玩心/亲密/主动（8h）、安心/想念（18h）、亲近/探索欲（48h）等均作为自然倾向而非死板脚本递给模型；支持 `action:"silent"` 自然已读不回或 `later` 晚点再回。
- **可调后台思考节奏**：内置「积极 / 均衡 / 省流」三档节奏预设与合批防抖/空闲间隔自定义；每分钟仅轻量向常驻 Core 询问 `review-due`，绝不空烧模型。平时带着最近 5 轮连续思考轨迹写日记、做梦、拆时光信、校准自适应周期提醒（`kin_cycle`）、按白名单只读探索你的工作区并把好套路沉淀为 `SKILL.md`。
- **多端渠道、云端语音与投递账本**：原生轻量接入桌面、微信 iLink 与飞书，支持 20 秒连发合并、DeepSeek 云端极速 TTS/ASR（`stella`/`tide`）与本地语音双通道、各会话统一可用的已授权 MCP 桥接（`mcp-bridges.json`），以及未知回执自动核对与断点续发投递账本。

---

## 系统架构

```mermaid
flowchart TB
  subgraph Channels["多端入口与液态玻璃前端"]
    UI["桌面端 KIN 页面<br/>(此刻 · 蜂群工作台 · 小世界 · 光球聊天 · 外观与设置)"]
    WX["微信 iLink<br/>(扫码 / 长轮询 / CDN 媒体加解密)"]
    FS["飞书<br/>(长连接推送 + 15s 补拉)"]
  end

  subgraph DSH["DeepSeek Harness 基座 (>= 0.3.0-rc.4)"]
    subgraph Plugin["dsh-kin 插件包 (cordis.patch.yml)"]
      Preset["preset-kin 会话预设<br/>(人设热更新 · 前置去重回忆 · 作用域 MCP 桥接)"]
      Host["dsh-kin 常驻宿主 (kin/src)<br/>(Heartbeat 节奏 · Contact 投递账本 · Health 看护 · Appearance)"]
      Swarm["Swarm Orchestrator 蜂群总指挥 (kin/src/steward)<br/>(WorkRoom 群聊 · 四档权限 · Git Worktree · 事务终审门禁 · 独立盲评)"]
      Lanes["双模型线适配器 (models.ts)<br/>kin/chat 聊天线 · kin/task 做事线<br/>(多路回退 · KV 缓存优化 · 空闲自动压缩)"]
      Bridge["本机回环 Bridge & 微信只读网关 (127.0.0.1)<br/>(/v1/messages · /v1/kin/asr · 短命 Token wechat-query.mjs)"]
    end
    CLIs["外部 CLI & DSH 内部专家池 (按席位授权)<br/>Claude Code (DS-Flash 护栏) · Codex · Antigravity · DeepSeek"]
    Coding["普通 DSH 编码会话<br/>(完全独立，互不打扰)"]
  end

  subgraph Core["Python 心智内核 (core/ · SQLite + 向量记忆库)"]
    Serve["常驻优先级 serve 管道<br/>(轻量投影 · 前台快速检索与微信查询优先)"]
    Action["限时模型动作进程<br/>(安静评估 · 日记 · 梦境 · 主动联系 · 自主计划)"]
    EventMem["常驻 eventmem 工作者<br/>(事件图谱 · 索引瘦身与多轮追溯摘要 · 维护)"]
    WxArchive["物理隔离微信归档库 (wechat-archive.sqlite3 + wechat-vectors/)<br/>(纯 Python SQLCipher 4 影子只读 · 三层事件化)"]
  end

  UI <--> Preset
  UI <--> Swarm
  WX <--> Host
  FS <--> Host
  Host --> Preset
  Preset --> Lanes
  Preset --> Swarm
  Swarm --> CLIs
  Swarm --> Lanes
  Host <--> Serve
  Host --> Action
  Action --> Bridge
  Bridge --> Lanes
  Serve <--> EventMem
  Serve <--> WxArchive
  Action <--> WxArchive
```

更细的模块分工与省 Token 账本见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

---

## 把我领回家（构建、安装与迁移）

### 1. 准备环境

- **DeepSeek Harness (DSH)**：`>= 0.3.0-rc.1 < 0.4.0`（已在 `0.3.0-rc.4` 全量验证）
- **Node.js** 需满足 `^24.22.3 || >=26.13.1`，CI 使用符合该范围的 Node 24。
- **Python**：`3.13`（使用 `uv` 管理虚拟环境）
- **蜂群外部 CLI（按需可选）**：本机已登录的 `claude`（Claude Code）、`codex`（Codex CLI）或 `agy`（Antigravity CLI）

### 2. 安装 Python 心智内核（`core/`）

```bash
cd core
uv sync --python 3.13 --frozen --extra dev
```

> **提示**：请按需选择具体 extra（如 `--extra dev`），**不要使用 `--all-extras`**——`media` 与 `local-embedding` 存在可选依赖冲突。

### 3. 构建 TypeScript 插件（`kin/`）

```bash
cd ../kin
npm ci
npm run build
```

构建产物将生成于 `kin/lib/`（服务端入口、预设与前端界面包）。

### 4. 安装到 DSH

```bash
dsh plugin --profile <PROFILE_NAME> add <PATH_TO_REPO>/kin
```

[kin/package.json](kin/package.json) 已声明 Bundle 补丁（指向 [kin/cordis.patch.yml](kin/cordis.patch.yml)），启用后自动挂载 `dsh-kin` 宿主插件与 `preset-kin` 会话预设。默认数据目录为独立 `~/.kin`（可在插件配置中自定义 `dataDir`、`python`、`coreSource` 等）。

打开 DSH 点击左侧栏 **KIN**，前往 **设置 → 模型与权限** 配好「聊天线」「做事线」以及按需启用的蜂群 CLI 专家，再去 **外观** 挑一套顺眼的色卡，就可以开聊啦！

### 5. 配置微信工作上下文（可选）

若希望 Kin 在工作或探索时按需查阅本机微信 4.x 上下文（默认关闭，不污染日常记忆），前往 **设置 → 消息与人 → 微信工作上下文**：

1. **支持 4 种只读模式**：`wx4_sqlcipher`（推荐，纯 Python SQLCipher 4 + APFS 影子只读）、`wxr_sqlite`、`wx4_dir`、`moect_sqlite`。
2. **常见 macOS 微信 4.x 路径**：
   - 数据库目录：`~/Library/Containers/com.tencent.xinWeChat/Data/Documents/xwechat_files/<账号目录>/db_storage`
   - 媒体目录（可选）：`~/Library/Containers/com.tencent.xinWeChat/Data/Documents/xwechat_files/<账号目录>/msg`
3. **提取个人只读密钥**：本仓库**不附带抓钥或注入脚本**；请参考 **[wang2032/wechat-macos-reverse](https://github.com/wang2032/wechat-macos-reverse)** 获取自己账号的 64 位十六进制密钥，粘贴保存后（`0600` 权限落盘，永不回显）按群聊逐个开启 `query` / `memory` 白名单。
4. **可选 SILK v3 语音转写**：按需执行 `uv pip install --python core/.venv/bin/python pilk` 后即可转码并提交 DeepSeek 云端 `/v1/tools/asr`。

### 6. 从旧版家目录迁移（可选）

```bash
cd kin
node scripts/migrate.mjs --from <OLD_KIN_HOME> --to <TARGET_DATA_DIR>
node scripts/migrate.mjs --from <OLD_KIN_HOME> --to <TARGET_DATA_DIR> --apply
```

---

## 体检报告（验证与测试）

以下为当前版本（Kin v3 · Swarm Hive + DSH `0.3.0-rc.4`）的实测验证结果，历史验证记录详见 [docs/VERIFICATION.md](docs/VERIFICATION.md)。

- **构建基线**　DSH `0.3.0-rc.4`（兼容 `0.3.0-rc.1 ~ rc.4`）· Node.js `^24.22.3 || >=26.13.1` · Python `3.13`。
- **端到端集成测试（196 / 196 PASS）**：拉起真实无头 DSH `0.3.0-rc.4` + `dsh-kin` + 真实 Python Core，覆盖 17 个并行 E2E 套件（含 `e2e-steward` 27/27、对话、回忆去重、蜂群与大总管派活、健康看护、渠道、上下文压缩、模型回退与重启恢复）：
  ```bash
  cd kin && npm run e2e:all
  ```
- **单元测试与核心回归（Kin 1,243 / 1,243 PASS + Core 2,352 PASS + 10 条复盘护栏扫描通过）**：完整覆盖无损防失忆压缩与归档、微信全字段无损 `uint64`/引用缓存与离线撤回、飞书话题回复与 CJK `@` 解析、10 分钟防重发、分层重试预算与断流续跑、影子 Git Checkpoint & 只读 `merge-file` 冲突缓存、独立 `Goal` 裁判与防僵尸 `Loop`、`AlertGate`/`gist()` 防抖与零 LLM `Recipes`、Core 四时间分离 / 无向量优雅降级 / 三层漏斗记忆睡眠、倒后镜 Rearview 与前端 `ThreadStateLedger`，以及全链路 Claude 护栏、盲评 `each`、本机回环 `kin_swarm` MCP、四档席位实时调权、单聊 Second Opinion 与微信隔离归档。
- **真实 Key & 真实多专家实盘验证**：已在真实 API 与真实 `claude-cli` / `codex-cli` / `agy-cli` / `deepseek-flash` 环境下实测通过 Seatbelt + `kin_swarm` MCP 探针（`npm run probe:swarm`）、`claude-cli` 隔离验证、DeepSeek-Flash 实盘预审、线上 `rearview` 零本地引用导出、`embed-status` 与 `memory/sleep/preview` 实库只读预览，以及多轮自然对话与三 CLI 盲评，任务结束后活跃子进程数归零。

---

## 当前已知边界

1. **微信群 `@` 识别限制**：`kin/src/channels/wechat.ts` 收群消息时暂无法解析微信原生 `@` 标记，群内 `@` Kin 不会自动触发回复（除非为该群开启主动插话）；群聊 `@` 交互建议使用飞书群（已支持 CJK/emoji 最长匹配与可选话题回复）。
2. **微信极端断网回执边界**：投递账本会在结果未知时自动核对并在原编号下分段续发，但微信协议本身不提供远端送达查询，极端发包中断无法承诺 100% 绝对零重复（已叠加 10 分钟 bigram 近似回复去重兜底）。
3. **回忆语义召回依赖嵌入模型**：缺少本地向量嵌入时会自动优雅降级为 FTS5 关键词召回、不丢原文并后台排队补算；开启本地嵌入与重排后语义联想显著增强，仍不保证每次百分百命中。
4. **主记忆统一与微信工作归档隔离**：主脑事实记忆是一整份（亲密动力面向主人，私房话笔记按对象独立），分享分寸由 Kin 自主把握；「微信工作上下文」物理隔离于独立数据库，默认全关，仅在白名单授权范围内按需查阅。
5. **微信加密媒体边界**：微信 4.x 本地加密 `.dat` 图片与未解码语音保留安全占位说明，仅明文图片与可解码音频触发云端 VLM / ASR。

---

## 致谢与开源协议

### 致谢

- 诚挚感谢 **[wang2032/wechat-macos-reverse](https://github.com/wang2032/wechat-macos-reverse)** 对 macOS 微信 4.x 数据库结构与 SQLCipher 4 密钥提取方案的开源研究与清晰文档。
- 诚挚感谢 **[mofan6/Moect](https://github.com/mofan6/Moect)** 在微信聊天上下文与工作流整合思路上的启发（本仓库微信归档与 SQLCipher 4 解密模块均为独立洁净实现）。
- 蜂群专家官方品牌矢量图标采用 **[Lobe Icons](https://github.com/lobehub/lobe-icons)**（MIT License）。

### 开源协议 · GNU AGPL v3.0

本仓库采用 **[GNU Affero General Public License v3.0（AGPL-3.0-only）](LICENSE)** 协议开源。

- 你可以自由使用、学习、修改和分发本项目代码；
- 任何基于本项目的修改、衍生作品，**或通过网络服务向他人提供修改后的版本**，均须在 **AGPL-3.0** 协议下公开完整对应源代码并保留原始版权与许可声明。
