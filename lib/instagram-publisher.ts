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
const WAIT_INTERVAL = 3_000
// 30 × 3s = 90s de espera pela Meta processar a mídia (era 20 × 3s = 60s).
// Em volume alto (muitas contas publicando vídeo ao mesmo tempo), a fila de
// processamento da própria Meta fica mais lenta e passa dos 60s com
// frequência — isso gerava erro mesmo a mídia estando só atrasada, não
// quebrada. Ainda cabe com folga numa onda de ACCOUNT_CONCURRENCY contas
// dentro do maxDuration de 280s do cron.
const MAX_STATUS_CHECKS = 30
const MAX_ACCOUNT_ATTEMPTS = 2
// Tempo de espera antes da fila tentar de novo uma conta que falhou só por
// demora no processamento da mídia (não é erro de verdade, é timeout nosso).
const MEDIA_PROCESSING_RETRY_MS = 3 * 60 * 1000
// Igual ao ACCOUNT_CHUNK_SIZE da fila (lib/queue-processor.ts): processando
// o lote inteiro numa onda só, o tempo da função deixa de ser (contas ÷
// concorrência) × até 90s de espera da Meta por conta — como continua sendo
// uma onda só, o teto de tempo por ciclo não muda ao subir esse número, só o
// volume processado nele. 550 concorrente assume que o banco já está numa
// conexão com pool, com &pgbouncer=true (ver DIRECT_URL/DATABASE_URL em
// prisma/schema.prisma) — sem isso, estoura limite de conexão ou erro de
// prepared statement em vez de tempo. Cobre uma automação só com as 500+
// contas de um usuário, sem precisar dividir em várias.
const ACCOUNT_CONCURRENCY = 550
const DEFAULT_PUBLISH_LIMIT_RETRY_MS = 24 * 60 * 60 * 1000
// Limite temporário de taxa da própria API da Meta (código 4/17/32) — bem
// mais curto que o limite diário de publicação acima, porque costuma
// liberar sozinho dentro de uma hora.
const RATE_LIMIT_RETRY_MS = 20 * 60 * 1000

// Freio preventivo: a Meta manda, em toda resposta, um cabeçalho dizendo
// quanto % do limite de taxa já foi usado — dá pra parar ANTES do bloqueio
// de verdade, em vez de só reagir depois (código 4/17/32 acima). São dois
// cabeçalhos possíveis conforme o tipo de token: "X-App-Usage" (chamada
// plana, usada por token de usuário comum — Login de testador) e
// "X-Business-Use-Case-Usage" (por objeto de negócio, usada por token de
// usuário de sistema — Login Unificado). Sem confirmação 100% de qual
// aparece em qual host na prática, lê os dois — o que a Meta não mandar
// simplesmente não aparece na resposta, sem erro.
const USAGE_THROTTLE_THRESHOLD = 90
const USAGE_STALE_MS = 5 * 60 * 1000
// Por App Meta (chave = appConfigId) — cada App tem sua própria cota na
// Meta, então o uso de um nunca pode travar os outros. Um Map só global
// (sem essa chave) travaria TODOS os Apps Meta do usuário assim que
// qualquer um deles chegasse perto do limite, mesmo os que nunca usaram
// quase nada da própria cota.
const sharedUsageByApp = new Map<string, { percent: number; recordedAt: number }>()

function currentSharedUsagePercent(appKey: string) {
  const entry = sharedUsageByApp.get(appKey)
  if (!entry || Date.now() - entry.recordedAt > USAGE_STALE_MS) return 0
  return entry.percent
}

function recordUsageFromResponse(response: Response, appKey: string) {
  const record = (percent: number) => {
    const existing = sharedUsageByApp.get(appKey)
    if (Number.isFinite(percent) && percent > (existing?.percent || 0)) {
      sharedUsageByApp.set(appKey, { percent, recordedAt: Date.now() })
    } else if (existing) {
      sharedUsageByApp.set(appKey, { ...existing, recordedAt: Date.now() })
    }
  }

  try {
    const appUsage = response.headers.get("x-app-usage")
    if (appUsage) {
      const parsed = JSON.parse(appUsage) as Record<string, number>
      record(Math.max(parsed.call_count || 0, parsed.total_cputime || 0, parsed.total_time || 0))
    }
  } catch {
    // cabeçalho ausente ou em formato inesperado — ignora, não é crítico
  }

  try {
    const bucUsage = response.headers.get("x-business-use-case-usage")
    if (bucUsage) {
      const parsed = JSON.parse(bucUsage) as Record<
        string,
        Array<{ type?: string; call_count?: number; total_cputime?: number; total_time?: number }>
      >
      for (const entries of Object.values(parsed)) {
        for (const entry of entries) {
          if (entry.type && entry.type !== "instagram") continue
          record(
            Math.max(entry.call_count || 0, entry.total_cputime || 0, entry.total_time || 0)
          )
        }
      }
    }
  } catch {
    // idem
  }
}

type InstagramOperationError = Error & {
  metaCode?: number
  metaSubcode?: number
  httpStatus?: number
  retryAfterMs?: number
  isProactiveThrottle?: boolean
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

async function metaRequest(
  graphBase: string,
  path: string,
  accountId: string,
  appKey: string,
  isUnified: boolean,
  options: RequestInit & { searchParams?: Record<string, string> } = {}
) {
  // Freio preventivo só vale pro Login Unificado. Ele existe por causa do
  // token compartilhado entre várias contas daquele App — no Login de
  // testador, cada conta tem o próprio token, mas o cabeçalho de uso
  // (X-App-Usage) é por App inteiro, não por token: várias contas de
  // testador sob o mesmo App somam juntas nesse número, e aplicar esse
  // freio ali travava contas que nunca tiveram esse problema antes de hoje.
  if (isUnified && currentSharedUsagePercent(appKey) >= USAGE_THROTTLE_THRESHOLD) {
    const error = new Error(
      "Perto do limite de taxa da API da Meta — aguardando liberar antes de continuar."
    ) as InstagramOperationError
    error.retryAfterMs = RATE_LIMIT_RETRY_MS
    error.isProactiveThrottle = true
    throw error
  }

  const url = new URL(`${graphBase}/${path.replace(/^\//, "")}`)

  Object.entries(options.searchParams || {}).forEach(([key, value]) => {
    url.searchParams.set(key, value)
  })

  const { searchParams: _searchParams, ...requestOptions } = options
  const response = await fetchInstagramRequest(url, requestOptions)
  recordUsageFromResponse(response, appKey)
  const { payload, raw } = await readJsonResponse(response)

  if (!response.ok || !payload) {
    console.error("Instagram Graph API error", {
      path,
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
  try {
    const payload = await metaRequest(
      graphBaseForAccount(account),
      `${account.igUserId}/content_publishing_limit`,
      account.id,
      account.appConfigId || account.id,
      isUnifiedAccount(account),
      {
        searchParams: {
          fields: "config,quota_usage",
          access_token: token,
        },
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
  } catch (error) {
    if (
      isPublishingLimitError(error) ||
      isInstagramDisconnectError(error) ||
      (error as InstagramOperationError)?.isProactiveThrottle
    ) {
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

  const payload = await metaRequest(
    graphBaseForAccount(params.account),
    `${params.account.igUserId}/media`,
    params.account.id,
    params.account.appConfigId || params.account.id,
    isUnifiedAccount(params.account),
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    }
  )

  if (!payload.id) throw new Error("A Meta não retornou o contêiner da publicação.")
  return String(payload.id)
}

async function waitUntilReady(
  account: OfficialAccount,
  containerId: string,
  token: string
) {
  for (let attempt = 0; attempt < MAX_STATUS_CHECKS; attempt += 1) {
    const payload = await metaRequest(
      graphBaseForAccount(account),
      containerId,
      account.id,
      account.appConfigId || account.id,
      isUnifiedAccount(account),
      {
        searchParams: {
          fields: "status_code,status",
          access_token: token,
        },
      }
    )
    const statusCode = String(payload.status_code || "").toUpperCase()

    if (statusCode === "FINISHED") return
    if (["ERROR", "EXPIRED"].includes(statusCode)) {
      throw new Error(
        String(payload.status || "A Meta não conseguiu processar a mídia.")
      )
    }

    await sleep(WAIT_INTERVAL)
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
  const payload = await metaRequest(
    graphBaseForAccount(account),
    `${account.igUserId}/media_publish`,
    account.id,
    account.appConfigId || account.id,
    isUnifiedAccount(account),
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        creation_id: containerId,
        access_token: token,
      }),
    }
  )

  if (!payload.id) throw new Error("A Meta não retornou o ID da publicação.")
  return String(payload.id)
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
      await ensurePublishingQuota(params.account, token)
      const containerId = await createContainer({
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
      const mediaId = await publishContainer(params.account, containerId, token)

      await prisma.instagramAccount.updateMany({
        where: { id: params.account.id },
        data: {
          connectionType: INSTAGRAM_OFFICIAL_CONNECTION,
          isActive: true,
          lastActiveAt: new Date(),
        },
      })

      await replacePostLogSafely({
        postId: params.post.id,
        accountId: params.account.id,
        status: "success",
        mediaId,
      })

      return
    } catch (error) {
      lastError = error

      if (isInstagramPermanentPublishError(error) || isInstagramDisconnectError(error)) {
        await markInstagramAccountDisconnected(params.account.id)
        break
      }

      // Depois de media_publish não repetimos automaticamente: se a resposta
      // se perder, uma nova tentativa poderia criar uma publicação duplicada.
      const canRetry =
        stage === "prepare" &&
        attempt < MAX_ACCOUNT_ATTEMPTS &&
        isRetryablePrePublishError(error)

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

  const [accounts, successfulLogs] = await Promise.all([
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
        status: "success",
      },
      select: { instagramAccountId: true },
    }),
  ])

  const accountMap = new Map<string, OfficialAccount>(
    accounts.map((account) => [account.id, account] as const)
  )
  const alreadyPublishedIds = new Set(
    successfulLogs.map((log) => log.instagramAccountId)
  )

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

      if (alreadyPublishedIds.has(accountId)) {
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
        await publishToAccount({
          account,
          post,
          coverUrl: params.coverUrl,
          caption: fullCaption,
        })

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
