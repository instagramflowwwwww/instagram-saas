import { NextResponse } from "next/server"
import { syncInstagramAccountProfiles } from "@/lib/instagram-account-sync"
import { checkMassDisconnections } from "@/lib/notification-alerts"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
export const maxDuration = 300

function authorized(request: Request) {
  const secret = process.env.QUEUE_CRON_SECRET?.trim()
  if (!secret) return false

  const authorization = request.headers.get("authorization")?.trim()
  const headerSecret = request.headers.get("x-cron-secret")?.trim()

  return authorization === `Bearer ${secret}` || headerSecret === secret
}

export async function POST(request: Request) {
  if (!authorized(request)) {
    console.warn("[account-sync-cron] Unauthorized request")
    return NextResponse.json({ error: "Não autorizado" }, { status: 401 })
  }

  const startedAt = Date.now()

  try {
    // Token de conta unificada não expira sozinho (ver neverExpiresMarker em
    // lib/instagram-meta.ts), então a varredura automática por expiração em
    // maintainInstagramAccounts não cobre essas contas: a única forma de
    // pegar uma queda sem esperar uma publicação falhar é essa checagem de
    // perfil chegar na conta. Com volume grande, o limite antigo (igual pros
    // dois tipos) deixava conta unificada caída aparecendo como conectada
    // por dias. Conta de testador já cai rápido pela expiração de token —
    // mantém o ritmo original pra ela, só a unificada ganha mais capacidade.
    const [unifiedResult, testerResult] = await Promise.all([
      syncInstagramAccountProfiles({
        staleMinutes: 15,
        limit: 2000,
        concurrency: 20,
        loginType: "unified",
      }),
      syncInstagramAccountProfiles({
        staleMinutes: 15,
        limit: 40,
        concurrency: 4,
        loginType: "tester",
      }),
    ])

    const result = {
      selected: unifiedResult.selected + testerResult.selected,
      synced: unifiedResult.synced + testerResult.synced,
      failed: unifiedResult.failed + testerResult.failed,
      disconnected: unifiedResult.disconnected + testerResult.disconnected,
      results: [...unifiedResult.results, ...testerResult.results],
    }

    const massDisconnectAlert = await checkMassDisconnections().catch((error) => {
      console.error("[account-sync-cron] Falha ao checar queda em massa", error)
      return { checked: 0, notified: 0 }
    })

    const response = {
      selected: result.selected,
      synced: result.synced,
      failed: result.failed,
      disconnected: result.disconnected,
      massDisconnectAlertsSent: massDisconnectAlert.notified,
      durationMs: Date.now() - startedAt,
    }

    console.info("[account-sync-cron] Account profiles synchronized", response)

    return NextResponse.json(response, {
      headers: { "Cache-Control": "no-store, max-age=0" },
    })
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : "Não foi possível sincronizar as contas."

    console.error("[account-sync-cron] Account sync failed", error)

    return NextResponse.json(
      { error: message, durationMs: Date.now() - startedAt },
      { status: 500, headers: { "Cache-Control": "no-store, max-age=0" } }
    )
  }
}

export async function GET(request: Request) {
  return POST(request)
}
