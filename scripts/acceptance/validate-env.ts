import { inspectAcceptanceEnvironment } from "../../src/server/acceptance/env-guard";

const report = inspectAcceptanceEnvironment(process.env);
if (report.warnings.length > 0) {
  for (const warning of report.warnings) {
    console.warn(`WARN ${warning}`);
  }
}
if (!report.ok) {
  console.error("ACCEPTANCE ENV: FAIL");
  for (const error of report.errors) {
    console.error(`- ${error}`);
  }
  process.exit(1);
}

console.log("ACCEPTANCE ENV: PASS");
console.log(`database=${report.databaseName} host=${report.databaseHost}`);
