import { NextResponse } from "next/server";
import { probeHalaLlm } from "@/lib/ai/hala";

export const maxDuration = 60;
export const dynamic = "force-dynamic";

const CACHE_TTL = 5 * 60 * 1000; // 5 min
let cachedHealth: { anthropic: boolean; provider: string | null; timestamp: number } | null = null;

export async function GET() {
  const now = Date.now();
  if (cachedHealth && now - cachedHealth.timestamp < CACHE_TTL) {
    return NextResponse.json(cachedHealth);
  }

  const probe = await probeHalaLlm();
  cachedHealth = { anthropic: probe.ok, provider: probe.provider, timestamp: now };
  return NextResponse.json(cachedHealth);
}
