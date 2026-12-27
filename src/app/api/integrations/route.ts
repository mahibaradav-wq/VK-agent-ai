import { integrationStatus } from "@/server/ops/health";

export async function GET() {
  const integrations = integrationStatus();
  return Response.json(
    {
      ok: true,
      integrations,
    },
    { status: 200 },
  );
}
