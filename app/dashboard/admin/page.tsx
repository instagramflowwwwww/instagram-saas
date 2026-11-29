"use client"

import { Fragment, useCallback, useEffect, useMemo, useState } from "react"
import Link from "next/link"
import {
  Activity,
  BarChart3,
  Check,
  Clock3,
  Copy,
  FileText,
  Instagram,
  KeyRound,
  Loader2,
  Plug,
  PlugZap,
  RefreshCw,
  Save,
  Search,
  Shield,
  ShieldOff,
  Tag,
  TimerOff,
  UserCheck,
  UserRoundX,
  Users,
  X,
} from "lucide-react"
import toast from "react-hot-toast"
import { confirmToast } from "@/lib/toast"
import { statCardBorder } from "@/lib/stat-card"
import { type AccessPlanId } from "@/lib/account-access"
import SystemHealthPanel from "@/components/SystemHealthPanel"

type UserStatus = "pending" | "approved" | "rejected" | "expired"
type PlanId = AccessPlanId
type CustomPricePlanId = "semanal" | "mensal" | "vitalicio"

type AdminUser = {
  id: string
  name: string | null
  email: string | null
  createdAt: string
  accessStatus: string
  effectiveStatus: UserStatus
  planName: string | null
  planDurationDays: number | null
  accessStartsAt: string | null
  accessExpiresAt: string | null
  approvedAt: string | null
  rejectedAt: string | null
  customPlanId: string | null
  customPriceBRL: number | null
  defaultAppBlocked: boolean
  isAdmin: boolean
  accountsCount: number
  postsCount: number
  publishedCount: number
}

type AdminData = {
  totalUsers: number
  totalAccounts: number
  totalPosts: number
  pendingUsers: number
  activeUsers: number
  expiredUsers: number
  rejectedUsers: number
  users: AdminUser[]
}

const PLAN_OPTIONS: Array<{ id: PlanId; label: string }> = [
  { id: "vip", label: "VIP — 15 dias" },
  { id: "premium", label: "Premium — 30 dias" },
  { id: "semanal", label: "Semanal — 7 dias (R$ 400)" },
  { id: "mensal", label: "Mensal — 30 dias (R$ 800)" },
  { id: "vitalicio", label: "Vitalício (R$ 1.600)" },
]

const CUSTOM_PRICE_PLAN_OPTIONS: Array<{ id: CustomPricePlanId; label: string }> = [
  { id: "semanal", label: "Semanal" },
  { id: "mensal", label: "Mensal" },
  { id: "vitalicio", label: "Vitalício" },
]

const STATUS_LABELS: Record<UserStatus, string> = {
  pending: "Pendente",
  approved: "Ativo",
  rejected: "Recusado",
  expired: "Expirado",
}

const STATUS_CLASSES: Record<UserStatus, string> = {
  pending: "border-yellow-500/20 bg-yellow-500/10 text-yellow-300",
  approved: "border-green-500/20 bg-green-500/10 text-green-300",
  rejected: "border-red-500/20 bg-red-500/10 text-red-300",
  expired: "border-orange-500/20 bg-orange-500/10 text-orange-300",
}

function formatDate(value: string | null, includeTime = false) {
  if (!value) return "—"
  return new Intl.DateTimeFormat("pt-BR", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    ...(includeTime ? { hour: "2-digit", minute: "2-digit" } : {}),
  }).format(new Date(value))
}

function planLabel(planName: string | null, days: number | null) {
  if (!planName) return "Sem plano"
  return `${planName === "vip" ? "VIP" : "Premium"}${days ? ` · ${days} dias` : ""}`
}

export default function AdminPage() {
  const [data, setData] = useState<AdminData | null>(null)
  const [loading, setLoading] = useState(true)
  const [forbidden, setForbidden] = useState(false)
  const [filter, setFilter] = useState<"all" | UserStatus>("all")
  const [search, setSearch] = useState("")
  const [plans, setPlans] = useState<Record<string, PlanId>>({})
  const [processingId, setProcessingId] = useState<string | null>(null)
  const [resettingId, setResettingId] = useState<string | null>(null)
  const [resetResult, setResetResult] = useState<{ email: string; temporaryPassword: string } | null>(null)
  const [copied, setCopied] = useState(false)
  const [customPriceEditorFor, setCustomPriceEditorFor] = useState<string | null>(null)
  const [customPricePlan, setCustomPricePlan] = useState<CustomPricePlanId>("mensal")
  const [customPriceValue, setCustomPriceValue] = useState("")
  const [savingCustomPrice, setSavingCustomPrice] = useState(false)
  const [activeTab, setActiveTab] = useState<"health" | "users">("health")
  const [togglingDefaultAppId, setTogglingDefaultAppId] = useState<string | null>(null)
  const [togglingDefaultAppAll, setTogglingDefaultAppAll] = useState(false)

  const loadData = useCallback(async (notifySuccess = false) => {
    try {
      const response = await fetch("/api/admin/stats", { cache: "no-store" })
      if (response.status === 403) {
        setForbidden(true)
        toast.error("Acesso restrito ao administrador.", { id: "admin-forbidden" })
        return
      }
      const payload = await response.json()
      if (!response.ok) throw new Error(payload.error || "Erro ao carregar usuários")
      setData(payload)
      if (notifySuccess) {
        toast.success("Painel administrativo atualizado.")
      }
      setPlans((current) => {
        const next = { ...current }
        payload.users.forEach((user: AdminUser) => {
          if (!next[user.id]) {
            next[user.id] = user.planName === "vip" ? "vip" : "premium"
          }
        })
        return next
      })
    } catch (requestError) {
      toast.error(
        requestError instanceof Error
          ? requestError.message
          : "Erro ao carregar usuários",
        { id: "admin-load-error" }
      )
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadData()
  }, [loadData])

  const updateAccess = async (
    user: AdminUser,
    action: "approve" | "reject"
  ) => {
    const isActive = user.effectiveStatus === "approved"

    // "Recusar" exclui o cadastro de vez (some da lista). Em usuário já
    // ativo o botão vira "Bloquear" e só suspende o acesso, sem apagar
    // contas/posts reais.
    if (action === "reject" && !isActive) {
      const confirmed = await confirmToast(
        `Excluir permanentemente o cadastro de ${user.name || user.email || "este usuário"}? Essa ação não pode ser desfeita.`,
        { confirmLabel: "Excluir", danger: true }
      )
      if (!confirmed) return

      setProcessingId(user.id)
      try {
        const response = await fetch(`/api/admin/users/${user.id}/access`, {
          method: "DELETE",
        })
        const payload = await response.json()
        if (!response.ok) throw new Error(payload.error || "Não foi possível excluir")
        toast.success(payload.message || "Cadastro excluído.")
        await loadData()
      } catch (requestError) {
        toast.error(
          requestError instanceof Error
            ? requestError.message
            : "Não foi possível excluir"
        )
      } finally {
        setProcessingId(null)
      }
      return
    }

    if (action === "reject") {
      const confirmed = await confirmToast(
        `Bloquear o acesso de ${user.name || user.email || "este usuário"}?`,
        { confirmLabel: "Bloquear", danger: true }
      )
      if (!confirmed) return
    }

    setProcessingId(user.id)

    try {
      const response = await fetch(`/api/admin/users/${user.id}/access`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action,
          plan: action === "approve" ? plans[user.id] || "premium" : undefined,
        }),
      })
      const payload = await response.json()
      if (!response.ok) throw new Error(payload.error || "Não foi possível atualizar")
      toast.success(payload.message || "Usuário atualizado.")
      await loadData()
    } catch (requestError) {
      toast.error(
        requestError instanceof Error
          ? requestError.message
          : "Não foi possível atualizar"
      )
    } finally {
      setProcessingId(null)
    }
  }

  const resetUserPassword = async (user: AdminUser) => {
    const confirmed = await confirmToast(
      `Gerar uma senha nova para ${user.name || user.email || "este usuário"}? A senha atual dela deixa de funcionar.`,
      { confirmLabel: "Gerar senha nova", danger: true }
    )
    if (!confirmed) return

    setResettingId(user.id)
    try {
      const response = await fetch(`/api/admin/users/${user.id}/reset-password`, {
        method: "POST",
      })
      const payload = await response.json()
      if (!response.ok) throw new Error(payload.error || "Não foi possível gerar a senha.")
      setCopied(false)
      setResetResult({ email: payload.email, temporaryPassword: payload.temporaryPassword })
    } catch (requestError) {
      toast.error(
        requestError instanceof Error ? requestError.message : "Não foi possível gerar a senha."
      )
    } finally {
      setResettingId(null)
    }
  }

  const openCustomPriceEditor = (user: AdminUser) => {
    setCustomPriceEditorFor(user.id)
    setCustomPricePlan((user.customPlanId as CustomPricePlanId) || "mensal")
    setCustomPriceValue(user.customPriceBRL ? String(user.customPriceBRL) : "")
  }

  const saveCustomPrice = async (user: AdminUser) => {
    const priceBRL = Number(customPriceValue)
    if (!Number.isFinite(priceBRL) || priceBRL < 3) {
      toast.error("Informe um valor de pelo menos R$ 3.")
      return
    }

    setSavingCustomPrice(true)
    try {
      const response = await fetch(`/api/admin/users/${user.id}/custom-price`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ planId: customPricePlan, priceBRL }),
      })
      const payload = await response.json()
      if (!response.ok) throw new Error(payload.error || "Não foi possível salvar o preço.")
      toast.success(payload.message || "Preço personalizado salvo.")
      setCustomPriceEditorFor(null)
      await loadData()
    } catch (requestError) {
      toast.error(
        requestError instanceof Error ? requestError.message : "Não foi possível salvar o preço."
      )
    } finally {
      setSavingCustomPrice(false)
    }
  }

  const clearCustomPrice = async (user: AdminUser) => {
    setSavingCustomPrice(true)
    try {
      const response = await fetch(`/api/admin/users/${user.id}/custom-price`, { method: "DELETE" })
      const payload = await response.json()
      if (!response.ok) throw new Error(payload.error || "Não foi possível remover o preço.")
      toast.success(payload.message || "Preço personalizado removido.")
      setCustomPriceEditorFor(null)
      await loadData()
    } catch (requestError) {
      toast.error(
        requestError instanceof Error ? requestError.message : "Não foi possível remover o preço."
      )
    } finally {
      setSavingCustomPrice(false)
    }
  }

  const toggleDefaultApp = async (user: AdminUser) => {
    const nextBlocked = !user.defaultAppBlocked
    const confirmed = await confirmToast(
      nextBlocked
        ? `Tirar o App Padrão de ${user.name || user.email || "este usuário"}? Ela vai precisar do próprio App Meta pra conectar contas novas. Contas que ela já conectou com o App Padrão continuam publicando normalmente.`
        : `Liberar o App Padrão de novo para ${user.name || user.email || "este usuário"}?`,
      { confirmLabel: nextBlocked ? "Tirar App Padrão" : "Liberar", danger: nextBlocked }
    )
    if (!confirmed) return

    setTogglingDefaultAppId(user.id)
    try {
      const response = await fetch(`/api/admin/users/${user.id}/default-app`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ blocked: nextBlocked }),
      })
      const payload = await response.json()
      if (!response.ok) throw new Error(payload.error || "Não foi possível atualizar.")
      toast.success(payload.message || "Atualizado.")
      await loadData()
    } catch (requestError) {
      toast.error(
        requestError instanceof Error ? requestError.message : "Não foi possível atualizar."
      )
    } finally {
      setTogglingDefaultAppId(null)
    }
  }

  const toggleDefaultAppForEveryone = async (blocked: boolean) => {
    const confirmed = await confirmToast(
      blocked
        ? "Bloquear o App Padrão pra todo mundo? Ninguém mais vai conseguir conectar contas novas com ele — só quem já tem conta conectada continua publicando normalmente."
        : "Liberar o App Padrão de novo pra todo mundo?",
      { confirmLabel: blocked ? "Bloquear pra todo mundo" : "Liberar pra todo mundo", danger: blocked }
    )
    if (!confirmed) return

    setTogglingDefaultAppAll(true)
    try {
      const response = await fetch("/api/admin/default-app", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ blocked }),
      })
      const payload = await response.json()
      if (!response.ok) throw new Error(payload.error || "Não foi possível atualizar.")
      toast.success(payload.message || "Atualizado.")
      await loadData()
    } catch (requestError) {
      toast.error(
        requestError instanceof Error ? requestError.message : "Não foi possível atualizar."
      )
    } finally {
      setTogglingDefaultAppAll(false)
    }
  }

  const filteredUsers = useMemo(() => {
    if (!data) return []
    let users =
      filter === "all"
        ? data.users
        : data.users.filter((user) => user.effectiveStatus === filter)

    const query = search.trim().toLowerCase()
    if (query) {
      users = users.filter((user) =>
        [user.name, user.email, user.id].some((field) =>
          field?.toLowerCase().includes(query)
        )
      )
    }

    return users.slice().sort((a, b) => {
      if (a.effectiveStatus === "pending" && b.effectiveStatus !== "pending") return -1
      if (a.effectiveStatus !== "pending" && b.effectiveStatus === "pending") return 1
      return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    })
  }, [data, filter, search])

  if (loading) {
    return (
      <div
        className="relative -m-4 flex items-center justify-center overflow-x-hidden p-4 py-20 md:-m-8 md:p-8"
        style={{
          background:
            "radial-gradient(900px 480px at 12% -10%, rgba(192,132,252,0.16), transparent 60%), radial-gradient(800px 420px at 92% 0%, rgba(236,72,153,0.12), transparent 55%), #08080a",
        }}
      >
        <Loader2 size={24} className="animate-spin text-purple-400" />
      </div>
    )
  }

  if (forbidden) {
    return (
      <div className="rounded-xl border border-white/5 bg-[#0d0d10] p-16 text-center">
        <div className="mx-auto mb-5 flex h-14 w-14 items-center justify-center rounded-2xl bg-red-500/10">
          <ShieldOff size={24} className="text-red-400" />
        </div>
        <h3 className="mb-2 font-semibold text-white">Acesso restrito</h3>
        <p className="mx-auto max-w-sm text-sm text-gray-500">
          Você não tem permissão para acessar o painel administrativo.
        </p>
      </div>
    )
  }

  if (!data) return null

  const cards = [
    { label: "Usuários", value: data.totalUsers, icon: Users, className: "text-purple-400" },
    { label: "Aguardando aprovação", value: data.pendingUsers, icon: Clock3, className: "text-amber-400" },
    { label: "Contas ativas", value: data.activeUsers, icon: UserCheck, className: "text-green-400" },
    { label: "Planos expirados", value: data.expiredUsers, icon: TimerOff, className: "text-red-400" },
    { label: "Instagram conectados", value: data.totalAccounts, icon: Instagram, className: "text-pink-400" },
    { label: "Posts criados", value: data.totalPosts, icon: FileText, className: "text-blue-400" },
  ]

  return (
    <div
      className="relative -m-4 min-w-0 overflow-x-hidden p-4 md:-m-8 md:p-8"
      style={{
        background:
          "radial-gradient(900px 480px at 12% -10%, rgba(192,132,252,0.16), transparent 60%), radial-gradient(800px 420px at 92% 0%, rgba(236,72,153,0.12), transparent 55%), #08080a",
      }}
    >
      <div className="mb-6 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <Shield size={21} className="text-purple-400" />
          <div>
            <h1 className="text-2xl font-bold text-white">Gestão do Sistema</h1>
            <p className="mt-1 text-sm text-gray-500">
              Acompanhe a saúde da infraestrutura e cuide dos cadastros, planos e acessos.
            </p>
          </div>
        </div>
        <button
          onClick={() => void loadData(true)}
          className="flex items-center gap-2 rounded-lg border border-white/10 px-4 py-2.5 text-sm text-gray-300 hover:border-purple-500/30 hover:text-white"
        >
          <RefreshCw size={15} /> Atualizar
        </button>
      </div>

      <div className="mb-6 flex flex-wrap gap-2">
        <button
          onClick={() => setActiveTab("health")}
          className={`flex items-center gap-2 rounded-lg px-4 py-2.5 text-sm font-medium transition-colors ${
            activeTab === "health"
              ? "bg-purple-500/15 text-purple-300 ring-1 ring-purple-500/30"
              : "bg-white/[0.03] text-gray-500 hover:text-gray-300"
          }`}
        >
          <Activity size={15} /> Saúde do Sistema
        </button>
        <button
          onClick={() => setActiveTab("users")}
          className={`flex items-center gap-2 rounded-lg px-4 py-2.5 text-sm font-medium transition-colors ${
            activeTab === "users"
              ? "bg-purple-500/15 text-purple-300 ring-1 ring-purple-500/30"
              : "bg-white/[0.03] text-gray-500 hover:text-gray-300"
          }`}
        >
          <Users size={15} /> Usuários e Acessos ({data.totalUsers})
        </button>
      </div>

      {activeTab === "health" && <SystemHealthPanel />}

      {activeTab === "users" && (
        <>
      <div className="mb-7 grid grid-cols-2 gap-4 lg:grid-cols-3 xl:grid-cols-6">
        {cards.map((card) => (
          <div key={card.label} className="rounded-2xl p-px" style={{ background: statCardBorder(card.className) }}>
            <div className="card-glow-border rounded-[15px] bg-[#0d0d10] p-4">
              <div className="mb-3 flex items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-gray-500">{card.label}</span>
                <card.icon size={14} className={card.className} />
              </div>
              <p className="text-2xl font-bold text-white">{card.value}</p>
            </div>
          </div>
        ))}
      </div>

      <div className="overflow-hidden rounded-xl border border-white/5 bg-[#0d0d10]">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/5 p-5">
          <div>
            <h2 className="text-sm font-semibold text-white">Usuários e acessos</h2>
            <p className="mt-1 text-xs text-gray-500">
              Cadastros pendentes aparecem primeiro.
            </p>
            <button
              onClick={() => toggleDefaultAppForEveryone(true)}
              disabled={togglingDefaultAppAll}
              className="mt-2 inline-flex items-center gap-1.5 rounded-lg bg-red-500/10 px-2.5 py-1.5 text-[11px] font-medium text-red-300 hover:bg-red-500/20 disabled:opacity-50"
              title="Bloqueia conexões novas com o App Padrão compartilhado e remove a linha de quem não estiver usando"
            >
              {togglingDefaultAppAll ? (
                <Loader2 size={12} className="animate-spin" />
              ) : (
                <ShieldOff size={12} />
              )}
              Bloquear App Padrão pra todo mundo
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search
                size={14}
                className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-gray-500"
              />
              <input
                type="text"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Buscar por nome, email ou ID"
                className="w-56 rounded-lg border border-white/10 bg-[#0a0a0c] py-2 pl-8 pr-3 text-xs text-gray-300 placeholder:text-gray-600 focus:border-purple-500 focus:outline-none"
              />
              {search && (
                <button
                  onClick={() => setSearch("")}
                  aria-label="Limpar busca"
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-gray-500 hover:text-white"
                >
                  <X size={13} />
                </button>
              )}
            </div>
            {(
              [
                ["all", "Todos"],
                ["pending", "Pendentes"],
                ["approved", "Ativos"],
                ["expired", "Expirados"],
                ["rejected", "Recusados"],
              ] as const
            ).map(([value, label]) => (
              <button
                key={value}
                onClick={() => setFilter(value)}
                className={`rounded-lg px-3 py-2 text-xs font-medium transition-colors ${
                  filter === value
                    ? "bg-purple-500/15 text-purple-300 ring-1 ring-purple-500/30"
                    : "bg-white/[0.03] text-gray-500 hover:text-gray-300"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full min-w-[1120px] text-sm">
            <thead>
              <tr className="border-b border-white/5 text-left text-[11px] text-gray-500">
                <th className="px-5 py-3 font-medium">Usuário</th>
                <th className="px-5 py-3 font-medium">Status</th>
                <th className="px-5 py-3 font-medium">Plano e validade</th>
                <th className="px-5 py-3 font-medium">Uso</th>
                <th className="px-5 py-3 font-medium">Cadastro</th>
                <th className="px-5 py-3 text-right font-medium">Ações</th>
              </tr>
            </thead>
            <tbody>
              {filteredUsers.map((user) => {
                const processing = processingId === user.id
                const active = user.effectiveStatus === "approved"
                const actionLabel =
                  user.effectiveStatus === "pending"
                    ? "Aprovar"
                    : active
                      ? "Renovar"
                      : "Ativar"

                return (
                  <Fragment key={user.id}>
                  <tr className="border-b border-white/5 last:border-0">
                    <td className="px-5 py-4">
                      <div className="flex items-center gap-2">
                        <div>
                          <p className="font-medium text-white">{user.name || "Sem nome"}</p>
                          <p className="mt-0.5 text-xs text-gray-500">{user.email || "—"}</p>
                        </div>
                        {user.postsCount > 0 && (
                          <Link
                            href={`/dashboard/admin/performance/${user.id}`}
                            title="Ver performance dos posts (só leitura)"
                            className="rounded-lg p-1.5 text-gray-600 hover:bg-purple-500/10 hover:text-purple-400"
                          >
                            <BarChart3 size={14} />
                          </Link>
                        )}
                      </div>
                    </td>
                    <td className="px-5 py-4">
                      <div className="flex items-center gap-2">
                        <span className={`rounded-full border px-2.5 py-1 text-[11px] font-medium ${STATUS_CLASSES[user.effectiveStatus]}`}>
                          {STATUS_LABELS[user.effectiveStatus]}
                        </span>
                        {user.isAdmin && (
                          <span className="rounded-full border border-purple-500/20 bg-purple-500/10 px-2.5 py-1 text-[11px] text-purple-300">
                            Admin
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="px-5 py-4">
                      <p className="text-xs font-medium text-gray-300">
                        {user.isAdmin ? "Acesso permanente" : planLabel(user.planName, user.planDurationDays)}
                      </p>
                      <p className="mt-1 text-[11px] text-gray-500">
                        {user.isAdmin
                          ? "Sem expiração"
                          : user.accessExpiresAt
                            ? `Expira em ${formatDate(user.accessExpiresAt, true)}`
                            : "Aguardando definição do plano"}
                      </p>
                      {user.customPlanId && user.customPriceBRL && (
                        <span className="mt-1.5 inline-flex items-center gap-1 rounded-full border border-amber-500/20 bg-amber-500/10 px-2 py-0.5 text-[10px] text-amber-300">
                          <Tag size={10} />
                          Amigo: {user.customPlanId} por R$ {user.customPriceBRL}
                        </span>
                      )}
                    </td>
                    <td className="px-5 py-4 text-xs text-gray-400">
                      <p>{user.accountsCount} conta(s) Instagram</p>
                      <p className="mt-1">{user.publishedCount}/{user.postsCount} posts publicados</p>
                    </td>
                    <td className="px-5 py-4 text-xs text-gray-500">
                      {formatDate(user.createdAt, true)}
                    </td>
                    <td className="px-5 py-4">
                      {user.isAdmin ? (
                        <p className="text-right text-xs text-gray-600">Conta protegida</p>
                      ) : (
                        <div className="flex items-center justify-end gap-2">
                          <select
                            value={plans[user.id] || "premium"}
                            onChange={(event) =>
                              setPlans((current) => ({
                                ...current,
                                [user.id]: event.target.value as PlanId,
                              }))
                            }
                            disabled={processing}
                            className="rounded-lg border border-white/10 bg-[#0a0a0c] px-3 py-2 text-xs text-gray-300 focus:border-purple-500 focus:outline-none disabled:opacity-50"
                          >
                            {PLAN_OPTIONS.map((plan) => (
                              <option key={plan.id} value={plan.id}>
                                {plan.label}
                              </option>
                            ))}
                          </select>
                          <button
                            onClick={() => void updateAccess(user, "approve")}
                            disabled={processing}
                            className="flex min-w-24 items-center justify-center gap-1.5 rounded-lg bg-purple-600 px-3 py-2 text-xs font-medium text-white hover:bg-purple-500 disabled:opacity-50"
                          >
                            {processing ? <Loader2 size={13} className="animate-spin" /> : <UserCheck size={13} />}
                            {actionLabel}
                          </button>
                          <button
                            onClick={() => void updateAccess(user, "reject")}
                            disabled={processing}
                            title={active ? undefined : "Exclui o cadastro permanentemente"}
                            className="flex items-center gap-1.5 rounded-lg border border-red-500/20 bg-red-500/10 px-3 py-2 text-xs font-medium text-red-300 hover:bg-red-500/15 disabled:opacity-40"
                          >
                            <UserRoundX size={13} />
                            {active ? "Bloquear" : "Excluir"}
                          </button>
                          <button
                            onClick={() => void resetUserPassword(user)}
                            disabled={resettingId === user.id}
                            title="Gerar uma senha nova para esta pessoa"
                            className="flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.03] px-3 py-2 text-xs font-medium text-gray-300 hover:bg-white/[0.06] disabled:opacity-40"
                          >
                            {resettingId === user.id ? (
                              <Loader2 size={13} className="animate-spin" />
                            ) : (
                              <KeyRound size={13} />
                            )}
                            Senha
                          </button>
                          <button
                            onClick={() =>
                              customPriceEditorFor === user.id
                                ? setCustomPriceEditorFor(null)
                                : openCustomPriceEditor(user)
                            }
                            title="Definir um preço especial pra essa pessoa pagar via Pix"
                            className={`flex items-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-medium ${
                              customPriceEditorFor === user.id
                                ? "border-amber-500/30 bg-amber-500/15 text-amber-300"
                                : "border-white/10 bg-white/[0.03] text-gray-300 hover:bg-white/[0.06]"
                            }`}
                          >
                            <Tag size={13} />
                            Preço amigo
                          </button>
                          <button
                            onClick={() => void toggleDefaultApp(user)}
                            disabled={togglingDefaultAppId === user.id}
                            title={
                              user.defaultAppBlocked
                                ? "Essa pessoa não pode conectar contas novas com o App Padrão"
                                : "Tirar o App Padrão dessa pessoa — ela precisará do próprio App Meta pra conexões novas"
                            }
                            className={`flex items-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-medium disabled:opacity-50 ${
                              user.defaultAppBlocked
                                ? "border-red-500/20 bg-red-500/10 text-red-300 hover:bg-red-500/15"
                                : "border-white/10 bg-white/[0.03] text-gray-300 hover:bg-white/[0.06]"
                            }`}
                          >
                            {togglingDefaultAppId === user.id ? (
                              <Loader2 size={13} className="animate-spin" />
                            ) : user.defaultAppBlocked ? (
                              <Plug size={13} />
                            ) : (
                              <PlugZap size={13} />
                            )}
                            {user.defaultAppBlocked ? "App Padrão bloqueado" : "Tirar App Padrão"}
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                  {customPriceEditorFor === user.id && (
                    <tr className="border-b border-white/5 bg-amber-500/[0.03]">
                    <td colSpan={6} className="px-5 py-4">
                      <div className="flex flex-wrap items-end gap-3">
                        <div>
                          <label className="mb-1.5 block text-[11px] text-gray-500">
                            Preço amigo pra {user.name || user.email}
                          </label>
                          <div className="flex items-center gap-2">
                            <select
                              value={customPricePlan}
                              onChange={(event) => setCustomPricePlan(event.target.value as CustomPricePlanId)}
                              className="rounded-lg border border-white/10 bg-[#0a0a0c] px-3 py-2 text-xs text-gray-300 focus:border-amber-500 focus:outline-none"
                            >
                              {CUSTOM_PRICE_PLAN_OPTIONS.map((plan) => (
                                <option key={plan.id} value={plan.id}>
                                  {plan.label}
                                </option>
                              ))}
                            </select>
                            <span className="text-xs text-gray-500">por R$</span>
                            <input
                              type="number"
                              min={3}
                              step="1"
                              value={customPriceValue}
                              onChange={(event) => setCustomPriceValue(event.target.value)}
                              placeholder="50"
                              className="w-24 rounded-lg border border-white/10 bg-[#0a0a0c] px-3 py-2 text-xs text-gray-300 focus:border-amber-500 focus:outline-none"
                            />
                          </div>
                        </div>
                        <button
                          onClick={() => void saveCustomPrice(user)}
                          disabled={savingCustomPrice}
                          className="flex items-center gap-1.5 rounded-lg bg-amber-500/90 px-3 py-2 text-xs font-medium text-black hover:bg-amber-400 disabled:opacity-50"
                        >
                          {savingCustomPrice ? <Loader2 size={13} className="animate-spin" /> : <Save size={13} />}
                          Salvar
                        </button>
                        {user.customPlanId && (
                          <button
                            onClick={() => void clearCustomPrice(user)}
                            disabled={savingCustomPrice}
                            className="flex items-center gap-1.5 rounded-lg border border-red-500/20 bg-red-500/10 px-3 py-2 text-xs font-medium text-red-300 hover:bg-red-500/15 disabled:opacity-40"
                          >
                            <X size={13} />
                            Remover preço especial
                          </button>
                        )}
                        <button
                          onClick={() => setCustomPriceEditorFor(null)}
                          className="text-xs text-gray-500 hover:text-white"
                        >
                          Cancelar
                        </button>
                      </div>
                      <p className="mt-2 text-[11px] text-gray-600">
                        Quando essa pessoa pagar o plano {CUSTOM_PRICE_PLAN_OPTIONS.find((p) => p.id === customPricePlan)?.label} via Pix,
                        é cobrado esse valor em vez do preço normal.
                      </p>
                    </td>
                    </tr>
                  )}
                  </Fragment>
                )
              })}
              {filteredUsers.length === 0 && (
                <tr>
                  <td colSpan={6} className="px-5 py-14 text-center text-sm text-gray-600">
                    Nenhum usuário encontrado neste filtro.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
        </>
      )}

      {resetResult && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
          onClick={() => setResetResult(null)}
        >
          <div
            className="max-h-[85vh] w-full max-w-sm overflow-y-auto rounded-2xl border border-white/10 bg-[#0d0d10] p-5"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2">
                <KeyRound size={16} className="text-purple-400" />
                <h3 className="font-semibold text-white">Senha gerada</h3>
              </div>
              <button
                onClick={() => setResetResult(null)}
                className="shrink-0 text-gray-500 hover:text-white"
                aria-label="Fechar"
              >
                <X size={16} />
              </button>
            </div>
            <p className="mt-1 text-xs text-gray-500">
              Repasse essa senha para {resetResult.email} por fora do sistema. Ela só aparece
              aqui uma vez — se fechar sem copiar, precisa gerar outra.
            </p>

            <div className="mt-4 flex items-center gap-2 rounded-lg border border-purple-500/20 bg-purple-500/[0.06] px-3 py-2.5">
              <code className="flex-1 select-all font-mono text-sm text-white">
                {resetResult.temporaryPassword}
              </code>
              <button
                onClick={() => {
                  navigator.clipboard.writeText(resetResult.temporaryPassword)
                  setCopied(true)
                  toast.success("Senha copiada.")
                }}
                className="shrink-0 rounded-lg p-1.5 text-purple-300 hover:bg-purple-500/15"
                aria-label="Copiar senha"
              >
                {copied ? <Check size={14} /> : <Copy size={14} />}
              </button>
            </div>

            <button
              onClick={() => setResetResult(null)}
              className="mt-4 w-full rounded-lg bg-purple-600 py-2.5 text-sm font-medium text-white hover:bg-purple-500"
            >
              Já copiei, fechar
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
