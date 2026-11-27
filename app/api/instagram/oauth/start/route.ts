import { randomBytes } from "crypto"
import { NextRequest, NextResponse } from "next/server"
import { getServerSession } from "next-auth"
import { authOptions } from "@/lib/auth"
import { ensureDefaultInstagramApp } from "@/lib/instagram-default-app"
import {
  buildAuthorizeUrlForApp,
  getInstagramRedirectUri,
} from "@/lib/instagram-meta"
import { prisma } from "@/lib/prisma"
import { sealPayload } from "@/lib/secure-store"

export const runtime = "nodejs"

function redirectToMetaApp(
  request: NextRequest,
  error: string,
  popupMode: boolean
) {
  const url = new URL("/dashboard/meta-app", request.url)
  url.searchParams.set("error", error)
  if (popupMode) {
    url.searchParams.set("oauthPopup", "1")
  }
  return NextResponse.redirect(url)
}

export async function GET(request: NextRequest) {
  const session = await getServerSession(authOptions)
  const popupMode = request.nextUrl.searchParams.get("popup") === "1"

  if (!session?.user?.id) {
    return NextResponse.redirect(new URL("/login", request.url))
  }

  const requestedAppConfigId = String(
    request.nextUrl.searchParams.get("appConfigId") || ""
  ).trim()

  type OAuthStartApp = {
    id: string
    metaAppId: string
    loginType: string
    unifiedConfigId: string | null
  }
  let app: OAuthStartApp | null = null

  if (requestedAppConfigId) {
    app = await prisma.instagramApp.findFirst({
      where: {
        id: requestedAppConfigId,
        userId: session.user.id,
      },
      select: {
        id: true,
        metaAppId: true,
        loginType: true,
        unifiedConfigId: true,
      },
    })
    if (!app) {
      return redirectToMetaApp(request, "app_not_configured", popupMode)
    }
  } else {
    // Sem app escolhido: usa o que tem menos contas, pra distribuir sozinho
    // entre os vários Apps Meta sem precisar selecionar antes de conectar.
    let apps = await prisma.instagramApp.findMany({
      where: { userId: session.user.id },
      orderBy: { createdAt: "asc" },
      select: {
        id: true,
        metaAppId: true,
        loginType: true,
        unifiedConfigId: true,
        _count: { select: { accounts: true } },
      },
    })

    // Primeira conexão deste usuário, sem nenhum app próprio configurado
    // ainda: garante o App padrão (Live, sem convite de testador) antes de
    // desistir — isso não mexe em nada que o usuário já tenha cadastrado.
    if (apps.length === 0) {
      const defaultAppId = await ensureDefaultInstagramApp(session.user.id)
      if (defaultAppId) {
        apps = await prisma.instagramApp.findMany({
          where: { userId: session.user.id },
          orderBy: { createdAt: "asc" },
          select: {
            id: true,
            metaAppId: true,
            loginType: true,
            unifiedConfigId: true,
            _count: { select: { accounts: true } },
          },
        })
      }
    }

    if (apps.length === 0) {
      return redirectToMetaApp(request, "app_not_configured", popupMode)
    }
    app = [...apps].sort((a, b) => a._count.accounts - b._count.accounts)[0]
  }

  if (!app) {
    return redirectToMetaApp(request, "app_not_configured", popupMode)
  }

  const username = String(request.nextUrl.searchParams.get("username") || "")
    .trim()
    .replace(/^@/, "")
    .toLowerCase()

  if (username && !/^[a-z0-9._]{1,30}$/.test(username)) {
    return redirectToMetaApp(request, "invalid_username", popupMode)
  }

  const redirectUri = getInstagramRedirectUri(request)
  const state = sealPayload({
    userId: session.user.id,
    appConfigId: app.id,
    expectedUsername: username || null,
    redirectUri,
    popup: popupMode,
    nonce: randomBytes(18).toString("hex"),
    expiresAt: Date.now() + 10 * 60 * 1000,
  })

  const authorizeUrl = buildAuthorizeUrlForApp({
    app,
    redirectUri,
    state,
  })

  return NextResponse.redirect(authorizeUrl)
}
