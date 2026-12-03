#!/usr/bin/env python3
"""Integrity only; no runtime integration or provider spend."""
import json,csv
from pathlib import Path
P=Path(__file__).resolve().parents[1]
load=lambda n:json.loads((P/n).read_text())
b=load('fixtures/baseline.json'); assert b['total']==sum(b[k] for k in ['uncachedInput','cacheWrite','cacheRead','output']);assert b['events']==b['reportedEvents']+b['missingEvents']==sum(b['kindCounts'].values())
with (P/'fixtures/baseline-models.csv').open() as f: rows=list(csv.DictReader(f))
for k in ['events','reportedEvents','uncachedInput','cacheWrite','cacheRead','output','total']: assert sum(int(float(x[k])) for x in rows)==b[k],k
ws=load('workstreams/plan.json')['workstreams']; ids={x['id'] for x in ws};assert len(ids)==len(ws); done=set()
while len(done)<len(ids):
 ready={x['id'] for x in ws if set(x['dependsOn'])<=done}-done
 assert ready,'cycle or unknown dependency';done|=ready
for x in ws:assert set(x['integrationGateDependencies'])<=ids
for n in ['context-manifest','usage-observation','checkpoint']:
 s=load('contracts/'+n+'.schema.json'); assert set(s['required'])<=set(s['properties'])
for n in ['usage-cases','route-cases']:
 cases=load('fixtures/'+n+'.json')['cases'];assert len({x['id'] for x in cases})==len(cases)
assert not load('contracts/example-policy.json')['context']['warming']['enabled']
with (P/'fixtures/scenario-output.csv').open() as f: assert len(list(csv.DictReader(f)))==18
print('PASS: aggregate, DAG, contract keys, fixture IDs, default safety policy, 18 scenario rows.')
