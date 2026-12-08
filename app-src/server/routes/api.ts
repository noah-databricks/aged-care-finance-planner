import type { Application, Request, Response } from 'express';
import { z } from 'zod';
import type { Mode } from '../../shared/engine/analysis';
import { getBootstrap } from '../lib/bootstrap';
import { mirrorStatus, scheduleMirror } from '../lib/mirror';
import { createScenario, getAudit, getPlanState, saveInputs, setStatus } from '../lib/store';
import { draftCommentary, getCommentary, putCommentary, type Commentary } from '../agents/commentary';
import { approve, dismiss, getInbox, replan, runSentinel } from '../agents/sentinel';

const user = (req: Request) => String(req.headers['x-forwarded-email'] ?? req.headers['x-forwarded-preferred-username'] ?? process.env.DEV_USER_EMAIL ?? 'local.dev@ridgeline.example');

const wrap = (fn: (req: Request, res: Response) => Promise<unknown>) => async (req: Request, res: Response) => {
  try {
    const out = await fn(req, res);
    if (!res.headersSent) res.json(out === undefined ? { ok: true } : out);
  } catch (e) {
    console.error(`[api] ${req.method} ${req.path}:`, e);
    if (!res.headersSent) res.status(500).json({ error: (e as Error).message });
  }
};

const DriverIn = z.object({ residence_id: z.string(), month: z.string().nullable(), driver_id: z.string(), value: z.number().nullable() });
const LineIn = z.object({ residence_id: z.string(), month: z.string(), account_id: z.string(), amount: z.number().nullable(), note: z.string().nullable().optional() });
const SaveBody = z.object({ scenario_id: z.string(), drivers: z.array(DriverIn).default([]), lines: z.array(LineIn).default([]) });

export function registerApi(app: Application) {
  app.get('/api/me', wrap(async (req) => ({ email: user(req) })));
  app.get('/api/bootstrap', wrap(async () => getBootstrap()));
  app.get('/api/plan-state', wrap(async () => getPlanState()));

  app.post('/api/inputs', wrap(async (req) => {
    const b = SaveBody.parse(req.body);
    await saveInputs(user(req), b.scenario_id,
      b.drivers.map((d) => ({ ...d, scenario_id: b.scenario_id, value: d.value as number })),
      b.lines.map((l) => ({ ...l, scenario_id: b.scenario_id, amount: l.amount as number })));
    scheduleMirror(b.scenario_id);
    return { ok: true, state: await getPlanState() };
  }));

  app.post('/api/scenarios', wrap(async (req) => {
    const b = z.object({ name: z.string().min(1).max(60), base: z.string().default('BASE'), copy_from: z.string().nullable().default(null), description: z.string().nullable().default(null) }).parse(req.body);
    const id = await createScenario(user(req), b.name, b.base, b.copy_from, b.description);
    scheduleMirror(id, 200);
    return { scenario_id: id, state: await getPlanState() };
  }));

  app.post('/api/scenarios/:id/status', wrap(async (req) => {
    const b = z.object({ status: z.enum(['Draft', 'Submitted', 'Approved']) }).parse(req.body);
    await setStatus(user(req), String(req.params.id), b.status);
    return { state: await getPlanState() };
  }));

  app.get('/api/scenarios/:id/sync', wrap(async (req) => mirrorStatus(String(req.params.id)) ?? { state: 'synced' }));
  app.get('/api/audit', wrap(async (req) => getAudit(req.query.scenario ? String(req.query.scenario) : null)));

  // ---- pack commentary ----
  app.get('/api/commentary', wrap(async (req) => {
    const { period, scope, mode } = z.object({ period: z.string(), scope: z.string(), mode: z.enum(['MONTH', 'YTD', 'FY']) }).parse(req.query);
    return (await getCommentary(period, scope, mode)) ?? null;
  }));
  app.post('/api/commentary/draft', wrap(async (req) => {
    const { period, scope, mode } = z.object({ period: z.string(), scope: z.string(), mode: z.enum(['MONTH', 'YTD', 'FY']) }).parse(req.body);
    const c = await draftCommentary(await getBootstrap(), await getPlanState(), scope, mode as Mode);
    await putCommentary(period, scope, mode, c, c.source, 'Overnight close check');
    return c;
  }));
  app.put('/api/commentary', wrap(async (req) => {
    const b = z.object({ period: z.string(), scope: z.string(), mode: z.string(), body: z.any() }).parse(req.body);
    await putCommentary(b.period, b.scope, b.mode, { ...(b.body as Commentary), source: 'edited' }, 'edited', user(req));
    return getCommentary(b.period, b.scope, b.mode);
  }));

  // ---- decision inbox ----
  app.get('/api/inbox', wrap(async () => getInbox()));
  app.post('/api/inbox/run', wrap(async () => runSentinel(await getBootstrap(), await getPlanState())));
  app.post('/api/inbox/:id/replan', wrap(async (req) => {
    const b = z.object({ option_id: z.string(), instruction: z.string().min(3).max(500) }).parse(req.body);
    return replan(await getBootstrap(), await getPlanState(), String(req.params.id), b.option_id.replace('*', ''), b.instruction);
  }));
  app.post('/api/inbox/:id/approve', wrap(async (req) => {
    const b = z.object({ option_id: z.string().nullable() }).parse(req.body);
    const out = await approve(await getBootstrap(), user(req), String(req.params.id), b.option_id);
    return { ...out, state: await getPlanState() };
  }));
  app.post('/api/inbox/:id/dismiss', wrap(async (req) => { await dismiss(user(req), String(req.params.id)); return { ok: true }; }));
}
