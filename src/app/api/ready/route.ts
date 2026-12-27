import { readinessReport } from "@/server/ops/health";

export async function GET() {
  const report = await readinessReport();
  return Response.json(report, { status: report.ok ? 200 : 503 });
}
