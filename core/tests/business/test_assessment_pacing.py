"""Assessment pacing: no hourly cap holds a fresh assessment back, the stored action deadline is the
only quiet-review clock, and the rows an outage set aside go back by themselves once an appraisal
commits again."""
import json
import time
from datetime import timedelta

from kin_mind.appraisal import MAX_TRANSIENT_FAILURES, Appraisals
from kin_mind.recovery import AUTO_RESUMES
from test_main_session_review import native_provider
from test_initiative import world

pytest_plugins = ('test_kin_mind',)

COMPLETE = {'state': 'complete', 'result': {'reason': '想起一件小事。', 'values': {'curiosity': 70}},
            'receipt': {'native_turn_id': 'turn', 'model': 'gpt-6-astra', 'provider': 'custom', 'reasoning': 'medium',
                        'usage': {'input_tokens': 100, 'output_tokens': 10}}}
FAILED = {'state': 'waiting', 'reason': 'fork-failed', 'model_invoked': True, 'started': True,
          'receipt': {'model': 'gpt-6-astra', 'native_turn_id': 't', 'fork_thread_id': 'f', 'usage': None}}


def due_now(mind, job_id):
    with mind.engine.db.connect(write=True) as conn:
        conn.execute("UPDATE mind_appraisals SET available=0 WHERE id=?", (job_id,))


def available(mind, job_id):
    with mind.engine.db.connect() as conn:
        return conn.execute("SELECT available FROM mind_appraisals WHERE id=?", (job_id,)).fetchone()[0]


def state_of(mind, job_id):
    with mind.engine.db.connect() as conn:
        row = conn.execute("SELECT state,data FROM mind_appraisals WHERE id=?", (job_id,)).fetchone()
    return row['state'], json.loads(row['data'])


def set_aside(mind, jobs, job_id):
    for _ in range(MAX_TRANSIENT_FAILURES + 1):
        due_now(mind, job_id)
        jobs.run_one(native_provider(mind, lambda request: FAILED))
    assert state_of(mind, job_id)[0] == 'needs-repair'


def test_rows_an_outage_set_aside_go_back_after_the_next_commit_a_bounded_number_of_times(setup):
    mind, source, _ = setup
    jobs = Appraisals(mind)
    outage = jobs.enqueue([source('during-outage')], 'synthetic-v1')['id']
    set_aside(mind, jobs, outage)
    for round_ in range(AUTO_RESUMES + 1):
        fresh = jobs.enqueue([source('after-outage-%d' % round_)], 'synthetic-v1')['id']
        due_now(mind, fresh)
        assert jobs.run_one(native_provider(mind, lambda request: COMPLETE), job_id=fresh)['state'] == 'complete'
        state, data = state_of(mind, outage)
        if round_ == AUTO_RESUMES:
            assert state == 'needs-repair', 'given back at most AUTO_RESUMES times'
            break
        assert state == 'pending' and 'repair_reason' not in data and 'transient_failures' not in data
        assert [h['command_id'] for h in data['recovery_history']].count('provider-recovered') == round_ + 1
        set_aside(mind, jobs, outage)


def test_fresh_assessments_past_the_former_six_an_hour_are_not_held_back(setup):
    """Six successful assessments within one clock hour, then a seventh and an eighth: every one runs.

    The removed cap held the seventh back and answered `hourly-limit`; nothing replaces it."""
    mind, source, clock = setup
    jobs = Appraisals(mind)
    for index in range(8):
        job = jobs.enqueue([source('busy-%d' % index)], 'synthetic-v1')['id']
        assert available(mind, job) <= time.time()
        assert jobs.runnable('action') is True
        assert jobs.run_one(native_provider(mind, lambda request: COMPLETE), job_id=job)['state'] == 'complete'
        clock[0] += timedelta(minutes=1)
    ninth = jobs.enqueue([source('busy-eighth')], 'synthetic-v1')['id']
    assert available(mind, ninth) <= time.time()
    # The generic run, with no job named, claims it too.
    assert jobs.runnable('action') is True
    assert jobs.run_one(native_provider(mind, lambda request: COMPLETE))['state'] == 'complete'
    assert state_of(mind, ninth)[0] == 'complete'


def test_an_enrichment_lane_is_not_stopped_by_an_hourly_count(setup):
    mind, source, clock = setup
    world(setup)
    jobs = Appraisals(mind)
    for index in range(7):
        job = jobs.enqueue([source('enrich-%d' % index)], 'synthetic-v1', stimulus='memory-enrichment')['id']
        assert available(mind, job) <= time.time()
        assert jobs.runnable('enrichment') is True
        assert jobs.run_one(native_provider(mind, lambda request: COMPLETE), lane='enrichment')['state'] == 'complete'
        clock[0] += timedelta(minutes=1)


def test_with_nothing_new_the_stored_quiet_review_is_due_when_its_ten_minutes_pass(setup):
    """Nine minutes after the ten Kin asked for the review is not due, ten it is, and a review put
    off to the far end of the range is due exactly then. No second, longer interval holds either."""
    mind, source, clock = setup
    memory, actions = world(setup)
    clock[0] += timedelta(minutes=30)
    assert memory.queue_idle(actions)
    with mind.engine.db.connect(write=True) as conn:
        # As a committed assessment leaves the clock: Kin's next look in 10 minutes, the commit now.
        conn.execute("UPDATE mind_action_schedule SET next_review=?,data=?", ((clock[0] + timedelta(minutes=10)).isoformat(),
                     json.dumps({'last_success': clock[0].isoformat(), 'minutes': 10})))
    clock[0] += timedelta(minutes=9)
    assert memory.queue_idle(actions) is None
    clock[0] += timedelta(minutes=1)
    assert memory.queue_idle(actions)
    # The same for a review Kin put off to the far end of the one range.
    with mind.engine.db.connect(write=True) as conn:
        conn.execute("UPDATE mind_action_schedule SET next_review=?,data=?", ((clock[0] + timedelta(minutes=3000)).isoformat(),
                     json.dumps({'last_success': clock[0].isoformat(), 'minutes': 3000})))
    assert memory.queue_idle(actions) is None
    clock[0] += timedelta(minutes=3000)
    assert memory.queue_idle(actions)
