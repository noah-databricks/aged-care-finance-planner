import "./lib/env.js";
import { getBootstrap } from "./lib/bootstrap.js";
import { initLlm } from "./lib/llm.js";
import { ensureWorkingScenario, initStore } from "./lib/store.js";
import { scheduleMirror } from "./lib/mirror.js";
import { registerApi } from "./routes/api.js";
import { registerWorkbook } from "./routes/workbook.js";
import { registerAgent } from "./routes/agent.js";
import { analytics, createApp, lakebase, server, serving } from "@databricks/appkit";

//#region server/server.ts
createApp({
	plugins: [
		analytics(),
		lakebase(),
		server(),
		serving()
	],
	async onPluginsReady(appkit) {
		initStore(appkit.lakebase);
		const endpoint = appkit.serving();
		initLlm((body) => endpoint.invoke(body));
		appkit.server.extend((app) => {
			registerApi(app);
			registerWorkbook(app);
			registerAgent(app);
		});
		ensureWorkingScenario().then((created) => {
			if (created) scheduleMirror("REFORECAST", 200);
		}).catch((e) => console.error("[store] working scenario:", e.message));
		getBootstrap().catch((e) => console.error("[bootstrap] warm-up failed:", e.message));
	}
}).catch(console.error);

//#endregion
export {  };