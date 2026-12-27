export async function GET() {
  return Response.json({ ok: true, live: true }, { status: 200 });
}
