import { randomBytes } from "crypto"
import { NextRequest, NextResponse } from "next/server"
import { buildAuthorizeUrlForApp, getRedirectUriForApp } from "@/lib/instagram-meta"
import { prisma } from "@/lib/prisma"
import { sealPayload } from "@/lib/secure-store"
import { CVN_APP_ID, CVN_META_APP_ID, CVN_ARM_WINDOW_MS } from "@/lib/cvn-config"

const ARM_WINDOW_MS = CVN_ARM_WINDOW_MS

function errorPage() {
  return new NextResponse(
    '<!doctype html><html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>InstaFlow</title><body style="font:16px system-ui;margin:2rem"><h2>Conexão CVN não iniciada</h2><p>Volte ao PUBLICAR CVN e retome somente a conexão. Nenhum Story precisa ser repetido.</p></body></html>',
    { status: 400, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } }
  )
}

// With no armed request the caller's existing quick-connect behavior remains
// exactly as it was, including its pinned/default App Meta choice.
export async function consumeArmedCvnConnection(
  request: NextRequest,
  userId: string
): Promise<NextResponse | null> {
  const now = new Date()
  const armed = await prisma.apiConnectionRequest.findMany({
    where: {
      userId,
      status: "armed",
      createdAt: { gt: new Date(now.getTime() - ARM_WINDOW_MS) },
      expiresAt: { gt: now },
    },
    take: 2,
    select: { id: true, appConfigId: true, expectedUsername: true, expiresAt: true },
  })
  if (armed.length === 0) return null
  if (armed.length !== 1 || !armed[0].expectedUsername) return errorPage()

  const app = await prisma.instagramApp.findFirst({
    where: {
      id: CVN_APP_ID,
      userId,
      metaAppId: CVN_META_APP_ID,
      loginType: "unified",
    },
    select: { id: true, name: true, metaAppId: true, loginType: true, unifiedConfigId: true },
  })
  if (armed[0].appConfigId !== CVN_APP_ID ||
      !app?.unifiedConfigId || app.name?.trim().toLowerCase() !== "novaconexao")
    return errorPage()

  const redirectUri = getRedirectUriForApp(app, request)
  const state = sealPayload({
    userId,
    appConfigId: app.id,
    expectedUsername: armed[0].expectedUsername,
    redirectUri,
    connectionRequestId: armed[0].id,
    nonce: randomBytes(18).toString("hex"),
    expiresAt: armed[0].expiresAt.getTime(),
  })
  const authorizeUrl = buildAuthorizeUrlForApp({ app, redirectUri, state })
  const claimed = await prisma.apiConnectionRequest.updateMany({
    where: {
      id: armed[0].id, userId, appConfigId: app.id, status: "armed",
      createdAt: { gt: new Date(Date.now() - ARM_WINDOW_MS) },
      expiresAt: { gt: new Date() },
    },
    data: { status: "pending" },
  })
  if (claimed.count !== 1) return errorPage()

  return NextResponse.redirect(authorizeUrl, {
    headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
  })
}
