import { loadDotEnv } from "./dotenv.js";
import { runServiceRestartWorker } from "./restart-service-run.js";

loadDotEnv();
await runServiceRestartWorker(process.argv.slice(2));
