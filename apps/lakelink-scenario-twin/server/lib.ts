// Lakelink Fiber Scenario Twin - pure server helpers (no I/O), shared by server.ts and tests/smoke.spec.ts.
// Tag: telco_project: network_scenario_twin. Assistant name: Lakelink Fiber Splice (D-013).

// Input validation (ARCHITECTURE s2.4).
export const RESOURCE_ID = /^[A-Z]{1,4}-\d{1,6}$/;
export const CORRIDOR_ID = /^[A-Z]{3}-[A-Z]{3}$/;
export const STATE = /^[A-Z]{2}$/;

// D-011: flagged wire center (high-value customers AND target before 2027-06-01) ranks first.
export const COPPER_ORDER_BY =
  "(high_value_customers > 0 AND decommission_target < DATE '2027-06-01') DESC, decommission_target ASC, high_value_customers DESC, active_circuits ASC, copper_miles DESC";

// Responses API output items from the Splice supervisor endpoint.
export interface RespItem { type?: string; role?: string; name?: string; call_id?: string; arguments?: string; output?: string; content?: Array<{ type?: string; text?: string }> }

// Final-message rule (P5-QA-EVAL-V5-JUDGE-RULING B; ML-APP-SPLICE-FINAL-MSG-20261213). Mirrors ask() in src/ml/nst_splice cell 4
// so the drawer shows exactly what the eval scores:
// 1. The supervisor emits '<name>X</name>' marker messages before each speaker's text. Text from sub-agent / tool speakers
//    (e.g. twin_analyst raw tables) is internal and dropped; leftover <name> markup is stripped.
// 2. Only the FINAL supervisor message is shown. Earlier supervisor messages (pre-lookup narration, prefixes of the answer) are dropped.
// 3. Exception: an earlier message that starts with the policy_check required_opening is kept in front when the final message
//    does not already start with it.
export const SUPERVISOR = 'Lakelink Fiber Splice';
const INTERNAL_SPEAKERS = new Set(['twin_analyst', 'blast_radius', 'corridor_forecast', 'copper_sequence', 'policy_check']);
const NAME_TAG = /^\s*<name>([\s\S]*?)<\/name>\s*$/;

const msgText = (o: RespItem) =>
  (o.content ?? []).filter((c) => c?.type === undefined || c.type === 'output_text' || c.type === 'text')
    .map((c) => (typeof c?.text === 'string' ? c.text : '')).join('\n');

// required_opening from the policy_check tool output (rows[0][1]); '' when none. Tool name may sit on the output or only on its call.
export function requiredOpening(output: RespItem[] | undefined): string {
  const callName = new Map<string, string>();
  let req = '';
  for (const o of output ?? []) {
    if (o?.type === 'function_call' && o.call_id && o.name) callName.set(o.call_id, o.name);
    if (o?.type !== 'function_call_output') continue;
    const name = o.name ?? (o.call_id ? callName.get(o.call_id) : undefined) ?? '';
    if (!/policy_check/i.test(name)) continue;
    try {
      const v = (JSON.parse(o.output || '{}') as { rows?: unknown[][] }).rows?.[0]?.[1];
      req = typeof v === 'string' ? v.trim() : '';
    } catch { /* malformed tool output: no opening */ }
  }
  return req;
}

// P5-ASSISTANT-SUBAGENT-CITE-FIX: Sources lines cite only real UC objects, never twin_analyst / policy_check.
const INTERNAL_RE = /(cdm_tmforum\.network_scenario_twin\.)?(twin_analyst|policy_check)(\s*\([^)]*\))?\s*(->|\u2192|:)?\s*/gi;
const SRC_RE = /^(\s*\**\s*Sources?\s*\**\s*:\s*\**\s*)(.*)$/i;
export function cleanSources(txt: string): string {
  const out = txt.split('\n').map((line) => {
    const m = SRC_RE.exec(line);
    if (!m) return line;
    const rest = m[2].replace(INTERNAL_RE, '').replace(/\s*([,;])(\s*[,;])+/g, '$1').replace(/^[ ,;]+|[ ,;]+$/g, '');
    return m[1] + (rest || 'Genie space Lakelink Fiber Network Scenario Twin');
  });
  return out.join('\n').replace(/(cdm_tmforum\.network_scenario_twin\.)?twin_analyst/gi, 'the Lakelink Fiber Network Scenario Twin Genie space');
}

// Supervisor-authored messages in endpoint order (sub-agent speakers dropped, <name> markup stripped, Sources cleaned).
export function supervisorMessages(output: RespItem[] | undefined): string[] {
  const msgs: string[] = [];
  let speaker = SUPERVISOR;
  for (const o of output ?? []) {
    if (o?.type !== 'message' || (o.role ?? 'assistant') !== 'assistant') continue;
    const raw = msgText(o);
    const tag = NAME_TAG.exec(raw);
    if (tag) { speaker = tag[1].trim(); continue; }
    if (INTERNAL_SPEAKERS.has(speaker)) continue;
    const t = cleanSources(raw.replace(/<\/?name>/g, '').trim()).trim();
    if (t) msgs.push(t);
  }
  return msgs;
}

// The one answer the drawer renders ('' when the supervisor wrote nothing).
export function finalAnswer(output: RespItem[] | undefined): string {
  const msgs = supervisorMessages(output);
  if (!msgs.length) return '';
  const req = requiredOpening(output);
  const st = (s: string) => s.replace(/^[ *_#>\n]+/, '');
  let final = msgs[msgs.length - 1];
  const lead = req ? msgs.slice(0, -1).find((m) => st(m).startsWith(req)) : undefined;
  if (lead && !st(final).startsWith(req)) final = `${lead}\n\n${final}`;
  return final.trim();
}

// Citation chips: one per distinct twin tool the supervisor called. Route opens the wow view for the ID the tool was
// called with (APP-UX-CITE-ROUTE-ARGS-20261217); null (plain, non-link chip) when the argument is missing or invalid.
export interface Citation { tool: string; label: string; route: string | null }
interface ToolDef { match: RegExp; tool: string; label: string; arg?: string; valid?: RegExp; base?: string }
const TOOLS: ToolDef[] = [
  { match: /blast_radius/i, tool: 'blast_radius', label: 'Blast radius simulation', arg: 'p_resource_id', valid: RESOURCE_ID, base: '/blast-radius/' },
  { match: /corridor_forecast/i, tool: 'corridor_forecast', label: 'Corridor forecast', arg: 'p_corridor_id', valid: CORRIDOR_ID, base: '/corridors/' },
  { match: /copper_sequence/i, tool: 'copper_sequence', label: 'Copper sequencing', arg: 'p_state', valid: STATE, base: '/copper/' },
  { match: /genie|scenario_twin_space/i, tool: 'genie', label: 'Genie space: Lakelink Fiber Network Scenario Twin' },
];
// function_call.arguments is a JSON string, e.g. '{"p_resource_id": "S-44"}'.
function callArg(o: RespItem, key: string): string | null {
  try {
    const v = JSON.parse(o.arguments ?? '')?.[key];
    return typeof v === 'string' ? v.trim() : null;
  } catch { return null; }
}
function citeRoute(t: ToolDef, o: RespItem): string | null {
  if (!t.arg || !t.valid || !t.base) return null;
  const v = callArg(o, t.arg);
  return v && t.valid.test(v) ? `${t.base}${v}` : null;
}
export function citationsFrom(output: RespItem[] | undefined): Citation[] {
  const seen = new Map<string, Citation>();
  for (const o of output ?? []) {
    if (o?.type !== 'function_call' || typeof o.name !== 'string') continue;
    const t = TOOLS.find((x) => x.match.test(o.name as string));
    if (!t) continue;
    const route = citeRoute(t, o);
    const prev = seen.get(t.tool);
    // First call per tool wins; a later call only replaces it when the earlier one had no usable route.
    if (!prev || (prev.route === null && route !== null)) seen.set(t.tool, { tool: t.tool, label: t.label, route });
  }
  return [...seen.values()];
}

// Genie fallback (ARCHITECTURE s4.3 "Genie mode"): text attachments plus the description of any query attachment.
interface GenieAttachment { text?: { content?: string }; query?: { description?: string } }
export function genieText(msg: { attachments?: GenieAttachment[] } | null | undefined): string[] {
  return (msg?.attachments ?? [])
    .map((a) => (a?.text?.content ?? a?.query?.description ?? '').trim())
    .filter((t) => t.length > 0);
}

// Server-Sent Events frame. Data is JSON so newlines in model text never break framing.
export function sseFrame(event: string, data: unknown): string {
  return `event: ${event.replace(/[^a-z_]/g, '')}\ndata: ${JSON.stringify(data)}\n\n`;
}
// Client-side parser for the same framing (also used by the smoke spec).
export function parseSse(buf: string): { events: Array<{ event: string; data: unknown }>; rest: string } {
  const parts = buf.split('\n\n'); const rest = parts.pop() ?? '';
  const events = parts.map((p) => {
    let event = 'message', data = '';
    for (const line of p.split('\n')) {
      if (line.startsWith('event: ')) event = line.slice(7);
      else if (line.startsWith('data: ')) data += line.slice(6);
    }
    return { event, data: data ? JSON.parse(data) : null };
  }).filter((e) => !(e.event === 'message' && e.data === null));
  return { events, rest };
}
