import {test} from 'node:test';
import assert from 'node:assert/strict';
import {plan} from './epic-progression.mjs';
const hub='### M0 — Base\n- [x] WS1 — Base. Dependencies: none.\n### M1 — Next\n- [ ] WS2 — Next. Dependencies: WS1.';
const children=[{id:'WS1',number:11,closed:true,verified:true,labels:[]},{id:'WS2',number:12,closed:false,labels:['spec-added']}];
test('advances only accepted dependencies',()=>{assert.deepEqual(plan(hub,children),[12]);assert.deepEqual(plan(hub,[{...children[0],verified:false},children[1]]),[]);});
test('pause and duplicate dispatch',()=>{assert.deepEqual(plan(hub,children,{paused:true}),[]);assert.deepEqual(plan(hub,[children[0],{...children[1],labels:['spec-added','ready']}]),[]);});
test('failure and manual gates',()=>{for(const label of ['agent-failed','agent-manual','no-agent'])assert.deepEqual(plan(hub,[children[0],{...children[1],labels:['spec-added',label]}]),[]);});
test('invalid dependencies fail closed',()=>assert.throws(()=>plan(hub.replace('Dependencies: WS1','Dependencies: WS2'),children)));

test('auto acceptance requires verified closed child',()=>{const unchecked=hub.replace('[x]','[ ]');assert.deepEqual(plan(unchecked,children,{autoAccept:true}),[12]);assert.deepEqual(plan(unchecked,[{...children[0],verified:false},children[1]],{autoAccept:true}),[]);});
test('reject forward milestone dependency',()=>assert.throws(()=>plan(hub.replace('Dependencies: none','Dependencies: WS2'),children)));
