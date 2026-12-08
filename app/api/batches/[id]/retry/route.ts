import { Prisma } from "@prisma/client"
import { NextResponse } from "next/server"
import { getServerSession } from "next-auth"
import { authOptions } from "@/lib/auth"
import { refreshBatchStats } from "@/lib/queue-processor"
import { prisma } from "@/lib/prisma"

export const runtime = "nodejs"

export async function POST(
  _request: Request,
  context: { params: { id: string } }
) {
  const session = await getServerSession(authOptions)
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Não autorizado" }, { status: 401 })
  }

  const batch = await prisma.postingBatch.findFirst({
    where: { id: context.params.id, userId: session.user.id },
    select: { id: true, status: true },
  })
  if (!batch) {
    return NextResponse.json({ error: "Automação não encontrada." }, { status: 404 })
  }

  if (batch.status === "paused") {
    return NextResponse.json(
      { error: "Retome a automação para repetir os itens com falha." },
      { status: 409 }
    )
  }

  const failedItems = await prisma.postingBatchItem.findMany({
    where: {
      batchId: batch.id,
      status: { in: ["failed", "partial"] },
      post: { logs: { some: { status: "error", mediaId: null } } },
    },
    select: { id: true, postId: true },
  })
  if (failedItems.length === 0) {
    return NextResponse.json(
      { error: "Não existem itens com falha para repetir." },
      { status: 409 }
    )
  }

  const postIds = failedItems.flatMap((item) => (item.postId ? [item.postId] : []))
  try {
    await prisma.$transaction([
      prisma.postingBatch.update({
        where: { id: batch.id, status: batch.status },
        data: { status: "processing" },
      }),
      prisma.postingBatchItem.updateMany({
        where: { id: { in: failedItems.map((item) => item.id) } },
        data: {
          status: "pending",
          scheduledAt: new Date(),
          attempts: 0,
          lastError: null,
          processedAt: null,
          processingStartedAt: null,
        },
      }),
      ...(postIds.length > 0
        ? [
            prisma.postLog.deleteMany({
              where: {
                postId: { in: postIds },
                status: "error",
                mediaId: null,
              },
            }),
            prisma.post.updateMany({
              where: { id: { in: postIds } },
              data: { status: "scheduled" },
            }),
          ]
        : []),
    ])
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") {
      return NextResponse.json(
        { error: "A automação mudou de estado. Atualize a fila e tente novamente." },
        { status: 409 }
      )
    }
    throw error
  }

  await refreshBatchStats(batch.id)
  return NextResponse.json({ success: true, retried: failedItems.length })
}
