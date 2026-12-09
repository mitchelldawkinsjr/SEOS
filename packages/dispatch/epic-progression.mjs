// Pure V1 progression policy. Hub checkboxes are owner acceptance, not PR inference.
export function plan(body, children, {paused=false, limit=1, autoAccept=false}={}) {
  if (!Number.isInteger(limit) || limit<1) throw Error('Invalid concurrency');
  const rows=[]; let milestone=null;
  for(const line of body.split(/\r?\n/)){
    const m=line.match(/^#{2,3} M(\d+) — /);
    if(m){milestone=Number(m[1]);continue;}
    if(/^#{1,3} /.test(line)){milestone=null;continue;}
    const w=line.match(/^- \[([ xX])\] WS(\d+) — (.+)$/);
    if(!w || milestone===null) continue;
    const d=w[3].match(/Dependencies: (none|WS\d+(?:, WS\d+)*)\./i);
    if(!d) throw Error('Missing dependencies for WS'+w[2]);
    rows.push({id:'WS'+w[2], milestone, done:w[1]!==' ', deps:d[1].toLowerCase()==='none'?[]:d[1].split(', ')});
  }
  if(!rows.length) throw Error('No workstreams');
  const byId=new Map(rows.map(r=>[r.id,r]));
  if(byId.size!==rows.length) throw Error('Duplicate workstream');
  const visit=(id,stack=new Set())=>{
    if(stack.has(id)||!byId.has(id)) throw Error('Invalid dependency '+id);
    const next=new Set(stack).add(id);
    for(const dep of byId.get(id).deps) visit(dep,next);
  };
  for(const r of rows) {
    visit(r.id);
    if(r.deps.some(d=>byId.get(d).milestone>r.milestone)) throw Error('Forward milestone dependency '+r.id);
  }
  const mapping=new Map();
  for(const c of children){
    if(mapping.has(c.id)||!byId.has(c.id)) throw Error('Invalid child mapping '+c.id);
    mapping.set(c.id,c);
  }
  const accepted=r=>(r.done || autoAccept) && mapping.get(r.id)?.closed===true && mapping.get(r.id)?.verified===true;
  const pending=rows.filter(r=>!accepted(r));
  if(paused||!pending.length) return [];
  const stage=Math.min(...pending.map(r=>r.milestone));
  const busy=new Set(['ready','agent-working','pr-opened']);
  const blocked=new Set([...busy,'agent-failed','no-agent','agent-manual','epic-paused']);
  const active=children.filter(c=>!c.closed&&c.labels.some(l=>busy.has(l))).length;
  return pending.filter(r=>{
    const c=mapping.get(r.id);
    return r.milestone===stage && !r.done && c && !c.closed && c.labels.includes('spec-added') && !c.labels.some(l=>blocked.has(l)) && r.deps.every(d=>accepted(byId.get(d)));
  }).slice(0,Math.max(0,limit-active)).map(r=>mapping.get(r.id).number);
}
