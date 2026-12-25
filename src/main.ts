#!/usr/bin/env node

import { runApplication } from "./cli/application.ts";
import { withoutCallLog } from "./core/http/playwright-error.ts";
import { embeddedVersion } from "./core/version.ts";

runApplication(process.argv.slice(2), { version: embeddedVersion() }).catch((error: unknown) => {
  const message = withoutCallLog(error instanceof Error ? error.message : String(error));
  console.error(`mini-edith: ${message}`);
  process.exitCode = 1;
});
