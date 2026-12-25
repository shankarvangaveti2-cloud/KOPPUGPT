import { NextResponse } from "next/server";
import { AVAILABLE_MODELS } from "@/lib/ai/models";

export const runtime = "nodejs";

// Reports configuration state and the server-resolved model catalog.
// There is no single configured chat model: the model used for a
// request is resolved per-request from the category the client sends
// (see lib/ai/models.ts). Exposes only public model IDs/names.
export async function GET() {
  return NextResponse.json({
    ok: true,
    provider: "NVIDIA",
    configured: Boolean(process.env.NVIDIA_API_KEY),
    models: Object.entries(AVAILABLE_MODELS).map(([category, model]) => ({
      category,
      name: model.displayName,
      id: model.id,
    })),
  });
}
