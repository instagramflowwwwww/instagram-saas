import { NextResponse } from "next/server"
import { getServerSession } from "next-auth"
import { authOptions } from "@/lib/auth"
import { prisma } from "@/lib/prisma"
import { decryptValue } from "@/lib/secure-store"
import { fetchInstagramRequest } from "@/lib/instagram-http"
import { INSTAGRAM_GRAPH_VERSION, META_GRAPH_VERSION, readJsonResponse } from "@/lib/instagram-meta"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
export const maxDuration = 60

/** Read-only, owner-scoped audit; saved text is not evidence of published text. */
export async function GET(request: Request) {
  const session = await getServerSession(authOptions)
  if (!session?.user?.id) return NextResponse.json({ error: "Não autorizado." }, { status: 401 })

  const ids = Array.from(new Set(
    (new URL(request.url).searchParams.get("postIds") || "")
      .split(",").map((value) => value.trim()).filter(Boolean)
  ))
  if (!ids.length || ids.length > 12 || ids.some((id) => !/^[a-z0-9]{15,40}$/i.test(id))) {
    return NextResponse.json({ error: "Informe de 1 a 12 IDs válidos." }, { status: 400 })
  }

  const posts = await prisma.post.findMany({
    where: { userId: session.user.id, id: { in: ids } },
    select: {
      id: true, caption: true, hashtags: true,
      logs: {
        where: { mediaId: { not: null } },
        select: {
          mediaId: true, status: true,
          instagramAccount: {
            select: {
              username: true, accessToken: true,
              appConfig: { select: { loginType: true } },
            },
          },
        },
      },
    },
  })
  const checks = []
  for (const post of posts) {
    const expectedCaption = (post.caption || "").trim()
    const expectedHashtags = (post.hashtags || "").match(/#[\p{L}\p{M}\p{N}_]+/gu) || []
    for (const log of post.logs) {
      const output: {
        postId: string
        mediaId: string | null
        account: string | null
        recordedStatus: string
        status: string
        actualCaption?: string
        permalink?: string
        missingHashtags?: string[]
        error?: string
      } = {
        postId: post.id, mediaId: log.mediaId,
        account: log.instagramAccount?.username || null,
        recordedStatus: log.status, status: "unverified",
      }
      if (!log.mediaId || !log.instagramAccount?.accessToken) {
        output.error = "Token indisponível para consultar a mídia."
        checks.push(output)
        continue
      }
      try {
        const base = log.instagramAccount.appConfig?.loginType === "unified"
          ? "https://graph.facebook.com/" + META_GRAPH_VERSION
          : "https://graph.instagram.com/" + INSTAGRAM_GRAPH_VERSION
        const url = new URL(base + "/" + encodeURIComponent(log.mediaId))
        url.searchParams.set("fields", "id,caption,permalink")
        url.searchParams.set("access_token", decryptValue(log.instagramAccount.accessToken))
        const response = await fetchInstagramRequest(url)
        const { payload } = await readJsonResponse(response)
        if (!response.ok || payload?.error) {
          const code = typeof payload?.error?.code === "number" ? payload.error.code : null
          const metaMessage = typeof payload?.error?.message === "string" ? payload.error.message.slice(0, 220) : "não informado"
          output.error = "HTTP " + response.status + ", code " + code + ": " + metaMessage
        } else {
          const actual = typeof payload?.caption === "string" ? payload.caption : ""
          output.actualCaption = actual
          output.permalink = typeof payload?.permalink === "string" ? payload.permalink : undefined
          const normalize = (text: string) => text.normalize("NFC").replace(/\s+/g, " ").trim().toLocaleLowerCase("pt-BR")
          const actualNorm = normalize(actual)
          const expectedNorm = normalize(expectedCaption)
          const prefix = expectedNorm.slice(0, Math.min(expectedNorm.length, 30))
          const missing = expectedHashtags.filter((tag) => !actualNorm.includes(normalize(tag)))
          output.missingHashtags = missing
          output.status = !actualNorm ? "missing_caption"
            : prefix && !actualNorm.includes(prefix) ? "different_caption"
            : missing.length ? "missing_hashtags" : "verified"
        }
      } catch (error) {
        output.error = error instanceof Error ? error.message.slice(0, 150) : "Erro na consulta."
      }
      checks.push(output)
    }
  }
  return NextResponse.json({ checkedAt: new Date().toISOString(), checks }, {
    headers: { "Cache-Control": "private, no-store" },
  })
}
