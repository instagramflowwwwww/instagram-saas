import { Prisma } from "@prisma/client"
import { ADMIN_EMAILS } from "@/lib/account-access"
import {
  isInstagramAccountUsable,
  maintainInstagramAccounts,
} from "@/lib/instagram-account-lifecycle"
import { publishExistingPost } from "@/lib/instagram-publisher"
import { prisma } from "@/lib/prisma"

const MAX_ITEM_ATTEMPTS = 3
const DEFERRED_LOG_PREFIX = "retry-after:"
const DEFERRED_RETRY_FALLBACK_MS = 3 * 60 * 1000
// Tem que ficar acima do maxDuration da cron (280s em
// app/api/cron/process-queue/route.ts) — senão um item que ainda está
// processando de verdade, só que demorado, seria liberado de volta como
// "travado" antes mesmo da function original terminar.
const STUCK_AFTER_MS = 6 * 60 * 1000
// Quantas contas uma automação avança por execução da fila (a cada minuto).
// Igual ao ACCOUNT_CONCURRENCY em lib/instagram-publisher.ts — os dois sobem
// juntos pra continuar sendo uma onda só (ver comentário lá, inclusive sobre
// precisar de conexão com pool no banco antes de rodar com esse número).
// Subido pra cobrir uma automação só com 500+ contas numa rodada, sem
// precisar dividir em várias automações manualmente.
const ACCOUNT_CHUNK_SIZE = 550
// Quantas automações do MESMO usuário podem rodar por execução, em vez de
// uma travar as outras em 0% até terminar. Com contas em grande volume
// (centenas), vale a pena dividir em várias automações menores — cada uma
// ocupa um desses slots e avança em paralelo.
const MAX_BATCHES_PER_USER = 5
const OLD_CANDIDATE_WINDOW = 48
const RECENT_CANDIDATE_WINDOW = 120
const NEAR_DUE_CANDIDATE_WINDOW = 200
const NEAR_SCHEDULE_WINDOW_MS = 90 * 60 * 1000
// Um item que acabou de vencer (dentro desses minutos) tem prioridade sobre
// QUALQUER backlog mais antigo, mesmo dentro da janela "near". Sem isso, um
// post programado pra agora podia ficar esperando atrás de um monte de post
// que já estava atrasado há mais tempo, perdendo o horário combinado mesmo
// a fila tendo espaço pra ele.
const FRESH_DUE_WINDOW_MS = 3 * 60 * 1000
const RECENT_BATCH_WINDOW_MS = 6 * 60 * 60 * 1000

type ProcessedQueueItem = {
  itemId: string
  status: string
  error?: string
  remainingAccounts?: number
}

export async function refreshBatchStats(batchId: string) {
  const batch = await prisma.postingBatch.findUnique({
    where: { id: batchId },
    select: { id: true, status: true, totalItems: true },
  })
  if (!batch) return null

  const grouped = await prisma.postingBatchItem.groupBy({
    by: ["status"],
    where: { batchId },
    _count: { _all: true },
  })
  const counts = new Map<string, number>(
    grouped.map((entry) => [entry.status, entry._count._all] as const)
  )
  const published = counts.get("published") || 0
  const partial = counts.get("partial") || 0
  const failed = counts.get("failed") || 0
  const cancelled = counts.get("cancelled") || 0
  const processedItems = published + partial + failed + cancelled
  const hasStarted =
    processedItems > 0 ||
    (counts.get("processing") || 0) > 0 ||
    (counts.get("pending") || 0) < batch.totalItems

  let status = batch.status
  if (status !== "cancelled" && status !== "paused") {
    if (processedItems >= batch.totalItems && batch.totalItems > 0) {
      status = failed > 0 || partial > 0 ? "completed_with_errors" : "completed"
    } else {
      status = hasStarted ? "processing" : "scheduled"
    }
  }

  try {
    return await prisma.postingBatch.update({
      where: { id: batchId, status: batch.status },
      data: {
        status,
        processedItems,
        successItems: published + partial,
        failedItems: failed + partial,
      },
    })
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") {
      return prisma.postingBatch.findUnique({ where: { id: batchId } })
    }
    throw error
  }
}

async function recoverStuckItems(userId?: string) {
  const threshold = new Date(Date.now() - STUCK_AFTER_MS)
  const stuck = await prisma.postingBatchItem.findMany({
    where: {
      status: "processing",
      processingStartedAt: { lt: threshold },
      batch: {
        status: { not: "cancelled" },
        ...(userId ? { userId } : {}),
      },
    },
    select: { id: true, postId: true, batchId: true },
    take: 20,
  })

  for (const item of stuck) {
    await prisma.$transaction([
      prisma.postingBatchItem.update({
        where: { id: item.id },
        data: {
          status: "pending",
          processingStartedAt: null,
          lastError: "Processamento anterior interrompido; retomado automaticamente.",
        },
      }),
      ...(item.postId
        ? [
            prisma.post.update({
              where: { id: item.postId },
              data: { status: "scheduled" },
            }),
          ]
        : []),
    ])
    await refreshBatchStats(item.batchId)
  }
}

function retryDate(attempts: number) {
  const delayMinutes = Math.max(2, Math.min(10, attempts * 2))
  return new Date(Date.now() + delayMinutes * 60 * 1000)
}

async function getProgress(postId: string, targetAccountIds: string[]) {
  const [accounts, logs] = await Promise.all([
    prisma.instagramAccount.findMany({
      where: { id: { in: targetAccountIds } },
      select: {
        id: true,
        connectionType: true,
        isActive: true,
        accessToken: true,
        tokenExpiresAt: true,
        appConfigId: true,
      },
    }),
    prisma.postLog.findMany({
      where: {
        postId,
        instagramAccountId: { in: targetAccountIds },
        status: { in: ["success", "error", "deferred"] },
      },
      orderBy: { createdAt: "desc" },
      select: { instagramAccountId: true, status: true, errorMessage: true },
    }),
  ])

  const seenIds = new Set<string>()
  const processedIds = new Set<string>()
  const successIds = new Set<string>()
  const deferredIds = new Set<string>()
  let nextDeferredAt: Date | null = null
  const now = Date.now()
  // O último resultado por conta prevalece. "deferred" preserva o bloqueio
  // temporário da Meta sem impedir outras contas de publicar a mesma mídia.
  for (const log of logs) {
    const accountId = log.instagramAccountId
    if (!accountId || seenIds.has(accountId)) continue
    seenIds.add(accountId)
    if (log.status === "deferred") {
      const raw = log.errorMessage || ""
      const retryMs = raw.startsWith(DEFERRED_LOG_PREFIX)
        ? Date.parse(raw.slice(DEFERRED_LOG_PREFIX.length))
        : NaN
      if (Number.isFinite(retryMs) && retryMs > now) {
        deferredIds.add(accountId)
        if (!nextDeferredAt || retryMs < nextDeferredAt.getTime()) {
          nextDeferredAt = new Date(retryMs)
        }
      }
      continue
    }
    processedIds.add(accountId)
    if (log.status === "success") successIds.add(accountId)
  }

  const usableIds = accounts
    .filter((account) => isInstagramAccountUsable(account))
    .map((account) => account.id)
  const usableSet = new Set(usableIds)

  const remainingIds = targetAccountIds.filter(
    (accountId) => usableSet.has(accountId) && !processedIds.has(accountId) && !deferredIds.has(accountId)
  )

  return {
    successCount: successIds.size,
    processedCount: processedIds.size,
    remainingIds,
    unavailableCount: targetAccountIds.filter((id) => !usableSet.has(id)).length,
    deferredCount: Array.from(deferredIds).filter((id) => usableSet.has(id)).length,
    nextDeferredAt,
  }
}

async function finalizeItem(params: {
  itemId: string
  batchId: string
  postId: string
  targetCount: number
  successCount: number
  lastError?: string | null
}) {
  const itemStatus =
    params.successCount === params.targetCount
      ? "published"
      : params.successCount > 0
        ? "partial"
        : "failed"

  const postStatus = itemStatus === "published" ? "published" : itemStatus

  await prisma.$transaction([
    prisma.postingBatchItem.update({
      where: { id: params.itemId },
      data: {
        status: itemStatus,
        processedAt: new Date(),
        processingStartedAt: null,
        lastError: params.lastError || null,
      },
    }),
    prisma.post.update({
      where: { id: params.postId },
      data: {
        status: postStatus,
        publishedAt: params.successCount > 0 ? new Date() : null,
      },
    }),
  ])

  await refreshBatchStats(params.batchId)
  return itemStatus
}

async function keepItemPending(params: {
  itemId: string
  batchId: string
  postId: string
  scheduledAt: Date
  lastError?: string | null
}) {
  await prisma.$transaction([
    prisma.postingBatchItem.update({
      where: { id: params.itemId },
      data: {
        status: "pending",
        scheduledAt: params.scheduledAt,
        processingStartedAt: null,
        lastError: params.lastError || null,
      },
    }),
    prisma.post.update({
      where: { id: params.postId },
      data: { status: "scheduled" },
    }),
  ])
  await refreshBatchStats(params.batchId)
}

async function processCandidate(candidateId: string): Promise<ProcessedQueueItem | null> {
  const claim = await prisma.postingBatchItem.updateMany({
    where: {
      id: candidateId,
      status: "pending",
      batch: { status: { in: ["scheduled", "processing"] } },
    },
    data: {
      status: "processing",
      processingStartedAt: new Date(),
    },
  })
  if (claim.count === 0) return null

  console.info("[queue] Claiming item", { itemId: candidateId })

  const item = await prisma.postingBatchItem.findUnique({
    where: { id: candidateId },
    include: {
      batch: {
        include: {
          accounts: {
            select: { instagramAccountId: true },
          },
        },
      },
      post: { select: { id: true } },
    },
  })

  if (item?.batch.status === "paused") {
    await prisma.postingBatchItem.updateMany({
      where: { id: item.id, status: "processing" },
      data: { status: "pending", processingStartedAt: null },
    })
    return null
  }

  if (!item || !item.post || item.batch.status === "cancelled") {
    if (item) {
      await prisma.postingBatchItem.update({
        where: { id: item.id },
        data: {
          status: "cancelled",
          processedAt: new Date(),
          processingStartedAt: null,
        },
      })
      await refreshBatchStats(item.batchId)
    }
    return null
  }

  // Item com conta própria publica só nela; sem conta, vale o lote inteiro.
  // Quando o lote tem mais contas que ACCOUNT_CHUNK_SIZE, cada vídeo precisa
  // de mais de uma rodada pra cobrir todo mundo (rodada 1 = primeiras N
  // contas, rodada 2 = as próximas, etc. — ver getProgress/remainingIds
  // abaixo). Sem rotacionar o início dessa lista por vídeo, as mesmas
  // primeiras contas sempre caem na rodada 1 e as de trás sempre esperam —
  // ao longo de uma sequência longa isso vira uma defasagem grande e
  // consistente entre contas. Girando o ponto de partida a cada vídeo
  // (baseado na posição dele na sequência), quem fica pra trás num vídeo
  // vira prioridade no próximo.
  const batchAccountIds = item.batch.accounts.map((account) => account.instagramAccountId)
  const targetAccountIds = item.instagramAccountId
    ? [item.instagramAccountId]
    : batchAccountIds.length > ACCOUNT_CHUNK_SIZE
      ? (() => {
          const offset = (item.position * ACCOUNT_CHUNK_SIZE) % batchAccountIds.length
          return [...batchAccountIds.slice(offset), ...batchAccountIds.slice(0, offset)]
        })()
      : batchAccountIds

  try {
    const before = await getProgress(item.post.id, targetAccountIds)

    if (before.remainingIds.length === 0) {
      if (before.deferredCount > 0 && before.nextDeferredAt) {
        await keepItemPending({
          itemId: item.id, batchId: item.batchId, postId: item.post.id,
          scheduledAt: before.nextDeferredAt, lastError: item.lastError,
        })
        return { itemId: item.id, status: "continuing", remainingAccounts: before.deferredCount }
      }
      const status = await finalizeItem({
        itemId: item.id,
        batchId: item.batchId,
        postId: item.post.id,
        targetCount: targetAccountIds.length,
        successCount: before.successCount,
        lastError:
          before.successCount < targetAccountIds.length
            ? `${targetAccountIds.length - before.successCount} conta(s) não concluíram esta publicação.`
            : null,
      })
      return { itemId: item.id, status }
    }

    const chunkIds = before.remainingIds.slice(0, ACCOUNT_CHUNK_SIZE)
    const result = await publishExistingPost({
      postId: item.post.id,
      userId: item.batch.userId,
      accountIds: chunkIds,
    })

    const message = result.results
      .filter((entry) => entry.status === "error")
      .map((entry) => `@${entry.username}: ${entry.error || "Erro"}`)
      .join(" | ")

    // Erros que a própria Meta resolve sozinha com tempo — limite diário de
    // publicação (100 posts/24h por conta) ou mídia que ainda está sendo
    // processada e só demorou mais que o nosso tempo de espera — não são
    // falha real da conta. Sem este tratamento, o log de erro já gravado
    // marca a conta como "processada" e o item finaliza como falho de vez —
    // toda rodada seguinte falharia igual, e uma conta que só publicou parte
    // do previsto nunca mais tentaria de novo. Em vez disso, apaga o log de
    // erro desta tentativa (senão a próxima nem chegaria a rodar) e reagenda
    // o item para quando a condição provavelmente já passou.
    const autoRetryable = result.results.filter(
      (entry) => entry.status === "error" && entry.retryAfterMs
    )
    if (autoRetryable.length > 0) {
      // Cota é por conta, não por lote: guardar o prazo individual
      // para que as demais contas continuem sem repetir publicações.
      const retryNow = Date.now()
      const retryPostId = item.post.id
      await Promise.all(
        autoRetryable.map((entry) =>
          prisma.postLog.updateMany({
            where: {
              postId: retryPostId,
              instagramAccountId: entry.accountId,
              status: "error",
            },
            data: {
              status: "deferred",
              errorMessage: DEFERRED_LOG_PREFIX + new Date(
                retryNow + (entry.retryAfterMs || DEFERRED_RETRY_FALLBACK_MS)
              ).toISOString(),
            },
          })
        )
      )
      // Mostra o erro de verdade que cada conta recebeu da Meta, em vez de
      // uma frase genérica — mais fácil de diagnosticar qual é o problema
      // (limite de taxa, mídia processando, cota diária etc.) sem precisar
      // adivinhar. Corta nas 5 primeiras pra não virar uma parede de texto
      // quando muitas contas falham juntas.
      const SHOWN_ERRORS = 5
      const errorDetails = autoRetryable
        .slice(0, SHOWN_ERRORS)
        .map((entry) => {
          const raw = entry.metaRawMessage
          const translated = entry.error || "Erro"
          // Só repete o texto da Meta quando é diferente da nossa versão —
          // vários códigos já devolvem a mensagem original sem reescrita.
          const suffix = raw && raw !== translated ? ` (Meta: "${raw}")` : ""
          return `@${entry.username}: ${translated}${suffix}`
        })
        .join(" | ")
      const extraCount = autoRetryable.length - SHOWN_ERRORS
      const lastError = `${errorDetails}${extraCount > 0 ? ` (+ ${extraCount} conta(s))` : ""} — nova tentativa agendada automaticamente.`
      const progress = await getProgress(item.post.id, targetAccountIds)
      await keepItemPending({
        itemId: item.id,
        batchId: item.batchId,
        postId: item.post.id,
        scheduledAt: progress.remainingIds.length > 0
          ? item.scheduledAt
          : progress.nextDeferredAt || new Date(retryNow + DEFERRED_RETRY_FALLBACK_MS),
        lastError,
      })
      return {
        itemId: item.id,
        status: "continuing",
        error: message || undefined,
        remainingAccounts: progress.remainingIds.length + progress.deferredCount,
      }
    }

    const after = await getProgress(item.post.id, targetAccountIds)

    if (after.remainingIds.length > 0 || after.deferredCount > 0) {
      await keepItemPending({
        itemId: item.id,
        batchId: item.batchId,
        postId: item.post.id,
        scheduledAt: after.remainingIds.length > 0
          ? item.scheduledAt
          : after.nextDeferredAt || new Date(Date.now() + DEFERRED_RETRY_FALLBACK_MS),
        lastError: message || item.lastError,
      })
      return {
        itemId: item.id,
        status: "continuing",
        error: message || undefined,
        remainingAccounts: after.remainingIds.length + after.deferredCount,
      }
    }

    const status = await finalizeItem({
      itemId: item.id,
      batchId: item.batchId,
      postId: item.post.id,
      targetCount: targetAccountIds.length,
      successCount: after.successCount,
      lastError: message || null,
    })
    return { itemId: item.id, status, error: message || undefined }
  } catch (error) {
    const message = error instanceof Error ? error.message : "Erro ao processar fila"
    const nextAttempts = item.attempts + 1

    if (nextAttempts < MAX_ITEM_ATTEMPTS) {
      await prisma.$transaction([
        prisma.postingBatchItem.update({
          where: { id: item.id },
          data: {
            status: "pending",
            attempts: nextAttempts,
            scheduledAt: retryDate(nextAttempts),
            processingStartedAt: null,
            lastError: message,
          },
        }),
        prisma.post.update({
          where: { id: item.post.id },
          data: { status: "scheduled" },
        }),
      ])
      await refreshBatchStats(item.batchId)
      return { itemId: item.id, status: "retrying", error: message }
    }

    const progress = await getProgress(item.post.id, targetAccountIds)
    const status = await finalizeItem({
      itemId: item.id,
      batchId: item.batchId,
      postId: item.post.id,
      targetCount: targetAccountIds.length,
      successCount: progress.successCount,
      lastError: message,
    })
    return { itemId: item.id, status, error: message }
  }
}

export async function processDueQueue(options: {
  userId?: string
  limit?: number
} = {}) {
  await maintainInstagramAccounts(options.userId)
  await recoverStuckItems(options.userId)

  // Teto de segurança interno — precisa acompanhar o MAX_PARALLEL_USERS de
  // app/api/cron/process-queue/route.ts, senão esse limite aqui dentro
  // anula silenciosamente o aumento feito lá.
  const requestedLimit = Math.min(Math.max(options.limit || 1, 1), 20)
  const now = new Date()
  const nearScheduleCutoff = new Date(now.getTime() - NEAR_SCHEDULE_WINDOW_MS)
  const freshDueCutoff = new Date(now.getTime() - FRESH_DUE_WINDOW_MS)
  const recentBatchCutoff = new Date(now.getTime() - RECENT_BATCH_WINDOW_MS)

  const baseWhere: Prisma.PostingBatchItemWhereInput = {
    status: "pending",
    scheduledAt: { lte: now },
    batch: {
      status: { in: ["scheduled", "processing"] },
      ...(options.userId ? { userId: options.userId } : {}),
      user: {
        OR: [
          { email: { in: ADMIN_EMAILS } },
          {
            accessStatus: "approved",
            OR: [
              { accessExpiresAt: null },
              { accessExpiresAt: { gt: now } },
            ],
          },
        ],
      },
    },
  }

  const candidateSelect = {
    id: true,
    batchId: true,
    postId: true,
    scheduledAt: true,
    position: true,
    instagramAccountId: true,
    post: {
      select: {
        scheduledAt: true,
      },
    },
    batch: {
      select: {
        userId: true,
        createdAt: true,
        updatedAt: true,
        intervalMinutes: true,
        _count: { select: { accounts: true } },
      },
    },
  } as const

  // Três janelas evitam que milhares de itens atrasados escondam uma mídia
  // que acabou de chegar ao horário: backlog antigo, vencidos recentes e uma
  // janela dedicada aos horários próximos do momento atual.
  const [oldestDue, recentDue, nearDue, processingRows] = await Promise.all([
    prisma.postingBatchItem.findMany({
      where: baseWhere,
      orderBy: [{ scheduledAt: "asc" }, { position: "asc" }],
      select: candidateSelect,
      take: OLD_CANDIDATE_WINDOW,
    }),
    prisma.postingBatchItem.findMany({
      where: baseWhere,
      orderBy: [{ scheduledAt: "desc" }, { position: "asc" }],
      select: candidateSelect,
      take: RECENT_CANDIDATE_WINDOW,
    }),
    prisma.postingBatchItem.findMany({
      where: {
        ...baseWhere,
        scheduledAt: { gte: nearScheduleCutoff, lte: now },
      },
      orderBy: [{ scheduledAt: "asc" }, { position: "asc" }],
      select: candidateSelect,
      take: NEAR_DUE_CANDIDATE_WINDOW,
    }),
    prisma.postingBatchItem.findMany({
      where: {
        status: "processing",
        batch: {
          status: { not: "cancelled" },
          ...(options.userId ? { userId: options.userId } : {}),
        },
      },
      select: {
        batch: { select: { userId: true } },
      },
      take: 200,
    }),
  ])

  const busyUserIds = new Set(processingRows.map((row) => row.batch.userId))

  const dueCandidateMap = new Map<string, (typeof oldestDue)[number]>()
  for (const candidate of [...oldestDue, ...recentDue, ...nearDue]) {
    if (!busyUserIds.has(candidate.batch.userId)) {
      dueCandidateMap.set(candidate.id, candidate)
    }
  }
  const dueCandidates = Array.from(dueCandidateMap.values())

  const candidatePostIds = Array.from(
    new Set(
      dueCandidates
        .map((candidate) => candidate.postId)
        .filter((postId): postId is string => Boolean(postId))
    )
  )

  const candidateUserIds = Array.from(
    new Set(dueCandidates.map((candidate) => candidate.batch.userId))
  )

  // Itens de "vídeo por conta" (modo sorteio) miram uma única conta cada.
  // Se a fila atrasar, várias rodadas da MESMA conta podem ficar vencidas ao
  // mesmo tempo — sem essa checagem, elas sairiam coladas assim que a fila
  // desatrasasse, em vez de respeitar o intervalo pedido. É a trava que
  // impede a conta de tomar posts em rajada mesmo com backlog.
  const candidateAccountIds = Array.from(
    new Set(
      dueCandidates
        .map((candidate) => candidate.instagramAccountId)
        .filter((id): id is string => Boolean(id))
    )
  )

  const [progressLogs, userActivityRows, lastPublishByAccountRows] = await Promise.all([
    candidatePostIds.length > 0
      ? prisma.postLog.findMany({
          where: {
            postId: { in: candidatePostIds },
            status: { in: ["success", "error"] },
          },
          select: { postId: true, instagramAccountId: true },
        })
      : Promise.resolve([]),
    candidateUserIds.length > 0
      ? prisma.postingBatch.groupBy({
          by: ["userId"],
          where: {
            userId: { in: candidateUserIds },
            status: { in: ["scheduled", "processing"] },
          },
          _max: { updatedAt: true },
        })
      : Promise.resolve([]),
    candidateAccountIds.length > 0
      ? prisma.postLog.groupBy({
          by: ["instagramAccountId"],
          where: {
            instagramAccountId: { in: candidateAccountIds },
            status: "success",
          },
          _max: { createdAt: true },
        })
      : Promise.resolve([]),
  ])

  const lastPublishByAccount = new Map<string, Date>()
  for (const row of lastPublishByAccountRows) {
    if (row.instagramAccountId && row._max.createdAt) {
      lastPublishByAccount.set(row.instagramAccountId, row._max.createdAt)
    }
  }

  const processedByPost = new Map<string, Set<string>>()
  for (const log of progressLogs) {
    if (!log.instagramAccountId) continue
    const set = processedByPost.get(log.postId) || new Set<string>()
    set.add(log.instagramAccountId)
    processedByPost.set(log.postId, set)
  }

  const lastServedByUser = new Map<string, Date>()
  for (const row of userActivityRows) {
    if (row._max.updatedAt) lastServedByUser.set(row.userId, row._max.updatedAt)
  }

  const enrichedCandidates = dueCandidates.map((candidate) => {
    const totalAccounts = candidate.batch._count.accounts
    const processedAccounts = candidate.postId
      ? processedByPost.get(candidate.postId)?.size || 0
      : 0
    const remainingAccounts = Math.max(totalAccounts - processedAccounts, 0)
    const intendedScheduledAt = candidate.post?.scheduledAt || candidate.scheduledAt

    return {
      ...candidate,
      intendedScheduledAt,
      remainingAccounts,
      quick: remainingAccounts <= ACCOUNT_CHUNK_SIZE,
      nearSchedule: intendedScheduledAt >= nearScheduleCutoff,
      freshlyDue: intendedScheduledAt >= freshDueCutoff,
      recentBatch: candidate.batch.createdAt >= recentBatchCutoff,
      userLastServedAt:
        lastServedByUser.get(candidate.batch.userId) || new Date(0),
    }
  })

  // Trava de verdade por conta: mesmo que o item já esteja vencido (a fila
  // atrasou), essa conta específica só entra de novo depois de já ter
  // esperado o intervalo pedido desde a última publicação dela. Sem isso,
  // um backlog grande faria a mesma conta receber várias rodadas coladas
  // assim que a fila desatrasasse — foi o que zerou views de uma conta.
  const readyCandidates = enrichedCandidates.filter((candidate) => {
    if (!candidate.instagramAccountId) return true
    const lastPublishedAt = lastPublishByAccount.get(candidate.instagramAccountId)
    if (!lastPublishedAt) return true
    const minGapMs = Math.max(candidate.batch.intervalMinutes, 1) * 60 * 1000
    return now.getTime() - lastPublishedAt.getTime() >= minGapMs
  })

  // Dentro da mesma sequência, sempre considera primeiro o item mais antigo
  // ainda vencido. Isso impede uma mídia das 00:01 de passar na frente da
  // mídia das 23:41 da mesma sequência.
  const bestPerBatch = new Map<string, (typeof enrichedCandidates)[number]>()
  for (const candidate of readyCandidates) {
    const current = bestPerBatch.get(candidate.batchId)
    if (
      !current ||
      candidate.intendedScheduledAt < current.intendedScheduledAt ||
      (candidate.intendedScheduledAt.getTime() === current.intendedScheduledAt.getTime() &&
        candidate.position < current.position)
    ) {
      bestPerBatch.set(candidate.batchId, candidate)
    }
  }

  function compareUserCandidate(
    a: (typeof enrichedCandidates)[number],
    b: (typeof enrichedCandidates)[number]
  ) {
    // Horários dos últimos 90 minutos têm prioridade sobre backlog histórico.
    if (a.nearSchedule !== b.nearSchedule) return a.nearSchedule ? -1 : 1

    // Dentro da janela "near", quem venceu agora mesmo (últimos 3 min) nunca
    // espera atrás de backlog mais velho — garante o horário combinado.
    if (a.nearSchedule && b.nearSchedule && a.freshlyDue !== b.freshlyDue) {
      return a.freshlyDue ? -1 : 1
    }

    if (a.nearSchedule && b.nearSchedule) {
      const bySchedule =
        a.intendedScheduledAt.getTime() - b.intendedScheduledAt.getTime()
      if (bySchedule !== 0) return bySchedule
    }

    // Uma sequência criada recentemente também não deve ficar presa atrás de
    // lotes antigos do mesmo usuário.
    if (a.recentBatch !== b.recentBatch) return a.recentBatch ? -1 : 1

    if (a.quick !== b.quick) return a.quick ? -1 : 1

    const bySchedule =
      a.intendedScheduledAt.getTime() - b.intendedScheduledAt.getTime()
    if (bySchedule !== 0) return bySchedule
    return a.position - b.position
  }

  // Um item do modo "vídeo por conta" representa só UMA conta — diferente de
  // um item comum, que já publica várias contas por dentro (em fatias de
  // ACCOUNT_CHUNK_SIZE, a cada ciclo). Se cada item por conta ocupasse
  // sozinho o único slot do usuário, uma rodada de 70 contas levaria 70
  // execuções (70 minutos) só para começar a próxima rodada — e ela nem
  // teria terminado quando a próxima já estivesse vencendo. Por isso, quando
  // o representante da batch é um item por conta, o slot do usuário processa
  // junto todos os outros itens da MESMA rodada (mesmo horário pretendido),
  // até ACCOUNT_CHUNK_SIZE por execução — igual ao que um item comum já faz
  // internamente.
  const bestGroupPerBatch = new Map<string, (typeof enrichedCandidates)[number][]>()
  for (const [batchId, representative] of Array.from(bestPerBatch.entries())) {
    if (!representative.instagramAccountId) {
      bestGroupPerBatch.set(batchId, [representative])
      continue
    }

    const siblings = readyCandidates.filter(
      (candidate) =>
        candidate.id !== representative.id &&
        candidate.batchId === batchId &&
        candidate.instagramAccountId &&
        candidate.intendedScheduledAt.getTime() ===
          representative.intendedScheduledAt.getTime()
    )

    bestGroupPerBatch.set(
      batchId,
      [representative, ...siblings].slice(0, ACCOUNT_CHUNK_SIZE)
    )
  }

  // Cada usuário pode ocupar até MAX_BATCHES_PER_USER slots por execução —
  // suas próprias automações se revezam entre si em vez de uma travar as
  // outras em 0% até terminar. O limite evita só que um único cliente
  // monopolize a fila global inteira; entre usuários diferentes continua
  // valendo a ordem por prioridade de sempre.
  const groupsByUser = new Map<string, (typeof enrichedCandidates)[number][][]>()
  for (const group of Array.from(bestGroupPerBatch.values())) {
    const userId = group[0].batch.userId
    const current = groupsByUser.get(userId) || []
    current.push(group)
    groupsByUser.set(userId, current)
  }

  const bestGroupsPerUser: (typeof enrichedCandidates)[number][][] = []
  for (const groups of Array.from(groupsByUser.values())) {
    groups.sort((groupA, groupB) => compareUserCandidate(groupA[0], groupB[0]))
    bestGroupsPerUser.push(...groups.slice(0, MAX_BATCHES_PER_USER))
  }

  const prioritizedGroups = bestGroupsPerUser.sort((groupA, groupB) => {
    const a = groupA[0]
    const b = groupB[0]

    if (a.nearSchedule !== b.nearSchedule) return a.nearSchedule ? -1 : 1

    if (a.nearSchedule && b.nearSchedule && a.freshlyDue !== b.freshlyDue) {
      return a.freshlyDue ? -1 : 1
    }

    if (a.nearSchedule && b.nearSchedule) {
      const bySchedule =
        a.intendedScheduledAt.getTime() - b.intendedScheduledAt.getTime()
      if (bySchedule !== 0) return bySchedule
    }

    if (a.recentBatch !== b.recentBatch) return a.recentBatch ? -1 : 1
    if (a.quick !== b.quick) return a.quick ? -1 : 1

    // Para backlog, quem foi atendido há mais tempo recebe a próxima vez.
    const byLastServed =
      a.userLastServedAt.getTime() - b.userLastServedAt.getTime()
    if (byLastServed !== 0) return byLastServed

    return a.intendedScheduledAt.getTime() - b.intendedScheduledAt.getTime()
  })

  const dueItems = prioritizedGroups.slice(0, requestedLimit).flat()

  console.info("[queue] Due items found", {
    userId: options.userId || "all",
    oldestCandidates: oldestDue.length,
    recentCandidates: recentDue.length,
    nearCandidates: nearDue.length,
    busyUsers: busyUserIds.size,
    candidates: dueCandidates.length,
    candidateUsers: groupsByUser.size,
    count: dueItems.length,
    selected: dueItems.map((item) => ({
      itemId: item.id,
      batchId: item.batchId,
      ownerUserId: item.batch.userId,
      remainingAccounts: item.remainingAccounts,
      quick: item.quick,
      nearSchedule: item.nearSchedule,
      eligibleAt: item.scheduledAt.toISOString(),
      intendedScheduledAt: item.intendedScheduledAt.toISOString(),
    })),
  })

  // Diagnóstico quando a fila manual do próprio usuário não encontra nada,
  // embora o painel ainda mostre itens pendentes.
  if (options.userId && dueItems.length === 0) {
    const pendingDiagnostic = await prisma.postingBatchItem.findMany({
      where: {
        status: "pending",
        batch: { userId: options.userId },
      },
      orderBy: { scheduledAt: "asc" },
      take: 5,
      select: {
        id: true,
        scheduledAt: true,
        post: { select: { scheduledAt: true } },
        batch: {
          select: {
            status: true,
            user: {
              select: {
                email: true,
                accessStatus: true,
                accessExpiresAt: true,
              },
            },
          },
        },
      },
    })

    if (pendingDiagnostic.length > 0) {
      console.warn("[queue] Pending items excluded from due selection", {
        userId: options.userId,
        now: now.toISOString(),
        busy: busyUserIds.has(options.userId),
        items: pendingDiagnostic.map((item) => ({
          itemId: item.id,
          scheduledAt: item.scheduledAt.toISOString(),
          intendedScheduledAt:
            item.post?.scheduledAt?.toISOString() || item.scheduledAt.toISOString(),
          batchStatus: item.batch.status,
          userEmail: item.batch.user.email,
          accessStatus: item.batch.user.accessStatus,
          accessExpiresAt: item.batch.user.accessExpiresAt?.toISOString() || null,
          alreadyDue: item.scheduledAt <= now,
        })),
      })
    }
  }

  // dueItems já veio agrupado por rodada quando aplicável: na fila global,
  // cada slot pertence a um usuário diferente (podendo ter vários itens, se
  // for uma rodada por conta); na fila manual do dashboard, todos os itens
  // são do mesmo usuário. Nos dois casos é seguro processar em paralelo —
  // contas diferentes usam tokens diferentes e não compartilham estado.
  const rawProcessed =
    dueItems.length === 0
      ? []
      : await Promise.all(dueItems.map((candidate) => processCandidate(candidate.id)))

  const processed = rawProcessed.filter(
    (entry): entry is ProcessedQueueItem => Boolean(entry)
  )

  for (const entry of processed) {
    console.info("[queue] Item finished", entry)
  }

  return {
    checkedAt: new Date().toISOString(),
    due: dueItems.length,
    processed,
  }
}
