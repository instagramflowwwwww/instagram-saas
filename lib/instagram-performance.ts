import {
  INSTAGRAM_OFFICIAL_CONNECTION,
  isInstagramDisconnectError,
  markInstagramAccountDisconnected,
} from "@/lib/instagram-account-lifecycle"
import {
  getMetaError,
  INSTAGRAM_GRAPH_VERSION,
  META_GRAPH_VERSION,
  metaErrorMessage,
  readJsonResponse,
} from "@/lib/instagram-meta"
import { prisma } from "@/lib/prisma"
import { fetchInstagramRequest } from "@/lib/instagram-http"
import { decryptValue, encryptValue } from "@/lib/secure-store"

// Motor de busca de performance na Meta, compartilhado entre a tela de
// Performance (sob demanda, quando o usuário abre a página) e o cron que
// verifica vídeos virais em segundo plano — para não existirem duas
// implementações do mesmo fetch/parse/cache podendo divergir com o tempo.

const TESTER_GRAPH_BASE = `https://graph.instagram.com/${INSTAGRAM_GRAPH_VERSION}`
const UNIFIED_GRAPH_BASE = `https://graph.facebook.com/${META_GRAPH_VERSION}`

// Login Unificado usa a Graph API normal da Meta (token de usuário de
// sistema) em vez da Instagram Platform API do Login de testador — mesma
// separação de host já confirmada pro node de perfil e pra publicação
// (ver lib/instagram-meta.ts e lib/instagram-publisher.ts). Batendo no host
// errado, a Meta devolve "token inválido" (código 190), que o resto deste
// arquivo lê como sinal de conta desconectada — por isso é essencial nunca
// esquecer de passar o loginType certo pra cada conta aqui.
export function graphBaseForLoginType(loginType: string | null | undefined) {
  return loginType === "unified" ? UNIFIED_GRAPH_BASE : TESTER_GRAPH_BASE
}
const TOKEN_REFRESH_WINDOW = 7 * 24 * 60 * 60 * 1000
const DEFAULT_CACHE_TTL_MS = 10 * 60 * 1000
const DEFAULT_ERROR_CACHE_TTL_MS = 60 * 1000
const DEFAULT_META_TIMEOUT_MS = 15_000
// Subido junto com MAX_LOGS_PER_RUN em app/api/cron/refresh-performance —
// só leitura (media + views), bem mais leve que publicar.
const MAX_CONCURRENCY = 40

const CACHE_TTL_MS = positiveNumber(
  process.env.PERFORMANCE_CACHE_TTL_MS,
  DEFAULT_CACHE_TTL_MS
)
const ERROR_CACHE_TTL_MS = positiveNumber(
  process.env.PERFORMANCE_ERROR_CACHE_TTL_MS,
  DEFAULT_ERROR_CACHE_TTL_MS
)
const META_TIMEOUT_MS = positiveNumber(
  process.env.PERFORMANCE_META_TIMEOUT_MS,
  DEFAULT_META_TIMEOUT_MS
)

export type InstagramMedia = {
  id?: string
  media_type?: string
  media_product_type?: string
  permalink?: string
  timestamp?: string
  like_count?: number
  comments_count?: number
}

type InsightEntry = {
  name?: string
  values?: Array<{ value?: unknown }>
  total_value?: { value?: unknown }
}

export type OfficialAccount = {
  id: string
  accessToken: string | null
  tokenExpiresAt: Date | null
  loginType: string
}

export type PerformanceLog = {
  id: string
  mediaId: string | null
  instagramAccountId: string
  createdAt: Date
  performancePermalink: string | null
  performanceLikeCount: number | null
  performanceCommentsCount: number | null
  performanceViewsCount: number | null
  performanceViewsMetric: string | null
  performanceMediaType: string | null
  performanceMediaProductType: string | null
  performancePublishedAt: Date | null
  performanceUpdatedAt: Date | null
  performanceError: string | null
  post: {
    caption: string | null
  }
  instagramAccount: {
    id: string
    username: string
    profilePicture: string | null
    accessToken: string | null
    tokenExpiresAt: Date | null
    appConfig: { loginType: string } | null
  }
}

export type PerformanceResult = {
  id: string
  mediaId: string | null
  username: string
  profilePicture: string | null
  caption: string | null
  permalink: string | null
  likeCount: number | null
  commentsCount: number | null
  viewsCount: number | null
  viewsMetric: string | null
  mediaType: string | null
  mediaProductType: string | null
  publishedAt: Date | string
  error: string | null
  performanceUpdatedAt: Date | null
  stale: boolean
}

function positiveNumber(value: string | undefined, fallback: number) {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

function toNumber(value: unknown) {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function extractInsightValue(payload: Record<string, any> | null) {
  const entry = Array.isArray(payload?.data)
    ? (payload.data[0] as InsightEntry | undefined)
    : undefined

  if (!entry) return null

  const totalValue = toNumber(entry.total_value?.value)
  if (totalValue !== null) return totalValue

  const values = Array.isArray(entry.values) ? entry.values : []
  if (values.length === 0) return null

  return values.reduce((sum, item) => {
    const value = toNumber(item?.value)
    return sum + (value ?? 0)
  }, 0)
}

function isFatalMetaCode(code: number | undefined) {
  return code === 190 || code === 10 || code === 200
}

function isRateLimitCode(code: number | undefined) {
  return code === 4 || code === 17 || code === 32
}

function metaRequestInit(): RequestInit {
  return {
    cache: "no-store",
    signal: AbortSignal.timeout(META_TIMEOUT_MS),
  }
}

function normalizeError(error: unknown) {
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") {
      return "A Meta demorou para responder. Tente atualizar novamente."
    }
    return error.message
  }

  return "Não foi possível carregar as métricas."
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
) {
  const results = new Array<R>(items.length)
  let nextIndex = 0

  async function run() {
    while (nextIndex < items.length) {
      const index = nextIndex
      nextIndex += 1
      results[index] = await worker(items[index], index)
    }
  }

  await Promise.all(
    Array.from(
      { length: Math.min(concurrency, items.length) },
      () => run()
    )
  )

  return results
}

export async function refreshAccessTokenIfNeeded(account: OfficialAccount) {
  if (!account.accessToken) {
    throw new Error("Conta sem token oficial. Reconecte pelo App Meta.")
  }

  let token = decryptValue(account.accessToken)

  // Token de usuário de sistema do Login Unificado não expira e não tem
  // endpoint de renovação equivalente a este, específico do Login de
  // testador — chamá-lo com esse token só devolveria erro.
  if (account.loginType === "unified") return token

  let expiresAt = account.tokenExpiresAt
  const needsRefresh =
    !expiresAt || expiresAt.getTime() - Date.now() <= TOKEN_REFRESH_WINDOW

  if (!needsRefresh) return token

  const url = new URL("https://graph.instagram.com/refresh_access_token")
  url.searchParams.set("grant_type", "ig_refresh_token")
  url.searchParams.set("access_token", token)

  const response = await fetchInstagramRequest(url, metaRequestInit())
  const { payload, raw } = await readJsonResponse(response)

  if (!response.ok || !payload?.access_token) {
    console.error("Instagram performance token refresh failed", {
      accountId: account.id,
      status: response.status,
      body: raw.slice(0, 1000),
    })
    const metaError = getMetaError(payload)
    if (metaError?.code === 190) {
      await markInstagramAccountDisconnected(account.id)
    }
    const error = new Error(
      metaError
        ? metaErrorMessage(metaError)
        : "Não foi possível renovar o acesso desta conta agora. Tente novamente."
    ) as Error & { metaCode?: number }
    error.metaCode = metaError?.code
    throw error
  }

  token = String(payload.access_token)
  expiresAt = new Date(
    Date.now() + Number(payload.expires_in || 60 * 24 * 60 * 60) * 1000
  )

  await prisma.instagramAccount.update({
    where: { id: account.id },
    data: {
      accessToken: encryptValue(token),
      tokenExpiresAt: expiresAt,
      connectionType: INSTAGRAM_OFFICIAL_CONNECTION,
      isActive: true,
      lastActiveAt: new Date(),
    },
  })

  return token
}

async function fetchMedia(
  mediaId: string,
  accessToken: string,
  accountId: string,
  graphBase: string
) {
  const fieldSets = [
    "id,like_count,comments_count,media_type,media_product_type,permalink,timestamp",
    "id,like_count,comments_count,media_type,permalink,timestamp",
  ]

  let lastError = "Não foi possível carregar os dados da publicação."

  for (const fields of fieldSets) {
    const url = new URL(`${graphBase}/${mediaId}`)
    url.searchParams.set("fields", fields)
    url.searchParams.set("access_token", accessToken)

    const response = await fetchInstagramRequest(url, metaRequestInit())
    const { payload } = await readJsonResponse(response)

    if (response.ok && payload) {
      return payload as InstagramMedia
    }

    const metaError = getMetaError(payload)
    lastError = metaErrorMessage(metaError)

    if (isFatalMetaCode(metaError?.code) || isRateLimitCode(metaError?.code)) {
      throw Object.assign(new Error(lastError), { metaCode: metaError?.code })
    }
  }

  throw new Error(lastError)
}

async function requestInsightMetric(
  mediaId: string,
  accessToken: string,
  metric: string,
  accountId: string,
  withMetricType: boolean,
  graphBase: string
) {
  const url = new URL(`${graphBase}/${mediaId}/insights`)
  url.searchParams.set("metric", metric)
  url.searchParams.set("access_token", accessToken)
  if (withMetricType) url.searchParams.set("metric_type", "total_value")

  const response = await fetchInstagramRequest(url, metaRequestInit())
  const { payload } = await readJsonResponse(response)

  if (response.ok && payload) {
    return {
      value: extractInsightValue(payload),
      error: null,
    }
  }

  const metaError = getMetaError(payload)
  return {
    value: null,
    error: Object.assign(new Error(metaErrorMessage(metaError)), {
      metaCode: metaError?.code,
    }) as Error & { metaCode?: number },
  }
}

async function fetchInsightMetric(
  mediaId: string,
  accessToken: string,
  metric: string,
  accountId: string,
  graphBase: string
) {
  const primary = await requestInsightMetric(
    mediaId,
    accessToken,
    metric,
    accountId,
    true,
    graphBase
  )

  if (!primary.error) return primary.value

  const primaryCode = primary.error.metaCode
  if (isFatalMetaCode(primaryCode) || isRateLimitCode(primaryCode)) {
    throw primary.error
  }

  const fallback = await requestInsightMetric(
    mediaId,
    accessToken,
    metric,
    accountId,
    false,
    graphBase
  )

  if (!fallback.error) return fallback.value
  throw fallback.error
}

async function fetchViews(
  mediaId: string,
  accessToken: string,
  accountId: string,
  graphBase: string
) {
  const metrics = ["views", "total_views"]

  for (const metric of metrics) {
    try {
      const value = await fetchInsightMetric(
        mediaId,
        accessToken,
        metric,
        accountId,
        graphBase
      )
      if (value !== null) return { value, metric }
    } catch (error) {
      const metaCode = (error as Error & { metaCode?: number }).metaCode
      if (isFatalMetaCode(metaCode) || isRateLimitCode(metaCode)) {
        throw error
      }
    }
  }

  return { value: null, metric: null }
}

function cacheAgeLimit(log: PerformanceLog) {
  return log.performanceError ? ERROR_CACHE_TTL_MS : CACHE_TTL_MS
}

export function isCacheFresh(log: PerformanceLog, now = Date.now()) {
  return Boolean(
    log.performanceUpdatedAt &&
      now - log.performanceUpdatedAt.getTime() < cacheAgeLimit(log)
  )
}

export function cachedResult(log: PerformanceLog, now = Date.now()): PerformanceResult {
  return {
    id: log.id,
    mediaId: log.mediaId,
    username: log.instagramAccount.username,
    profilePicture: log.instagramAccount.profilePicture,
    caption: log.post.caption,
    permalink: log.performancePermalink,
    likeCount: log.performanceLikeCount,
    commentsCount: log.performanceCommentsCount,
    viewsCount: log.performanceViewsCount,
    viewsMetric: log.performanceViewsMetric,
    mediaType: log.performanceMediaType,
    mediaProductType: log.performanceMediaProductType,
    publishedAt: log.performancePublishedAt || log.createdAt,
    error: log.performanceError,
    performanceUpdatedAt: log.performanceUpdatedAt,
    stale: !isCacheFresh(log, now),
  }
}

async function savePerformanceResult(result: PerformanceResult) {
  await prisma.postLog.update({
    where: { id: result.id },
    data: {
      performancePermalink: result.permalink,
      performanceLikeCount: result.likeCount,
      performanceCommentsCount: result.commentsCount,
      performanceViewsCount: result.viewsCount,
      performanceViewsMetric: result.viewsMetric,
      performanceMediaType: result.mediaType,
      performanceMediaProductType: result.mediaProductType,
      performancePublishedAt: new Date(result.publishedAt),
      performanceUpdatedAt: result.performanceUpdatedAt,
      performanceError: result.error,
    },
  })
}


export async function refreshPerformanceLogs(
  logs: PerformanceLog[],
  now = Date.now()
): Promise<PerformanceResult[]> {
    const tokenPromises = new Map<string, Promise<string>>()

    const getAccessToken = (log: PerformanceLog) => {
      const accountId = log.instagramAccount.id
      const existing = tokenPromises.get(accountId)
      if (existing) return existing

      const promise = refreshAccessTokenIfNeeded({
        id: accountId,
        accessToken: log.instagramAccount.accessToken,
        tokenExpiresAt: log.instagramAccount.tokenExpiresAt,
        loginType: log.instagramAccount.appConfig?.loginType || "tester",
      })
      tokenPromises.set(accountId, promise)
      return promise
    }

    const refreshedResults = await mapWithConcurrency(
      logs,
      MAX_CONCURRENCY,
      async (log): Promise<PerformanceResult> => {
        const updatedAt = new Date()

        try {
          if (!log.mediaId) {
            throw new Error("Publicação sem ID oficial da Meta.")
          }

          const graphBase = graphBaseForLoginType(log.instagramAccount.appConfig?.loginType)
          const accessToken = await getAccessToken(log)
          const [media, views] = await Promise.all([
            fetchMedia(log.mediaId, accessToken, log.instagramAccount.id, graphBase),
            fetchViews(log.mediaId, accessToken, log.instagramAccount.id, graphBase),
          ])

          const result: PerformanceResult = {
            id: log.id,
            mediaId: log.mediaId,
            username: log.instagramAccount.username,
            profilePicture: log.instagramAccount.profilePicture,
            caption: log.post.caption,
            permalink: media.permalink || null,
            likeCount: toNumber(media.like_count),
            commentsCount: toNumber(media.comments_count),
            viewsCount: views.value,
            viewsMetric: views.metric,
            mediaType: media.media_type || null,
            mediaProductType: media.media_product_type || null,
            publishedAt: media.timestamp || log.createdAt,
            error: null,
            performanceUpdatedAt: updatedAt,
            stale: false,
          }

          await savePerformanceResult(result)
          return result
        } catch (error) {
          if (isInstagramDisconnectError(error)) {
            await markInstagramAccountDisconnected(log.instagramAccount.id)
          }

          const previous = cachedResult(log, now)

          if (log.performanceUpdatedAt && !log.performanceError) {
            return {
              ...previous,
              stale: true,
            }
          }

          const result: PerformanceResult = {
            ...previous,
            error: normalizeError(error),
            performanceUpdatedAt: updatedAt,
            stale: false,
          }

          await savePerformanceResult(result)
          return result
        }
      }
    )

  return refreshedResults
}

// --- Stories ---
// Diferente de posts/reels, um story some da API 24h depois de publicado —
// a Meta simplesmente para de responder sobre ele. Por isso guardamos o
// último número visto e paramos de tentar atualizar depois desse prazo, em
// vez de mostrar um erro toda vez que a Meta diz "não encontrado".
const STORY_EXPIRY_MS = 24 * 60 * 60 * 1000

export type StoryLog = {
  id: string
  mediaId: string | null
  createdAt: Date
  performanceViewsCount: number | null
  performanceViewsMetric: string | null
  performanceUpdatedAt: Date | null
  performanceError: string | null
  instagramAccount: {
    id: string
    username: string
    profilePicture: string | null
    accessToken: string | null
    tokenExpiresAt: Date | null
    appConfig: { loginType: string } | null
  }
}

export type StoryPerformanceResult = {
  id: string
  username: string
  profilePicture: string | null
  viewsCount: number | null
  viewsMetric: string | null
  publishedAt: Date
  expiresAt: Date
  expired: boolean
  error: string | null
  performanceUpdatedAt: Date | null
}

export function storyExpiresAt(createdAt: Date) {
  return new Date(createdAt.getTime() + STORY_EXPIRY_MS)
}

export type LiveStoryMedia = {
  id: string
  mediaType: string | null
  timestamp: string | null
}

// Lista os stories que estão no ar AGORA numa conta — publicados pelo
// InstaFlow ou direto pelo celular, tanto faz: a Meta devolve todos. Assim
// que um story expira, ele some dessa lista (a Meta simplesmente não fala
// mais dele), então isso só serve pra quem ainda está ativo.
export async function fetchLiveStoryMedia(
  igUserId: string,
  token: string,
  accountId: string,
  graphBase: string
): Promise<LiveStoryMedia[]> {
  const url = new URL(`${graphBase}/${igUserId}/stories`)
  url.searchParams.set("fields", "id,media_type,media_product_type,timestamp")
  url.searchParams.set("access_token", token)

  const response = await fetchInstagramRequest(url, metaRequestInit())
  const { payload } = await readJsonResponse(response)

  if (!response.ok || !payload) {
    const metaError = getMetaError(payload)
    if (isFatalMetaCode(metaError?.code)) {
      throw Object.assign(new Error(metaErrorMessage(metaError)), {
        metaCode: metaError?.code,
      })
    }
    // Conta sem story ativo, ou instabilidade pontual: trata como lista vazia.
    return []
  }

  const data = Array.isArray(payload?.data) ? payload.data : []
  return data
    .map((item: Record<string, unknown>) => ({
      id: String(item.id || ""),
      mediaType: typeof item.media_type === "string" ? item.media_type : null,
      timestamp: typeof item.timestamp === "string" ? item.timestamp : null,
    }))
    .filter((item: LiveStoryMedia) => item.id)
}

// O nome do campo de visualização de story mudou entre versões da API da
// Meta. Tenta o nome atual e cai para o antigo se a Meta rejeitar.
export async function fetchStoryViews(
  mediaId: string,
  accessToken: string,
  accountId: string,
  graphBase: string
) {
  for (const metric of ["views", "impressions"]) {
    try {
      const value = await fetchInsightMetric(mediaId, accessToken, metric, accountId, graphBase)
      if (value !== null) return { value, metric }
    } catch (error) {
      const metaCode = (error as Error & { metaCode?: number }).metaCode
      if (isFatalMetaCode(metaCode) || isRateLimitCode(metaCode)) throw error
    }
  }

  return { value: null, metric: null }
}

export async function refreshStoryPerformance(
  logs: StoryLog[],
  now = Date.now()
): Promise<StoryPerformanceResult[]> {
  const tokenPromises = new Map<string, Promise<string>>()

  const getAccessToken = (log: StoryLog) => {
    const accountId = log.instagramAccount.id
    const existing = tokenPromises.get(accountId)
    if (existing) return existing

    const promise = refreshAccessTokenIfNeeded({
      id: accountId,
      accessToken: log.instagramAccount.accessToken,
      tokenExpiresAt: log.instagramAccount.tokenExpiresAt,
      loginType: log.instagramAccount.appConfig?.loginType || "tester",
    })
    tokenPromises.set(accountId, promise)
    return promise
  }

  return mapWithConcurrency(logs, MAX_CONCURRENCY, async (log): Promise<StoryPerformanceResult> => {
    const expiresAt = storyExpiresAt(log.createdAt)
    const expired = expiresAt.getTime() <= now
    const updatedAt = new Date()

    const base = {
      id: log.id,
      username: log.instagramAccount.username,
      profilePicture: log.instagramAccount.profilePicture,
      viewsCount: log.performanceViewsCount,
      viewsMetric: log.performanceViewsMetric,
      publishedAt: log.createdAt,
      expiresAt,
      performanceUpdatedAt: log.performanceUpdatedAt,
    }

    // Story expirado: mostra o último número já visto, sem bater na Meta —
    // ela não vai responder sobre um story que já sumiu do ar.
    if (expired) {
      return { ...base, expired: true, error: null }
    }

    if (!log.mediaId) {
      return { ...base, expired: false, error: "Story sem ID oficial da Meta." }
    }

    try {
      const graphBase = graphBaseForLoginType(log.instagramAccount.appConfig?.loginType)
      const accessToken = await getAccessToken(log)
      const views = await fetchStoryViews(log.mediaId, accessToken, log.instagramAccount.id, graphBase)

      await prisma.postLog.update({
        where: { id: log.id },
        data: {
          performanceViewsCount: views.value,
          performanceViewsMetric: views.metric,
          performanceUpdatedAt: updatedAt,
          performanceError: null,
        },
      })

      return {
        ...base,
        viewsCount: views.value,
        viewsMetric: views.metric,
        performanceUpdatedAt: updatedAt,
        expired: false,
        error: null,
      }
    } catch (error) {
      if (isInstagramDisconnectError(error)) {
        await markInstagramAccountDisconnected(log.instagramAccount.id)
      }

      const message = normalizeError(error)

      await prisma.postLog.update({
        where: { id: log.id },
        data: { performanceError: message, performanceUpdatedAt: updatedAt },
      })

      return { ...base, expired: false, error: message, performanceUpdatedAt: updatedAt }
    }
  })
}
