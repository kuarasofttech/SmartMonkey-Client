/**
 * `smartmonkey sync` — smartmonkey/cases.json and the blueprint's flows ⇄ a Plane
 * project's test cases, through a Plane sync link (Test cases → Sync in Plane).
 *
 * The same rules as SmartMonkey's server (organiclaw src/testing/plane-sync.ts):
 *  - Each synced case has a BASE in smartmonkey/.plane-sync.json: Plane's
 *    revision and a hash of our content at the last sync.
 *  - Changed only in Plane: take Plane's. Changed only here: push with the base
 *    rev. Changed on both: push anyway; Plane holds a conflict for a person to
 *    resolve, and we keep ours until then.
 *  - First sync of a case both sides have with different content: Plane wins.
 *  - Retired in Plane: removed here. Synced, then deleted here: retired in Plane.
 *  - New cases from here arrive in Plane as proposed (origin "drafted"), to be
 *    accepted by a person, and come back renamed to their Plane key.
 *  - Plane owns workItems/platforms/since/retiredIn/flow; they don't count as
 *    content.
 * No dependencies; fetch is injectable for tests.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { planeBase } from './connectors/plane.mjs';

const NOT_CONTENT = new Set(['id', '_id', 'rev', 'workItems', 'platforms', 'since', 'retiredIn', 'flow', 'resetPin', 'from', 'origin']);
const PLANE_KEY = /^[A-Z][A-Z0-9]{0,11}-TC-\d{1,9}$/;

const stable = v => Array.isArray(v) ? `[${v.map(stable).join(',')}]`
  : v && typeof v === 'object' ? `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`
  : JSON.stringify(v ?? null);

/**
 * A step's synced content, written the way the format stores it: an empty expect,
 * `parallel: false` and absent timing are left out, and a one-item actor list is
 * the actor. Which phone does a step and its timing ARE content (OCLAW-64): a
 * change to them must sync like a change to the text.
 */
function stepContent(s) {
  const out = { do: s.do };
  if (s.expect) out.expect = s.expect;
  if (s.actor !== undefined && s.actor !== null) {
    const who = Array.isArray(s.actor) ? [...new Set(s.actor)] : [s.actor];
    out.actor = who.length === 1 ? who[0] : who;
  }
  if (s.parallel) out.parallel = true;
  for (const k of ['within', 'notBefore', 'from']) if (typeof s[k] === 'number') out[k] = s[k];
  if (s.saves) out.saves = s.saves;
  return out;
}

export function contentHash(c) {
  const content = {};
  for (const [k, v] of Object.entries(c)) {
    if (NOT_CONTENT.has(k) || v === undefined || v === null) continue;
    if (Array.isArray(v) && !v.length) continue;
    if (typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length) continue;
    if (k === 'data') { content[k] = Object.fromEntries(Object.entries(v).map(([a, b]) => [a, String(b)])); continue; }
    content[k] = v;
  }
  if (content.priority === 'medium') delete content.priority;
  if (Array.isArray(content.steps)) content.steps = content.steps.map(stepContent);
  return createHash('sha256').update(stable(content)).digest('hex').slice(0, 16);
}

/** What to do, given our cases (import shape: `id` is ours), Plane's export, and the bases. Pure. */
export function planSync(local, plane, base) {
  const plan = { take: [], push: [], drop: [], retire: [], conflicts: [], inStep: {} };
  const byId = new Map(local.map(c => [String(c.id).toLowerCase(), c]));
  const seen = new Set();
  const waiting = new Set((plane.conflicts || []).map(k => k.toLowerCase()));
  for (const k of plane.conflicts || []) { if (base[k]) plan.inStep[k] = { ...base[k], held: true }; plan.conflicts.push(k); }
  for (const p of plane.cases || []) {
    const key = p.id; const mine = byId.get(key.toLowerCase()); const b = base[key]; const rev = Number(p.rev) || 1;
    if (mine) seen.add(key.toLowerCase());
    if (!mine) { if (b) plan.retire.push(key); else plan.take.push(p); continue; }
    const ours = contentHash(mine);
    if (!b) { if (ours === contentHash(p)) plan.inStep[key] = { rev, hash: ours }; else plan.take.push(p); continue; }
    // Plane held it as a conflict and a person has resolved it since: the resolution wins.
    if (b.held) { if (ours === contentHash(p)) plan.inStep[key] = { rev, hash: ours }; else plan.take.push(p); continue; }
    const localChanged = ours !== b.hash; const planeChanged = rev !== b.rev;
    if (localChanged && planeChanged && ours === contentHash(p)) plan.inStep[key] = { rev, hash: ours };   // both moved to the same thing (e.g. a resolved conflict)
    else if (localChanged && planeChanged) { plan.push.push({ ...mine, id: key, rev: b.rev }); plan.conflicts.push(key); }
    else if (localChanged) plan.push.push({ ...mine, id: key, rev: b.rev });
    else if (planeChanged) plan.take.push(p);
    else plan.inStep[key] = b;
  }
  const retired = new Set((plane.retired || []).flatMap(r => [r.id.toLowerCase(), String(r.external_id || '').toLowerCase()]).filter(Boolean));
  for (const c of local) {
    const id = String(c.id).toLowerCase();
    if (seen.has(id) || waiting.has(id)) continue;
    if (retired.has(id)) { plan.drop.push(c.id); continue; }
    if (PLANE_KEY.test(c.id) && base[c.id]) continue;   // out of the link's scope now
    plan.push.push({ ...c, origin: c.origin || 'drafted' });
  }
  return plan;
}

/** Our cases after the plan: Plane's versions in (Plane-owned fields too), retired out, new ones renamed. */
export function applyPlan(local, plan, renames) {
  const drop = new Set(plan.drop.map(d => d.toLowerCase()));
  const taken = new Map(plan.take.map(p => [p.id.toLowerCase(), p]));
  const out = [];
  for (const c of local) {
    const id = String(c.id).toLowerCase();
    if (drop.has(id)) continue;
    const theirs = taken.get(id);
    if (theirs) { const { rev, ...rest } = theirs; out.push(rest); taken.delete(id); continue; }
    const renamed = renames.get(c.id);
    out.push(renamed ? { ...c, id: renamed } : c);
  }
  for (const p of taken.values()) { const { rev, ...rest } = p; out.push(rest); }
  return out;
}

function client(creds, fetchImpl = fetch) {
  const call = async (method, path, body) => {
    const res = await fetchImpl(planeBase(creds) + path, {
      method, headers: { 'X-Api-Key': creds.apiKey, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let data; try { data = text ? JSON.parse(text) : undefined; } catch { data = text; }
    if (!res.ok) throw new Error(`Plane: ${(data && data.error) || `HTTP ${res.status}`}`);
    return data;
  };
  const link = encodeURIComponent(creds.linkId);
  return {
    export: () => call('GET', `/test-cases/export/?link=${link}&state=active,proposed`),
    import: cases => call('POST', `/test-cases/import/?link=${link}`, { cases }),
    retire: async key => {
      const all = await call('GET', '/test-cases/?state=active,proposed,conflict');
      const hit = all.find(c => c.key.toLowerCase() === key.toLowerCase());
      if (hit) await call('DELETE', `/test-cases/${hit.id}/`);
    },
    flows: flows => call('POST', '/test-flows/import-blueprint/', { flows }),
    log: entry => call('POST', `/test-sync-links/${link}/logs/`, entry),
  };
}

/**
 * Sync the kit folder (smartmonkey/). `dryRun` reports the plan and writes nothing.
 * Returns a summary; throws on a Plane error before anything is written here.
 */
export async function syncKit(kitDir, creds, { dryRun = false, fetchImpl, trigger = 'manual' } = {}) {
  for (const f of ['url', 'workspace', 'project', 'linkId', 'apiKey']) {
    if (!creds || !creds[f]) throw new Error(`Plane isn't set up for sync: ${f} is missing. Connect Plane in \`smartmonkey app\` (with the sync link id), or set PLANE_URL, PLANE_WORKSPACE, PLANE_PROJECT, PLANE_LINK and PLANE_API_KEY.`);
  }
  const casesPath = join(kitDir, 'cases.json');
  const basePath = join(kitDir, '.plane-sync.json');
  const raw = existsSync(casesPath) ? JSON.parse(readFileSync(casesPath, 'utf-8')) : [];
  const local = Array.isArray(raw) ? raw : raw.cases || [];
  const state = existsSync(basePath) ? JSON.parse(readFileSync(basePath, 'utf-8')) : {};
  const sameTarget = state.url === creds.url && state.project === creds.project && state.linkId === creds.linkId;
  const base = sameTarget ? state.base || {} : {};
  const api = client(creds, fetchImpl);
  const plane = await api.export();
  const plan = planSync(local, plane, base);
  const summary = {
    dryRun, take: plan.take.map(p => p.id), push: plan.push.map(p => p.id), drop: plan.drop, retire: plan.retire,
    // A push of a case both sides changed may still go through; only Plane's answer says it's a conflict.
    conflicts: dryRun ? [...plan.conflicts] : plan.conflicts.filter(k => !plan.push.some(p => p.id === k)), flows: 0, errors: [],
  };
  if (dryRun) return summary;

  const next = { ...plan.inStep };
  const renames = new Map();
  if (plan.push.length) {
    const res = await api.import(plan.push);
    const pushed = new Map(plan.push.map(p => [p.id.toLowerCase(), p]));
    for (const e of [...res.created, ...res.updated, ...res.unchanged]) {
      const p = pushed.get(e.id.toLowerCase());
      if (!p) continue;
      if (e.id !== e.key) renames.set(e.id, e.key);
      next[e.key] = { rev: e.rev, hash: contentHash(p) };
    }
    for (const c of res.conflicts) { if (base[c.key]) next[c.key] = { ...base[c.key], held: true }; if (!summary.conflicts.includes(c.key)) summary.conflicts.push(c.key); }
  }
  for (const key of plan.retire) {
    try { await api.retire(key); } catch (e) { summary.errors.push(`retire ${key}: ${e.message}`); if (base[key]) next[key] = base[key]; }
  }
  for (const p of plan.take) next[p.id] = { rev: Number(p.rev) || 1, hash: contentHash(p) };

  // The blueprint's flows go to Plane too, so cases can be grouped by flow there.
  const bpPath = join(kitDir, 'blueprint.json');
  if (existsSync(bpPath)) {
    try {
      const bp = JSON.parse(readFileSync(bpPath, 'utf-8'));
      if (Array.isArray(bp.flows) && bp.flows.length) {
        const r = await api.flows(bp.flows.map(f => ({ id: f.id, name: f.name, entryScreen: f.entryScreen, steps: f.steps || [], danger: f.danger, notes: f.notes })));
        summary.flows = r.created.length + r.updated.length;
      }
    } catch (e) { summary.errors.push(`flows: ${e.message}`); }
  }

  const after = applyPlan(local, plan, renames);
  writeFileSync(casesPath, JSON.stringify(Array.isArray(raw) ? after : { ...raw, cases: after }, null, 2) + '\n');
  writeFileSync(basePath, JSON.stringify({ url: creds.url, project: creds.project, linkId: creds.linkId, syncedAt: new Date().toISOString(), base: next }, null, 2) + '\n');
  await api.log({
    trigger, pulled: plan.take.length, pushed: plan.push.length - summary.conflicts.filter(k => plan.push.some(p => p.id.toLowerCase() === k.toLowerCase())).length,
    conflicts: summary.conflicts.length, errors: summary.errors, message: 'smartmonkey-client',
  }).catch(() => undefined);
  return summary;
}
