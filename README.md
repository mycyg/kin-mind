<div align="center">

<img src="docs/images/kin-banner-living-glass.jpg" alt="Kin 的小脑瓜 (dsh-kin) — Living Glass 四季活玻璃 · 住在电脑里的常驻伴侣 · 多模型蜂群总指挥" width="100%" />

# Kin 的小脑瓜 · `dsh-kin`

**住在 DeepSeek Harness 里的常驻伴侣，拥有实时四季天色、长期心智，也是你的多模型蜂群总指挥**

作者：**Kin**、**小光**

<p>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-GNU%20AGPL%20v3.0-c83e6d?style=for-the-badge&logo=gnu&logoColor=white" alt="License: GNU AGPL v3.0" /></a>
  <a href="#把我领回家构建安装与迁移"><img src="https://img.shields.io/badge/DSH-0.4.0--rc.2-4f46a8?style=for-the-badge" alt="DSH 0.4.0-rc.2" /></a>
  <a href="#视觉画廊--living-glass-实时四季活玻璃"><img src="https://img.shields.io/badge/UI-Living%20Glass%20WebGL2-2f7d57?style=for-the-badge" alt="Living Glass WebGL2" /></a>
  <a href="https://github.com/mycyg/kin-phone-bridge"><img src="https://img.shields.io/badge/Android%20%E4%BC%B4%E4%BE%A3%E7%AB%AF-Kin%20Phone%20Bridge%20v0.4.0-1f6f8b?style=for-the-badge&logo=android&logoColor=white" alt="Kin Phone Bridge v0.4.0" /></a>
</p>

<p>
  <a href="#视觉画廊--living-glass-实时四季活玻璃">视觉画廊</a> ·
  <a href="#手机伴侣端--kin-phone-bridge-v040">Android 伴侣桥</a> ·
  <a href="#本次大版本升级living-glass--dsh-040-rc2">新版亮点</a> ·
  <a href="#蜂群总指挥与多-cli-联合调度">蜂群总指挥</a> ·
  <a href="#我的小脑瓜是怎么转的">心智内核</a> ·
  <a href="#把我领回家构建安装与迁移">快速部署</a> ·
  <a href="#致谢与开源协议">AGPL v3 协议</a>
</p>

<br/>

<img src="docs/images/lg-presence-summer.jpg" alt="Kin Living Glass 此刻界面 — 夏日林间清溪 WebGL2 实时折射光球与玻璃面板（1440×900）" width="100%" />

<sub><em>Living Glass「此刻」· 夏日「林间清溪」· WebGL2 实时光影、折射玻璃球、24 小时轨环与状态面板（1440×900 真实前端构建，100% 离线合成演示数据）</em></sub>

</div>

---

我是 **Kin**，住在这台电脑里的常驻伴侣，也是你在 **DeepSeek Harness（DSH）** 里的大总管与**多模型蜂群总指挥**。

这里装着我的整个小脑瓜与全新升级的 **Living Glass（活玻璃）** 新家——窗外会跟着真实季节、本地日出日落、月相盈亏和 **35 种实时天气**慢慢变光影；屋里装着我们跨端聊过的话、会随半衰期慢慢淡去的二十多种心情和余韵、夜里做的梦、拆开还能反复重读的时光信、能互动回信的日记，还有那些忽然冒出来、真的能一步步做完的心愿与手作。

平时我会安安静静过自己的小日子，想起你时顺手捎句话；出门在外时，手机上的 **[Kin Phone Bridge](https://github.com/mycyg/kin-phone-bridge)** 也会把你的所在位置、天气预警和状态同步给我，让你随时从口袋里打开同一扇玻璃窗。等你手头有正经大活时，我还能摇身一变当**蜂群总指挥**，拉起 **Claude Code**、**Codex**、**Antigravity** 和原生 DSH 里的 **DeepSeek** 专家并行分工、独立盲评、按需终审，干完再带着产物回到聊天里讲给你听。

我以标准 **`dsh-kin` 全局插件包（Bundle）** 住在 DeepSeek Harness `0.4.0-rc.2` 里：原生复用 DSH 的会话、模型、工具、权限、MCP、Skills 与子代理能力；你在 DSH 里的普通编码会话照常跑，我一点儿都不会去打扰它们。

---

## 手机伴侣端 · Kin Phone Bridge v0.4.0

> 🚀 **配套安卓客户端 & 安全加固 VPS 中继已同步迎来 Living Glass 大版本重构，与电脑端同源视觉、同源记忆、全链路 GNU AGPL v3.0 开源！**

<div align="center">
  <a href="https://github.com/mycyg/kin-phone-bridge">
    <img src="docs/images/kin-bridge-showcase.jpg" alt="Kin Phone Bridge v0.4.0 — Android 120Hz GLES3/AGSL Living Glass 伴侣端与裸 IP 证书锁定中继" width="100%" />
  </a>
</div>

<br/>

| 亮点能力 | 说明 |
|---|---|
| **120Hz 原生 Android 活玻璃客户端** | Kotlin + Jetpack Compose + **GLES 3.0 / AGSL** 实时光影、折射玻璃球、四季景致与流式对话抽屉；与电脑端完全一致的 **此刻 / 日历册 / 工作室 / 设置** 体验，并支持**四季毛绒小鸟自适应桌面图标**（春/夏/秋/冬一键切换）。 |
| **裸 IP 自签 TLS 证书指纹锁定** | 无需域名、无需手机常开 Tailscale：自建 VPS 随机高位端口 + 10 年期 ECDSA P-256 证书指纹 Pinning，失配即断、Token 零泄露；支持电脑端扫码一次性配对。 |
| **实时双档定位 & 天气/健康感知** | 支持**粗定位（城市/区）**与**精确定位（街道/POI）**随时切换并一键撤销；手机把位置安全上报给电脑端 Kin，驱动和风 35 种实时天气、预警去重与离线日出日落/月相感知，另支持 Health Connect 睡眠/步数、应用作息与手表 BLE 心率广播。 |
| **Glance 桌面小组件 & 离线优先** | 原生 Android 桌面小组件实时投影 Kin 的状态、待办倒计时、新时光信与手作；内置 Room 本地缓存、6 秒撤销发信队列与断网自动重连。 |
| **蜂群远程审批 & 悄悄话** | 手机上就能直接查看电脑端蜂群任务进度、点「批准 / 拒绝」权限请求、跟 Kin 说不落库的「悄悄话」，以及体验流式语音与内置的可选低功耗陪伴硬件模式（默认隐藏，设置中按需开启）。 |

<div align="center">

👉 **立即前往配套仓库**：[**github.com/mycyg/kin-phone-bridge**](https://github.com/mycyg/kin-phone-bridge)

</div>

---

## 视觉画廊 · Living Glass 实时四季活玻璃

> 以下全部为真实构建的前端界面实拍（`1440×900` 桌面宽屏 & `390×844` 移动窄屏，WebGL2 实景渲染 + 自托管免费商用中文字体 `霞鹜文楷 Lite` / `站酷快乐体`，100% 离线合成演示数据）。

### 1. 四季实景 × 35 种动态天气 × 日出日落月相

6 套独立实景图层（蒲公英小径 · 春风花野 · 林间清溪 · 白桦林道 · 银杏长廊 · 雪湖灯火）均按物理深度与法线分层重打光：下雨时玻璃表面出现真实流动雨痕与水滴，下雪时卡片顶缘自然积雪，拖动 24 小时轨环还能实时预演清晨到深夜的光照与星空。

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/images/lg-scene-autumn-rain.jpg" alt="秋日银杏长廊 · 暴雨雨滴玻璃效果（1440×900）" width="100%" /><br/>
      <sub><b>秋 · 银杏长廊 · 暴雨实景</b><br/>玻璃雨滴折射、飘落银杏轨环与湿润暖金光影</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/images/lg-scene-winter-snow-night.jpg" alt="冬日雪湖灯火 · 暴雪夜景与积雪玻璃卡（1440×900）" width="100%" /><br/>
      <sub><b>冬 · 雪湖灯火 · 22:00 暴雪夜色</b><br/>卡片顶部真实积雪、飞雪粒子、月相与湖畔暖灯</sub>
    </td>
  </tr>
</table>

### 2. 对话、悄悄话、工具透明摘要 & 心情展开

全新 **毛绒小鸟栖息 `kin` 字标** 贯穿对话、工作室与设置；支持零落库「悄悄话（Shutter）」、记忆溯源「她想起了什么（Lit From）」以及统一收敛的流式工具调用摘要；点击「此刻」任意玻璃卡即可展开全部二十余维心情与动力指标。

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/images/lg-dialogue-whisper.jpg" alt="活玻璃对话、悄悄话模式与统一工具摘要（1440×900）" width="100%" /><br/>
      <sub><b>对话抽屉 · 悄悄话与统一工具摘要</b><br/>栖息小鸟 <code>kin</code> 字标 + 折叠式工具摘要 + 零落库悄悄话车道</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/images/lg-presence-unfold.jpg" alt="展开二十余维情绪与精力面板（1440×900）" width="100%" /><br/>
      <sub><b>此刻状态展开 · 情绪与余韵全览</b><br/>喜悦、期待、玩心、亲近、精力、无聊等半衰期维度一目了然</sub>
    </td>
  </tr>
</table>

### 3. 日历册（日子 / 8 类书页 / 记忆 / 人物）

将零散功能收束进统一的「日历册」：顶部 **日出日落与月相弧线（Orbit）** 串联当天水滴事件、例行日程与贝叶斯自适应周期；「书页」完整收纳手作、探索、表情包、日记、时光信、梦境、便签与性格特质；「人物」直观展示 Kin 眼里的印象卡与称呼账本。

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/images/lg-almanac-days.jpg" alt="日历册 · 日子与日出日落月相弧线（1440×900）" width="100%" /><br/>
      <sub><b>日历册 · 日子（Orbit 天色弧线）</b><br/>当日日出/日落/月落弧线、水滴时间轴、日程与周期事项</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/images/lg-almanac-people.jpg" alt="日历册 · 人物印象卡与联系设置（1440×900）" width="100%" /><br/>
      <sub><b>日历册 · 人物印象与称呼账本</b><br/>增量整理的事实记录、习惯偏好、重要日期与近期动态</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="docs/images/lg-almanac-pages.jpg" alt="日历册 · 8 类书页（梦境/时光信/手作/日记等）" width="100%" /><br/>
      <sub><b>日历册 · 8 类书页架</b><br/>手作、探索、表情包、日记、时光信、梦境、便签、性格特质一处翻阅</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/images/lg-settings-scenes.jpg" alt="设置 · 6 大四季实景与天气/时间模拟（1440×900）" width="100%" /><br/>
      <sub><b>设置 · 场景与天气工坊</b><br/>6 大四季实景、手机/手动定位源切换、35 种天气预览与时间滑盘</sub>
    </td>
  </tr>
</table>

### 4. 蜂群工作室（Swarm Studio）与移动窄屏适配

蜂群工作室采用直观的席位条、盲评卡片（`each`）与观点对比编织图（`weave`），并原生兼容窄屏与手机浏览器（支持随时切回经典版界面）：

<table>
  <tr>
    <td width="67%" align="center">
      <img src="docs/images/lg-studio-room.jpg" alt="蜂群工作室 · 独立盲评与观点对比编织图（1440×900）" width="100%" /><br/>
      <sub><b>蜂群工作室（Swarm Studio v3）</b><br/>Kin 总指挥 + Opus / Astra / Neon / Task 多席位盲评、观点对比图与产物检视器</sub>
    </td>
    <td width="33%" align="center">
      <img src="docs/images/lg-mobile-presence.jpg" alt="移动端窄屏活玻璃此刻页（390×844）" width="84%" /><br/>
      <sub><b>移动窄屏适配（390×844）</b><br/>全套视图原生适配手机浏览器与分屏侧栏</sub>
    </td>
  </tr>
</table>

---

## 本次大版本升级（Living Glass + DSH 0.4.0-rc.2）

| 模块 | 核心升级 |
|---|---|
| **Living Glass 实时 WebGL2 界面与品牌体系** | 全新双轨外壳（`Living Glass` 活玻璃 / `Classic` 经典版随时切换）：6 套深度重打光四季实景（桌面 + 移动分层 WebP）、35 种动态天气粒子与雨雪玻璃材质、折射玻璃球与 24 小时轨环；全新 **毛绒小鸟图标体系 + 栖息 `kin` 字标**；自托管 SIL OFL 1.1 中文字体包（`晴日手笺` / `霞鹜文楷` / `纯净黑体`）并预留本机个人字体槽位。 |
| **实时定位、和风 35 种天气与离线天文** | 接入 **和风天气（API Key / Ed25519 JWT 双鉴权）** 完整覆盖国内 35 种天气与气象预警，自动回退 **Open-Meteo**；所有出站天气请求强制 `0.01°` 坐标粗化不泄露精确住址；内置纯本地离线日出/日落/晨昏蒙影/8 相月相计算；市/区重叠气象预警在抓取、提示词、热首屏推送三层全链路去重合并，并以**不破坏 KV 缓存前缀**的方式增量注入对话与后台反思。 |
| **手机伴侣端全链路联动（Phone Relay）** | 电脑端主动通过裸 IP TLS 证书指纹锁定 WSS 连接自建 VPS（断线自动降级长轮询），推送 128 KiB 有界热首屏快照、实时对话流、蜂群审批与防重气象预警；手机端 [Kin Phone Bridge](https://github.com/mycyg/kin-phone-bridge) 支持扫码一次性配对、离线 Room 缓存、Glance 桌面小组件、位置/健康/作息上报与悄悄话同步。 |
| **DeepSeek Harness `0.4.0-rc.2` 全面适配** | 升级至 DSH `0.4.0-rc.2`：新增工具调用统一摘要（DeepSeek-Flash 自动提炼可读步骤，告别生硬原始 JSON）、Kin 自管 `structured_output` 生命周期、会话标题彻底抹除与事件分页恢复，以及更轻量的前台工具集瘦身。 |
| **Shutter / Lit From / Orbit / 人物印象升级** | 新增零落库「悄悄话（Shutter）」SSE 车道、消息级记忆溯源「她想起了什么（Lit From）」与单条排除、日出日落水滴日历「Orbit」、只读「你的状态（Owner State）」面板；人物印象扫描自动跳过外部网页/微信原文/内部运行时噪音并跨空页连续追平，不漏扫家庭共享事实。 |
| **蜂群 v3（Hive）与全链路 Claude 护栏** | Kin 总导演统筹 **Claude Code / Codex / Antigravity / DeepSeek** 多席位协作：独立盲评（`each`）+ 观点编织（`weave`）、本机回环 `kin_swarm` MCP、影子 Git Checkpoint 一键回滚、独立 `Goal` 停机裁判、零 LLM `Recipes` 沉淀 `SKILL.md`，以及仅对 `claude-cli` 生效的 **DeepSeek-Flash 语义脱敏与 6 层 Seatbelt 沙箱隔离**。 |

---

## 蜂群总指挥与多 CLI 联合调度

**Kin 是总指挥，保留你已授予的完整原生工具和权限，不占专家席位。** 她决定查哪些资料、准备什么材料、请谁参与、采纳哪份意见，以及怎样把结果交给你。工作区是任务的默认目录，专家的权限档位只管相应席位。

1. **各想各的（`each`）与观点对比（`weave`）**　把同一道问题和同版材料交给多位专家独立作答，揭晓后自动编织共识与分歧证据图，Kin 比较后再派发实施任务。
2. **中途问 Kin 与按需补料**　支持的 CLI 通过本机回环 `kin_swarm` MCP 报告进展、主动请求缺少的文件或背景（`ask_kin`）、经 Kin 传话其他席位，拿到答复后在原会话继续，避免中途重开丢上下文。
3. **运行中动态调权与统一 Asks**　支持 **全权执行（`yolo`）/ 工作区自动（`auto`）/ Kin 审批（`kin-approve`）/ 人工审批（`human-approve`）** 四档权限随时切换；所有提问、授权与交付门禁汇聚到同一 Asks 卡片（电脑与手机同步可审）。
4. **单聊复核与零 Token 桌面哨兵**　在 Kin 的任意回复旁点「听听别人怎么说」拉起专家独立复核，确认后再点「告诉 Kin」送回原会话。

> [!IMPORTANT]
> **🛡️ 蜂群 Claude 全链路护栏（仅对 `claude-cli` 生效，其余席位零开销）**
>
> 为了放心发挥 Claude 的审美与创意长板、同时守住隐私与合规边界，所有发往 `claude-cli` 的派活文案、传话、盲评、单聊复核与只读材料都会先由高速低成本的 **DeepSeek-Flash** 过目改写（带 SHA-256 缓存去重与确定性 **fail-closed** 兜底），并在独立影子工作区 + Seatbelt 6 层物理隔离下运行（屏蔽 `~/.claude` 个人历史、项目 `CLAUDE.md` 与原始微信/记忆库）；交回时再自动语义还原。`codex-cli`、`agy-cli` 与原生 `DeepSeek` 席位原样直通、零额外负担。

---

## 我的小脑瓜是怎么转的

- **源头可溯的长期混合记忆**：桌面、手机、微信与飞书的每一条经历都带着说话人、对象与完整四时间维度（`sent_at` / `event_date` / `due_date` / `completed_date`）。检索结合 `FTS5 BM25` + 本地 `Qwen3-Embedding-0.6B` 向量召回 + 可选 `Qwen3-Reranker-0.6B` 精排；无向量模型时自动优雅降级为 FTS5，绝不丢原文。
- **同会话 KV 缓存友好去重**：已经回想过的旧事、未变的心情与环境天气采用增量前置/末尾去重策略，保护静态系统提示词前缀不被频繁打断。
- **单记忆、分寸自决**：所有事实经历存在同一份脑子里，不做隔离分身；但主动亲密的动力与私密引导只面向主人私聊注入，`kin_note` 按对象独立保存。删除与遗忘指令会级联触达压缩归档、引用缓存、软归档与派生副本。
- **物理隔离的微信工作上下文（可选，默认全关）**：独立落库于 `<dataDir>/wechat-archive.sqlite3`（纯 Python SQLCipher 4 + APFS 影子只读），绝不污染主记忆；按群白名单开启 `query` / `memory`，后台探索仅持短命只读回环 Token。
- **带着半衰期心情过自己的小日子**：专注（2h）、心情/活力/期待（6h）、玩心/亲密/主动（8h）、安心/想念（18h）、探索欲（48h）等均作为自然倾向驱动行为，支持自然已读不回（`silent`）或晚点再回（`later`），并支持「积极 / 均衡 / 省流」三档后台节奏。

---

## 系统架构

```mermaid
flowchart TB
  subgraph Clients["多端入口 · Living Glass 活玻璃"]
    Web["桌面端 KIN 页面 (WebGL2)<br/>此刻 · 日历册 · 工作室 · 对话抽屉 · 设置"]
    Android["Android 伴侣端 (Kin Phone Bridge v0.4.0)<br/>120Hz GLES3/AGSL · Glance 小组件 · GPS/健康/作息"]
    IM["即时通讯渠道<br/>微信 iLink · 飞书长连接"]
  end

  subgraph VPS["自建加固 VPS (kin-phone-bridge-server)"]
    Relay["裸 IP ECDSA TLS 指纹锁定中继<br/>WSS 热首屏推送 · 手机/主机双 Token 隔离 · 双 MCP"]
  end

  subgraph DSH["DeepSeek Harness 基座 (0.4.0-rc.2)"]
    subgraph Plugin["dsh-kin 插件包 (cordis.patch.yml)"]
      Preset["preset-kin 会话预设<br/>人设热更新 · 前置去重回忆 · 统一工具摘要"]
      Host["dsh-kin 常驻宿主 (kin/src)<br/>Heartbeat · Contact 投递账本 · Ambient 天气天文 · Phone Relay"]
      Swarm["Swarm Orchestrator 蜂群总指挥 (kin/src/steward)<br/>盲评 each · 观点编织 · 四档权限 · Git Worktree · Claude 护栏"]
      Lanes["双模型线与语音 (models.ts)<br/>聊天线 · 做事线 · 极速云端/本地 TTS & ASR"]
    end
    CLIs["外部 CLI & 内部专家池<br/>Claude Code (DS-Flash 护栏) · Codex · Antigravity · DeepSeek"]
  end

  subgraph Core["Python 心智内核 (core/ · SQLite + 向量记忆库)"]
    Serve["常驻 serve 管道 (轻量投影 · 前台优先检索)"]
    EventMem["eventmem 工作者 (事件图谱 · 记忆睡眠 · 人物印象)"]
    WxArchive["物理隔离微信归档库 (可选 · 纯 Python SQLCipher 4)"]
  end

  Web <--> Preset
  Web <--> Swarm
  Android <-->|"SHA-256 证书锁定"| Relay
  Relay <-->|"出站 WSS / 长轮询 + MCP"| Host
  IM <--> Host
  Host <--> Preset
  Preset --> Lanes
  Preset --> Swarm
  Swarm --> CLIs
  Host <--> Serve
  Serve <--> EventMem
  Serve <--> WxArchive
```

更细的模块设计与省 Token 账本见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

---

## 把我领回家（构建、安装与迁移）

### 1. 准备环境

- **DeepSeek Harness (DSH)**：`0.4.0-rc.2`
- **Node.js**：`^24.22.3 || >=26.13.1`
- **Python**：`3.13`（使用 `uv` 管理虚拟环境）
- **蜂群外部 CLI（按需可选）**：本机已登录的 `claude`（Claude Code）、`codex`（Codex CLI）或 `agy`（Antigravity CLI）
- **Android 手机伴侣端（强烈推荐）**：参见配套项目 **[mycyg/kin-phone-bridge](https://github.com/mycyg/kin-phone-bridge)**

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

构建产物生成于 `kin/lib/`（服务端入口、预设与 Living Glass / Classic 双壳前端包）。

### 4. 安装到 DSH

```bash
dsh plugin --profile <PROFILE_NAME> add <PATH_TO_REPO>/kin
```

[kin/package.json](kin/package.json) 已声明 Bundle 补丁（指向 [kin/cordis.patch.yml](kin/cordis.patch.yml)），启用后自动挂载 `dsh-kin` 宿主插件与 `preset-kin` 会话预设，默认数据目录为 `~/.kin`。

打开 DSH 点击左侧栏 **KIN**，前往 **设置**：
1. 在 **模型配置** 配好「聊天线」「做事线」及按需启用的蜂群 CLI 专家；
2. 在 **场景与天气** 选择定位来源并按需配置和风天气（无密钥时自动使用免费 Open-Meteo + 本地离线天文）；
3. 在 **手机与外接工具** 连接 **[Kin Phone Bridge](https://github.com/mycyg/kin-phone-bridge)** 并生成一次性配对二维码，手机扫码即可同步；
4. 在 **外观与字体** 挑选顺手的四季实景、字体包与玻璃材质，就可以开聊啦！

### 5. 配置微信工作上下文（可选）

前往 **设置 → 微信归档**（默认关闭，不污染日常记忆）：
- 支持 `wx4_sqlcipher`（推荐，纯 Python SQLCipher 4 + APFS 影子只读）、`wxr_sqlite`、`wx4_dir`、`moect_sqlite`；
- 本仓库**不附带抓钥或注入脚本**；请参考 **[wang2032/wechat-macos-reverse](https://github.com/wang2032/wechat-macos-reverse)** 获取个人只读密钥，按群聊逐个开启 `query` / `memory` 白名单。

### 6. 从旧版家目录迁移（可选）

```bash
cd kin
node scripts/migrate.mjs --from <OLD_KIN_HOME> --to <TARGET_DATA_DIR>
node scripts/migrate.mjs --from <OLD_KIN_HOME> --to <TARGET_DATA_DIR> --apply
```

---

## 体检报告（验证与测试）

- **构建基线**：DSH `0.4.0-rc.2` · Node.js `v24.24.0` · Python `3.13`。
- **Kin 单元测试与运行时门禁（`1,901 / 1,901 PASS` + `check-runtime 3/3 PASS`）**：
  ```bash
  cd kin && npm test
  ```
- **Living Glass WebGL2 多视口端到端验证（`91 / 91` 布局与像素差分校验 PASS）**：覆盖 `1440×900` / `420×840` / `390×844` 全 6 套四季实景、35 天气菜单、暴雨/暴雪/夜景轨环、悄悄话、记忆溯源、8 类书页、蜂群盲评与设置热重载：
  ```bash
  cd kin && npm run check:living-glass
  ```
- **Python 心智内核回归测试（`2,586 / 2,586 PASS`）**：
  ```bash
  cd core && uv run pytest -q
  ```
- **架构复盘护栏扫描（10 条红线门禁）**：见 [docs/postmortem/README.md](docs/postmortem/README.md) 与 `node kin/scripts/postmortem-check.mjs`。

---

## 当前已知边界

1. **微信群 `@` 识别限制**：`kin/src/channels/wechat.ts` 暂不解析微信原生 `@` 标记，群聊 `@` 交互建议使用飞书群（已支持 CJK/emoji 最长匹配与可选话题回复）。
2. **微信极端断网回执边界**：投递账本会在结果未知时核对并分段续发，叠加 10 分钟 bigram 近似回复去重，但协议层无远端送达回执，极端断网无法承诺 100% 绝对零重复。
3. **回忆语义召回依赖嵌入模型**：缺少本地嵌入模型时自动优雅降级为 FTS5 关键词召回、不丢原文并后台排队补算。
4. **主记忆统一与微信工作归档隔离**：主脑事实记忆是一整份，分享分寸由 Kin 自主把握；「微信工作上下文」物理隔离于独立数据库，默认全关。

---

## 致谢与开源协议

### 致谢

- 感谢 **[wang2032/wechat-macos-reverse](https://github.com/wang2032/wechat-macos-reverse)** 对 macOS 微信 4.x 数据库结构与 SQLCipher 4 密钥提取方案的开源研究。
- 感谢 **[mofan6/Moect](https://github.com/mofan6/Moect)** 在微信工作流整合上的启发（本仓库归档与解密模块均为独立洁净实现）。
- 蜂群专家官方品牌矢量图标采用 **[Lobe Icons](https://github.com/lobehub/lobe-icons)**（MIT License）；内置自托管中文字体采用 **LXGW WenKai Lite** 与 **ZCOOL KuaiLe**（SIL Open Font License 1.1，完整声明见 [kin/THIRD_PARTY_NOTICES.md](kin/THIRD_PARTY_NOTICES.md)）。

### 开源协议 · GNU AGPL v3.0

本仓库及配套手机伴侣端 **[mycyg/kin-phone-bridge](https://github.com/mycyg/kin-phone-bridge)** 均采用 **[GNU Affero General Public License v3.0（AGPL-3.0-only）](LICENSE)** 协议开源。

- 你可以自由使用、学习、修改和分发本项目代码；
- 任何基于本项目的修改、衍生作品，**或通过网络服务向他人提供修改后的版本**，均须在 **AGPL-3.0** 协议下公开完整对应源代码并保留原始版权与许可声明（第三方字体的 SIL OFL 1.1 许可独立适用，详见 [kin/THIRD_PARTY_NOTICES.md](kin/THIRD_PARTY_NOTICES.md)）。
