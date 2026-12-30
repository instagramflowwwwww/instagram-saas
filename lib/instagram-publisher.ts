import { createHash } from "node:crypto"
import {
  INSTAGRAM_OFFICIAL_CONNECTION,
  isInstagramAccountUsable,
  isInstagramDisconnectError,
  isInstagramPermanentPublishError,
  maintainInstagramAccounts,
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

export type PublishResult = {
  accountId: string
  username: string
  status: "success" | "error"
  error?: string
  // Texto exatamente como a Meta mandou (sem a reescrita em português) —
  // só pra quem quiser ver com certeza o que a Meta disse de verdade.
  metaRawMessage?: string
  alreadyPublished?: boolean
  retryable?: boolean
  retryAfterMs?: number
}

type OfficialAccount = {
  id: string
  username: string
  igUserId: string
  accessToken: string | null
  tokenExpiresAt: Date | null
  appConfigId: string | null
  connectionType: string
  isActive: boolean
  appConfig: { loginType: string } | null
}

const TESTER_GRAPH_BASE = `https://graph.instagram.com/${INSTAGRAM_GRAPH_VERSION}`
const UNIFIED_GRAPH_BASE = `https://graph.facebook.com/${META_GRAPH_VERSION}`

// Login Unificado usa a Graph API normal da Meta (token de usuário de
// sistema), não a Instagram Platform API do Login de testador — mesma
// separação de host já confirmada pro node de perfil (ver
// fetchUnifiedInstagramProfile em lib/instagram-meta.ts).
function isUnifiedAccount(account: OfficialAccount) {
  return account.appConfig?.loginType === "unified"
}

function graphBaseForAccount(account: OfficialAccount) {
  return isUnifiedAccount(account)
    ? UNIFIED_GRAPH_BASE
    : TESTER_GRAPH_BASE
}
const TOKEN_REFRESH_WINDOW = 7 * 24 * 60 * 60 * 1000
// Testador fica exatamente como sempre foi: 30 × 3s = 90s de espera.
const TESTER_WAIT_INTERVAL = 3_000
const TESTER_MAX_STATUS_CHECKS = 30
// Unificado só: 7 × 30s = 210s (3,5min) de espera. Antes eram só 4 checagens
// (2min) e, se a Meta não tivesse terminado de processar nesse tempo curto,
// o item virava timeout à toa -- o vídeo não tinha nada de errado, só
// precisava de mais alguns segundos. Subir aqui, em vez de tentar de novo
// na hora com um contêiner novo (ver isRetryablePrePublishError/canRetry,
// que agora pula esse retry imediato pro Unificado), é o que realmente
// reduz timeout sem dobrar o gasto de chamada por vídeo.
const UNIFIED_WAIT_INTERVAL = 30_000
const UNIFIED_MAX_STATUS_CHECKS = 7
const MAX_ACCOUNT_ATTEMPTS = 2
// Tempo de espera antes da fila tentar de novo uma conta que falhou só por
// demora no processamento da mídia (não é erro de verdade, é timeout nosso).
const MEDIA_PROCESSING_RETRY_MS = 3 * 60 * 1000
// Teto solicitado de 550 publicações paralelas, alinhado ao tamanho do
// chunk da fila. As proteções de tipos, legendas e contra duplicatas ficam.
const ACCOUNT_CONCURRENCY = 550
const DEFAULT_PUBLISH_LIMIT_RETRY_MS = 24 * 60 * 60 * 1000
// Limite temporário de taxa da própria API da Meta (código 4/17/32) — bem
// mais curto que o limite diário de publicação acima, porque costuma
// liberar sozinho dentro de uma hora.
const RATE_LIMIT_RETRY_MS = 20 * 60 * 1000
// A Meta pode publicar a mídia sem legenda ou com tipo diferente. Conferir
// os campos reais (caption/media_type/media_product_type) antes de marcar sucesso.
// A legenda pode demorar alguns segundos para aparecer na leitura da
// mídia recém-publicada. Não considerar a ausência temporária prova de
// remoção antes de três leituras, sem executar media_publish novamente.
const CAPTION_VERIFICATION_ATTEMPTS = 3
const CAPTION_VERIFICATION_RETRY_MS = 4_000
const CAPTION_VERIFICATION_TIMEOUT_MS = 12_000

type InstagramOperationError = Error & {
  metaCode?: number
  metaSubcode?: number
  httpStatus?: number
  retryAfterMs?: number
  // Texto exatamente como a Meta mandou, antes de passar por
  // metaErrorMessage() — essa função reescreve a mensagem pra português em
  // vários códigos conhecidos (e o resto do arquivo casa texto em português
  // contra isso pra decidir se é erro permanente/desconexão, então aquela
  // reescrita não pode ser removida). Esse campo guarda o original só pra
  // exibição, sem interferir em nenhuma decisão do código.
  metaRawMessage?: string
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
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
    Array.from({ length: Math.min(concurrency, items.length) }, () => run())
  )

  return results
}

// Toda resposta da Graph API vem com o uso real dos dois sistemas de limite
// da Meta: X-App-Usage (por App inteiro) e X-Business-Use-Case-Usage (por
// par App+conta). Logar isso é a única forma de saber, com dado real, qual
// dos dois é o que realmente aperta — em vez de adivinhar por print de erro.
// Só loga quando o uso está alto: logar em toda chamada (inclusive com uso
// baixo, a imensa maioria) gerava milhões de linhas de log por mês sem
// nenhuma utilidade, custando caro no Observability da Vercel.
const USAGE_LOG_THRESHOLD_PERCENT = 70

function logMetaUsageHeaders(
  path: string,
  accountId: string,
  loginType: "tester" | "unified",
  response: Response
) {
  const appUsageRaw = response.headers.get("x-app-usage")
  const bucUsageRaw = response.headers.get("x-business-use-case-usage")
  if (!appUsageRaw && !bucUsageRaw) return

  try {
    const appUsage = appUsageRaw ? JSON.parse(appUsageRaw) : null
    const bucUsage = bucUsageRaw ? JSON.parse(bucUsageRaw) : null
    const appPercent = appUsage?.call_count ?? null
    const bucPercent = bucUsage
      ? Math.max(
          0,
          ...Object.values(bucUsage).flatMap((entries) =>
            Array.isArray(entries)
              ? entries.map((entry: any) => entry?.call_count ?? 0)
              : []
          )
        )
      : null

    const isHigh =
      (appPercent ?? 0) >= USAGE_LOG_THRESHOLD_PERCENT ||
      (bucPercent ?? 0) >= USAGE_LOG_THRESHOLD_PERCENT
    if (!isHigh) return

    console.log("[meta-usage]", {
      path,
      accountId,
      loginType,
      appUsagePercent: appPercent,
      bucUsagePercent: bucPercent,
    })
  } catch {
    // Header veio em formato inesperado — ignora, não é crítico pra publicação.
  }
}

async function metaRequest(
  graphBase: string,
  path: string,
  accountId: string,
  options: RequestInit & {
    searchParams?: Record<string, string>
    loginType?: "tester" | "unified"
    onHeaders?: (headers: Headers) => void
  } = {}
) {
  const url = new URL(`${graphBase}/${path.replace(/^\//, "")}`)

  Object.entries(options.searchParams || {}).forEach(([key, value]) => {
    url.searchParams.set(key, value)
  })

  const {
    searchParams: _searchParams,
    loginType = "tester",
    onHeaders,
    ...requestOptions
  } = options
  const response = await fetchInstagramRequest(url, requestOptions)
  onHeaders?.(response.headers)
  logMetaUsageHeaders(path, accountId, loginType, response)
  const { payload, raw } = await readJsonResponse(response)

  if (!response.ok || !payload) {
    console.error("Instagram Graph API error", {
      path,
      loginType,
      status: response.status,
      body: raw.slice(0, 1200),
    })
    const metaError = getMetaError(payload)
    const error = new Error(metaErrorMessage(metaError)) as InstagramOperationError
    error.metaCode = metaError?.code
    error.metaSubcode = metaError?.error_subcode
    error.httpStatus = response.status
    error.metaRawMessage = metaError?.message
    if (metaError?.code === 9 && metaError.error_subcode === 2207042) {
      error.retryAfterMs = DEFAULT_PUBLISH_LIMIT_RETRY_MS
    }
    // Limite temporário da API (código 4/17/32: app, usuário ou página) —
    // sem isso, o item volta pro próximo ciclo do cron sem nenhuma espera
    // extra e martela de novo o mesmo limite que ainda não liberou, o que
    // o deixa preso em loop ("tem um tempo que tá dando isso"). Mais grave
    // no Login Unificado: várias contas sob o mesmo App compartilham o
    // mesmo token de sistema, então todas somam pro mesmo limite da Meta —
    // uma só sendo reprocessada sem espera já segura as outras também.
    if ([4, 17, 32].includes(metaError?.code || -1)) {
      error.retryAfterMs = RATE_LIMIT_RETRY_MS
    }
    throw error
  }

  return payload
}

function isPublishingLimitError(error: unknown) {
  const operationError = error as InstagramOperationError
  if (
    operationError?.metaCode === 9 &&
    operationError?.metaSubcode === 2207042
  ) {
    return true
  }

  const message = error instanceof Error ? error.message.toLowerCase() : ""
  return (
    message.includes("limite de publicação") ||
    message.includes("media publish limit") ||
    message.includes("user is performing too many actions")
  )
}

function isPrismaForeignKeyError(error: unknown) {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: string }).code === "P2003"
  )
}

async function replacePostLogSafely(params: {
  postId: string
  accountId: string
  status: "success" | "error"
  mediaId?: string
  errorMessage?: string
}) {
  const account = await prisma.instagramAccount.findUnique({
    where: { id: params.accountId },
    select: { id: true, username: true },
  })

  if (!account) {
    console.warn("Skipping PostLog because Instagram account was removed", {
      postId: params.postId,
      accountId: params.accountId,
      status: params.status,
    })
    return false
  }

  try {
    await prisma.$transaction([
      prisma.postLog.deleteMany({
        where: {
          postId: params.postId,
          instagramAccountId: params.accountId,
          status: "error",
        },
      }),
      prisma.postLog.create({
        data: {
          postId: params.postId,
          instagramAccountId: params.accountId,
          username: account.username,
          status: params.status,
          mediaId: params.mediaId,
          errorMessage: params.errorMessage,
        },
      }),
    ])
    return true
  } catch (error) {
    if (!isPrismaForeignKeyError(error)) throw error

    console.warn("Skipping PostLog after account/post was removed concurrently", {
      postId: params.postId,
      accountId: params.accountId,
      status: params.status,
    })
    return false
  }
}

async function ensurePublishingQuota(account: OfficialAccount, token: string) {
  // Reativado pro Unificado também (era pulado pra economizar 1 chamada por
  // post): sem essa checagem, uma conta que já tinha estourado a cota diária
  // só descobria isso depois de gastar o post inteiro (criar contêiner,
  // esperar processar, tentar publicar -- várias chamadas), pra no fim
  // receber o mesmo erro que essa checagem já detecta de cara com 1 chamada
  // só. No saldo, sai mais barato checar antes do que tentar e falhar.
  try {
    const payload = await metaRequest(
      graphBaseForAccount(account),
      `${account.igUserId}/content_publishing_limit`,
      account.id,
      {
        searchParams: {
          fields: "config,quota_usage",
          access_token: token,
        },
        loginType: isUnifiedAccount(account) ? "unified" : "tester",
      }
    )

    const entry = Array.isArray(payload?.data) ? payload.data[0] : null
    const usage = Number(entry?.quota_usage)
    const total = Number(entry?.config?.quota_total)
    const durationSeconds = Number(entry?.config?.quota_duration)

    if (
      Number.isFinite(usage) &&
      Number.isFinite(total) &&
      total > 0 &&
      usage >= total
    ) {
      const error = new Error(
        `Limite de publicação da Meta atingido para esta conta (${usage}/${total}).`
      ) as InstagramOperationError
      error.metaCode = 9
      error.metaSubcode = 2207042
      error.retryAfterMs =
        Number.isFinite(durationSeconds) && durationSeconds > 0
          ? durationSeconds * 1000
          : DEFAULT_PUBLISH_LIMIT_RETRY_MS
      throw error
    }

    return entry?.quota_usage != null && Number.isFinite(usage) && usage >= 0 &&
      Number.isFinite(total) && total > 0
      ? { usage, total }
      : null
  } catch (error) {
    if (isPublishingLimitError(error) || isInstagramDisconnectError(error)) {
      throw error
    }

    // A consulta de cota é preventiva — não é a publicação em si. Usamos
    // só o classificador de token inválido/expirado aqui (não o de erro
    // permanente de publicação, mais amplo e usado para as chamadas reais
    // de /media e /media_publish): esse endpoint de cota já respondeu com
    // "Unsupported request" por conta própria (ex.: mudança/instabilidade
    // da Meta nesse endpoint específico) e isso não significa que o token
    // da conta esteja quebrado. Tratar isso como erro permanente
    // desconectava TODAS as contas de uma vez, toda vez que esse endpoint
    // de cota falhava — mesmo com token válido.
    console.warn("Instagram publishing quota check failed; continuing", {
      accountId: account.id,
      message: error instanceof Error ? error.message : String(error),
    })
    return null
  }
}

async function refreshAccessTokenIfNeeded(account: OfficialAccount) {
  if (!account.accessToken) {
    throw new Error("Conta sem token oficial. Reconecte pelo App Meta.")
  }

  let token = decryptValue(account.accessToken)

  // Token de usuário de sistema do Login Unificado não expira e não tem
  // endpoint de renovação equivalente — "ig_refresh_token" é específico do
  // Login de testador e rejeitaria esse token.
  if (account.appConfig?.loginType === "unified") return token

  let expiresAt = account.tokenExpiresAt
  const needsRefresh =
    !expiresAt || expiresAt.getTime() - Date.now() <= TOKEN_REFRESH_WINDOW

  if (!needsRefresh) return token

  const url = new URL("https://graph.instagram.com/refresh_access_token")
  url.searchParams.set("grant_type", "ig_refresh_token")
  url.searchParams.set("access_token", token)

  const response = await fetchInstagramRequest(url)
  const { payload, raw } = await readJsonResponse(response)

  if (!response.ok || !payload?.access_token) {
    console.error("Instagram token refresh failed", {
      accountId: account.id,
      status: response.status,
      body: raw.slice(0, 1000),
    })
    const metaError = getMetaError(payload)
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

function getMetaRequestId(headers: Headers) {
  const id = headers.get("x-fb-request-id") || headers.get("x-fb-trace-id")
  return id && /^[\w-]{8,100}$/.test(id) ? id : null
}

async function createContainer(params: {
  account: OfficialAccount
  token: string
  imageUrl: string
  videoUrl: string
  coverUrl?: string
  caption: string
  publicationType: string
}) {
  const body = new URLSearchParams({ access_token: params.token })

  if (params.publicationType === "story") {
    body.set("media_type", "STORIES")
    if (params.videoUrl) body.set("video_url", params.videoUrl)
    else body.set("image_url", params.imageUrl)
  } else if (params.videoUrl) {
    body.set("media_type", "REELS")
    body.set("video_url", params.videoUrl)
    body.set("share_to_feed", "true")
    if (params.coverUrl) body.set("cover_url", params.coverUrl)
    if (params.caption) body.set("caption", params.caption)
  } else {
    body.set("image_url", params.imageUrl)
    if (params.caption) body.set("caption", params.caption)
  }

  const request: RequestInit = {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  }

  // Para ambas as modalidades (Instagram Login e Facebook Login), a criação
  // do contêiner usa parâmetros form-urlencoded. O antigo ramo JSON para Reels
  // com legenda podia criar o vídeo ignorando silenciosamente `caption`.
  // Não modificar o transporte conforme a presença de legenda.
  const sentCaption = body.get("caption")
  const captionHash = sentCaption
    ? createHash("sha256").update(sentCaption, "utf8").digest("hex")
    : null

  let containerRequestId: string | null = null
  const payload = await metaRequest(
    graphBaseForAccount(params.account),
    `${params.account.igUserId}/media`,
    params.account.id,
    {
      ...request,
      loginType: isUnifiedAccount(params.account) ? "unified" : "tester",
      onHeaders: (headers) => {
        containerRequestId = getMetaRequestId(headers)
      },
    }
  )

  if (!payload.id) throw new Error("A Meta não retornou o contêiner da publicação.")
  return { containerId: String(payload.id), captionHash, containerRequestId }
}

async function waitUntilReady(
  account: OfficialAccount,
  containerId: string,
  token: string
) {
  const unified = isUnifiedAccount(account)
  const waitInterval = unified ? UNIFIED_WAIT_INTERVAL : TESTER_WAIT_INTERVAL
  const maxChecks = unified ? UNIFIED_MAX_STATUS_CHECKS : TESTER_MAX_STATUS_CHECKS

  for (let attempt = 0; attempt < maxChecks; attempt += 1) {
    const payload = await metaRequest(
      graphBaseForAccount(account),
      containerId,
      account.id,
      {
        searchParams: {
          fields: "status_code,status",
          access_token: token,
        },
        loginType: unified ? "unified" : "tester",
      }
    )
    const statusCode = String(payload.status_code || "").toUpperCase()

    if (statusCode === "FINISHED") return
    if (["ERROR", "EXPIRED"].includes(statusCode)) {
      throw new Error(
        String(payload.status || "A Meta não conseguiu processar a mídia.")
      )
    }

    await sleep(waitInterval)
  }

  const timeoutError = new Error(
    "A mídia demorou demais para ser processada pela Meta. Tente novamente."
  ) as InstagramOperationError
  timeoutError.retryAfterMs = MEDIA_PROCESSING_RETRY_MS
  throw timeoutError
}

async function publishContainer(
  account: OfficialAccount,
  containerId: string,
  token: string
) {
  let metaRequestId: string | null = null
  const payload = await metaRequest(
    graphBaseForAccount(account),
    `${account.igUserId}/media_publish`,
    account.id,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        creation_id: containerId,
        access_token: token,
      }),
      loginType: isUnifiedAccount(account) ? "unified" : "tester",
      onHeaders: (headers) => {
        metaRequestId = getMetaRequestId(headers)
      },
    }
  )

  if (!payload.id) throw new Error("A Meta não retornou o ID da publicação.")
  return {
    mediaId: String(payload.id),
    metaRequestId,
    // A Meta pode publicar o Reel e descartar a legenda. O ID, sozinho,
    // não significa que todos os dados enviados foram anexados.
    configIssue: typeof payload.config_issue === "string" ? payload.config_issue : null,
  }
}

function normalizePublishedCaption(value: unknown) {
  return typeof value === "string"
    ? value.normalize("NFC").replace(/\s+/g, " ").trim()
    : ""
}

// Somente leitura: o media_publish já criou o Reel. Uma verificação falha
// NUNCA autoriza novo media_publish, pois isso duplicaria a publicação.
// A segunda leitura tolera propagação assíncrona do campo caption na Meta.
async function verifyPublishedMedia(params: {
  account: OfficialAccount
  mediaId: string
  token: string
  expectedCaption: string
  expectedMediaType: "VIDEO" | "IMAGE"
}): Promise<{ verified: boolean; reason: string }> {
  const expected = normalizePublishedCaption(params.expectedCaption)
  let reason = "A Meta não confirmou o tipo da mídia publicada."
  // Publicações sem legenda exigem somente uma checagem de tipo (sem atrasar o
  // envio). Com legenda, a verificação usa as três tentativas já existentes.
  const attempts = expected ? CAPTION_VERIFICATION_ATTEMPTS : 1
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (attempt > 0) await sleep(CAPTION_VERIFICATION_RETRY_MS)

    try {
      const readPublishedFields = (fields: string) => metaRequest(
        graphBaseForAccount(params.account),
        params.mediaId,
        params.account.id,
        {
          searchParams: { fields, access_token: params.token },
          signal: AbortSignal.timeout(CAPTION_VERIFICATION_TIMEOUT_MS),
        }
      )
      let payload
      try {
        payload = await readPublishedFields("id,caption,media_type,media_product_type")
      } catch (error) {
        // Compatibilidade com apps Meta que não expõem media_product_type;
        // ainda exigimos media_type + legenda antes de marcar sucesso.
        const metaError = error as InstagramOperationError
        if (metaError.httpStatus !== 400 || metaError.metaCode !== 100) throw error
        payload = await readPublishedFields("id,caption,media_type")
      }

      const mediaType = String(payload.media_type || "").toUpperCase()
      const mediaProductType = String(payload.media_product_type || "").toUpperCase()
      if (!mediaType) {
        reason = "A Meta não retornou o tipo de mídia após a publicação."
        continue
      }
      if (mediaType !== params.expectedMediaType) {
        reason = `A Meta publicou ${mediaType} quando o esperado era ${params.expectedMediaType}.`
        continue
      }
      if (params.expectedMediaType === "VIDEO" && mediaProductType && mediaProductType !== "REELS") {
        reason = `A Meta classificou o vídeo como ${mediaProductType} em vez de REELS.`
        continue
      }
      if (!expected) {
        return { verified: true, reason: "" }
      }
      if (typeof payload.caption !== "string") {
        reason = "A Meta não retornou o campo caption na consulta da mídia."
        continue
      }

      const actual = normalizePublishedCaption(payload.caption)
      if (actual === expected) {
        return { verified: true, reason: "" }
      }

      reason = actual
        ? "A Meta retornou uma legenda diferente da que foi enviada."
        : "A Meta retornou a publicação com a legenda vazia."
    } catch (error) {
      reason =
        "Não foi possível verificar a legenda na Meta: " +
        (error instanceof Error ? error.message : "resposta indisponível")
    }
  }

  return { verified: false, reason }
}

function isRetryablePrePublishError(error: unknown) {
  const metaCode = (error as Error & { metaCode?: number })?.metaCode
  if ([4, 17, 32].includes(metaCode || -1)) return true

  const message = error instanceof Error ? error.message.toLowerCase() : ""
  return [
    "tempo limite",
    "temporário",
    "temporariamente",
    "timeout",
    "etimedout",
    "econnreset",
    "econnrefused",
    "fetch failed",
    "demorou demais",
  ].some((fragment) => message.includes(fragment))
}

async function publishToAccount(params: {
  account: OfficialAccount
  post: {
    id: string
    imageUrl: string | null
    videoUrl: string | null
    coverUrl: string | null
    publicationType: string
  }
  coverUrl?: string
  caption: string
}) {
  let lastError: unknown = null

  for (let attempt = 1; attempt <= MAX_ACCOUNT_ATTEMPTS; attempt += 1) {
    let stage: "prepare" | "publish" = "prepare"

    try {
      const token = await refreshAccessTokenIfNeeded(params.account)
      const quota = await ensurePublishingQuota(params.account, token)
      const { containerId, captionHash, containerRequestId } = await createContainer({
        account: params.account,
        token,
        imageUrl: params.post.imageUrl || "",
        videoUrl: params.post.videoUrl || "",
        coverUrl: params.coverUrl || params.post.coverUrl || "",
        caption: params.post.publicationType === "story" ? "" : params.caption,
        publicationType: params.post.publicationType,
      })

      await waitUntilReady(params.account, containerId, token)
      stage = "publish"
      const { mediaId, configIssue, metaRequestId } = await publishContainer(params.account, containerId, token)
      const captionReceipt = [
        captionHash ? `SHA-256 da legenda enviada ${captionHash}.` : null,
        containerRequestId && captionHash ? `Referência do contêiner da Meta ${containerRequestId}.` : null,
        quota ? `Cota antes do envio ${quota.usage}/${quota.total}.` : null,
        metaRequestId ? `Referência da Meta ${metaRequestId}.` : null,
        configIssue && /^[A-Z_]{3,80}$/.test(configIssue)
          ? `Código da Meta ${configIssue}.`
          : null,
      ].filter(Boolean).join(" ")
      const receiptSuffix = captionReceipt ? ` ${captionReceipt}` : ""

      await prisma.instagramAccount.updateMany({
        where: { id: params.account.id },
        data: {
          connectionType: INSTAGRAM_OFFICIAL_CONNECTION,
          isActive: true,
          lastActiveAt: new Date(),
        },
      })

      // O aviso oficial é conclusivo, mas sua AUSÊNCIA não é prova de
      // legenda anexada (reproduzido em automações com Reels 1 e 4 sem texto).
      if (params.caption && configIssue?.includes("CAPTION_NOT_ATTACHED")) {
        const errorMessage =
          "A Meta publicou a mídia sem legenda/hashtags (CAPTION_NOT_ATTACHED). " +
          "O vídeo já está no Instagram; edite a legenda pelo aplicativo. " +
          "Não repita esta publicação, pois criaria uma duplicata." + receiptSuffix
        await replacePostLogSafely({
          postId: params.post.id,
          accountId: params.account.id,
          status: "error",
          mediaId,
          errorMessage,
        })
        return { status: "media_not_verified" as const, errorMessage }
      }

      if (configIssue) {
        console.warn("Instagram media published with a partial configuration issue", {
          accountId: params.account.id,
          mediaId,
          configIssue,
        })
      }

      if (params.post.publicationType !== "story") {
        const verification = await verifyPublishedMedia({
          account: params.account,
          mediaId,
          token,
          expectedCaption: params.caption,
          expectedMediaType: params.post.videoUrl ? "VIDEO" : "IMAGE",
        })
        if (!verification.verified) {
          // Não classificar como sucesso só porque /media_publish retornou ID.
          // Gravar o ID mesmo em erro impede repetição automática ou manual.
          const errorMessage =
            verification.reason +
            " A mídia já foi publicada; confirme o tipo e a legenda no Instagram. " +
            "Não republique para evitar duplicata." + receiptSuffix
          console.warn("Instagram media type or caption not verified after media_publish", {
            accountId: params.account.id,
            mediaId,
            reason: verification.reason,
            quota,
            metaRequestId,
          })
          await replacePostLogSafely({
            postId: params.post.id,
            accountId: params.account.id,
            status: "error",
            mediaId,
            errorMessage,
          })
          return { status: "media_not_verified" as const, errorMessage }
        }
        console.info("Instagram media type and caption verified after media_publish", {
          accountId: params.account.id,
          mediaId,
          quota,
          metaRequestId,
          captionHash,
          containerRequestId,
        })
      }
      await replacePostLogSafely({
        postId: params.post.id,
        accountId: params.account.id,
        status: "success",
        mediaId,
      })

      return { status: "success" as const }
    } catch (error) {
      lastError = error

      if (isInstagramPermanentPublishError(error) || isInstagramDisconnectError(error)) {
        await markInstagramAccountDisconnected(params.account.id)
        break
      }

      const retryablePrepare = stage === "prepare" && isRetryablePrePublishError(error)

      // Pro Unificado, não repete na hora com um contêiner novo (dobraria o
      // gasto de chamada deste post) -- a espera já maior de
      // UNIFIED_MAX_STATUS_CHECKS cobre a maior parte dos casos de demora, e
      // o que ainda assim não processar a tempo fica pro mecanismo de
      // "adiar e tentar de novo" (ver DEFERRED_LOG_PREFIX em
      // queue-processor.ts), que roda num próximo ciclo do cron com
      // orçamento de tempo novo em vez de gastar o desta execução.
      if (retryablePrepare && isUnifiedAccount(params.account)) {
        const operationError = error as InstagramOperationError
        if (!operationError.retryAfterMs) {
          operationError.retryAfterMs = MEDIA_PROCESSING_RETRY_MS
        }
        break
      }

      // Depois de media_publish não repetimos automaticamente: se a resposta
      // se perder, uma nova tentativa poderia criar uma publicação duplicada.
      const canRetry = retryablePrepare && attempt < MAX_ACCOUNT_ATTEMPTS

      if (!canRetry) break
      await sleep(attempt * 1_500)
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error("Erro ao publicar no Instagram.")
}

export async function publishExistingPost(params: {
  postId: string
  userId: string
  accountIds: string[]
  coverUrl?: string
}) {
  await maintainInstagramAccounts(params.userId)

  const post = await prisma.post.findFirst({
    where: { id: params.postId, userId: params.userId },
    select: {
      id: true,
      imageUrl: true,
      videoUrl: true,
      caption: true,
      hashtags: true,
      coverUrl: true,
      publicationType: true,
    },
  })

  if (!post) throw new Error("Publicação não encontrada.")
  if ((!post.videoUrl && !post.imageUrl) || (post.videoUrl && post.imageUrl)) {
    throw new Error("A publicação precisa ter exatamente uma mídia.")
  }

  const requestedAccountIds = Array.from(new Set<string>(params.accountIds))
  if (requestedAccountIds.length === 0) {
    throw new Error("Nenhuma conta conectada foi selecionada.")
  }

  const [accounts, publishedLogs] = await Promise.all([
    prisma.instagramAccount.findMany({
      where: {
        id: { in: requestedAccountIds },
        userId: params.userId,
      },
      select: {
        id: true,
        username: true,
        igUserId: true,
        accessToken: true,
        tokenExpiresAt: true,
        appConfigId: true,
        connectionType: true,
        isActive: true,
        appConfig: { select: { loginType: true } },
      },
    }),
    prisma.postLog.findMany({
      where: {
        postId: post.id,
        instagramAccountId: { in: requestedAccountIds },
        OR: [{ status: "success" }, { mediaId: { not: null } }],
      },
      orderBy: { createdAt: "desc" },
      select: {
        instagramAccountId: true,
        status: true,
        mediaId: true,
        errorMessage: true,
      },
    }),
  ])

  const accountMap = new Map<string, OfficialAccount>(
    accounts.map((account) => [account.id, account] as const)
  )
  const alreadyPublished = new Map<string, (typeof publishedLogs)[number]>()
  for (const log of publishedLogs) {
    if (log.instagramAccountId && !alreadyPublished.has(log.instagramAccountId)) {
      alreadyPublished.set(log.instagramAccountId, log)
    }
  }

  await prisma.post.update({
    where: { id: post.id },
    data: { status: "publishing" },
  })

  const fullCaption = [post.caption?.trim(), post.hashtags?.trim()]
    .filter(Boolean)
    .join("\n\n")

  const results = await mapWithConcurrency(
    requestedAccountIds,
    ACCOUNT_CONCURRENCY,
    async (accountId): Promise<PublishResult> => {
      const account = accountMap.get(accountId)

      const previousPublication = alreadyPublished.get(accountId)
      if (previousPublication) {
        if (previousPublication.status !== "success") {
          return {
            accountId,
            username: account?.username || "conta-publicada",
            status: "error",
            error: previousPublication.errorMessage ||
              "Esta mídia já foi publicada parcialmente; não repita para evitar duplicata.",
            alreadyPublished: true,
            retryable: false,
          }
        }
        return {
          accountId,
          username: account?.username || "conta-publicada",
          status: "success",
          alreadyPublished: true,
        }
      }

      if (!account) {
        return {
          accountId,
          username: "conta-removida",
          status: "error",
          error: "A conta selecionada não está mais disponível.",
          retryable: false,
        }
      }

      if (!isInstagramAccountUsable(account)) {
        return {
          accountId: account.id,
          username: account.username,
          status: "error",
          error: "Esta conta está desconectada e não será usada para publicar.",
          retryable: false,
        }
      }

      try {
        const publication = await publishToAccount({
          account,
          post,
          coverUrl: params.coverUrl,
          caption: fullCaption,
        })

        if (publication.status === "media_not_verified") {
          return {
            accountId: account.id,
            username: account.username,
            status: "error",
            error: publication.errorMessage,
            alreadyPublished: true,
            retryable: false,
          }
        }

        return {
          accountId: account.id,
          username: account.username,
          status: "success",
        }
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Erro ao publicar"

        await replacePostLogSafely({
          postId: post.id,
          accountId: account.id,
          status: "error",
          errorMessage: message,
        })

        const operationError = error as InstagramOperationError
        const publishLimit = isPublishingLimitError(error)

        return {
          accountId: account.id,
          username: account.username,
          status: "error",
          error: message,
          metaRawMessage: operationError.metaRawMessage,
          retryable:
            !isInstagramDisconnectError(error) &&
            !isInstagramPermanentPublishError(error),
          retryAfterMs: publishLimit
            ? operationError.retryAfterMs || DEFAULT_PUBLISH_LIMIT_RETRY_MS
            : operationError.retryAfterMs,
        }
      }
    }
  )

  const successCount = results.filter(
    (result) => result.status === "success"
  ).length
  const finalStatus =
    successCount === results.length
      ? "published"
      : successCount === 0
        ? "failed"
        : "partial"

  const updatedPost = await prisma.post.update({
    where: { id: post.id },
    data: {
      status: finalStatus,
      publishedAt: successCount > 0 ? new Date() : null,
    },
  })

  return { post: updatedPost, results }
}
