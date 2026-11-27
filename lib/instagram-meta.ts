import { NextRequest } from "next/server"
import { fetchInstagramRequest } from "@/lib/instagram-http"

export const INSTAGRAM_GRAPH_VERSION =
  process.env.INSTAGRAM_GRAPH_VERSION || "v25.0"

// Versão da Graph API "normal" da Meta (graph.facebook.com), usada só pelo
// Login Unificado — separada da versão da Instagram Platform API acima
// porque são produtos/hosts diferentes e evoluem em ritmos distintos.
export const META_GRAPH_VERSION = process.env.META_GRAPH_VERSION || "v27.0"

export const INSTAGRAM_SCOPES = [
  "instagram_business_basic",
  "instagram_business_content_publish",
  "instagram_business_manage_insights",
]

// Marca "nunca expira" para tokens de usuário de sistema (Login Unificado).
// Em vez de tornar tokenExpiresAt opcional em toda a lógica de ciclo de vida
// que já assume uma data concreta (ver isInstagramAccountUsable e
// maintainInstagramAccounts em lib/instagram-account-lifecycle.ts), usa uma
// data 100 anos no futuro — nunca vence na prática, sem exigir mudança
// nenhuma nessas checagens já existentes.
export function neverExpiresMarker() {
  return new Date(Date.now() + 100 * 365 * 24 * 60 * 60 * 1000)
}

export type MetaApiError = {
  message: string
  type?: string
  code?: number
  error_subcode?: number
  fbtrace_id?: string
}

export type InstagramProfile = {
  id?: string
  user_id?: string
  username?: string
  name?: string
  account_type?: string
  profile_picture_url?: string
  followers_count?: number | string
  follows_count?: number | string
  media_count?: number | string
}

const INSTAGRAM_PROFILE_FIELDS = [
  "user_id",
  "username",
  "name",
  "account_type",
  "profile_picture_url",
  "followers_count",
  "follows_count",
  "media_count",
].join(",")

export function getPublicBaseUrl(request?: NextRequest | Request) {
  const configured = process.env.NEXT_PUBLIC_URL?.trim().replace(/\/$/, "")
  if (configured) return configured

  const productionHost = process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim()
  if (productionHost) return `https://${productionHost.replace(/\/$/, "")}`

  if (request) return new URL(request.url).origin

  return "http://localhost:3000"
}

export function getInstagramRedirectUri(request?: NextRequest | Request) {
  const configured = process.env.INSTAGRAM_REDIRECT_URI?.trim()
  if (configured) return configured.replace(/\/+$/, "")

  return `${getPublicBaseUrl(request)}/api/instagram/callback`
}

// Redirect URI própria do Login Unificado — cadastrada separadamente nas
// configurações do produto "Facebook Login for Business" no Meta for
// Developers (/oauth/meta/callback), diferente da usada pelo Login de
// testador acima. As duas chegam no mesmo handler (ver app/oauth/meta/
// callback/route.ts), que só reaproveita o de app/api/instagram/callback.
export function getUnifiedInstagramRedirectUri(request?: NextRequest | Request) {
  const configured = process.env.INSTAGRAM_UNIFIED_REDIRECT_URI?.trim()
  if (configured) return configured.replace(/\/+$/, "")

  return `${getPublicBaseUrl(request)}/oauth/meta/callback`
}

export function getRedirectUriForApp(
  app: { loginType: string },
  request?: NextRequest | Request
) {
  return app.loginType === "unified"
    ? getUnifiedInstagramRedirectUri(request)
    : getInstagramRedirectUri(request)
}

export function buildInstagramAuthorizeUrl(params: {
  metaAppId: string
  redirectUri: string
  state: string
}) {
  const url = new URL("https://www.instagram.com/oauth/authorize")
  url.searchParams.set("client_id", params.metaAppId)
  url.searchParams.set("redirect_uri", params.redirectUri)
  url.searchParams.set("response_type", "code")
  url.searchParams.set("scope", INSTAGRAM_SCOPES.join(","))
  url.searchParams.set("state", params.state)
  return url.toString()
}

// Login Unificado (Business Login for Instagram, config_id): o dialog é o
// do Facebook, não o do Instagram, e as permissões já vêm embutidas na
// configuração (config_id) — por isso não leva "scope" aqui.
export function buildInstagramUnifiedAuthorizeUrl(params: {
  metaAppId: string
  unifiedConfigId: string
  redirectUri: string
  state: string
}) {
  const url = new URL("https://www.facebook.com/dialog/oauth")
  url.searchParams.set("client_id", params.metaAppId)
  url.searchParams.set("config_id", params.unifiedConfigId)
  url.searchParams.set("redirect_uri", params.redirectUri)
  url.searchParams.set("response_type", "code")
  url.searchParams.set("state", params.state)
  return url.toString()
}

// Escolhe qual dialog de autorização usar conforme o tipo de login
// configurado no App Meta — único ponto que decide isso, usado tanto pelo
// fluxo normal do dashboard quanto pelo link de conexão rápida.
export function buildAuthorizeUrlForApp(params: {
  app: { metaAppId: string; loginType: string; unifiedConfigId: string | null }
  redirectUri: string
  state: string
}) {
  if (params.app.loginType === "unified" && params.app.unifiedConfigId) {
    return buildInstagramUnifiedAuthorizeUrl({
      metaAppId: params.app.metaAppId,
      unifiedConfigId: params.app.unifiedConfigId,
      redirectUri: params.redirectUri,
      state: params.state,
    })
  }
  return buildInstagramAuthorizeUrl({
    metaAppId: params.app.metaAppId,
    redirectUri: params.redirectUri,
    state: params.state,
  })
}

export function getMetaError(payload: unknown): MetaApiError | null {
  if (!payload || typeof payload !== "object") return null

  const record = payload as Record<string, unknown>
  const rawError = record.error

  if (rawError && typeof rawError === "object") {
    const error = rawError as Record<string, unknown>
    return {
      message: String(error.message || "Erro retornado pela Meta"),
      type: error.type ? String(error.type) : undefined,
      code: typeof error.code === "number" ? error.code : undefined,
      error_subcode:
        typeof error.error_subcode === "number"
          ? error.error_subcode
          : undefined,
      fbtrace_id: error.fbtrace_id ? String(error.fbtrace_id) : undefined,
    }
  }

  if (record.error_message) {
    return {
      message: String(record.error_message),
      type: record.error_type ? String(record.error_type) : undefined,
      code:
        typeof record.code === "number"
          ? record.code
          : typeof record.error_code === "number"
            ? record.error_code
            : undefined,
    }
  }

  return null
}

export function metaErrorMessage(error: MetaApiError | null) {
  if (!error) return "A Meta retornou uma resposta vazia ou inválida para a solicitação."

  const normalizedMessage = error.message.toLowerCase()

  if (error.code === 190) {
    return "O Instagram bloqueou temporariamente o acesso desta conta. Entre no Instagram, conclua a verificação solicitada e depois reconecte a conta no App Meta."
  }

  if (normalizedMessage.includes("api access deactivated")) {
    return "A Meta desativou o acesso da API para esta conta. Reconecte a conta pelo App Meta antes de tentar publicar novamente."
  }

  if (normalizedMessage.includes("unsupported request - method type: post")) {
    return "Esta conta não aceita publicação pela API no estado atual. Reconecte a conta pelo App Meta."
  }

  if (error.code === 25 && error.error_subcode === 2207050) {
    return "A conta do Instagram está restrita pela Meta e não pode publicar pela API neste momento."
  }

  if (error.code === 9 && error.error_subcode === 2207042) {
    return "Limite de publicação da Meta atingido para esta conta. A nova tentativa será feita após a janela de cota liberar."
  }

  if (error.code === 10 || error.code === 200) {
    return "O App Meta não possui a permissão necessária para esta ação."
  }

  if (error.code === 4 || error.code === 17 || error.code === 32) {
    return "O limite temporário da API da Meta foi atingido. Tente novamente mais tarde."
  }

  return error.message
}

export async function readJsonResponse(response: Response) {
  const raw = await response.text()

  if (!raw.trim()) return { payload: null, raw }

  try {
    return { payload: JSON.parse(raw) as Record<string, any>, raw }
  } catch {
    return { payload: null, raw }
  }
}

export function parseMetaCount(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value)) return value

  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }

  return null
}

// Sem igUserId, usa o alias "me" (token de usuário comum, uma conta por
// token — fluxo de testador). Com igUserId, busca o nó explícito — necessário
// no Login Unificado, onde um único token de sistema pode enxergar várias
// contas e "me" não resolveria pra nenhuma delas em particular.
export async function fetchInstagramProfile(
  accessToken: string,
  igUserId?: string
) {
  const url = new URL(
    `https://graph.instagram.com/${INSTAGRAM_GRAPH_VERSION}/${igUserId || "me"}`
  )
  url.searchParams.set("fields", INSTAGRAM_PROFILE_FIELDS)
  url.searchParams.set("access_token", accessToken)
  return fetchInstagramProfileFrom(url)
}

// Campos do node IG User pela Graph API normal (graph.facebook.com), usada
// com o token de sistema do Login Unificado — host e lista de campos
// diferentes da Instagram Platform API acima. Esse node não tem
// "account_type", por isso fica de fora daqui.
const UNIFIED_PROFILE_FIELDS = [
  "username",
  "name",
  "profile_picture_url",
  "followers_count",
  "follows_count",
  "media_count",
].join(",")

export async function fetchUnifiedInstagramProfile(
  accessToken: string,
  igUserId: string
) {
  const url = new URL(`https://graph.facebook.com/${META_GRAPH_VERSION}/${igUserId}`)
  url.searchParams.set("fields", UNIFIED_PROFILE_FIELDS)
  url.searchParams.set("access_token", accessToken)
  return fetchInstagramProfileFrom(url)
}

async function fetchInstagramProfileFrom(url: URL) {

  const response = await fetchInstagramRequest(url)
  const { payload, raw } = await readJsonResponse(response)

  if (!response.ok || !payload) {
    const error = getMetaError(payload)

    console.error("Instagram profile request failed", {
      status: response.status,
      body: raw.slice(0, 1000),
    })

    const requestError = new Error(metaErrorMessage(error)) as Error & {
      metaCode?: number
      metaSubcode?: number
      httpStatus?: number
    }
    requestError.metaCode = error?.code
    requestError.metaSubcode = error?.error_subcode
    requestError.httpStatus = response.status
    throw requestError
  }

  return payload as InstagramProfile
}
