import {execFileSync} from 'node:child_process';
import {plan} from './epic-progression.mjs';
const repo=process.env.REPO;
const hub=Number(process.env.SEOS_EPIC_HUB);
if(!repo || !Number.isSafeInteger(hub)||hub<1) throw Error('Set REPO and SEOS_EPIC_HUB');
const gh=(...args)=>execFileSync('gh',args,{encoding:'utf8',maxBuffer:16*1024*1024});
const issue=n=>JSON.parse(gh('issue','view',String(n),'--repo',repo,'--json','number,body,state,stateReason,labels'));
const labels=i=>i.labels.map(l=>l.name);
const autoAccept=process.env.SEOS_EPIC_AUTO_ACCEPT==='true';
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
  if(c.state==='CLOSED'&&c.stateReason==='COMPLETED'&&(autoAccept||ls.includes('epic-verified'))){
   const refs=[...c.body.matchAll(/^SEOS completion PR: #(\d+)$/gm)];
   if(refs.length===1){
    const pr=JSON.parse(gh('pr','view',refs[0][1],'--repo',repo,'--json','state,closingIssuesReferences,baseRefName'));
    const base=JSON.parse(gh('repo','view',repo,'--json','defaultBranchRef')).defaultBranchRef.name;
    verified=pr.state==='MERGED'&&pr.baseRefName===base&&pr.closingIssuesReferences.some(r=>r.number===n&&r.repository?.nameWithOwner===repo);
   }
  }
  children.push({id:m[1],number:n,closed:c.state==='CLOSED',verified,labels:ls.includes('epic-managed')?ls:[...ls,'no-agent']});
 }
 return plan(h.body,children,{limit:Number(process.env.SEOS_EPIC_LIMIT||1),autoAccept});
};
// Validate mappings and dependencies before any mutation.
snapshot();
// GitHub native auto-merge honors branch protection; never use --admin.
if(process.env.SEOS_EPIC_APPLY==='true'&&process.env.SEOS_EPIC_AUTO_MERGE==='true'){
 const h=issue(hub);
 if(h.state==='OPEN'&&labels(h).includes('epic-auto')&&!labels(h).some(l=>['epic-paused','no-agent','agent-manual'].includes(l))){
  const base=JSON.parse(gh('repo','view',repo,'--json','defaultBranchRef')).defaultBranchRef.name;
  // Require an explicit owner-approved PR reference and a protected base.
  // Fail closed if the token cannot inspect protection.
  const protection=JSON.parse(gh('api','repos/'+repo+'/branches/'+encodeURIComponent(base)+'/protection'));
  if(!protection.required_status_checks?.contexts?.length&&!protection.required_status_checks?.checks?.length) throw Error('Auto-merge requires protected branch with required checks');
  if(!(protection.required_pull_request_reviews?.required_approving_review_count>0)) throw Error('Auto-merge requires independent approval policy');
  for(const m of h.body.matchAll(/^SEOS child (WS\d+): #(\d+)$/gm)){
   const c=issue(Number(m[2]));
   if(c.number===hub||c.state!=='OPEN'||!labels(c).includes('epic-managed')||!labels(c).includes('pr-opened')||labels(c).some(l=>['agent-failed','no-agent','agent-manual','epic-paused'].includes(l))) continue;
   const refs=[...c.body.matchAll(/^SEOS completion PR: #(\d+)$/gm)];
   if(refs.length!==1) continue;
   const pr=JSON.parse(gh('pr','view',refs[0][1],'--repo',repo,'--json','state,isDraft,baseRefName,headRefOid,reviewDecision,closingIssuesReferences,autoMergeRequest'));
   if(pr.state!=='OPEN'||pr.isDraft||pr.baseRefName!==base||pr.reviewDecision!=='APPROVED'||pr.autoMergeRequest||!pr.closingIssuesReferences.some(r=>r.number===c.number&&r.repository?.nameWithOwner===repo)) continue;
   gh('pr','merge',refs[0][1],'--repo',repo,'--auto','--squash','--match-head-commit',pr.headRefOid);
  }
 }
}
const candidates=snapshot();
console.log('Eligible issues:',candidates);
if(process.env.SEOS_EPIC_APPLY!=='true') process.exit(0);
for(const n of candidates){
 if(!snapshot().includes(n)) continue;
 try{
  execFileSync('bash',['scripts/run-issue-implement.sh'],{stdio:'inherit',env:{...process.env,ISSUE_NUMBER:String(n),SEOS_EPIC_DISPATCH:'true'}});
 }catch(e){
  gh('issue','edit',String(n),'--repo',repo,'--remove-label','agent-working','--add-label','agent-failed');
  throw e;
 }
}
