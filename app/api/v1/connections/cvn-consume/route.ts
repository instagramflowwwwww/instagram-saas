import { NextRequest, NextResponse } from "next/server"
import { getApiUserId } from "@/lib/api-auth"
import { consumeArmedCvnConnection } from "@/lib/cvn-handoff"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

// The existing bio-link server authenticates as the same InstaFlow owner.
// Only an already armed CVN request may override its legacy routing.
export async function POST(request: NextRequest) {
  const userId = await getApiUserId(request)
  const headers = { "Cache-Control": "no-store" }
  if (!userId)
    return NextResponse.json({ error: "unauthorized" }, { status: 401, headers })
  const result = await consumeArmedCvnConnection(request, userId)
  if (!result) return new NextResponse(null, { status: 204, headers })
  const authorizeUrl = result.headers.get("location")
  if (result.status !== 307 || !authorizeUrl)
    return NextResponse.json({ error: "cvn_handoff_failed" }, { status: 409, headers })
  return NextResponse.json({ authorizeUrl }, { headers })
}
