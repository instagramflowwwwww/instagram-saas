import { NextResponse } from "next/server"
import { getApiUserId } from "@/lib/api-auth"
import { prisma } from "@/lib/prisma"
import { CVN_APP_ID, CVN_META_APP_ID, CVN_ARM_WINDOW_MS } from "@/lib/cvn-config"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const ARM_WINDOW_MS = CVN_ARM_WINDOW_MS
const CONNECTION_TTL_MS = 10 * 60 * 1000

export async function POST(request: Request) {
  const userId = await getApiUserId(request)
  if (!userId) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 })
  }

  const body = (await request.json().catch(() => ({}))) || {}
  const appConfigId = String(body.appConfigId || "").trim()
  const username = String(body.username || "").trim().replace(/^@/, "").toLowerCase()
  if (appConfigId !== CVN_APP_ID || !/^[a-z0-9._]{1,30}$/.test(username)) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 })
  }

  const app = await prisma.instagramApp.findFirst({
    where: { id: appConfigId, userId, metaAppId: CVN_META_APP_ID, loginType: "unified" },
    select: { id: true, name: true, unifiedConfigId: true },
  })
  if (!app?.unifiedConfigId || app.name?.trim().toLowerCase() !== "novaconexao") {
    return NextResponse.json({ error: "unified_app_not_found" }, { status: 404 })
  }

  const connection = await prisma.$transaction(async (tx) => {
    // Serialize reservations per owner, including requests from multiple devices.
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR UPDATE`
    const cutoff = new Date(Date.now() - ARM_WINDOW_MS)
    await tx.apiConnectionRequest.updateMany({
      where: { userId, status: "armed", createdAt: { lte: cutoff } },
      data: { status: "expired" },
    })
    const recent = await tx.apiConnectionRequest.findMany({
      where: {
        userId,
        status: "armed",
        createdAt: { gt: cutoff },
      },
      take: 2,
      select: { id: true },
    })
    if (recent.length) return null

    return tx.apiConnectionRequest.create({
      data: {
        userId,
        appConfigId,
        expectedUsername: username,
        status: "armed",
        expiresAt: new Date(Date.now() + CONNECTION_TTL_MS),
      },
      select: { id: true, expiresAt: true },
    })
  })
  if (!connection) {
    return NextResponse.json({ error: "arm_already_pending" }, { status: 409 })
  }
  return NextResponse.json({
    id: connection.id,
    appConfigId,
    expectedUsername: username,
    expiresAt: connection.expiresAt,
  }, { status: 201 })
}
