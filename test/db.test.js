const path=require('path'), fs=require('fs'), os=require('os');
const { open, close, api } = require('../electron/db.js');
const p = path.join(os.tmpdir(), 'ros-test-'+Date.now()+'.db');
open(p);
let pass=0, fail=0;
const ok=(n,c)=>{ c?pass++:fail++; console.log((c?'  PASS  ':'> FAIL  ')+n); };

const prj = api.createProject({ name:'Knowledge Tracing', context:{ objective:'objective-level pooling' }});
ok('project created', prj.id.startsWith('prj_'));

const chat = api.createNode({ projectId:prj.id, type:'chat', title:'Chat A', x:10, y:10 });
const hyp  = api.createNode({ projectId:prj.id, type:'hypothesis', title:'Attention pooling helps', status:'open' });
const file = api.createNode({ projectId:prj.id, type:'file', title:'model.py', body:{path:'/src/model.py'} });
ok('3 nodes listed', api.listNodes(prj.id).length===3);

const e1 = api.createEdge({ projectId:prj.id, sourceId:chat.id, targetId:hyp.id, rel:'tested_by' });
const e2 = api.createEdge({ projectId:prj.id, sourceId:chat.id, targetId:file.id, rel:'worked_on',
  metadata:{ reason:'implemented attention pooling', summary:'added attn-weighted agg' }});
ok('2 edges listed', api.listEdges(prj.id).length===2);

// duplicate edge rejected
let dup=false; try{ api.createEdge({projectId:prj.id,sourceId:chat.id,targetId:hyp.id,rel:'tested_by'}); }catch{ dup=true; }
ok('duplicate edge rejected', dup);
let self=false; try{ api.createEdge({projectId:prj.id,sourceId:chat.id,targetId:chat.id,rel:'related_to'}); }catch{ self=true; }
ok('self-link rejected', self);

const nb = api.neighbours(chat.id);
ok('neighbours both directions', nb.length===2 && nb.every(n=>n.otherId&&n.dir));
const nbHyp = api.neighbours(hyp.id);
ok('inbound neighbour found', nbHyp.length===1 && nbHyp[0].dir==='in' && nbHyp[0].otherId===chat.id);

// silent move must NOT log an event; semantic update must
const before = api.timeline({projectId:prj.id}).length;
api.updateNode({ id:chat.id, x:99, y:99, silent:true });
ok('silent move logs nothing', api.timeline({projectId:prj.id}).length===before);
ok('silent move persisted', api.getNode(chat.id).x===99);
api.updateNode({ id:hyp.id, status:'rejected' });
const tl = api.timeline({projectId:prj.id});
ok('semantic update logged', tl.length===before+1 && tl[0].kind==='node_updated');
ok('event carries before/after', tl[0].payload.before.status==='open' && tl[0].payload.after.status==='rejected');

// search
const found = api.search({ projectId:prj.id, query:'attention' });
ok('fts finds hypothesis', found.some(n=>n.id===hyp.id));
const found2 = api.search({ projectId:prj.id, query:'model.py' });
ok('fts finds file by title', found2.some(n=>n.id===file.id));
ok('malformed fts query survives', Array.isArray(api.search({projectId:prj.id, query:'"unbalanced ((' })));

// re-index on title change
api.updateNode({ id:file.id, title:'trainer.py' });
ok('fts reindexed on rename', api.search({projectId:prj.id,query:'trainer'}).some(n=>n.id===file.id));

// blobs dedupe
const b1 = api.putBlob({ projectId:prj.id, kind:'image', mime:'image/png', bytes:Buffer.from('hello') });
const b2 = api.putBlob({ projectId:prj.id, kind:'image', mime:'image/png', bytes:Buffer.from('hello') });
ok('blob dedupes by hash', b1.id===b2.id && b2.deduped===true);
ok('blob round-trips', api.getBlob(b1.id).dataUrl.startsWith('data:image/png;base64,'));

// cascade: deleting a node removes its edges but keeps events
api.deleteNode(file.id);
ok('cascade removed edge', api.listEdges(prj.id).length===1);
ok('delete event retained', api.timeline({projectId:prj.id}).some(e=>e.kind==='node_deleted'));

const s = api.stats(prj.id);
ok('stats consistent', s.nodes===2 && s.edges===1 && s.events>0);

console.log(`\n${pass} passed, ${fail} failed`);
close();
fs.rmSync(p,{force:true}); fs.rmSync(p+'-wal',{force:true}); fs.rmSync(p+'-shm',{force:true});
process.exit(fail?1:0);
