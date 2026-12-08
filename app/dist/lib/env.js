import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

//#region server/lib/env.ts
const file = resolve(process.cwd(), "runtime.json");
if (existsSync(file)) {
	const cfg = JSON.parse(readFileSync(file, "utf8"));
	for (const [k, v] of Object.entries(cfg)) if (!process.env[k] && v) process.env[k] = v;
}

//#endregion
export {  };