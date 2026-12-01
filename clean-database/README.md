# 全新空开发数据库

memory.sqlite3 是从本交接清洁 Core 源码新建的 SQLite 数据库，不是从生产数据库复制、删行或脱敏得到。没有读取真实库，没有记忆、聊天、个人标识、账号或凭据。

- 133 张表，integrity_check=ok。
- 所有业务表为空；仅 meta 与 SQLite 全文索引内部表有初始化元数据。
- 包含当前 Core 的记忆、图、心跳/状态、计划、联系、上下文和可选功能静态 schema。
- schema.sql 可在空 SQLite 数据库中重建结构，已实际回放校验；不包含业务数据。
- DATABASE-VERIFICATION.json 记录每张表行数及检查结果。

结构来自候选 Core f05a9e0 的清洁源码。没有访问或比较生产旧版数据库，因此不声称与线上旧库逐表一致。Host 的文件状态、DSH 自身数据库、向量内容、模型缓存、真实人格和渠道绑定都不在此库中。空库尚未初始化角色状态，直接调用需要角色状态的接口时，应先用合成配置按项目正常入口初始化。

无需项目依赖就能打开 SQLite 或执行 schema.sql。通过 Core 程序使用它需 Python 3.13 及项目依赖。create-empty.py 是本次初始化脚本；从交接根目录执行 python clean-database/create-empty.py <一个含 core/src 的全新交接根目录>，只会创建不存在的 clean-database 子目录，拒绝覆盖现有库。脚本封禁网络，只初始化 schema。
