import { NextResponse } from "next/server"
import { getServerSession } from "next-auth"
import { authOptions } from "@/lib/auth"
import { prisma } from "@/lib/prisma"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

// Ranking de vídeos (não de publicações por conta): soma as métricas de
// todas as contas que publicaram o mesmo vídeo, pra responder "qual vídeo
// performou mais no total", em vez de só "qual publicação isolada teve mais
// views". Usa só o que já está salvo (sem chamar a Meta de novo) — os crons
// de performance já mantêm isso atualizado periodicamente.
const MAX_RESULTS = 20

function parseDate(value: string | null) {
  if (!value) return null
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

export async function GET(request: Request) {
  const session = await getServerSession(authOptions)

  if (!session?.user?.id) {
    return NextResponse.json({ error: "Não autorizado" }, { status: 401 })
  }

  try {
    const requestUrl = new URL(request.url)
    const from = parseDate(requestUrl.searchParams.get("from"))
    const to = parseDate(requestUrl.searchParams.get("to"))
    const usernames = requestUrl.searchParams
      .get("usernames")
      ?.split(",")
      .map((value) => value.trim().toLowerCase())
      .filter(Boolean)
    const accountIds = requestUrl.searchParams
      .get("accountIds")
      ?.split(",")
      .map((id) => id.trim())
      .filter(Boolean)

    if ((requestUrl.searchParams.get("from") && !from) || (requestUrl.searchParams.get("to") && !to)) {
      return NextResponse.json({ error: "Período informado é inválido." }, { status: 400 })
    }

    const createdAt =
      from || to
        ? {
            ...(from ? { gte: from } : {}),
            ...(to ? { lt: to } : {}),
          }
        : undefined

    const folderFilter =
      usernames?.length || accountIds?.length
        ? {
            OR: [
              ...(usernames?.length ? [{ username: { in: usernames } }] : []),
              ...(accountIds?.length ? [{ instagramAccountId: { in: accountIds } }] : []),
            ],
          }
        : {}

    const grouped = await prisma.postLog.groupBy({
      by: ["postId"],
      where: {
        status: "success",
        mediaId: { not: null },
        ...(createdAt ? { createdAt } : {}),
        ...folderFilter,
        post: { userId: session.user.id, publicationType: "post" },
      },
      _sum: {
        performanceViewsCount: true,
        performanceLikeCount: true,
        performanceCommentsCount: true,
      },
      _count: { _all: true },
      orderBy: { _sum: { performanceViewsCount: "desc" } },
      take: MAX_RESULTS,
    })

    const posts = await prisma.post.findMany({
      where: { id: { in: grouped.map((item) => item.postId) } },
      select: {
        id: true,
        caption: true,
        videoUrl: true,
        imageUrl: true,
        coverUrl: true,
        publishedAt: true,
        createdAt: true,
      },
    })
    const postById = new Map(posts.map((post) => [post.id, post]))

    const response = grouped
      .map((item) => {
        const post = postById.get(item.postId)
        if (!post) return null
        return {
          postId: item.postId,
          caption: post.caption,
          videoUrl: post.videoUrl,
          imageUrl: post.imageUrl,
          coverUrl: post.coverUrl,
          publishedAt: post.publishedAt || post.createdAt,
          accountCount: item._count._all,
          totalViews: item._sum.performanceViewsCount || 0,
          totalLikes: item._sum.performanceLikeCount || 0,
          totalComments: item._sum.performanceCommentsCount || 0,
        }
      })
      .filter((item): item is NonNullable<typeof item> => item !== null)

    return NextResponse.json(response, {
      headers: { "Cache-Control": "private, no-store, max-age=0" },
    })
  } catch (error) {
    console.error("Instagram top-videos error", error)
    return NextResponse.json(
      {
        error:
          error instanceof Error ? error.message : "Não foi possível carregar o ranking de vídeos.",
      },
      { status: 500 }
    )
  }
}
