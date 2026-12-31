import { useState } from "react";
import { api, type DirectedImprovementPreview, type DirectedImprovementTask } from "../api/client";
import { useResource } from "../hooks/useResource";
import { DataState } from "./DataState";

type Fields = {title:string;brief:string;scope:string;acceptance:string;priority:string;dependencies:string;prRef:string};
const empty:Fields={title:"",brief:"",scope:"",acceptance:"",priority:"100",dependencies:"",prRef:""};
const pending=(t:DirectedImprovementTask)=>["queued","blocked","paused"].includes(t.state);
const lines=(v:string)=>v.split(/\n/).map(x=>x.trim()).filter(Boolean);
const depIds=(v:string)=>v.split(/[\s,]+/).map(x=>x.trim()).filter(Boolean);
const wrap={overflowWrap:"anywhere" as const,minWidth:0};
const formStyle={display:"grid",gap:12,minWidth:0};
const inputStyle={width:"100%",maxWidth:"100%",boxSizing:"border-box" as const};

function DecisionDetails({task}:{task:DirectedImprovementTask|null}){
  if(!task)return <p>New queue item (nothing exists yet).</p>;
  return <div style={wrap}>
    <p><strong>{task.title}</strong> · {task.state} · Priority {task.priority}</p>
    <p className="mono">{task.repo} · {task.id}</p>
    <p>{task.target.kind==="new"?"New generated draft branch: "+task.target.branchTemplate:"Existing pinned draft: "+task.target.prRef}</p>
    {task.target.branch?<p className="mono">{task.target.branch} · {task.target.headSha}</p>:null}
    <p>Depends on verified merges: {task.dependencies.join(", ")||"None"}</p>
    <p>{task.brief}</p>
    <p><strong>Scope</strong></p><ul>{task.scopeGlobs.map(g=><li key={g} className="mono">{g}</li>)}</ul>
    <p><strong>Acceptance</strong></p><ul>{task.acceptance.map(a=><li key={a}>{a}</li>)}</ul>
  </div>;
}

export function DirectedImprovementQueue(){
  const resource=useResource(()=>api.getDirectedImprovements(),[]);
  const [fields,setFields]=useState<Fields>(empty);
  const [editing,setEditing]=useState<string|null>(null);
  const [reason,setReason]=useState("");
  const [repinHeads,setRepinHeads]=useState<Record<string,string>>({});
  const [preview,setPreview]=useState<DirectedImprovementPreview|null>(null);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState<string|null>(null);
  const queue=resource.state.status==="success"?resource.state.data:undefined;
  const reset=()=>{setFields(empty);setEditing(null);setReason("");setPreview(null);};
  async function ask(operation:Record<string,unknown>){
    if(reason.trim().length<3){setError("Enter the reason for this owner decision first.");return;}
    setBusy(true);setError(null);setPreview(null);
    try{const r=await api.previewDirectedImprovement(operation,reason);setPreview(r.data);}
    catch(err){setError(err instanceof Error?err.message:String(err));}
    finally{setBusy(false);}
  }
  async function confirm(){
    if(!preview)return;
    setBusy(true);setError(null);
    try{await api.confirmDirectedImprovement(preview.token);reset();void resource.reload();}
    catch(err){setError(err instanceof Error?err.message:String(err));setPreview(null);}
    finally{setBusy(false);}
  }
  function edit(task:DirectedImprovementTask){
    setEditing(task.id);setPreview(null);setReason("");setError(null);
    setFields({title:task.title,brief:task.brief,scope:task.scopeGlobs.join("\n"),acceptance:task.acceptance.join("\n"),priority:String(task.priority),dependencies:task.dependencies.join(", "),prRef:task.target.prRef||""});
  }
  const field=(key:keyof Fields,value:string)=>{setFields(f=>({...f,[key]:value}));setPreview(null);};

  return <section className="panel" aria-labelledby="directed-improvements-title" style={wrap}>
    <div className="section-head row">
      <div><h2 id="directed-improvements-title">Directed cloud improvement queue</h2><p>Owner-authorized named engineering work. Fix rounds first; improvements retain the existing opt-in, cadence and single active lease. No merge or deploy.</p></div>
      <button className="btn btn-secondary" type="button" onClick={()=>void resource.reload()} disabled={busy}>Refresh</button>
    </div>
    <DataState state={resource.state} onRetry={resource.reload}>{(data)=><>
      <p>{data.enabled?"Enabled for "+data.repo+" · At least "+data.everyHours+" hours between completed improvement grants.":"Automatic cloud improvements are off; no new directed task can be queued."}</p>
      <p className="muted">{data.tasks.length} recorded items · Lower numeric priority first. Blocked dependencies wait for an exact GitHub merge.</p>
      <ul className="attn-list">
        {data.tasks.map(t=><li key={t.id} style={wrap}>
          <div className="attn-head"><span className="pill pill-amber">{t.leaseExpired?"Lease expired · awaiting reconciliation":t.state}</span><span className="mono">Priority {t.priority}</span></div>
          <h3>{t.title}</h3><p className="mono">{t.id}</p>
          {t.reason?<p>{t.reason}</p>:null}
          <p><strong>Scope:</strong> {t.scopeGlobs.join(", ")}</p>
          {t.dependencies.length?<p>Dependencies: {t.dependencies.join(", ")}</p>:null}
          {t.lease?<p className="mono">Worker {t.lease.workerId} · {t.lease.branch} · pinned {t.lease.startHead}</p>:null}
          {(t.result?.prRef||t.target.prRef)?<p><a href={t.result?.prRef||t.target.prRef} target="_blank" rel="noreferrer">Open exact PR</a> · {t.result?.headSha||t.target.headSha}</p>:null}
          {t.mergedEvidence?<p className="mono">Verified merged: {t.mergedEvidence.mergeSha}</p>:null}
          {t.reconciliationEvidence?<p className="mono">Recorded review head: {t.reconciliationEvidence.recordedHeadSha} · Observed: {t.reconciliationEvidence.observedHeadSha} ({t.reconciliationEvidence.observedState}) · Explicit replacement required.</p>:null}
          {pending(t)?<div className="scope-actions" style={{display:"flex",flexWrap:"wrap",gap:8}}>
            <button type="button" className="btn btn-secondary" disabled={busy} onClick={()=>edit(t)}>Edit / prioritize</button>
            {t.target.kind==="existing"?<div style={{width:"100%"}}><label>After owner reconciles dependencies on the same draft PR, enter its exact new commit SHA<input style={inputStyle} value={repinHeads[t.id]||""} onChange={e=>{setRepinHeads(v=>({...v,[t.id]:e.target.value}));setPreview(null);}} /></label><button type="button" className="btn btn-secondary" disabled={busy||!reason.trim()||!/^[a-f0-9]{40}$/i.test(repinHeads[t.id]||"")} onClick={()=>void ask({action:"repin",taskId:t.id,task:{headSha:repinHeads[t.id]}})}>Preview repin exact head</button></div>:null}
            {t.state==="paused"?<button type="button" className="btn btn-secondary" disabled={busy||!reason.trim()} onClick={()=>void ask({action:"resume",taskId:t.id})}>Preview resume</button>:<button type="button" className="btn btn-secondary" disabled={busy||!reason.trim()} onClick={()=>void ask({action:"pause",taskId:t.id})}>Preview pause</button>}
            <button type="button" className="btn btn-secondary" disabled={busy||!reason.trim()} onClick={()=>void ask({action:"cancel",taskId:t.id})}>Preview cancel</button>
          </div>:null}
        </li>)}
      </ul>
      {data.tasks.length===0?<p className="muted">No directed tasks queued.</p>:null}
      <label>Decision reason (required for all actions)
        <input value={reason} onChange={e=>{setReason(e.target.value);setPreview(null);}} style={inputStyle} placeholder="Why this task or change is authorized"/>
      </label>
      <form style={formStyle} onSubmit={ev=>{
        ev.preventDefault();
        const task={title:fields.title,brief:fields.brief,scopeGlobs:lines(fields.scope),acceptance:lines(fields.acceptance),priority:Number(fields.priority),dependencies:depIds(fields.dependencies)};
        void ask(editing?{action:"update",taskId:editing,task}:{action:"create",task:{...task,repo:data.repo,target:fields.prRef.trim()?{kind:"existing",prRef:fields.prRef.trim()}:{kind:"new"}}});
      }}>
        <h3>{editing?"Edit pending item "+editing:"Queue a new directed improvement"}</h3>
        <label>Title<input required value={fields.title} onChange={e=>field("title",e.target.value)} style={inputStyle}/></label>
        <label>Specific implementation brief<textarea required rows={3} value={fields.brief} onChange={e=>field("brief",e.target.value)} style={inputStyle}/></label>
        <label>Approved scope globs (one per line)<textarea required rows={3} value={fields.scope} onChange={e=>field("scope",e.target.value)} style={inputStyle}/></label>
        <label>Acceptance checks (one per line)<textarea required rows={3} value={fields.acceptance} onChange={e=>field("acceptance",e.target.value)} style={inputStyle}/></label>
        <label>Priority (lower first)<input required type="number" min={0} max={1000} value={fields.priority} onChange={e=>field("priority",e.target.value)} style={inputStyle}/></label>
        <label>Dependency queue item IDs (comma-separated)<input value={fields.dependencies} onChange={e=>field("dependencies",e.target.value)} style={inputStyle}/></label>
        <label>Existing same-repo draft PR URL (blank for new branch)<input disabled={editing!==null} value={fields.prRef} onChange={e=>field("prRef",e.target.value)} style={inputStyle}/></label>
        <div style={{display:"flex",flexWrap:"wrap",gap:8}}>
          <button className="btn btn-primary" disabled={busy||(!data.enabled&&!editing)} type="submit">Preview {editing?"edit":"queue"}</button>
          {editing?<button className="btn btn-secondary" type="button" onClick={reset}>Stop editing</button>:null}
        </div>
      </form>
    </>}</DataState>
    {preview?<div className="panel" style={{...wrap,marginTop:12}}>
      <h3>Confirm exact owner decision</h3>
      <p>{preview.reason} · {preview.actor} · expires {preview.expiresAt}</p>
      <h4>Before</h4><DecisionDetails task={preview.before}/>
      <h4>After</h4><DecisionDetails task={preview.after}/>
      <p className="muted">This authorizes only the displayed queue action, not a merge or deployment. Running tasks cannot be cancelled here.</p>
      <div style={{display:"flex",flexWrap:"wrap",gap:8}}>
        <button type="button" className="btn btn-primary" disabled={busy} onClick={()=>void confirm()}>Confirm owner decision</button>
        <button type="button" className="btn btn-secondary" disabled={busy} onClick={()=>setPreview(null)}>Discard preview</button>
      </div>
    </div>:null}
    {error?<p className="form-error" role="alert">{error}</p>:null}
    {busy?<p role="status">Checking…</p>:null}
    {queue?.enabled===false?<p className="muted">Existing pending tasks can still be paused or cancelled.</p>:null}
  </section>;
}
