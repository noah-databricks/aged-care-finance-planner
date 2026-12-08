import './lib/env';
import { createApp, analytics, lakebase, server, serving } from '@databricks/appkit';
import { getBootstrap } from './lib/bootstrap';
import { initLlm } from './lib/llm';
import { ensureWorkingScenario, initStore } from './lib/store';
import { scheduleMirror } from './lib/mirror';
import { registerApi } from './routes/api';
import { registerWorkbook } from './routes/workbook';
import { registerAgent } from './routes/agent';

createApp({
  plugins: [
    analytics(),
    lakebase(),
    server(),
    serving(),
  ],
  async onPluginsReady(appkit) {
    initStore(appkit.lakebase);
    const endpoint = appkit.serving();
    initLlm((body) => endpoint.invoke(body));
    appkit.server.extend((app) => { registerApi(app); registerWorkbook(app); registerAgent(app); });
    void ensureWorkingScenario().then((created) => { if (created) scheduleMirror('REFORECAST', 200); }).catch((e) => console.error('[store] working scenario:', (e as Error).message));
    // warm the engine inputs so the first page load is quick
    void getBootstrap().catch((e) => console.error('[bootstrap] warm-up failed:', (e as Error).message));
  },
}).catch(console.error);
