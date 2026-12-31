import { createHash, randomBytes, randomUUID } from "node:crypto";
import { scopeCovers, isSafeScopeGlob } from "./scope-request.mjs";

const PENDING = new Set(["queued","blocked","paused"]);
const SHA = /^[a-f0-9]{40}$/i;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const BRANCH = /^(?!\.)(?!\/)(?!.*\.\.)(?!.*\/\/)[A-Za-z0-9._/-]{1,200}(?<![/.])$/;
const PREVIEW_MS = 300_000;
const PROOF_MS = 45_000;

export class DirectedImprovementError extends Error {
  constructor(message,status=400,code="directed_improvement"){
    super(message); this.status=status; this.code=code;
  }
}
const fail=(message,status,code)=>{throw new DirectedImprovementError(message,status,code);};
const iso=(ms)=>new Date(ms).toISOString();
const hash=(v)=>createHash("sha256").update(String(v)).digest("hex");
const tx=(store,fn)=>store.db.transaction(fn).immediate();
const titleKey=(v)=>v.trim().replace(/\s+/g," ").toLowerCase();
const sameRepo=(a,b)=>typeof a==="string"&&typeof b==="string"&&a.toLowerCase()===b.toLowerCase();
// This is a suspicious-path guard, not a promise of comprehensive secret scanning.
const sensitiveFile=/(^|\/)(\.env(\.[^/]*)?|[^/]+\.env|\.dev\.vars|\.npmrc|\.netrc|\.pgpass|\.htpasswd|id_(rsa|dsa|ecdsa|ed25519)|credentials(\.[^/]+)?|secrets?\.[^/]+|service-?account[^/]*\.json|[^/]+\.(pem|key|p12|pfx|jks|keystore|tfstate|tfvars))$/i;
const suspicious=(p)=>sensitiveFile.test(p)||/(?:^|\/)(?:\.git(?:\/|$)|\.env(?:\.|\/|$)|\.aws(?:\/|$)|\.ssh(?:\/|$)|\.codex(?:\/|$)|\.npmrc$|\.netrc$|node_modules(?:\/|$)|credentials(?:[-_.][^/]+)?$|[^/]+\.(?:pem|key|p12|pfx)$)/i.test(p);
const safeBranch=(p)=>typeof p==="string"&&BRANCH.test(p)&&p!=="main"&&!p.split("/").some(part=>part.startsWith(".")||part.endsWith(".lock"));
const safePath=(p)=>typeof p==="string"&&/^[\w./ -]{1,300}$/.test(p)&&!p.startsWith("/")&&!p.split("/").some(part=>!part||part==="."||part==="..")&&!suspicious(p);
export function directedImprovementSettings(env=process.env) {
  const repo=String(env.SEOS_V2_CLOUD_IMPROVEMENTS_REPO||"").trim();
  const raw=String(env.SEOS_V2_CLOUD_IMPROVEMENT_EVERY_H??"").trim();
  const every=raw===""?NaN:Number(raw);
  return {repo:REPO.test(repo)?repo:null,everyHours:Number.isFinite(every)&&every>=0?every:24};
}
function view(row){
  return row?{...JSON.parse(row.payload_json),id:row.id,repo:row.repo,priority:row.priority,state:row.state,version:row.version,createdAt:row.created_at,updatedAt:row.updated_at}:null;
}
export function listDirectedImprovements(store){
  return store.db.prepare("SELECT * FROM directed_improvements WHERE org_id=? ORDER BY priority, created_at,id").all(store.orgId).map(view);
}
export function getDirectedImprovement(store,id){
  return view(store.db.prepare("SELECT * FROM directed_improvements WHERE org_id=? AND id=?").get(store.orgId,id));
}
function digest(store,env){
  return hash(JSON.stringify([directedImprovementSettings(env),listDirectedImprovements(store).map(t=>[t.id,t.version,t.state])]));
}
function save(store,before,next,{actor,action,reason,nowMs=Date.now()}){
  const after={...next,version:(before?.version||0)+1,createdAt:before?.createdAt||iso(nowMs),updatedAt:iso(nowMs)};
  const {id,repo,priority,state,version,createdAt,updatedAt,...payload}=after;
  const prNumber=payload.result?.prNumber??payload.target?.prNumber??null;
  try {
    if(!before) store.db.prepare("INSERT INTO directed_improvements(id,org_id,repo,title_key,pr_number,priority,state,version,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
      .run(id,store.orgId,repo,titleKey(payload.title),prNumber,priority,state,version,JSON.stringify(payload),createdAt,updatedAt);
    else if(store.db.prepare("UPDATE directed_improvements SET title_key=?,pr_number=?,priority=?,state=?,version=?,payload_json=?,updated_at=? WHERE org_id=? AND id=? AND version=?")
      .run(titleKey(payload.title),prNumber,priority,state,version,JSON.stringify(payload),updatedAt,store.orgId,id,before.version).changes!==1) fail("Queue item changed; look again",409,"stale_queue");
  } catch(err){
    if(String(err.code||"").startsWith("SQLITE_CONSTRAINT_UNIQUE")) fail("An active item already uses this title or PR",409,"duplicate_task");
    throw err;
  }
  store.db.prepare("INSERT INTO audit_log(id,org_id,actor,action,details_json,created_at) VALUES(?,?,?,?,?,?)").run(
    "audit_"+randomUUID(),store.orgId,actor,"directed_improvement."+action,JSON.stringify({
      taskId:id,before:before?{state:before.state,priority:before.priority,version:before.version}:null,
      after:{state,priority,version,leaseId:after.lease?.id??null,prRef:after.result?.prRef??after.target?.prRef??null,headSha:after.result?.headSha??null},
      reason,
    }),iso(nowMs));
  return after;
}
function exact(value,keys,label){
  if(!value||typeof value!=="object"||Array.isArray(value)||Object.keys(value).some(k=>!keys.includes(k))) fail(label+": unexpected or missing fields");
}
export const reservedMachineMarker = /seos:(?:workstream|improvement|event):/i;
export const improvementMarker = (body,branch)=>/seos:improvement:/i.test(String(body||""))||/(?:^|[/-])directed-[a-f0-9]{24}(?:$|[/-])/i.test(String(branch||""));
function prIdentity(ref){
  if(typeof ref!=="string")return null;
  const m=ref.trim().match(/^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)\/?$/i)||ref.trim().match(/^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/);
  const number=m&&Number(m[2]);
  return m&&Number.isSafeInteger(number)&&number>0?{repo:m[1].toLowerCase(),number}:null;
}
function samePR(a,b){
  const p=prIdentity(a),q=prIdentity(b);
  return !!p&&!!q&&p.repo===q.repo&&p.number===q.number;
}
export function isDirectedPR(store,ref,branch,repo=null){
  const identity=prIdentity(ref);
  const verifiedRepo=identity?(!repo||sameRepo(identity.repo,repo)?identity.repo:null):REPO.test(repo||"")?repo:null;
  return listDirectedImprovements(store).some(t=>[t.target?.prRef,t.result?.prRef].some(p=>samePR(p,ref))||
    (sameRepo(t.repo,verifiedRepo)&&[t.target?.branch,t.lease?.branch,t.result?.branch].some(b=>b&&branch&&b===branch)));
}
function text(v,label,max,min=1){
  if(typeof v!=="string"||v.trim().length<min||v.trim().length>max) fail(label+" must be "+min+"–"+max+" characters");
  if(reservedMachineMarker.test(v))fail(label+" contains a reserved SEOS machine marker");
  return v.trim();
}
function strings(v,label,maxItems,maxLen){
  if(!Array.isArray(v)||!v.length||v.length>maxItems) fail(label+" requires 1–"+maxItems+" entries");
  return [...new Set(v.map(x=>text(x,label,maxLen)))];
}
function normalizeGlobs(v){
  const out=strings(v,"scopeGlobs",30,200);
  if(out.some(g=>!isSafeScopeGlob(g)||!/^[\w./*-]+$/.test(g)||g.startsWith("*")||g.split("/").some(p=>!p)||suspicious(g))) fail("Unsafe scope glob");
  return out;
}
function priority(v){if(!Number.isInteger(v)||v<0||v>1000) fail("priority must be integer 0–1000 (lower first)");return v;}
function dependencies(v=[]){
  if(!Array.isArray(v)||v.length>30||v.some(id=>typeof id!=="string"||!/^di_[a-f0-9]{24}$/.test(id))||new Set(v).size!==v.length) fail("dependencies must be distinct queue item IDs (max 30)");
  return v;
}
function graph(tasks,candidate){
  const by=new Map(tasks.map(t=>[t.id,t]));by.set(candidate.id,candidate);
  const visiting=new Set(),done=new Set();
  function visit(id){
    if(visiting.has(id)) fail("Dependency cycle",409,"dependency_cycle");
    if(done.has(id))return;const t=by.get(id);if(!t)fail("Dependency not found: "+id,400,"invalid_dependency");
    visiting.add(id);for(const dep of t.dependencies)visit(dep);visiting.delete(id);done.add(id);
  }visit(candidate.id);
}
function duplicate(tasks,c){
  if(tasks.some(t=>t.id!==c.id&&!["landed","failed","cancelled"].includes(t.state)&&sameRepo(t.repo,c.repo)&&
    (titleKey(t.title)===titleKey(c.title)||(c.target?.prNumber&&(t.result?.prNumber??t.target?.prNumber)===c.target.prNumber)))) fail("An active item already uses this title or PR",409,"duplicate_task");
}
export function normalizePrRef(ref,repo){
  const m=typeof ref==="string"&&(ref.trim().match(/^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)\/?$/i)||ref.trim().match(/^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/));
  const number=m&&Number(m[2]);
  if(!m||!sameRepo(m[1],repo)||!Number.isSafeInteger(number)||number<1)fail("PR must be in the configured improvement repository",400,"pr_repo_mismatch");
  return {prNumber:number,prRef:"https://github.com/"+repo+"/pull/"+number};
}
function exactPR(pr,repo,ref,{branch,headSha,merged=false}={}){
  return pr?.ok===true&&pr.state===(merged?"closed":"open")&&pr.merged===merged&&(merged||pr.draft===true)&&sameRepo(pr.headRepo,repo)&&sameRepo(pr.baseRepo,repo)&&pr.base==="main"&&safeBranch(pr.head)&&SHA.test(pr.headSha||"")&&(!branch||branch===pr.head)&&(!headSha||headSha.toLowerCase()===pr.headSha.toLowerCase())&&typeof pr.url==="string"&&pr.url.toLowerCase().replace(/\/$/,"")===ref.toLowerCase()&&(!merged||SHA.test(pr.mergeSha||""));
}
async function pinnedPR(github,repo,target,{requireMergeable=false}={}){
  const ref=normalizePrRef(target.prRef,repo);
  if(target.branch!==undefined&&!safeBranch(target.branch)||target.headSha!==undefined&&!SHA.test(target.headSha))fail("Invalid pinned branch/head");
  const pr=await github.getPullRequestState(ref.prRef).catch(()=>null);
  if(/seos:workstream:/i.test(String(pr?.body||""))||!exactPR(pr,repo,ref.prRef,{branch:target.branch,headSha:target.headSha}))fail("Existing PR must be an open same-repo draft targeting main with its exact branch/head unchanged",409,"pr_identity");
  if(requireMergeable&&pr.mergeable!==true)fail("Existing draft has conflicts or GitHub has not verified mergeability; owner must reconcile and repin",409,"pr_conflict");
  return {kind:"existing",...ref,branch:pr.head,headSha:pr.headSha.toLowerCase()};
}
function actorFor(store,principal,body){
  if(principal==="owner"||(principal===undefined&&body.actor==="owner"))return "owner";
  if(principal==="agent"||principal===undefined)return store.actingForOwner(body.actor,body.onBehalfOf,"manage directed cloud improvements");
  fail("Owner authorization required",403,"E08");
}
export function standardDirectedClaimConflict(store,repo,branch,ref){
  return listDirectedImprovements(store).some(t=>t.state==="claimed"&&sameRepo(t.repo,repo)&&((branch&&[t.lease?.branch,t.target?.branch].includes(branch))||samePR(t.target?.prRef,ref)));
}
export function standardOwnerConflict(store,repo,branch,ref){
  const match=(b,p)=>!!(branch&&b&&branch===b||samePR(ref,p));
  const epics=new Map(store.listEpics().map(e=>[e.id,e.repo]));
  if(store.listWorkstreams().some(w=>sameRepo(epics.get(w.epicId),repo)&&match(w.branch,w.prRef)))return true;
  const launches=store.db.prepare("SELECT epic_id,intent_json FROM remote_launches WHERE state IN ('queued','claimed')").all();
  return launches.some(l=>{if(!sameRepo(epics.get(l.epic_id),repo))return false;const intent=JSON.parse(l.intent_json||"{}");return match(intent.branch,intent.prRef);});
}
function initial(task,tasks){
  return task.dependencies.some(id=>tasks.find(t=>t.id===id)?.state!=="landed")?{...task,state:"blocked",reason:"Waiting for verified dependency merges"}:{...task,state:"queued",reason:null};
}
/** Server-issued one-use preview. No queue authorization until confirmation. */
export async function previewDirectedImprovement(store,github,body={}, {principal,env=process.env,nowMs=Date.now()}={}){
  const actor=actorFor(store,principal,body), reason=text(body.reason,"reason",500,3), op=body.operation;
  exact(op,["action","taskId","task"],"operation");
  const beforeDigest=digest(store,env),tasks=listDirectedImprovements(store),settings=directedImprovementSettings(env);
  let before=null,after;
  if(op.action==="create"){
    if(op.taskId)fail("Create cannot name an existing task ID");
    if(!settings.repo)fail("Cloud improvements are off; configure the improvement repository",409,"improvements_disabled");
    if(tasks.filter(t=>!["landed","failed","cancelled"].includes(t.state)).length>=100)fail("Too many active queue items",409);
    const t=op.task;exact(t,["title","brief","scopeGlobs","acceptance","priority","dependencies","repo","target"],"task");
    if(!sameRepo(t.repo,settings.repo))fail("Task repo must match configured improvement repository",400,"repo_mismatch");
    exact(t.target,["kind","prRef","branch","headSha"],"target");
    let target;
    if(t.target.kind==="new"){
      if(t.target.prRef!==undefined||t.target.branch!==undefined||t.target.headSha!==undefined)fail("A new task gets a generated branch, not an arbitrary branch/PR");
      target={kind:"new"};
    }else if(t.target.kind==="existing")target=await pinnedPR(github,settings.repo,t.target);
    else fail("target.kind must be new or existing");
    if(target.kind==="existing"&&standardOwnerConflict(store,settings.repo,target.branch,target.prRef))fail("PR is already assigned to a workstream",409,"pr_identity");
    after=initial({id:"di_"+randomBytes(12).toString("hex"),repo:settings.repo,title:text(t.title,"title",120),brief:text(t.brief,"brief",4000,20),
      scopeGlobs:normalizeGlobs(t.scopeGlobs),acceptance:strings(t.acceptance,"acceptance",20,500),priority:priority(t.priority),dependencies:dependencies(t.dependencies),target,authorizedBy:actor,authorizedAt:iso(nowMs)},tasks);
    if(target.kind==="new")after.target.branchTemplate="seos-improve/directed-"+after.id.slice(3);
  }else{
    before=getDirectedImprovement(store,op.taskId);if(!before)fail("Queue item not found",404);
    if(!PENDING.has(before.state))fail("Only pending items can be edited, repinned, paused, resumed or cancelled",409,"not_pending");
    after={...before};
    if(op.action==="update"){
      exact(op.task,["title","brief","scopeGlobs","acceptance","priority","dependencies"],"update");
      if(!Object.keys(op.task).length)fail("No changes supplied");
      const c=op.task;
      if("title" in c)after.title=text(c.title,"title",120);
      if("brief" in c)after.brief=text(c.brief,"brief",4000,20);
      if("scopeGlobs" in c)after.scopeGlobs=normalizeGlobs(c.scopeGlobs);
      if("acceptance" in c)after.acceptance=strings(c.acceptance,"acceptance",20,500);
      if("priority" in c)after.priority=priority(c.priority);
      if("dependencies" in c)after.dependencies=dependencies(c.dependencies);
      if(before.state!=="paused")after=initial(after,tasks);
    }else if(op.action==="repin"){
      if(before.target.kind!=="existing")fail("Repin is only for existing draft PRs",409);
      exact(op.task,["headSha"],"repin");
      if(!SHA.test(op.task.headSha||""))fail("Repin requires the expected exact new commit SHA");
      after.target=await pinnedPR(github,before.repo,{prRef:before.target.prRef,branch:before.target.branch,headSha:op.task.headSha});
      if(after.target.headSha===before.target.headSha)fail("PR head is unchanged");
      after=before.state==="paused"?after:initial(after,tasks);
    }else{
      if(op.task!==undefined)fail("Only create/update/repin take task data");
      if(op.action==="pause"&&before.state!=="paused")after={...after,state:"paused",reason};
      else if(op.action==="resume"&&before.state==="paused")after=initial(after,tasks);
      else if(op.action==="cancel")after={...after,state:"cancelled",reason};
      else fail("Action/state mismatch",409,"invalid_action");
    }
  }
  if(after.target.kind==="existing"&&standardOwnerConflict(store,after.repo,after.target.branch,after.target.prRef)&&!["pause","cancel"].includes(op.action))fail("PR is assigned to a standard workstream",409,"pr_identity");
  graph(tasks,after);duplicate(tasks,after);
  const token=randomBytes(24).toString("hex");
  tx(store,()=>{
    if(digest(store,env)!==beforeDigest)fail("Queue changed while preparing preview",409,"stale_queue");
    store.db.prepare("DELETE FROM directed_improvement_previews WHERE expires_at<=?").run(nowMs);
    store.db.prepare("INSERT INTO directed_improvement_previews(token_hash,org_id,actor,digest,operation_json,expires_at) VALUES(?,?,?,?,?,?)")
      .run(hash(token),store.orgId,actor,beforeDigest,JSON.stringify({action:op.action,before,after,reason}),nowMs+PREVIEW_MS);
  });
  return {preview:true,token,actor,before,after,reason,expiresAt:iso(nowMs+PREVIEW_MS)};
}
export async function confirmDirectedImprovement(store,github,body={}, {principal,env=process.env,clock=Date.now}={}){
  const actor=actorFor(store,principal,body),tokenHash=hash(text(body.token,"preview token",96,24));
  const read=()=>store.db.prepare("SELECT * FROM directed_improvement_previews WHERE token_hash=? AND org_id=?").get(tokenHash,store.orgId);
  const valid=(row)=>row&&row.actor===actor&&row.expires_at>clock()&&row.digest===digest(store,env);
  const row=read();if(!valid(row))fail("Preview expired, changed, used or belongs to another actor",409,"stale_preview");
  const op=JSON.parse(row.operation_json);
  if(op.after.target.kind==="existing"&&!["cancel","pause"].includes(op.action))await pinnedPR(github,op.after.repo,op.after.target);
  return tx(store,()=>{
    const fresh=read();if(!valid(fresh))fail("Preview changed or expired; preview again",409,"stale_preview");
    if(actorFor(store,principal,body)!==actor)fail("Approval changed",403,"E08");
    if(op.after.target.kind==="existing"&&standardOwnerConflict(store,op.after.repo,op.after.target.branch,op.after.target.prRef)&&!["pause","cancel"].includes(op.action))fail("PR is assigned to a standard workstream",409,"pr_identity");
    const tasks=listDirectedImprovements(store);graph(tasks,op.after);duplicate(tasks,op.after);
    const after=save(store,op.before,op.after,{actor,action:op.action,reason:op.reason,nowMs:clock()});
    store.db.prepare("DELETE FROM directed_improvement_previews WHERE token_hash=?").run(tokenHash);
    return {done:true,task:after};
  });
}
export function directedImprovementView(store,{env=process.env,nowMs=Date.now(),timings}={}){
  const settings=directedImprovementSettings(env);
  return{enabled:!!settings.repo,repo:settings.repo,everyHours:settings.everyHours,tasks:listDirectedImprovements(store).map(task=>({...task,
    ...(task.state==="claimed"&&timings&&task.lease&&(nowMs-Date.parse(task.lease.heartbeatAt)>timings.silenceSeconds*1000||nowMs-Date.parse(task.lease.claimedAt)>timings.hardMaxSeconds*1000)?{leaseExpired:true}:{})}))};
}
function systemChange(store,task,patch,action,reason,nowMs){
  return tx(store,()=>{
    const current=getDirectedImprovement(store,task.id);
    if(!current||current.version!==task.version)return null;
    return save(store,current,{...current,...patch},{actor:"seos-cloud",action,reason,nowMs});
  });
}
async function reconcileMerge(store,github,task,nowMs){
  if(task.state!=="review_ready"||!task.result)return;
  const r=task.result,pr=await github.getPullRequestState(r.prRef).catch(()=>null);
  if(exactPR(pr,task.repo,r.prRef,{branch:r.branch,headSha:r.headSha,merged:true})){
    systemChange(store,task,{state:"landed",reason:null,mergedEvidence:{prRef:r.prRef,headSha:r.headSha,mergeSha:pr.mergeSha,observedAt:iso(nowMs)}},"landed","GitHub verified exact PR head merged",nowMs);
  }else if(pr?.ok===true&&samePR(pr.url,r.prRef)&&sameRepo(pr.headRepo,task.repo)&&sameRepo(pr.baseRepo,task.repo)&&
      typeof pr.head==="string"&&SHA.test(pr.headSha||"")&&["open","closed"].includes(pr.state)&&
      (pr.head!==r.branch||pr.headSha.toLowerCase()!==r.headSha.toLowerCase()||(pr.state==="closed"&&pr.merged===false))){
    const why="Recorded review head changed or PR closed without merging; owner must inspect and explicitly authorize a replacement task";
    systemChange(store,task,{state:"failed",reason:why,reconciliationEvidence:{prRef:r.prRef,recordedHeadSha:r.headSha,recordedBranch:r.branch,observedHeadSha:pr.headSha,observedBranch:pr.head,observedState:pr.state,observedMerged:pr.merged,observedMergeSha:pr.mergeSha||null,observedAt:iso(nowMs)}},"merge_unverified",why,nowMs);
  }
}
function blocked(store,t,reason,nowMs){
  if(t.state!=="blocked"||t.reason!==reason)return systemChange(store,t,{state:"blocked",reason},"blocked",reason,nowMs);
  return t;
}
/** Read remote evidence first; after every await detect changes rather than claiming from stale order. */
export async function prepareDirectedClaim(store,github,{repos=[],prefix="",env=process.env,clock=Date.now}={}){
  const settings=directedImprovementSettings(env);
  if(!settings.repo||!repos.includes(settings.repo))return null;
  for(const t of listDirectedImprovements(store).filter(r=>sameRepo(r.repo,settings.repo)&&r.state==="review_ready"))await reconcileMerge(store,github,t,clock());
  const candidates=listDirectedImprovements(store).filter(r=>sameRepo(r.repo,settings.repo)&&["queued","blocked"].includes(r.state));
  let stable=digest(store,env);
  for(const t of candidates){
    if(digest(store,env)!==stable)return{stale:true};
    const current=getDirectedImprovement(store,t.id);
    if(!current||current.version!==t.version)return{stale:true};
    if(t.dependencies.some(id=>getDirectedImprovement(store,id)?.state!=="landed")){
      if(!blocked(store,t,"Waiting for verified dependency merges",clock()))return{stale:true};
      stable=digest(store,env);continue;
    }
    let branch,startHead,why=null;
    if(t.target.kind==="existing"){
      branch=t.target.branch;startHead=t.target.headSha;if(prefix&&!branch.startsWith(prefix))continue;
      try{await pinnedPR(github,t.repo,t.target,{requireMergeable:true});}catch(err){why=err.code==="pr_conflict"?"Existing draft conflicts or mergeability is unknown; owner must reconcile and preview/confirm repin after dependencies merge":"Existing draft PR or pinned head is not verified; owner must inspect and preview/confirm repin after reconciling dependencies";}
    }else{
      branch=prefix?prefix+t.target.branchTemplate.replace(/\//g,"-"):t.target.branchTemplate;
      if(!safeBranch(branch))continue;
      const base=await github.getBranchState?.(t.repo,"main").catch(()=>null);
      const proposed=await github.getBranchState?.(t.repo,branch).catch(()=>null);
      if(!base?.ok||base.exists!==true||!SHA.test(base.sha||"")||!proposed?.ok||proposed.exists!==false)why="Main or the generated unoccupied branch could not be verified";
      else startHead=base.sha.toLowerCase();
    }
    if(!why&&standardOwnerConflict(store,t.repo,branch,t.target.prRef))why="Branch or PR is assigned to a standard workstream; owner must resolve ownership";
    if(digest(store,env)!==stable)return{stale:true};
    if(why){
      if(!blocked(store,t,why,clock()))return{stale:true};
      stable=digest(store,env);continue;
    }
    return{taskId:t.id,version:t.version,digest:stable,branch,startHead,observedAt:clock(),prefix};
  }
  return null;
}
/** Call inside the global improvement lease transaction. Recheck exact version/order/dependencies. */
export function claimPreparedDirected(store,proof,lease,{env=process.env,nowMs=Date.now()}={}){
  if(!proof||proof.stale||proof.observedAt>nowMs||nowMs-proof.observedAt>PROOF_MS||proof.digest!==digest(store,env))return null;
  const t=getDirectedImprovement(store,proof.taskId);
  if(!t||standardOwnerConflict(store,t.repo,proof.branch,t.target.prRef)||t.version!==proof.version||!["queued","blocked"].includes(t.state)||t.dependencies.some(id=>getDirectedImprovement(store,id)?.state!=="landed")||!sameRepo(t.repo,directedImprovementSettings(env).repo))return null;
  const expected=t.target.kind==="existing"?t.target.branch:proof.prefix?proof.prefix+t.target.branchTemplate.replace(/\//g,"-"):t.target.branchTemplate;
  if(proof.branch!==expected||!safeBranch(proof.branch)||!SHA.test(proof.startHead)||(t.target.kind==="existing"&&proof.startHead!==t.target.headSha))return null;
  return save(store,t,{...t,state:"claimed",reason:null,lease:{...lease,branch:proof.branch,startHead:proof.startHead}},{actor:lease.workerId,action:"claimed",reason:"Verified eligible directed cloud improvement",nowMs});
}
export function directedLeaseTask(store,cur){
  const t=getDirectedImprovement(store,cur.directedTaskId);
  if(!t||t.state!=="claimed"||t.lease?.id!==cur.id||t.lease?.workerId!==cur.workerId||t.lease.branch!==cur.branch||t.lease.startHead!==cur.startHead)fail("Directed improvement lease no longer matches",409,"stale_worker");
  return t;
}
export function heartbeatDirected(store,cur,nowMs){
  const t=directedLeaseTask(store,cur);
  const {id,repo,priority,state,version,createdAt,updatedAt,...payload}=t;
  payload.lease={...payload.lease,heartbeatAt:iso(nowMs)};
  return store.db.prepare("UPDATE directed_improvements SET payload_json=? WHERE org_id=? AND id=? AND version=? AND state='claimed'").run(JSON.stringify(payload),store.orgId,id,version).changes===1;
}
export function finishDirected(store,cur,{ok,result,reason,nowMs}){
  const t=directedLeaseTask(store,cur);
  return save(store,t,{...t,state:ok?"review_ready":"failed",reason:reason||null,result:result||null,lease:null,completion:null},{actor:cur.workerId,action:ok?"review_ready":"failed",reason,nowMs});
}
export function expireDirected(store,cur,nowMs){
  const t=directedLeaseTask(store,cur);
  return save(store,t,{...t,state:"failed",reason:"Directed lease expired; owner must queue a new task",lease:null,completion:null},{actor:"seos-cloud",action:"lease_expired",reason:"Lease silence or hard timeout",nowMs});
}
export function startDirectedCompletion(store,cur,nowMs){
  const t=directedLeaseTask(store,cur);if(t.completion)fail("Completion already in progress",409,"completion_pending");
  const nonce=randomBytes(16).toString("hex");
  const task=save(store,t,{...t,completion:{nonce,startedAt:iso(nowMs)}},{actor:cur.workerId,action:"completion_started",reason:"Verify exact branch and scope",nowMs});
  return{task,nonce};
}
export function unlockDirectedCompletion(store,cur,nonce,nowMs){
  const t=directedLeaseTask(store,cur);if(t.completion?.nonce!==nonce)return;
  save(store,t,{...t,completion:null},{actor:cur.workerId,action:"completion_refused",reason:"No PR created; worker may correct a result while still held",nowMs});
}
export function validateDirectedCompletion(task,cur,body){
  if(body.branch!==cur.branch||!SHA.test(body.headSha||""))fail("Completion must give assigned branch and exact pushed headSha",409,"head_mismatch");
  if(task.target.kind==="existing"){
    if(!body.prRef||normalizePrRef(body.prRef,task.repo).prRef!==task.target.prRef)fail("Completion must name assigned existing PR",409,"pr_mismatch");
  }else if(body.prRef)fail("New task: SEOS creates the draft PR; do not supply another PR",409,"pr_mismatch");
  return body.headSha.toLowerCase();
}
export async function verifyDirectedDelta(github,task,cur,headSha){
  const remote=await github.getBranchState?.(task.repo,cur.branch).catch(()=>null);
  if(!remote?.ok||remote.exists!==true||remote.sha?.toLowerCase()!==headSha)fail("Remote branch/head not verified",409,"head_mismatch");
  const cmp=await github.compareImprovementCommits?.(task.repo,cur.startHead,headSha).catch(()=>null);
  if(!cmp?.ok||cmp.status!=="ahead"||cmp.behindBy!==0||cmp.aheadBy!==1||cmp.commitSha!==headSha||!Array.isArray(cmp.parents)||cmp.parents.length!==1||cmp.parents[0]!==cur.startHead||cmp.mergeBaseSha!==cur.startHead||!Array.isArray(cmp.files)||!cmp.files.length||cmp.files.length>=300)fail("Exactly one ordinary descendant commit and complete comparison must be verified",409,"delta_unverified");
  for(const file of cmp.files){
    const paths=[file.path];
    if(["renamed","copied"].includes(file.status)){if(!file.previousPath)fail("Renamed/copied file lacks original path",409,"delta_unverified");paths.push(file.previousPath);}
    else if(file.previousPath)paths.push(file.previousPath);
    if(!["added","modified","removed","renamed","copied","changed","deleted"].includes(file.status)||paths.some(p=>!safePath(p)||!scopeCovers(task.scopeGlobs,p)))fail("Detected an unapproved or suspicious changed path; no PR will be created/bound",409,"scope_gap");
  }
}
export async function verifyDirectedPR(github,task,cur,reference,headSha){
  const ref=normalizePrRef(reference,task.repo),pr=await github.getPullRequestState(ref.prRef).catch(()=>null);
  if(/seos:workstream:/i.test(String(pr?.body||""))||!exactPR(pr,task.repo,ref.prRef,{branch:cur.branch,headSha}))fail("Assigned open draft PR/head could not be verified",409,"pr_identity");
  return ref;
}
