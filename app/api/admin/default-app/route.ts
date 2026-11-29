import { NextResponse } from "next/server"
import { getServerSession } from "next-auth"
import { isAdminEmail } from "@/lib/account-access"
import { authOptions } from "@/lib/auth"
import { removeDefaultInstagramAppIfUnused } from "@/lib/instagram-default-app"
import { prisma } from "@/lib/prisma"

export const dynamic = "force-dynamic"

// Versão em massa do bloqueio por usuário (ver app/api/admin/users/[id]/
// default-app/route.ts): liga/desliga o "App Padrão" compartilhado pra todo
// mundo de uma vez — pensado pro caso de o App Padrão em si cair/ser banido
// pela Meta, quando não faz sentido bloquear usuário por usuário.
export async function PATCH(request: Request) {
  const session = await getServerSession(authOptions)
  if (!isAdminEmail(session?.user?.email)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 })
  }

  const body = await request.json().catch(() => ({}))
  const blocked = Boolean(body.blocked)

  const users = await prisma.user.findMany({
    where: { defaultAppBlocked: !blocked },
    select: { id: true, email: true },
  })
  const targetUsers = users.filter((user) => !isAdminEmail(user.email))

  if (targetUsers.length === 0) {
    return NextResponse.json({
      success: true,
      defaultAppBlocked: blocked,
      usersAffected: 0,
      removed: 0,
      keptInUse: 0,
      message: blocked
        ? "Nenhum usuário com o App Padrão ainda liberado."
        : "Nenhum usuário com o App Padrão bloqueado.",
    })
  }

  await prisma.user.updateMany({
    where: { id: { in: targetUsers.map((user) => user.id) } },
    data: { defaultAppBlocked: blocked },
  })

  if (!blocked) {
    return NextResponse.json({
      success: true,
      defaultAppBlocked: false,
      usersAffected: targetUsers.length,
      removed: 0,
      keptInUse: 0,
      message: `App Padrão liberado de novo para ${targetUsers.length} usuário(s).`,
    })
  }

  // Tira a linha do App Padrão de quem não tem conta usando ele — em lotes
  // pequenos pra não abrir uma conexão de banco por usuário de uma vez só.
  const CONCURRENCY = 10
  let removed = 0
  let keptInUse = 0

  for (let offset = 0; offset < targetUsers.length; offset += CONCURRENCY) {
    const batch = targetUsers.slice(offset, offset + CONCURRENCY)
    const results = await Promise.all(
      batch.map((user) => removeDefaultInstagramAppIfUnused(user.id))
    )
    for (const result of results) {
      if (result.removed) removed += 1
      else if (result.accountsUsingIt > 0) keptInUse += 1
    }
  }

  return NextResponse.json({
    success: true,
    defaultAppBlocked: true,
    usersAffected: targetUsers.length,
    removed,
    keptInUse,
    message:
      keptInUse > 0
        ? `App Padrão bloqueado para ${targetUsers.length} usuário(s). ${removed} linha(s) removida(s); ${keptInUse} mantida(s) porque ainda têm conta publicando com ele.`
        : `App Padrão bloqueado e removido para ${targetUsers.length} usuário(s).`,
  })
}
