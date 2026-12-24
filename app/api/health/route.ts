import { NextResponse } from "next/server";
export const runtime = "nodejs";
export async function GET() {
  return NextResponse.json({
    ok: true,
    provider: "NVIDIA",
    configured: Boolean(process.env.NVIDIA_API_KEY),
    model: process.env.NVIDIA_MODEL_ID || "nvidia/nemotron-3.5-super-vl-120b-a12b",
  });
}
