import { defineConfig } from "@trigger.dev/sdk";

export default defineConfig({
  project: process.env.TRIGGER_PROJECT_REF || "proj_set_me",
  dirs: ["./src/trigger"],
  maxDuration: 600,
  retries: { enabledInDev: true, default: { maxAttempts: 3, minTimeoutInMs: 2000, maxTimeoutInMs: 10000, factor: 2 } },
});
