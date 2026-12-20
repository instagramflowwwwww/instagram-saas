import { NextRequest, NextResponse } from "next/server"
import { getServerSession, type Session } from "next-auth"
import { authOptions } from "@/lib/auth"
import {
  fetchInstagramProfile,
  fetchUnifiedInstagramProfile,
  getInstagramRedirectUri,
  getMetaError,
  type InstagramProfile,
  metaErrorMessage,
  META_GRAPH_VERSION,
  neverExpiresMarker,
  parseMetaCount,
  readJsonResponse,
} from "@/lib/instagram-meta"
import { prisma } from "@/lib/prisma"
import {
  decryptValue,
  encryptValue,
  openPayload,
} from "@/lib/secure-store"

export const runtime = "nodejs"
export const maxDuration = 60

type OAuthState = {
  userId: string
  appConfigId: string
  expectedUsername: string | null
  redirectUri?: string
  popup?: boolean
  // Presente só quando a conexão foi iniciada pela API pública
  // (/api/v1/connections) em vez do dashboard. Quem autoriza no Instagram
  // nesse caso não necessariamente tem login no InstaFlow, então esse
  // fluxo não exige sessão — o state cifrado já garante autenticidade.
  connectionRequestId?: string
  nonce: string
  expiresAt: number
}

function getDashboardUrl(request: NextRequest, popupMode: boolean) {
  const url = new URL("/dashboard/meta-app", request.url)
  if (popupMode) {
    url.searchParams.set("oauthPopup", "1")
  }
  return url
}

function redirectWithError(
  request: NextRequest,
  error: string,
  popupMode = false
) {
  const url = getDashboardUrl(request, popupMode)
  url.searchParams.set("error", error)
  return NextResponse.redirect(url)
}

function decodeStateSafely(stateValue: string | null): Partial<OAuthState> | null {
  if (!stateValue) return null
  try {
    return openPayload<OAuthState>(stateValue)
  } catch {
    return null
  }
}

function apiFlowResponse(status: "connected" | "failed", message: string) {
  const title = status === "connected" ? "Conta conectada" : "Não foi possível conectar"
  const color = status === "connected" ? "#22c55e" : "#ef4444"
  const html = `<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8" /><title>${title} · InstaFlow</title>
<meta name="viewport" content="width=device-width, initial-scale=1" />
<style>
  body{background:#0a0a0a;color:#e5e5e5;font-family:system-ui,-apple-system,sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;padding:24px;text-align:center}
  .card{max-width:420px}
  h1{font-size:1.25rem;color:${color};margin-bottom:.5rem}
  p{color:#a3a3a3;font-size:.9rem;line-height:1.5}
</style></head>
<body><div class="card"><h1>${title}</h1><p>${message}</p><p style="margin-top:1.5rem;color:#525252">Você já pode fechar esta aba.</p></div></body></html>`

  return new NextResponse(html, {
    status: status === "connected" ? 200 : 400,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  })
}

async function markConnectionRequestFailed(
  connectionRequestId: string | undefined,
  errorCode: string,
  errorMessage: string
) {
  if (!connectionRequestId) return
  try {
    await prisma.apiConnectionRequest.update({
      where: { id: connectionRequestId },
      data: { status: "failed", errorCode, errorMessage },
    })
  } catch {
    // best-effort: não deixa a checagem de status quebrar o fluxo principal
  }
}

function getCallbackErrorMessage(error: unknown) {
  const message =
    error instanceof Error ? error.message : "Erro ao conectar a conta"

  // "Verification code" não significa necessariamente URI divergente:
  // também ocorre com código expirado/reutilizado ou credenciais inválidas.
  // Não exponha código, state ou segredos no retorno público.
  if (/client[_\s-]?secret|app[_\s-]?secret|invalid client|invalid application|incorrect app secret/i.test(message)) {
    return "O Instagram recusou as credenciais deste aplicativo. Confira se o Instagram App ID e o Instagram App Secret cadastrados no InstaFlow pertencem ao mesmo Login do Instagram."
  }

  if (/redirect[_\s-]?uri|redirect[_\s-]?url/i.test(message)) {
    return "O Instagram recusou a URL de retorno. Confira a URI cadastrada no Login do Instagram e gere um novo link."
  }

  if (/verification code|authorization code|invalid code|expired code|code has been used/i.test(message)) {
    return "O Instagram recusou o código de autorização. Abra um link novo e conclua uma única vez; se persistir, confira as credenciais do Login do Instagram no InstaFlow."
  }

  return message
}

export async function GET(request: NextRequest) {
  const error = request.nextUrl.searchParams.get("error")
  const errorReason = request.nextUrl.searchParams.get("error_reason")
  const code = request.nextUrl.searchParams.get("code")
  const stateValue = request.nextUrl.searchParams.get("state")
  const decodedState = decodeStateSafely(stateValue)
  const popupModeFromState = Boolean(decodedState?.popup)
  const connectionRequestIdFromState = decodedState?.connectionRequestId

  if (error || errorReason) {
    await markConnectionRequestFailed(
      connectionRequestIdFromState,
      "oauth_cancelled",
      "A autorização foi cancelada no Instagram."
    )
    if (connectionRequestIdFromState) {
      return apiFlowResponse("failed", "A autorização foi cancelada no Instagram.")
    }
    return redirectWithError(request, "oauth_cancelled", popupModeFromState)
  }

  if (!code || !stateValue) {
    await markConnectionRequestFailed(
      connectionRequestIdFromState,
      "missing_oauth_data",
      "A Meta não retornou os dados necessários para concluir a conexão."
    )
    if (connectionRequestIdFromState) {
      return apiFlowResponse(
        "failed",
        "A Meta não retornou os dados necessários para concluir a conexão."
      )
    }
    return redirectWithError(request, "missing_oauth_data", popupModeFromState)
  }

  let state: OAuthState

  try {
    state = openPayload<OAuthState>(stateValue)
  } catch {
    return redirectWithError(request, "invalid_state", popupModeFromState)
  }

  const isApiFlow = Boolean(state.connectionRequestId)
  const popupMode = Boolean(state.popup)

  // O fluxo iniciado pelo dashboard exige que quem autoriza no Instagram
  // esteja logado no InstaFlow como o mesmo usuário que começou a conexão.
  // O fluxo da API pública não tem essa exigência — o state cifrado (com
  // expiração curta) já garante que só quem gerou o link pode completá-lo.
  let session: Session | null = null
  if (!isApiFlow) {
    session = await getServerSession(authOptions)
    if (!session?.user?.id) {
      return NextResponse.redirect(new URL("/login", request.url))
    }
  }

  if (
    (!isApiFlow && state.userId !== session?.user?.id) ||
    !state.appConfigId ||
    !state.expiresAt ||
    Date.now() > state.expiresAt
  ) {
    await markConnectionRequestFailed(
      state.connectionRequestId,
      "expired",
      "A tentativa de conexão expirou."
    )
    if (isApiFlow) {
      return apiFlowResponse("failed", "A tentativa de conexão expirou. Peça um novo link.")
    }
    return redirectWithError(request, "expired_state", popupMode)
  }

  const app = await prisma.instagramApp.findFirst({
    where: {
      id: state.appConfigId,
      userId: state.userId,
    },
  })

  if (!app) {
    await markConnectionRequestFailed(
      state.connectionRequestId,
      "app_not_configured",
      "App Meta não encontrado."
    )
    if (isApiFlow) {
      return apiFlowResponse("failed", "App Meta não encontrado.")
    }
    return redirectWithError(request, "app_not_configured", popupMode)
  }

  try {
    const appSecret = decryptValue(app.appSecretEncrypted)
    const redirectUri = state.redirectUri || getInstagramRedirectUri(request)

    type ResolvedAccount = {
      igUserId: string
      username: string
      name: string | null
      accountType: string | null
      profilePicture: string | null
      followerCount: number | null
      mediaCount: number | null
      accessToken: string
      tokenExpiresAt: Date
    }

    let resolvedAccounts: ResolvedAccount[]

    if (app.loginType === "unified" && app.unifiedConfigId) {
      // Login Unificado (config_id): o code é trocado na Graph API normal da
      // Meta (não na do Instagram), e o token devolvido é de usuário de
      // sistema — não expira e pode valer pra mais de uma conta liberada
      // nesta mesma autorização.
      const tokenUrl = new URL(
        `https://graph.facebook.com/${META_GRAPH_VERSION}/oauth/access_token`
      )
      tokenUrl.searchParams.set("client_id", app.metaAppId)
      tokenUrl.searchParams.set("client_secret", appSecret)
      tokenUrl.searchParams.set("redirect_uri", redirectUri)
      tokenUrl.searchParams.set("code", code)

      const tokenResponse = await fetch(tokenUrl, { cache: "no-store" })
      const { payload: tokenData, raw: tokenRaw } =
        await readJsonResponse(tokenResponse)

      if (!tokenResponse.ok || !tokenData?.access_token) {
        console.error("Instagram unified token exchange failed", {
          status: tokenResponse.status,
          body: tokenRaw.slice(0, 1000),
        })
        throw new Error(metaErrorMessage(getMetaError(tokenData)))
      }

      const systemUserToken = String(tokenData.access_token)

      const assignedUrl = new URL(
        `https://graph.facebook.com/${META_GRAPH_VERSION}/me/assigned_instagram_accounts`
      )
      assignedUrl.searchParams.set("fields", "id,username")
      assignedUrl.searchParams.set("access_token", systemUserToken)

      const assignedResponse = await fetch(assignedUrl, { cache: "no-store" })
      const { payload: assignedData, raw: assignedRaw } =
        await readJsonResponse(assignedResponse)

      if (!assignedResponse.ok || !Array.isArray(assignedData?.data)) {
        console.error("Instagram unified assigned accounts failed", {
          status: assignedResponse.status,
          body: assignedRaw.slice(0, 1000),
        })
        throw new Error(metaErrorMessage(getMetaError(assignedData)))
      }

      let assignedAccounts = (
        assignedData.data as { id?: string; username?: string }[]
      ).filter(
        (entry): entry is { id: string; username: string } =>
          Boolean(entry.id && entry.username)
      )

      if (state.expectedUsername) {
        const expected = state.expectedUsername.toLowerCase()
        assignedAccounts = assignedAccounts.filter(
          (entry) => entry.username.toLowerCase() === expected
        )
      }

      if (assignedAccounts.length === 0) {
        throw new Error(
          state.expectedUsername
            ? `A conta @${state.expectedUsername} não foi liberada nesta autorização.`
            : "Nenhuma conta do Instagram foi liberada nesta autorização."
        )
      }

      resolvedAccounts = await Promise.all(
        assignedAccounts.map(async (assigned) => {
          let profile: InstagramProfile = {}
          try {
            profile = await fetchUnifiedInstagramProfile(systemUserToken, assigned.id)
          } catch {
            // Segue só com id/username — o resto é completado na próxima
            // sincronização de perfil, igual qualquer conta já conectada.
          }
          return {
            igUserId: assigned.id,
            username: assigned.username.toLowerCase(),
            name: profile.name ? String(profile.name) : null,
            accountType: profile.account_type
              ? String(profile.account_type)
              : null,
            profilePicture: profile.profile_picture_url
              ? String(profile.profile_picture_url)
              : null,
            followerCount: parseMetaCount(profile.followers_count),
            mediaCount: parseMetaCount(profile.media_count),
            accessToken: systemUserToken,
            tokenExpiresAt: neverExpiresMarker(),
          }
        })
      )
    } else {
      // Login de testador — fluxo direto de sempre, inalterado.
      const tokenResponse = await fetch(
        "https://api.instagram.com/oauth/access_token",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({
            client_id: app.metaAppId,
            client_secret: appSecret,
            grant_type: "authorization_code",
            redirect_uri: redirectUri,
            code,
          }),
          cache: "no-store",
        }
      )

      const { payload: tokenData, raw: tokenRaw } =
        await readJsonResponse(tokenResponse)

      if (!tokenResponse.ok || !tokenData?.access_token) {
        console.error("Instagram token exchange failed", {
          status: tokenResponse.status,
          body: tokenRaw.slice(0, 1000),
        })
        throw new Error(metaErrorMessage(getMetaError(tokenData)))
      }

      let accessToken = String(tokenData.access_token)
      let expiresIn = 3600

      const longTokenUrl = new URL(
        "https://graph.instagram.com/access_token"
      )
      longTokenUrl.searchParams.set("grant_type", "ig_exchange_token")
      longTokenUrl.searchParams.set("client_secret", appSecret)
      longTokenUrl.searchParams.set("access_token", accessToken)

      const longTokenResponse = await fetch(longTokenUrl, {
        cache: "no-store",
      })
      const { payload: longTokenData, raw: longTokenRaw } =
        await readJsonResponse(longTokenResponse)

      if (longTokenResponse.ok && longTokenData?.access_token) {
        accessToken = String(longTokenData.access_token)
        expiresIn = Number(longTokenData.expires_in || 60 * 24 * 60 * 60)
      } else {
        console.warn("Instagram long-lived token exchange failed", {
          status: longTokenResponse.status,
          body: longTokenRaw.slice(0, 1000),
        })
      }

      const profile = await fetchInstagramProfile(accessToken)
      const igUserId = String(
        profile.id || tokenData.user_id || profile.user_id || ""
      )
      const username = String(profile.username || "").toLowerCase()

      if (!igUserId || !username) {
        throw new Error("A Meta não retornou o ID e o usuário da conta.")
      }

      if (
        state.expectedUsername &&
        state.expectedUsername.toLowerCase() !== username
      ) {
        await markConnectionRequestFailed(
          state.connectionRequestId,
          "wrong_account",
          `Foi autorizada a conta @${username}, mas o esperado era @${state.expectedUsername}.`
        )
        if (isApiFlow) {
          return apiFlowResponse(
            "failed",
            `Você autorizou @${username}, mas o esperado era @${state.expectedUsername}.`
          )
        }
        const url = getDashboardUrl(request, popupMode)
        url.searchParams.set("error", "wrong_account")
        url.searchParams.set("connected", username)
        url.searchParams.set("expected", state.expectedUsername)
        url.searchParams.set("appConfigId", app.id)
        return NextResponse.redirect(url)
      }

      resolvedAccounts = [
        {
          igUserId,
          username,
          name: profile.name ? String(profile.name) : null,
          accountType: profile.account_type
            ? String(profile.account_type)
            : null,
          profilePicture: profile.profile_picture_url
            ? String(profile.profile_picture_url)
            : null,
          followerCount: parseMetaCount(profile.followers_count),
          mediaCount: parseMetaCount(profile.media_count),
          accessToken,
          tokenExpiresAt: new Date(
            Date.now() + Math.max(3600, expiresIn) * 1000
          ),
        },
      ]
    }

    const connectedUsernames: string[] = []
    let firstAccountId: string | null = null

    await prisma.$transaction(async (tx) => {
      for (const resolved of resolvedAccounts) {
        const accountData = {
          appConfigId: app.id,
          username: resolved.username,
          name: resolved.name,
          accountType: resolved.accountType,
          profilePicture: resolved.profilePicture,
          accessToken: encryptValue(resolved.accessToken),
          tokenExpiresAt: resolved.tokenExpiresAt,
          followerCount: resolved.followerCount,
          mediaCount: resolved.mediaCount,
          connectionType: "official",
          isActive: true,
          instagramUsername: null,
          instagramPassword: null,
          sessionFilePath: null,
          lastActiveAt: new Date(),
          profileSyncedAt: new Date(),
        }

        const existingAccount = await tx.instagramAccount.findFirst({
          where: {
            userId: state.userId,
            igUserId: resolved.igUserId,
          },
          select: { id: true },
        })

        const account = existingAccount
          ? await tx.instagramAccount.update({
              where: { id: existingAccount.id },
              data: accountData,
              select: { id: true },
            })
          : await tx.instagramAccount.create({
              data: {
                userId: state.userId,
                igUserId: resolved.igUserId,
                ...accountData,
              },
              select: { id: true },
            })

        connectedUsernames.push(resolved.username)
        if (!firstAccountId) firstAccountId = account.id
      }

      await tx.instagramApp.update({
        where: { id: app.id },
        data: { lastValidatedAt: new Date() },
      })

      if (state.connectionRequestId && firstAccountId) {
        try {
          await tx.apiConnectionRequest.update({
            where: { id: state.connectionRequestId },
            data: {
              status: "connected",
              instagramAccountId: firstAccountId,
              connectedUsername: connectedUsernames.join(", "),
            },
          })
        } catch {
          // best-effort: não deixa a checagem de status quebrar a conexão
        }
      }
    })

    const summaryUsername = connectedUsernames.join(", ")

    if (isApiFlow) {
      return apiFlowResponse(
        "connected",
        connectedUsernames.length > 1
          ? `${connectedUsernames.length} contas conectadas com sucesso: @${connectedUsernames.join(", @")}.`
          : `Conta @${summaryUsername} conectada com sucesso.`
      )
    }

    const url = getDashboardUrl(request, popupMode)
    url.searchParams.set("success", "connected")
    url.searchParams.set("username", summaryUsername)
    url.searchParams.set("appConfigId", app.id)
    return NextResponse.redirect(url)
  } catch (error) {
    console.error("Instagram official callback error", error)
    await markConnectionRequestFailed(
      state.connectionRequestId,
      "callback_failed",
      getCallbackErrorMessage(error)
    )
    if (isApiFlow) {
      return apiFlowResponse("failed", getCallbackErrorMessage(error))
    }
    const url = getDashboardUrl(request, popupMode)
    url.searchParams.set("error", "callback_failed")
    url.searchParams.set("message", getCallbackErrorMessage(error))
    url.searchParams.set("appConfigId", app.id)
    return NextResponse.redirect(url)
  }
}
