import {execFileSync} from 'node:child_process';
import {plan} from './epic-progression.mjs';
const repo=process.env.REPO;
const hub=Number(process.env.SEOS_EPIC_HUB);
if(!repo || !Number.isSafeInteger(hub)||hub<1) throw Error('Set REPO and SEOS_EPIC_HUB');
const gh=(...args)=>execFileSync('gh',args,{encoding:'utf8',maxBuffer:16*1024*1024});
const issue=n=>JSON.parse(gh('issue','view',String(n),'--repo',repo,'--json','number,body,state,stateReason,labels'));
const labels=i=>i.labels.map(l=>l.name);
const snapshot=()=>{
 const h=issue(hub);
 if(h.state!=='OPEN'||!labels(h).includes('epic-auto')||labels(h).some(l=>['epic-paused','no-agent','agent-manual'].includes(l))) return [];
 // Explicit owner-maintained mapping, outside milestone checkboxes.
 const children=[];
 for(const line of h.body.split(/\r?\n/)){
  const m=line.match(/^SEOS child (WS\d+): #(\d+)$/);
  if(!m) continue;
  const n=Number(m[2]);
  if(n===hub||children.some(c=>c.number===n)) throw Error('Invalid child issue mapping');
  const c=issue(n);
  const ls=labels(c);
  let verified=false;
  if(c.state==='CLOSED'&&c.stateReason==='COMPLETED'&&ls.includes('epic-verified')){
   const refs=[...c.body.matchAll(/^SEOS completion PR: #(\d+)$/gm)];
   if(refs.length===1){
    const pr=JSON.parse(gh('pr','view',refs[0][1],'--repo',repo,'--json','state,closingIssuesReferences,baseRefName'));
    const base=JSON.parse(gh('repo','view',repo,'--json','defaultBranchRef')).defaultBranchRef.name;
    verified=pr.state==='MERGED'&&pr.baseRefName===base&&pr.closingIssuesReferences.some(r=>r.number===n&&r.repository?.nameWithOwner===repo);
   }
  }
  children.push({id:m[1],number:n,closed:c.state==='CLOSED',verified,labels:ls});
 }
 return plan(h.body,children,{limit:Number(process.env.SEOS_EPIC_LIMIT||1)});
};
const candidates=snapshot();
console.log('Eligible issues:',candidates);
if(process.env.SEOS_EPIC_APPLY!=='true') process.exit(0);
for(const n of candidates){
 if(!snapshot().includes(n)) continue;
 try{
  execFileSync('bash',['scripts/run-issue-implement.sh'],{stdio:'inherit',env:{...process.env,ISSUE_NUMBER:String(n)}});
 }catch(e){
  gh('issue','edit',String(n),'--repo',repo,'--remove-label','agent-working','--add-label','agent-failed');
  throw e;
 }
}
