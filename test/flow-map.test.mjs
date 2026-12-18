import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { validateArtifact, repositoryRoot } from './support/validate-artifact.mjs';
import '../viewer/flow-map.js';

function fixture() {
  const architecture = JSON.parse(readFileSync(new URL('../examples/a-sync/architecture.json', import.meta.url)));
  const [root, caller, detail] = architecture.flows;
  function plan(choice) {
    assert.deepEqual(validateArtifact(architecture, { docsRoot: repositoryRoot + 'examples/a-sync/docs' }), []);
    const choices = new Map();
    if (choice) choices.set(JSON.stringify([root.nodes[1].id, caller.nodes[1].id, choice.from]), choice.id);
    return pFlow.planFlowMap(architecture, { path: [{ flowId: root.id }] }, choices);
  }
  return { root, caller, detail, plan };
}

test('a mixed next and exception continuation respects the actual child exit', () => {
  const { caller, detail, plan } = fixture();
  caller.edges[1].kind = 'next';
  const failure = plan(detail.edges[4]);
  assert.deepEqual(failure.steps.slice(-2).map(s => s.node.label), ['Propagate exception', 'Propagate exception']);
  assert.equal(plan().steps.at(-1).node.label, 'Return result');
  caller.edges.pop();
  caller.nodes.pop();
  assert.equal(plan(detail.edges[4]).stop, 'No matching continuation');
});

test('a cross-flow branch lands on the exact ancestor node without replaying caller continuations', () => {
  const { root, detail, plan } = fixture();
  const direct = { ...detail.edges[2], id: 'edge_123456789aaa', to: root.nodes[2].id, label: 'direct' };
  detail.edges.push(direct);
  const result = plan(direct);
  assert.equal(result.stop, '');
  assert.equal(result.steps.length, 7);
  assert.equal(result.steps.at(-1).layer, result.layers[0]);
  assert.equal(result.steps.at(-1).node, root.nodes[2]);
  direct.to = root.startNodeId;
  assert.equal(plan(direct).stop, 'Loop boundary');
  direct.mode = 'async';
  assert.match(plan(direct).stop, /synchronous/);
});

test('consecutive calls use different columns for the return and the next descent', () => {
  const { root, detail, plan } = fixture();
  root.nodes[0].expandFlowId = detail.id;
  const { steps } = plan();
  const i = steps.findIndex(step => step.node === root.nodes[1]);
  assert.ok(steps[i].column > steps[i - 1].column);
  assert.equal(steps[i].column, steps[i + 1].column);
});

test('the last allowed step cannot create an empty detail sheet', () => {
  const { root, plan } = fixture();
  for (let i = 0; i < 98; i++) {
    const suffix = String(i).padStart(12, '0');
    const node = { ...root.nodes[0], id: 'node_' + suffix };
    root.nodes.push(node);
    root.edges.push({ ...root.edges[0], id: 'edge_' + suffix, from: node.id, to: root.startNodeId, kind: 'next' });
    root.startNodeId = node.id;
  }
  const result = plan();
  assert.equal(result.stop, 'Step limit');
  assert.equal(result.steps.length, 100);
  assert.equal(result.layers.length, 1);
});

test('the overview shares return cards and separates normal and exceptional continuations', () => {
  const { root, caller, detail } = fixture();
  const graph = pFlow.buildFlowGraph({flows:[root, caller, detail]}, {path:[{flowId:root.id}]});
  assert.equal(graph.sheets.length, 3);
  assert.equal(graph.cards.length, 14);
  const card = node => graph.cards.find(c => c.node === node);
  assert.equal(card(caller.nodes[2]).incoming.length, 2);
  assert.deepEqual(card(detail.nodes[3]).outgoing.map(w => w.to.node), [caller.nodes[2]]);
  assert.deepEqual(card(detail.nodes[5]).outgoing.map(w => w.to.node), [caller.nodes[3]]);
  assert.equal(graph.notices.length, 0);
});

test('successive diamonds share joins without enumerating exponentially many routes', () => {
  const flow = {id:'root', startNodeId:'d0', nodes:[{id:'d0'}], edges:[]};
  for (let i=0; i<20; i++) {
    const join = 'd'+(i+1);
    flow.nodes.push({id:join});
    for (const side of ['a','b']) {
      const id = side+i;
      flow.nodes.push({id});
      flow.edges.push({id:'in'+id, from:'d'+i, to:id, label:side, kind:'branch', mode:'sync'},
        {id:'out'+id, from:id, to:join, kind:'next', mode:'sync'});
    }
  }
  const graph = pFlow.buildFlowGraph({flows:[flow]}, {path:[{flowId:flow.id}]});
  assert.equal(graph.cards.length,61);
  assert.equal(graph.wires.length,80);
  assert.deepEqual(graph.notices,[]);
  assert.ok(graph.wires.every(w => w.from.x < w.to.x));
});
