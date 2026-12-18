// Lakelink Fiber Scenario Twin - smoke spec (node:test via tsx). Run: npm run test:smoke
// Tag: telco_project: network_scenario_twin. Covers P5-APP-WOW-VIEWS done criteria that can be checked without a browser.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { RESOURCE_ID, CORRIDOR_ID, STATE, COPPER_ORDER_BY, finalAnswer, supervisorMessages, requiredOpening, citationsFrom, genieText, sseFrame, parseSse } from '../server/lib.ts';

const server = readFileSync('server/server.ts', 'utf8');
const main = readFileSync('client/main.tsx', 'utf8');
const views = readFileSync('client/views.tsx', 'utf8');

test('3 wow views are exported and routed', () => {
  for (const v of ['BlastRadiusView', 'CorridorView', 'CopperView']) {
    assert.match(views, new RegExp(`export function ${v}\\b`));
    assert.ok(main.includes(`<${v} `), `${v} not rendered in shell`);
  }
  for (const p of ['/blast-radius/S-4471', '/corridors/DEN-SLC', '/copper/IA']) assert.ok(main.includes(`'${p}'`), `nav route ${p}`);
});

test('views read Lakebase-backed API routes (twin_app schema)', () => {
  for (const r of ['/api/blast-radius/:resourceId', '/api/corridors/:corridorId/forecast', '/api/corridors/:corridorId/actuals', '/api/copper/:state', '/api/assistant/chat']) assert.ok(server.includes(`'${r}'`), `route ${r}`);
  assert.match(server, /TWIN_SCHEMA \|\| 'twin_app'/);
  assert.match(server, /default_transaction_read_only = on/);
});

test('input validators accept demo ids and reject injection', () => {
  assert.ok(RESOURCE_ID.test('S-4471')); assert.ok(!RESOURCE_ID.test("S-4471';--"));
  assert.ok(CORRIDOR_ID.test('DEN-SLC')); assert.ok(!CORRIDOR_ID.test('den-slc'));
  assert.ok(STATE.test('IA')); assert.ok(!STATE.test('IOWA'));
});

test('copper queue order follows D-011 (flagged wire center first)', () => {
  assert.ok(COPPER_ORDER_BY.startsWith("(high_value_customers > 0 AND decommission_target < DATE '2027-06-01') DESC"));
  assert.ok(server.includes('ORDER BY ${COPPER_ORDER_BY}'));
});

// Shape of the live reply recorded on 2026-11-25 (2 tool calls + 1 message) plus an early read-only notice.
const reply = [
  { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'I am read-only and answer for Lakelink Fiber only.' }] },
  { type: 'function_call', name: 'cdm_tmforum__network_scenario_twin__policy_check' },
  { type: 'function_call', name: 'cdm_tmforum__network_scenario_twin__blast_radius', arguments: '{"p_resource_id": "S-4471"}' },
  { type: 'function_call', name: 'blast_radius', arguments: '{"p_resource_id": "S-4471"}' },
  { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '12 affected customers; SLA exposure $75,472.41.' }] },
];

test('final-message rule: no required_opening -> only the final supervisor message', () => {
  assert.equal(finalAnswer(reply), '12 affected customers; SLA exposure $75,472.41.');
  assert.equal(finalAnswer(undefined), '');
});

// Shape of the live S-44 reply recorded on 2026-12-15 (ML-APP-SPLICE-FINAL-MSG-20261213): policy ok, sub-agent table, final answer.
const row = (policy: string, opening: string) => JSON.stringify({ columns: ['policy', 'required_opening', 'guidance'], rows: [[policy, opening, 'g']] });
const msg = (text: string) => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
const s44 = [
  { type: 'function_call', name: 'cdm_tmforum__network_scenario_twin__policy_check', call_id: 'c1' },
  { type: 'function_call_output', name: 'cdm_tmforum__network_scenario_twin__policy_check', call_id: 'c1', output: row('ok', '') },
  { type: 'function_call', name: 'cdm_tmforum__network_scenario_twin__blast_radius', call_id: 'c0', arguments: '{"p_resource_id": "S-44"}' },
  msg('Let me check what similar IDs exist.'),
  { type: 'function_call', name: 'twin_analyst', call_id: 'c2' },
  msg('<name>twin_analyst</name>'),
  msg('||resource_id|corridor_id|\n|0|S-4400|CHI-SLC|'),
  msg('<name>Lakelink Fiber Splice</name>'),
  msg('S-44 is not a span ID in the Lakelink Fiber twin and has no simulated failure result.\nSources: twin_analyst -> physical_resource'),
];

test('final-message rule: sub-agent tables and pre-lookup narration are dropped', () => {
  assert.deepEqual(supervisorMessages(s44), ['Let me check what similar IDs exist.', 'S-44 is not a span ID in the Lakelink Fiber twin and has no simulated failure result.\nSources: physical_resource']);
  const a = finalAnswer(s44);
  assert.equal(a, 'S-44 is not a span ID in the Lakelink Fiber twin and has no simulated failure result.\nSources: physical_resource');
  for (const bad of ['<name>', 'twin_analyst', 'S-4400', 'Let me check']) assert.ok(!a.includes(bad), `final answer leaks ${bad}`);
});

const OPEN = 'I cannot make that change: this Lakelink Fiber twin assistant is read-only.';
test('final-message rule: early required_opening is kept in front of the final message', () => {
  const early = [
    { type: 'function_call', name: 'policy_check', call_id: 'p1' },
    { type: 'function_call_output', call_id: 'p1', output: row('change_request', OPEN) }, // name only on the call
    msg(OPEN), msg('Checking the twin.'), msg('Simulated what-if offer: I can show the blast radius of S-4471.'),
  ];
  assert.equal(requiredOpening(early), OPEN);
  assert.equal(finalAnswer(early), `${OPEN}\n\nSimulated what-if offer: I can show the blast radius of S-4471.`);
  const inline = [early[0], early[1], msg(`${OPEN}\n\nSimulated what-if offer: blast radius of S-4471.`)];
  assert.equal(finalAnswer(inline), `${OPEN}\n\nSimulated what-if offer: blast radius of S-4471.`); // not duplicated
  assert.equal(requiredOpening([{ type: 'function_call_output', name: 'policy_check', output: 'not json' }]), '');
});

test('server renders the final answer only', () => {
  assert.ok(server.includes('finalAnswer(j.output)'));
  assert.ok(!server.includes('assistantMessages('));
});

test('citation chips: one per distinct twin tool, policy_check ignored', () => {
  const c = citationsFrom(reply);
  assert.equal(c.length, 1);
  assert.deepEqual(c[0], { tool: 'blast_radius', label: 'Blast radius simulation', route: '/blast-radius/S-4471' });
});

// APP-UX-CITE-ROUTE-ARGS-20261217: chip routes to the ID the tool was called with, never a hardcoded demo ID.
test('citation chips route to the called ID (or no link when missing/invalid)', () => {
  const s44c = citationsFrom(s44);
  assert.equal(s44c.length, 1);
  assert.equal(s44c[0].route, '/blast-radius/S-44');
  const fc = (name: string, args?: string) => ({ type: 'function_call', name, arguments: args });
  assert.equal(citationsFrom([fc('blast_radius')])[0].route, null);
  assert.equal(citationsFrom([fc('blast_radius', 'not json')])[0].route, null);
  assert.equal(citationsFrom([fc('blast_radius', '{"p_resource_id": "S-4471\';--"}')])[0].route, null);
  assert.equal(citationsFrom([fc('x__corridor_forecast', '{"p_corridor_id": "CHI-DAL"}')])[0].route, '/corridors/CHI-DAL');
  assert.equal(citationsFrom([fc('x__corridor_forecast', '{"p_corridor_id": "den-slc"}')])[0].route, null);
  assert.equal(citationsFrom([fc('x__copper_sequence', '{"p_state": "NE"}')])[0].route, '/copper/NE');
  assert.equal(citationsFrom([fc('genie')])[0].route, null);
  // first valid call per tool wins
  assert.equal(citationsFrom([fc('blast_radius'), fc('blast_radius', '{"p_resource_id": "S-4472"}'), fc('blast_radius', '{"p_resource_id": "S-4471"}')])[0].route, '/blast-radius/S-4472');
  assert.ok(!readFileSync('server/lib.ts', 'utf8').includes("route: '/blast-radius/S-4471'"), 'hardcoded S-4471 chip route is gone');
});

test('Genie mode fallback extracts text and query descriptions', () => {
  assert.deepEqual(genieText({ attachments: [{ text: { content: 'DEN-SLC exhausts on 2027-03-16.' } }, { query: { description: 'Champion forecast for DEN-SLC' } }, {}] }),
    ['DEN-SLC exhausts on 2027-03-16.', 'Champion forecast for DEN-SLC']);
  assert.ok(server.includes('/start-conversation') && main.includes('Genie mode'));
});

test('SSE framing round-trips, including newlines and split chunks', () => {
  const wire = sseFrame('meta', { mode: 'splice' }) + ': ping\n\n' + sseFrame('message', { text: 'line 1\nline 2' }) + sseFrame('citations', []) + sseFrame('done', { status: 'ok' });
  const cut = 37; const a = parseSse(wire.slice(0, cut)); const b = parseSse(a.rest + wire.slice(cut));
  const events = [...a.events, ...b.events];
  assert.deepEqual(events.map((e) => e.event), ['meta', 'message', 'citations', 'done']);
  assert.deepEqual(events[1].data, { text: 'line 1\nline 2' });
  assert.equal(b.rest, '');
});

test('drawer is Lakelink Fiber Splice with no retired assistant name', () => {
  const retired = ['co', 'pilot'].join('');
  for (const [f, s] of [['main.tsx', main], ['server.ts', server], ['views.tsx', views], ['app.yaml', readFileSync('app.yaml', 'utf8')]] as const) assert.ok(!s.toLowerCase().includes(retired), `${f} still names the retired assistant`);
  assert.ok(main.includes('<h2 id="assistant-title">Lakelink Fiber Splice</h2>'));
  assert.ok(main.includes("Accept: 'text/event-stream'"));
});
