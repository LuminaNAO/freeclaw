import { createScopedVitestConfig } from "./vitest.scoped-config.ts";

export default createScopedVitestConfig(["src/{agents,auto-reply,commands}/**/*.test.ts"]);
