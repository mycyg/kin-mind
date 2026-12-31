from __future__ import annotations

from typing import Literal

from mcp.server.fastmcp import FastMCP
from mcp.server.transport_security import TransportSecuritySettings

from .contact_tasks import ContactTaskInput, ContactTasks
from .models import (
    ModelMaintenance,
    RecallQuery,
    RecallRequest,
    RevisionInput,
    ScheduleInput,
    Scope,
    SourceInput,
)
from .self_knowledge import AssessmentInput, ClaimInput, PredictionInput, SelfKnowledge


DEFAULT_INSTRUCTIONS = "KIN 的统一经历记忆。结果保留人物、来源与时间；按需要沿引用读取原文。"


def create_mcp(engine, *, instructions=DEFAULT_INSTRUCTIONS):
    from .prompts import mcp_instructions
    server = FastMCP(
        "Kin Mind",
        instructions=mcp_instructions(instructions, engine.db.root),
        streamable_http_path="/",
        stateless_http=True,
        json_response=True,
        transport_security=TransportSecuritySettings(
            enable_dns_rebinding_protection=True,
            allowed_hosts=["127.0.0.1:*", "localhost:*", "[::1]:*", "testserver"],
            allowed_origins=[
                "http://127.0.0.1:*",
                "http://localhost:*",
                "http://[::1]:*",
            ],
        ),
    )
    from kin_mind.mcp import register_mind_tools

    register_mind_tools(server, engine)

    @server.tool()
    def recall_memory(request: RecallQuery) -> dict:
        """按问题召回当前作用域的记忆，返回来源引用与原文读取入口；按当前上下文需要选择 budget。"""
        # The tool's request has no purpose field: what a chat model recalls is experience.
        # `history` reaches earlier states of it, never role configuration or self-claims.
        return engine.recall(RecallRequest(**request.model_dump(exclude_unset=True)))

    @server.tool()
    def read_memory(
        record_id: str,
        known_at: str | None = None,
        offset: int = 0,
        length: int = 12000,
        budget: int = 4000,
        session: str | None = None,
    ) -> dict:
        """读取一段记忆原文，沿原来源分页，并参与宿主上下文计量。"""
        from .reading import read_segment

        return read_segment(
            engine,
            record_id,
            known_at=known_at,
            offset=offset,
            length=length,
            budget=budget,
            session=session,
        )

    @server.tool()
    def receive_source(source: SourceInput) -> dict:
        """持久接收明确提供的来源，相同来源 key 重试不重复创建。"""
        return engine.receive(source)

    @server.tool()
    def record_self_claim(scope: Scope, claim: ClaimInput) -> dict:
        """保存带版本的人格声明或尚未验证的行为假设，并保留 evidence_ids。人格声明需要明确来源；假设不会因重复或分数变为已验证。只替换相同 aspect、context、basis 的旧项，带上原 id、revision，使用稳定 command_id。"""
        return SelfKnowledge(engine, scope).claim(claim)

    @server.tool()
    def predict_self_behavior(scope: Scope, prediction: PredictionInput) -> dict:
        """在结果出现前记录可观察行为的概率，注明具体情境和已知资料。可选的通用智能体概率须针对相同情境与信息。当前声明绑定配置版本；修订后的预测不参与原预测评分。"""
        return SelfKnowledge(engine, scope).predict(prediction)

    @server.tool()
    def assess_self_prediction(scope: Scope, assessment: AssessmentInput) -> dict:
        """用后来的用户或操作证据记录结果，未确定时用 null。解释保留推断性质；工具不能独立证明报告或意识。先读已有评估，再更正，避免重复创建。"""
        return SelfKnowledge(engine, scope).assess(assessment)

    @server.tool()
    def read_self_knowledge(
        scope: Scope, agent_version: str | None = None, history: bool = False,
        aspect: str | None = None, context: str | None = None,
        limit: int = 50, budget: int = 2000,
    ) -> dict:
        """读取有性质标记的自我声明和行为核验。当前视图填写实际 agent_version，按问题筛选 aspect/context；history 保留旧视图。budget 只约束正文，不含 JSON 封装。Brier 仅汇总返回的评估，区分版本并去重重叠来源，不作为独立验证。"""
        return SelfKnowledge(engine, scope).view(
            agent_version=agent_version, history=history, aspect=aspect,
            context=context, limit=limit, budget=budget,
        )

    @server.tool()
    def source_evidence(source_id: str, cursor: str = "") -> dict:
        """读取来源和附件位置，附件正文通过经认证的 HTTP 读取入口访问。"""
        return engine.source(source_id, cursor=cursor)

    @server.tool()
    def submit_correction(record_id: str, change: RevisionInput) -> dict:
        """依据用户更正更新资料，提供 expected_revision 和稳定 command_id。"""
        return engine.revise(record_id, change)

    @server.tool()
    def memory_history(record_id: str, cursor: int = 2147483647) -> dict:
        """查看修订历史与每次变化缘由。"""
        rows = engine.history(record_id, cursor, 21)
        for row in rows:
            content = row["data"]["content"]
            row["data"].update(content=content[:4000], content_length=len(content))
        return {
            "items": rows[:20],
            "cursor": rows[19]["revision"] if len(rows) > 20 else None,
        }

    @server.tool()
    def session_boundary(request: dict) -> dict:
        """开始、保存检查点、压缩或结束会话；检查点分别保留已确认与未验证状态。"""
        from .api import SessionBoundary, boundary

        return boundary(engine, SessionBoundary.model_validate(request))

    @server.tool()
    def browse_topics(scope: Scope, family_id: str | None = None, compact: bool = False) -> dict:
        """按页读取话题族、叙事卷册和图谱背景。"""
        from .organize import Organizer

        if compact and not family_id:
            with engine.db.connect() as conn:
                rows = conn.execute(
                    "SELECT id,kind,json_extract(data,'$.title'),json_array_length(data,'$.members'),"
                    "coalesce(json_extract(data,'$.updated_at'),json_extract(data,'$.generated_at')) "
                    "FROM families WHERE scope=? AND json_valid(data) ORDER BY id", (scope.key(),))
                return {"items": [dict(id=i, kind=k, title=t, member_count=n, updated_at=at)
                                  for i, k, t, n, at in rows]}
        return (
            Organizer(engine).graph(scope, family_id)
            if family_id
            else {"items": Organizer(engine).list(scope)}
        )

    @server.tool()
    def request_maintenance(kind: ModelMaintenance, scope: Scope, command_id: str) -> dict:
        """排入作用域内的增量整理（organize）或 diary、summary、portrait、self_narrative、prediction。索引重建与向量维护只由运维执行。"""
        return {
            "id": engine.enqueue(kind, {"scope": scope.model_dump()}, command_id),
            "status": "pending",
        }

    @server.tool()
    def schedule_contact(request: ScheduleInput) -> dict:
        """安排联系建议，实际发送按当前联系偏好与授权执行。"""
        from .scheduler import Scheduler

        return Scheduler(engine).schedule(request)

    @server.tool()
    def create_contact_task(scope: Scope, task: ContactTaskInput) -> dict:
        """在已有作用域联系策略内创建有来源的提醒。使用稳定 command_id 和含时区的 due_at；text 是到时发送的正文，basis 保留对话缘由。提醒建好后会交由后台定时发送。"""
        return ContactTasks(engine, scope, [task.policy_id]).create(task)

    @server.tool()
    def list_contact_tasks(
        scope: Scope, policy_ids: list[str], limit: int = 30
    ) -> dict:
        """读取作用域与所选策略中的任务、当前修订和近期投递状态及其含义，每页最多 100 项：未结束的在前，按到期时间先后。发送只以 sent 回执确认。"""
        return ContactTasks(engine, scope, policy_ids).list(limit)

    @server.tool()
    def manage_contact_task(
        scope: Scope,
        policy_ids: list[str],
        task_id: str,
        expected_revision: int,
        action: Literal["cancel", "pause", "resume", "snooze", "confirm"],
        due_at: str | None = None,
    ) -> dict:
        """使用当前 revision 修改作用域任务；snooze 需要带时区的 due_at，修订冲突后重新读取。confirm 只按已配置策略批准建议，不越过投递设置，也不表示已发送。cancel/pause/resume/snooze 返回其停止的待投递项：canceled 表示未发送，possibly_sent 且 reconciliation_required 表示可能已发出，需核对原编号，无法撤回既有外部效果。"""
        return ContactTasks(engine, scope, policy_ids).manage(
            task_id, expected_revision, action, due_at
        )

    @server.tool()
    def memory_status() -> dict:
        """查看积压、索引新鲜度、模型用量与近期召回耗时。"""
        return engine.overview()

    @server.tool()
    def delete_memory(object_id: str) -> dict:
        """永久删除明确选定的记忆或来源及其衍生记录。"""
        return engine.delete(object_id)

    # Every tool's answer reaches a model: its evidence references as their trace, a source it
    # shows without its metadata, a root record without its copy of that metadata (the owner's
    # decision, 2026-09-28; kin_mind.model_view).
    from kin_mind.model_view import guard_tools

    return guard_tools(server, engine)
