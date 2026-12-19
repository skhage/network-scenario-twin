// Lakelink Fiber Scenario Twin - server (Express + pg). Read-only over Lakebase twin state.
// Tag: telco_project: network_scenario_twin. Governing decisions: D-003, D-004, D-005, D-010.
import express, { Request, Response } from 'express';
import pg from 'pg';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RESOURCE_ID, CORRIDOR_ID, STATE, COPPER_ORDER_BY, RespItem, finalAnswer, citationsFrom, genieText, sseFrame, Citation } from './lib.ts';
export { RESOURCE_ID, CORRIDOR_ID, STATE, finalAnswer };

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.DATABRICKS_APP_PORT || process.env.PORT || 8000);
const SCHEMA = (process.env.TWIN_SCHEMA || 'twin_app').replace(/[^a-z_]/g, '');
const STALE_HOURS = Number(process.env.STALE_HOURS || 24);

// --- SP OAuth token used as the Lakebase password (rotated before expiry) ---
let cached: { token: string; exp: number } | null = null;
async function spToken(): Promise<string> {
  if (cached && Date.now() < cached.exp - 5 * 60_000) return cached.token;
  const rawHost = process.env.DATABRICKS_HOST || '';
  const host = rawHost.startsWith('http') ? rawHost : `https://${rawHost}`;
  const body = new URLSearchParams({ grant_type: 'client_credentials', scope: 'all-apis' });
  const auth = Buffer.from(`${process.env.DATABRICKS_CLIENT_ID}:${process.env.DATABRICKS_CLIENT_SECRET}`).toString('base64');
  const r = await fetch(`${host}/oidc/v1/token`, {
    method: 'POST',
    headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  if (!r.ok) throw new Error(`token request failed (${r.status})`);
  const j = (await r.json()) as { access_token: string; expires_in: number };
  cached = { token: j.access_token, exp: Date.now() + j.expires_in * 1000 };
  return cached.token;
}

const rawPool = new pg.Pool({
  host: process.env.PGHOST,
  port: Number(process.env.PGPORT || 5432),
  database: process.env.PGDATABASE || 'nst_twin_state',
  user: process.env.PGUSER || process.env.DATABRICKS_CLIENT_ID,
  password: spToken,
  ssl: { rejectUnauthorized: true },
  max: 5,
  idleTimeoutMillis: 30_000,
});
// Twin pool is read-only (ARCHITECTURE s2.4); only a future app_state pool may write.
// The read-only SET is awaited once per physical connection before its first query, so no client ever
// runs two queries at once (the old fire-and-forget pool.on('connect') SET raced the first pool.query()).
rawPool.on('error', (e) => console.error('[pool] idle client error', e));
const readOnly = new WeakSet<pg.PoolClient>();
const pool = {
  async query(text: string, params?: unknown[]): Promise<pg.QueryResult> {
    const c = await rawPool.connect();
    try {
      if (!readOnly.has(c)) { await c.query('SET default_transaction_read_only = on'); readOnly.add(c); }
      return await c.query(text, params);
    } finally { c.release(); }
  },
  end: () => rawPool.end(),
};

type Status = 'ok' | 'empty' | 'stale' | 'error';
interface Envelope<T> { data: T | null; as_of: string | null; source_table: string; status: Status; message?: string }

async function asOf(): Promise<string | null> {
  const r = await pool.query(`SELECT MAX(state_as_of_ts) AS ts FROM ${SCHEMA}.twin_current_state`);
  return r.rows[0]?.ts ? new Date(r.rows[0].ts).toISOString() : null;
}
function statusFor(asof: string | null, hasRows: boolean): Status {
  if (!hasRows) return 'empty';
  if (asof && Date.now() - new Date(asof).getTime() > STALE_HOURS * 3600_000) return 'stale';
  return 'ok';
}
function fail(res: Response, route: string, source: string, e: unknown) {
  console.error(`[${route}]`, e); // details stay in server logs, never in the UI
  const body: Envelope<null> = { data: null, as_of: null, source_table: source, status: 'error', message: `Could not load ${route}` };
  res.status(500).json(body);
}

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '32kb' }));

// GET /api/health - pool status + twin freshness
app.get('/api/health', async (_req: Request, res: Response) => {
  try {
    const ts = await asOf();
    res.json({ data: { pool: 'ok', schema: SCHEMA }, as_of: ts, source_table: `${SCHEMA}.twin_current_state`, status: statusFor(ts, ts !== null) });
  } catch (e) { fail(res, '/api/health', `${SCHEMA}.twin_current_state`, e); }
});

// GET /api/overview - the 3 wow-moment headline metrics (Simulated / Forecast / Observed provenance)
app.get('/api/overview', async (_req: Request, res: Response) => {
  const src = `${SCHEMA}.sim_failure_result, ${SCHEMA}.sim_capacity_forecast, ${SCHEMA}.copper_wire_center`;
  try {
    const [ts, blast, corridor, copper] = await Promise.all([
      asOf(),
      pool.query(`SELECT resource_id, jsonb_array_length(dual_path_both_failed_customer_ids) AS dual_path_both_failed, sla_exposure_mrr::float8 AS sla_exposure_mrr
                  FROM ${SCHEMA}.sim_failure_result WHERE resource_id = $1 AND model_name = $2 ORDER BY simulated_at DESC LIMIT 1`, ['S-4471', 'srlg_graph_v1']),
      pool.query(`SELECT corridor_id, MIN(days_to_exhaustion)::int AS days_to_exhaustion, MIN(exhaustion_date)::text AS exhaustion_date
                  FROM ${SCHEMA}.sim_capacity_forecast WHERE corridor_id = $1 AND model_alias = $2 GROUP BY corridor_id`, ['DEN-SLC', 'champion']),
      pool.query(`SELECT COUNT(*) FILTER (WHERE high_value_customers > 0 AND decommission_target < DATE '2027-06-01')::int AS flagged, COUNT(*)::int AS total
                  FROM ${SCHEMA}.copper_wire_center WHERE state = $1`, ['IA']),
    ]);
    const data = {
      blast: blast.rows[0] ?? null,
      corridor: corridor.rows[0] ?? null,
      copper: copper.rows[0] && copper.rows[0].total > 0 ? copper.rows[0] : null,
    };
    const any = Boolean(data.blast || data.corridor || data.copper);
    res.json({ data, as_of: ts, source_table: src, status: statusFor(ts, any) });
  } catch (e) { fail(res, '/api/overview', src, e); }
});

// Input validation (ARCHITECTURE s2.4). Invalid input -> HTTP 400 with a plain-text message the UI renders as-is (UX W3).
const MODELS = ['srlg_graph_v1', 'path_only_v1'];
const MSG = { rid: 'Resource ID must look like S-4471', cid: 'Corridor ID must look like DEN-SLC', st: 'State must be a 2-letter code like IA', model: 'Model must be srlg_graph_v1 or path_only_v1', days: 'exhausting_within_days must be a whole number from 1 to 730' };
function bad(res: Response, source: string, message: string) {
  const body: Envelope<null> = { data: null, as_of: null, source_table: source, status: 'error', message };
  res.status(400).json(body);
}
const pickModel = (q: unknown) => { const m = typeof q === 'string' && q ? q : 'srlg_graph_v1'; return MODELS.includes(m) ? m : null; };

// GET /api/resources?q=S-44 - typeahead for the resource combobox (input reduced to [A-Z0-9-], so no LIKE wildcards leak in)
app.get('/api/resources', async (req: Request, res: Response) => {
  const src = `${SCHEMA}.twin_current_state`;
  const qs = String(req.query.q ?? '').toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 12);
  try {
    const [ts, r] = await Promise.all([asOf(), pool.query(`SELECT resource_id, resource_type, corridor_id FROM ${SCHEMA}.twin_current_state WHERE resource_id LIKE $1 ORDER BY resource_id LIMIT 10`, [`${qs}%`])]);
    res.json({ data: r.rows, as_of: ts, source_table: src, status: statusFor(ts, r.rows.length > 0) });
  } catch (e) { fail(res, '/api/resources', src, e); }
});

// GET /api/blast-radius/:resourceId?model= - Wow 1 KPIs (section 11.5 query 1)
app.get('/api/blast-radius/:resourceId', async (req: Request, res: Response) => {
  const src = `${SCHEMA}.sim_failure_result, ${SCHEMA}.twin_current_state`;
  const id = req.params.resourceId; const model = pickModel(req.query.model);
  if (!RESOURCE_ID.test(id)) return bad(res, src, MSG.rid);
  if (!model) return bad(res, src, MSG.model);
  try {
    // sim_failure_result is champion-only (contract s2.13). The champion row is the headline (exposure rounded once, not per customer).
    // Counterfactual models (path_only_v1) have no parent row: aggregate their KPIs from sim_failure_customer_impact_by_model and
    // take the SRLG failure set from the champion row (P5-APP-COUNTERFACTUAL-AGG).
    const [ts, champ, agg, m, s] = await Promise.all([
      asOf(),
      pool.query(`SELECT sim_id, model_name, affected_services, affected_customers, degraded_services,
                    jsonb_array_length(dual_path_both_failed_customer_ids)::int AS dual_path_both_failed,
                    sla_exposure_mrr::float8 AS sla_exposure_mrr, degraded_mrr::float8 AS degraded_mrr, srlg_expanded_resource_ids, simulated_at
                  FROM ${SCHEMA}.sim_failure_result WHERE resource_id = $1 AND model_name = $2 ORDER BY simulated_at DESC LIMIT 1`, [id, 'srlg_graph_v1']),
      model === 'srlg_graph_v1' ? Promise.resolve(null) : pool.query(
        `SELECT MAX(sim_id) AS sim_id, $2::text AS model_name, COALESCE(SUM(down_services), 0)::int AS affected_services,
                COUNT(*) FILTER (WHERE failure_state = 'DOWN')::int AS affected_customers, COALESCE(SUM(degraded_services), 0)::int AS degraded_services,
                COUNT(*) FILTER (WHERE both_paths_failed)::int AS dual_path_both_failed, COALESCE(SUM(sla_exposure_mrr), 0)::float8 AS sla_exposure_mrr,
                COALESCE(SUM(degraded_mrr), 0)::float8 AS degraded_mrr, MAX(simulated_at) AS simulated_at, COUNT(*)::int AS n
           FROM ${SCHEMA}.sim_failure_customer_impact_by_model WHERE resource_id = $1 AND model_name = $2`, [id, model]),
      pool.query(`SELECT COALESCE(array_agg(DISTINCT model_name), '{}') AS models FROM (
                    SELECT model_name FROM ${SCHEMA}.sim_failure_result WHERE resource_id = $1
                    UNION SELECT model_name FROM ${SCHEMA}.sim_failure_customer_impact_by_model WHERE resource_id = $1) u`, [id]),
      pool.query(`SELECT resource_id, resource_type, corridor_id, srlg FROM ${SCHEMA}.twin_current_state WHERE resource_id = $1`, [id]),
    ]);
    const c0 = champ.rows[0] ?? null;
    let result = c0;
    if (agg) {
      const a = agg.rows[0];
      result = a && a.n > 0 ? (({ n: _n, ...k }) => ({ ...k, srlg_expanded_resource_ids: c0?.srlg_expanded_resource_ids ?? null }))(a) : null;
    }
    const data = { result, available_models: m.rows[0]?.models ?? [], resource: s.rows[0] ?? null };
    res.json({ data, as_of: ts, source_table: src, status: statusFor(ts, Boolean(data.result)) });
  } catch (e) { fail(res, '/api/blast-radius', src, e); }
});

// GET /api/blast-radius/:resourceId/customers?model= - one row per impacted customer.
// Reads twin_app.sim_failure_customer_impact_by_model (PK sim_id, customer_id, model_name), which carries model_name and failure_state
// for every model. The old champion-only sim_failure_customer_impact copy is no longer read.
app.get('/api/blast-radius/:resourceId/customers', async (req: Request, res: Response) => {
  const src = `${SCHEMA}.sim_failure_customer_impact_by_model, ${SCHEMA}.customer`;
  const id = req.params.resourceId; const model = pickModel(req.query.model);
  if (!RESOURCE_ID.test(id)) return bad(res, src, MSG.rid);
  if (!model) return bad(res, src, MSG.model);
  try {
    const [ts, r] = await Promise.all([asOf(), pool.query(
      `SELECT i.customer_id::text AS customer_id, COALESCE(c.name, 'Customer ' || i.customer_id::text) AS customer, c.segment,
              i.failure_state, i.sla_exposure_mrr::float8 AS sla_exposure_mrr
         FROM ${SCHEMA}.sim_failure_customer_impact_by_model i
         LEFT JOIN ${SCHEMA}.customer c ON c.customer_id = i.customer_id
        WHERE i.resource_id = $1 AND i.model_name = $2
        ORDER BY i.sla_exposure_mrr DESC, customer`, [id, model])]);
    res.json({ data: r.rows, as_of: ts, source_table: src, status: statusFor(ts, r.rows.length > 0) });
  } catch (e) { fail(res, '/api/blast-radius/customers', src, e); }
});

// GET /api/blast-radius/:resourceId/maintenance - scheduled windows on that span
app.get('/api/blast-radius/:resourceId/maintenance', async (req: Request, res: Response) => {
  const src = `${SCHEMA}.maintenance_window`;
  const id = req.params.resourceId;
  if (!RESOURCE_ID.test(id)) return bad(res, src, MSG.rid);
  try {
    const [ts, r] = await Promise.all([asOf(), pool.query(`SELECT window_id, start_ts, end_ts, status, work_type FROM ${SCHEMA}.maintenance_window WHERE span_id = $1 ORDER BY start_ts DESC LIMIT 5`, [id])]);
    res.json({ data: r.rows, as_of: ts, source_table: src, status: statusFor(ts, r.rows.length > 0) });
  } catch (e) { fail(res, '/api/blast-radius/maintenance', src, e); }
});

// GET /api/corridors?exhausting_within_days=180 - side list (expected: DEN-SLC only)
app.get('/api/corridors', async (req: Request, res: Response) => {
  const src = `${SCHEMA}.sim_capacity_forecast, ${SCHEMA}.corridor`;
  const raw = String(req.query.exhausting_within_days ?? '180');
  const days = /^\d{1,3}$/.test(raw) ? Number(raw) : NaN;
  if (!(days >= 1 && days <= 730)) return bad(res, src, MSG.days);
  try {
    const [ts, r] = await Promise.all([asOf(), pool.query(
      `SELECT f.corridor_id, MAX(c.corridor_name) AS corridor_name, MIN(f.days_to_exhaustion)::int AS days_to_exhaustion, MIN(f.exhaustion_date)::text AS exhaustion_date
         FROM ${SCHEMA}.sim_capacity_forecast f LEFT JOIN ${SCHEMA}.corridor c ON c.corridor_id = f.corridor_id
        WHERE f.model_alias = 'champion' AND f.days_to_exhaustion IS NOT NULL AND f.days_to_exhaustion <= $1
        GROUP BY f.corridor_id ORDER BY 3`, [days])]);
    res.json({ data: r.rows, as_of: ts, source_table: src, status: statusFor(ts, r.rows.length > 0) });
  } catch (e) { fail(res, '/api/corridors', src, e); }
});

// GET /api/corridors/:corridorId/forecast - 12 monthly P10/P50/P90 + exhaustion and pre-build trigger (exhaustion - 180 days)
app.get('/api/corridors/:corridorId/forecast', async (req: Request, res: Response) => {
  const src = `${SCHEMA}.sim_capacity_forecast`;
  const id = req.params.corridorId;
  if (!CORRIDOR_ID.test(id)) return bad(res, src, MSG.cid);
  try {
    const [ts, r] = await Promise.all([asOf(), pool.query(
      `SELECT month::text AS month, forecast_utilization_pct::float8 AS p50, forecast_p10_pct::float8 AS p10, forecast_p90_pct::float8 AS p90,
              exhaustion_date::text AS exhaustion_date, exhaustion_date_p10::text AS exhaustion_date_p10, exhaustion_date_p90::text AS exhaustion_date_p90,
              days_to_exhaustion, exhaustion_threshold_pct::float8 AS threshold_pct, (exhaustion_date - 180)::text AS prebuild_trigger_date, model_name, model_version
         FROM ${SCHEMA}.sim_capacity_forecast WHERE corridor_id = $1 AND model_alias = 'champion' ORDER BY month`, [id])]);
    res.json({ data: r.rows, as_of: ts, source_table: src, status: statusFor(ts, r.rows.length > 0) });
  } catch (e) { fail(res, '/api/corridors/forecast', src, e); }
});

// GET /api/corridors/:corridorId/actuals - last 90 days of daily mean / p95 utilization
app.get('/api/corridors/:corridorId/actuals', async (req: Request, res: Response) => {
  const src = `${SCHEMA}.corridor_utilization_daily`;
  const id = req.params.corridorId;
  if (!CORRIDOR_ID.test(id)) return bad(res, src, MSG.cid);
  try {
    const [ts, r] = await Promise.all([asOf(), pool.query(
      `SELECT util_date::text AS util_date, util_mean_pct::float8 AS util_mean_pct, util_p95_pct::float8 AS util_p95_pct
         FROM ${SCHEMA}.corridor_utilization_daily
        WHERE corridor_id = $1 AND util_date > (SELECT MAX(util_date) FROM ${SCHEMA}.corridor_utilization_daily WHERE corridor_id = $1) - 90
        ORDER BY util_date`, [id])]);
    res.json({ data: r.rows, as_of: ts, source_table: src, status: statusFor(ts, r.rows.length > 0) });
  } catch (e) { fail(res, '/api/corridors/actuals', src, e); }
});

// GET /api/copper/:state - wire centers in copper_sequence order (s2.5) + high-value customers of flagged centers
app.get('/api/copper/:state', async (req: Request, res: Response) => {
  const src = `${SCHEMA}.copper_wire_center, ${SCHEMA}.customer`;
  const st = req.params.state;
  if (!STATE.test(st)) return bad(res, src, MSG.st);
  try {
    const [ts, r] = await Promise.all([asOf(), pool.query(
      `SELECT wc_id, wc_name, decommission_target::text AS decommission_target, high_value_customers, active_circuits, copper_miles::float8 AS copper_miles,
              retirement_readiness_score::float8 AS readiness_score, (high_value_customers > 0 AND decommission_target < DATE '2027-06-01') AS flagged
         FROM ${SCHEMA}.copper_wire_center WHERE state = $1
        ORDER BY ${COPPER_ORDER_BY}`, [st])]);
    const flaggedIds = r.rows.filter((w) => w.flagged).map((w) => w.wc_id);
    const hv = flaggedIds.length ? (await pool.query(`SELECT copper_wc_id AS wc_id, name, segment FROM ${SCHEMA}.customer WHERE high_value_flag AND copper_wc_id = ANY($1) ORDER BY copper_wc_id, name`, [flaggedIds])).rows : [];
    const data = { wire_centers: r.rows.map((w, i) => ({ rank: i + 1, ...w })), high_value_customers: hv };
    res.json({ data, as_of: ts, source_table: src, status: statusFor(ts, r.rows.length > 0) });
  } catch (e) { fail(res, '/api/copper', src, e); }
});

// POST /api/assistant/chat - Lakelink Fiber Splice (D-013), the twin assistant (Responses API, ARCHITECTURE s4.3).
// Final-message rule (QA V5 ruling B, same as the eval ask()): show ONLY the final supervisor message; sub-agent output and
// pre-lookup narration are dropped; an early policy_check required_opening is kept in front if the final message lacks it.
// See finalAnswer() in lib.ts. Designer F1: no task codes in copy.
// Accept: text/event-stream -> SSE (events: meta, message, citations, error, done); otherwise one JSON envelope.
// Fallback: if the Splice endpoint is unset or fails, answer through the Genie space in "Genie mode".
const ASSISTANT_ENDPOINT = (process.env.ASSISTANT_ENDPOINT || '').replace(/[^A-Za-z0-9_-]/g, '');
const GENIE_SPACE_ID = (process.env.GENIE_SPACE_ID || '').replace(/[^a-f0-9]/g, '');
const MAX_MSG = 2000, MAX_TURNS = 10;
interface Turn { role: 'user' | 'assistant'; content: string }
type Mode = 'splice' | 'genie';
interface Answer { mode: Mode; messages: string[]; citations: Citation[] }
const wsHost = () => { const h = process.env.DATABRICKS_HOST || ''; return h.startsWith('http') ? h : `https://${h}`; };

async function askSplice(input: Turn[], signal: AbortSignal): Promise<Answer> {
  const r = await fetch(`${wsHost()}/serving-endpoints/${ASSISTANT_ENDPOINT}/invocations`, {
    method: 'POST', signal,
    headers: { Authorization: `Bearer ${await spToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ input }),
  });
  if (!r.ok) throw new Error(`assistant endpoint returned ${r.status}`);
  const j = (await r.json()) as { output?: RespItem[] };
  const text = finalAnswer(j.output);
  return { mode: 'splice', messages: text ? [text] : [], citations: citationsFrom(j.output) };
}
async function askGenie(message: string, signal: AbortSignal): Promise<Answer> {
  const base = `${wsHost()}/api/2.0/genie/spaces/${GENIE_SPACE_ID}`;
  const h = { Authorization: `Bearer ${await spToken()}`, 'Content-Type': 'application/json' };
  const s = await fetch(`${base}/start-conversation`, { method: 'POST', signal, headers: h, body: JSON.stringify({ content: message }) });
  if (!s.ok) throw new Error(`genie start returned ${s.status}`);
  const st = (await s.json()) as { conversation_id: string; message_id: string };
  for (let i = 0; i < 40; i++) {
    await new Promise((ok) => setTimeout(ok, 2000));
    const m = await fetch(`${base}/conversations/${st.conversation_id}/messages/${st.message_id}`, { signal, headers: h });
    if (!m.ok) throw new Error(`genie poll returned ${m.status}`);
    const mj = (await m.json()) as { status?: string; attachments?: Array<{ text?: { content?: string }; query?: { description?: string } }> };
    if (mj.status === 'COMPLETED') return { mode: 'genie', messages: genieText(mj), citations: [{ tool: 'genie', label: 'Genie space: Lakelink Fiber Network Scenario Twin', route: null }] };
    if (mj.status === 'FAILED' || mj.status === 'CANCELLED') throw new Error(`genie message ${mj.status}`);
  }
  throw new Error('genie timed out');
}
async function answer(input: Turn[], message: string, signal: AbortSignal): Promise<Answer> {
  if (ASSISTANT_ENDPOINT) {
    try { return await askSplice(input, signal); }
    catch (e) { console.error('[assistant] splice failed, trying Genie mode', e); if (!GENIE_SPACE_ID) throw e; }
  }
  if (GENIE_SPACE_ID) return askGenie(message, signal);
  throw new Error('no assistant configured');
}

app.post('/api/assistant/chat', async (req: Request, res: Response) => {
  const src = 'assistant';
  const sse = String(req.headers.accept || '').includes('text/event-stream');
  if (!ASSISTANT_ENDPOINT && !GENIE_SPACE_ID) {
    res.status(503).json({ data: null, as_of: null, source_table: src, status: 'empty', message: 'Lakelink Fiber Splice is not yet available' });
    return;
  }
  const raw = (req.body ?? {}) as { message?: unknown; history?: unknown };
  const message = typeof raw.message === 'string' ? raw.message.trim() : '';
  if (!message || message.length > MAX_MSG) return bad(res, src, `Message must be 1 to ${MAX_MSG} characters`);
  const history: Turn[] = Array.isArray(raw.history)
    ? (raw.history as unknown[]).filter((t): t is Turn => typeof t === 'object' && t !== null && ((t as Turn).role === 'user' || (t as Turn).role === 'assistant') && typeof (t as Turn).content === 'string')
        .slice(-MAX_TURNS).map((t) => ({ role: t.role, content: t.content.slice(0, MAX_MSG) }))
    : [];
  const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 120_000);
  const input: Turn[] = [...history, { role: 'user', content: message }];
  if (!sse) {
    try {
      const a = await answer(input, message, ctl.signal);
      res.json({ data: a, as_of: new Date().toISOString(), source_table: src, status: a.messages.length ? 'ok' : 'empty' });
    } catch (e) { fail(res, '/api/assistant/chat', src, e); }
    finally { clearTimeout(timer); }
    return;
  }
  // SSE: headers first, keep-alive comments while the supervisor works, then one event per assistant message.
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write(sseFrame('meta', { mode: ASSISTANT_ENDPOINT ? 'splice' : 'genie' }));
  const ping = setInterval(() => res.write(': ping\n\n'), 10_000);
  res.on('close', () => { if (!res.writableEnded) ctl.abort(); });
  try {
    const a = await answer(input, message, ctl.signal);
    if (a.mode === 'genie') res.write(sseFrame('meta', { mode: 'genie' }));
    for (const m of a.messages) res.write(sseFrame('message', { text: m }));
    res.write(sseFrame('citations', a.citations));
    res.write(sseFrame('done', { status: a.messages.length ? 'ok' : 'empty', as_of: new Date().toISOString() }));
  } catch (e) {
    console.error('[/api/assistant/chat]', e);
    res.write(sseFrame('error', { message: 'Could not reach Lakelink Fiber Splice' }));
  } finally { clearInterval(ping); clearTimeout(timer); res.end(); }
});

app.use('/api', (_req, res) => res.status(404).json({ data: null, as_of: null, source_table: '', status: 'error', message: 'Unknown route' }));

const dist = path.resolve(__dirname, '..', 'dist');
app.use(express.static(dist, { index: false, maxAge: '1h' }));
app.get('*', (_req, res) => res.sendFile(path.join(dist, 'index.html')));

const server = app.listen(PORT, () => console.log(`Lakelink Fiber Scenario Twin listening on ${PORT} (schema ${SCHEMA})`));

// Graceful shutdown: the platform sends SIGTERM and waits 15s. Stop accepting, drop idle keep-alives,
// let in-flight requests finish, close the pg pool, then exit. Hard exit at 10s so we stay inside the window.
let stopping = false;
function shutdown(sig: string) {
  if (stopping) return; stopping = true;
  console.log(`[shutdown] ${sig} received, closing`);
  setTimeout(() => { console.error('[shutdown] forced exit after 10s'); process.exit(1); }, 10_000).unref();
  server.close(() => {
    pool.end().then(() => { console.log('[shutdown] clean exit'); process.exit(0); })
      .catch((e) => { console.error('[shutdown] pool.end failed', e); process.exit(1); });
  });
  server.closeIdleConnections();
  setTimeout(() => server.closeAllConnections(), 5_000).unref(); // long SSE streams get 5s, then cut
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
