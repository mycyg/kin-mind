# Kin Postmortem & 回归护栏索引

本目录沉淀 Kin (`dsh-kin`) 在真实运行与演进中踩过的高危工程坑与不可回归的不变量，供后续人机协作开发改代码前快速核查（可配合 `node kin/scripts/postmortem-check.mjs` 扫描改动是否触碰历史雷区）。

> 所有条目遵守 [AGENTS.md](../../AGENTS.md) 公开仓库隐私红线：不含私人聊天原文、真实姓名、宿主机路径、邮箱、飞书 ID 或凭据。

| ID | 类别 | 核心护栏与根因教训 | 关联模块 |
|---|---|---|---|
| **PM-001** | 压缩失忆与硬事实膨胀 | 多轮上下文压缩若按整句判重，模型改写后会越滚越长；若不做代码级核查，单次提及的路径/ID/分支会被静默丢弃。必须预抽 `<identifiers>` + 按标识符原子判重 + 落盘无损归档并随 `forget()` 删除。 | `kin/src/compaction.ts`, `compaction-identifiers.ts`, `compaction-archive.ts`, `compaction-audit.ts` |
| **PM-002** | 工具截断虚假完整回执 | 外层裁剪工具输出后若保留原始 `complete: true` / `truncated: false`，模型会误以为读到了全文。任何裁剪层改变输出内容后必须同步翻转完整性布尔字段；渲染层统一剥离模型内部标记。 | `kin/src/compaction-markers.ts`, `kin/src/client/RichText.tsx` |
| **PM-003** | 删除必须触达所有派生副本 | 记忆/消息撤回若只清主表，压缩归档、微信引用缓存、四时间索引、记忆睡眠软归档、倒后镜本地引用会残留鬼影。每个新增派生存储必须挂接 `host.onForgot()` 与 Core `erasure.py`（支持 `write=False` 干跑）。 | `kin/src/index.ts`, `kin/src/contact/deliveries.ts`, `core/src/kin_mind/erasure.py` |
| **PM-004** | 微信 iLink `uint64` 精度与引用丢失 | iLink 的 `message_id` / `svrid` / `svr_id` 超过 `2^53` 会被裸 `JSON.parse` 四舍五入，导致 ID-only 引用永远匹配失败。必须在解析前对全部 uint64 ID 字段做无损字符串化，并维护双向持久化引用缓存（所有平台 ID 严禁透出传输层）。 | `kin/src/channels/wechat.ts`, `kin/src/channels/wechat-ref.ts` |
| **PM-005** | 中文 `@` 提及与重复回复风暴 | 英文空格词边界会漏判中文无空格 `@名字你看下`，emoji 变体符 `U+FE0F` 与前缀碰撞会误触发无关成员；后台续跑/自动跟进缺乏去重会发双气泡。须用最长匹配 + CJK 末字边界 + 10 分钟 bigram ≥ 70% 去重兜底。 | `kin/src/mentions.ts`, `kin/src/channels/feishu.ts`, `kin/src/contact/conversations.ts` |
| **PM-006** | 外部 CLI 断流、空口停步与裁判不可用烧钱 | 外部 CLI 遇到 `ECONNRESET`/`529` 断流不应丢弃 worktree，应按可重试/不可重试严格分流并带退避原会话续跑（`claude-cli` 保持中性英文）；做事线宣布下一步却未调工具需有限次催办；独立 `Goal` 裁判 `unavailable` 绝不可等同于 `not_met`。 | `kin/src/retry-budget.ts`, `kin/src/announced-next-step.ts`, `kin/src/steward/goal.ts`, `kin/src/steward/orchestrator.ts` |
| **PM-007** | Git Worktree 对象膨胀与脏目录误删 | 频繁对远分叉 worktree 执行 `git merge-tree --write-tree` 会爆 CPU 并向 `.git/objects` 狂写上万临时对象；自动清理带 `--force` 会毁掉未提交改动。必须改用只读 `diff-tree` + `merge-file -p --object-id` 缓存冲突证据，清理严格不带 `--force`，影子快照通过 `alternates` 与独立 `GIT_INDEX_FILE` 零侵入运行。 | `kin/src/steward/checkpoints.ts`, `kin/src/steward/worktree-hygiene.ts`, `kin/src/steward/worktree.ts` |
| **PM-008** | 无向量模型静默失忆与假完成时间 | 缺少本地嵌入模型绝不可跳过原文入库，也绝不可把跳过/失败轮次标成 `extracted`；计划/承诺绝不可写入 `completed_date`，且引文必须通过原文子串校验。 | `core/src/kin_mind/chronology.py`, `embed_resilience.py`, `memory_sleep.py` |
| **PM-009** | 前端快照覆写实时流与重连误触发完成 | 异步刷新直接覆写状态会吃掉正在流式吐字的回复；重连事件若复用裸 `generating: false` 会误触发完成副作用。必须坚持 merge-only `reconcileSnapshot`、`SendKey` 稳定身份与 `reason !== 'reset'` 门控。 | `kin/src/client/threadLedger.ts`, `kin/src/client/Chat.tsx` |
| **PM-010** | Claude CN 身份/路径防泄露与隔离边界 | 仅对 `claude-cli` 生效，绝不可让 Claude 直读本地真实记忆/微信库或项目级 `CLAUDE.md`，派活材料与续跑指令必须经 `claude-neutral.ts` 脱敏与 `claude-inputs` 物理隔离。 | `kin/src/steward/claude-neutral.ts`, `kin/src/steward/backends.ts` |
