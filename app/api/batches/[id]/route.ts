import { NextResponse } from "next/server"
import { getServerSession } from "next-auth"
import { authOptions } from "@/lib/auth"
import { refreshBatchStats } from "@/lib/queue-processor"
import { prisma } from "@/lib/prisma"

export const runtime = "nodejs"

export async function PATCH(
  request: Request,
  context: { params: { id: string } }
) {
  const session = await getServerSession(authOptions)
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Não autorizado" }, { status: 401 })
  }

  const body = await request.json().catch(() => null)
  if (body?.action !== "pause" && body?.action !== "resume") {
    return NextResponse.json({ error: "Selecione Pausar ou Retomar." }, { status: 400 })
  }

  const where = { id: context.params.id, userId: session.user.id }
  const pausing = body.action === "pause"
  const status = pausing ? "paused" : "scheduled"
  const allowed = pausing ? ["scheduled", "processing"] : ["paused"]
  const updated = await prisma.postingBatch.updateMany({
    where: { ...where, status: { in: allowed } },
    data: { status },
  })

  if (updated.count > 0) return NextResponse.json({ success: true, status })

  const batch = await prisma.postingBatch.findFirst({ where, select: { status: true } })
  if (!batch) {
    return NextResponse.json({ error: "Automação não encontrada." }, { status: 404 })
  }
  if (batch.status === status) return NextResponse.json({ success: true, status })

  return NextResponse.json(
    { error: "A automação não está no estado necessário para essa ação." },
    { status: 409 }
  )
}

export async function DELETE(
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
  if (["completed", "completed_with_errors", "cancelled"].includes(batch.status)) {
    return NextResponse.json(
      { error: "Esta automação já foi finalizada." },
      { status: 409 }
    )
  }

  // "processing" entra junto com "pending": sem isso, um item pego bem na
  // hora do cancelamento fica preso nesse estado pra sempre — nunca mais é
  // selecionado (a fila já ignora lote cancelado), mas também nunca aparece
  // como cancelado na tela, parecendo que o cancelamento não funcionou.
  const openItems = await prisma.postingBatchItem.findMany({
    where: { batchId: batch.id, status: { in: ["pending", "processing"] } },
    select: { id: true, postId: true },
  })
  const postIds = openItems.flatMap((item) => (item.postId ? [item.postId] : []))

  await prisma.$transaction([
    prisma.postingBatch.update({
      where: { id: batch.id },
      data: { status: "cancelled" },
    }),
    prisma.postingBatchItem.updateMany({
      where: { batchId: batch.id, status: { in: ["pending", "processing"] } },
      data: { status: "cancelled", processedAt: new Date(), processingStartedAt: null },
    }),
    ...(postIds.length > 0
      ? [
          prisma.post.updateMany({
            where: { id: { in: postIds } },
            data: { status: "cancelled" },
          }),
        ]
      : []),
  ])

  await refreshBatchStats(batch.id)
  return NextResponse.json({ success: true })
}
