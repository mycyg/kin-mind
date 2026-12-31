"""Populate an isolated bootDsh profile with synthetic Living Glass pages."""
import json
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

from eventmem.core import Engine
from eventmem.core.db import dumps
from eventmem.core.models import Scope, SourceInput
from kin_mind import drives, energy, person_impressions, sealed, traits
from kin_mind.memory import MemoryContinuity
from kin_mind.state import AffectiveEvent, DesireChange, Mind

data = Path(sys.argv[1])
config = json.loads((data / "mind-config.json").read_text())
root = Path(config["root"]).resolve()
assert root == data.resolve() / "db"
mind = Mind(Engine(root), Scope.model_validate(config["scope"]))
scope = mind.scope.key()
now = datetime.now(timezone.utc)
version = config["agent_version"]
MemoryContinuity(mind).configure({"sealed_entries": True, "person_impressions": True})


def source(kind, key, text, **metadata):
    return mind.engine.receive(SourceInput(namespace="kin-" + kind, key=key, scope=mind.scope,
                                          occurred_at=mind.clock(), text=text, metadata=metadata))["id"]


energy.configure(mind, {"enabled": True, "initial": 79})
drives.configure(mind, {"enabled": True, "boredom_initial": 31, "intimacy_initial": 47})
clock = mind.clock
for i, (topic, note, joy) in enumerate([("湖边", "在湖边等到第一班渡船。", 62), ("风铃", "风铃一响，窗边就有了夏天。", 86)]):
    at = (now - timedelta(minutes=90 - i * 75)).isoformat()
    mind.clock = lambda: at
    sid = source("reflection", f"lake-{i}", note, topic=topic)
    mind.record(AffectiveEvent(command_id=f"mood-{i}", agent_version=version, expected_revision=mind.read()["revision"],
                               evidence_ids=[sid], values={"joy": joy}, reason=note))
mind.clock = clock
source("dream", "cloud", "梦见月亮停在了渡船上。", basis="imagined", host_event="dream")
source("exploration", "echo", "山谷里的回声要走多远？", title="山谷里的回声", state="complete")
for kind, topic, text in [("explore", "云层", "想弄清湖上的云为什么会变色"), ("create", "风铃", "做一串玻璃风铃")]:
    mind.manage_desire(DesireChange(
        command_id="wish-" + kind, agent_version=version, expected_revision=mind.read()["revision"],
        evidence_ids=[sid], action="create", kind=kind, topic=topic, content=text, strength=78,
        expires_at=(now + timedelta(days=2)).isoformat(), completion=text, reason="湖边的灵感"))

tomorrow = (sealed.today(mind.clock()) + timedelta(days=1)).isoformat()
sealed.seal_letter(mind, "明天再去看湖吧。", tomorrow, "later")
opened = sealed.seal_letter(mind, "还记得码头的风铃吗？", tomorrow, "today")
for bucket, text in zip(person_impressions.BUCKETS, ["收集明信片", "喜欢清晨的湖", "初夏去过码头", "最近在画云"]):
    person_impressions.edit_item(mind, person_id="person:person_a", bucket=bucket, text=text)

at = mind.clock()
creation = data / "KIN/creations/lake/postcard.md"
creation.parent.mkdir(parents=True, exist_ok=True)
creation.write_text("# 湖边来信\n\n玻璃风铃留住了夏天。")
plan = dict(id="lake", revision=1, status="completed", goal="湖边来信", evidence=[], updated_at=at,
            steps=[dict(id="postcard", goal="画一张明信片", state="completed", actor="create", run_id="lake-run")])
result = dict(summary="一张写给夏天的明信片", verified=True,
              artifacts=[dict(relative="lake/postcard.md", path=str(creation), bytes=creation.stat().st_size)])
trait = dict(id="trait_lake", category="interests", slug="lake", key="lake", text="爱听雨落在湖面上的声音",
             status="candidate", revision=1, basis="self_preference", updated_at=at, created_at=at,
             evidence=[dict(source_id=sid, record_id=mind.engine.source(sid)["record_ids"][0])],
             observation_refs=[], owner_sources=[], text_evidence_ids=[sid])
with mind.engine.db.connect(write=True) as conn:
    conn.executescript(traits.SCHEMA)
    conn.execute("INSERT INTO mind_traits VALUES(?,?,?,?,?,?,?)",
                 (trait["id"], scope, "interests", "candidate", 1, at, dumps(trait)))
    conn.execute("UPDATE mind_sealed_entries SET unlock_at=? WHERE id=?", (sealed.today(at).isoformat(), opened["id"]))
    conn.execute("INSERT INTO mind_plans VALUES(?,?,?,?,?,?,?)", ("lake", scope, 1, "completed", None, at, dumps(plan)))
    conn.execute("INSERT INTO mind_plan_runs VALUES(?,?,?,?,?,?,0,'owner',0,?)",
                 ("lake-run", scope, "lake", "postcard", "create", "completed", dumps(dict(result=result, finished_at=at))))
sealed.open_due(mind)
assert {row["state"] for row in sealed.entries(mind)["items"]} == {"sealed", "opened"}
