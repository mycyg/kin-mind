from pathlib import Path
import sys,os,socket,ast,json,sqlite3,hashlib
root=Path(sys.argv[1]).resolve();source=root/'core/src';target=root/'clean-database'
target.mkdir(exist_ok=False)
os.environ['HOME']=str(target/'empty-home');os.environ['TIKTOKEN_CACHE_DIR']=str(target/'empty-cache')
os.environ['PYTHONDONTWRITEBYTECODE']='1'
def no_network(*args,**kwargs):raise RuntimeError('Network is disabled while creating the clean database')
socket.socket.connect=no_network;socket.create_connection=no_network
sys.path.insert(0,str(source))
from eventmem.core import Engine
from eventmem.core.models import Scope
from kin_mind.state import Mind
from kin_mind.memory import MemoryContinuity
from kin_mind.context import Contexts
engine=Engine(target);mind=Mind(engine,Scope(persona='synthetic-development'));MemoryContinuity(mind);Contexts(mind)
# Include optional feature schemas declared by the same cleaned source. No production database is read.
statements=[]
for p in source.rglob('*.py'):
 for n in ast.parse(p.read_text()).body:
  if not isinstance(n,(ast.Assign,ast.AnnAssign)):continue
  names=[getattr(x,'id','') for x in n.targets] if isinstance(n,ast.Assign) else [getattr(n.target,'id','')]
  if not any('SCHEMA' in x for x in names):continue
  try:value=ast.literal_eval(n.value)
  except (ValueError,TypeError):continue
  if isinstance(value,str) and 'CREATE TABLE' in value:statements.append((str(p.relative_to(source)),value))
with engine.db.connect(write=True) as conn:
 pending=statements[:];errors=[]
 for attempt in range(3):
  next_pending=[];errors=[]
  for name,sql in pending:
   try:conn.executescript(sql)
   except sqlite3.Error as e:next_pending.append((name,sql));errors.append({'source':name,'error':str(e)})
  pending=next_pending
  if not pending:break
 if errors:raise RuntimeError(json.dumps(errors))
with sqlite3.connect(target/'memory.sqlite3') as conn:
 assert conn.execute('PRAGMA integrity_check').fetchone()[0]=='ok'
 tables=[r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")]
 counts={t:conn.execute('SELECT COUNT(*) FROM "'+t.replace('"','""')+'"').fetchone()[0] for t in tables}
 ddl=[r[0]+';' for r in conn.execute("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type,name")]
 conn.execute('PRAGMA wal_checkpoint(TRUNCATE)')
(target/'schema.sql').write_text('\n\n'.join(ddl)+'\n')
report={'kind':'new empty development database; never copied from production','sourceCoreHead':'f05a9e00cac4120c69fc2614de8128dbec840d50','schemaSource':'clean exported Core constructors plus optional static schemas','integrityCheck':'ok','tables':len(tables),'rowCounts':counts,'nonEmptyTables':{k:v for k,v in counts.items() if v},'productionDatabaseRead':False,'networkCalls':0,'missing':'No production history, persona state, memories, vector content, channel sessions or credential/config records. Host/DSH separate stores are not included. Not compared against production schema.'}
(target/'DATABASE-VERIFICATION.json').write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n');print(json.dumps({'tables':len(tables),'nonEmptyTables':report['nonEmptyTables'],'integrity':'ok'}))
