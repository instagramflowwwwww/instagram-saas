"use client"

import { useEffect, useMemo, useRef, useState, type ElementType, type ReactNode } from "react"
import {
  ExternalLink,
  EyeOff,
  Heart,
  Instagram,
  Loader2,
  MessageCircle,
  Play,
  RefreshCw,
  Star,
  TrendingUp,
} from "lucide-react"
import toast from "react-hot-toast"
import { statCardBorder } from "@/lib/stat-card"

type AccountGroup = {
  id: string
  name: string
  color: string | null
  members: { instagramAccountId: string; instagramAccount: { username: string } }[]
}

type PerformancePost = {
  id: string
  mediaId: string | null
  username: string
  profilePicture: string | null
  caption: string | null
  permalink: string | null
  likeCount: number | null
  commentsCount: number | null
  viewsCount: number | null
  viewsMetric: string | null
  mediaType: string | null
  mediaProductType: string | null
  publishedAt: string
  error: string | null
  performanceUpdatedAt: string | null
  stale: boolean
}

type PeriodKey = "today" | "yesterday" | "month" | "total"
type SortKey = "recent" | "views" | "likes" | "comments"
type ViewMode = "accounts" | "videos"

type TopVideo = {
  postId: string
  caption: string | null
  videoUrl: string | null
  imageUrl: string | null
  coverUrl: string | null
  publishedAt: string
  accountCount: number
  totalViews: number
  totalLikes: number
  totalComments: number
}

type PeriodOption = {
  value: PeriodKey
  label: string
  description: string
}

const numberFormatter = new Intl.NumberFormat("pt-BR")

const PERIOD_OPTIONS: PeriodOption[] = [
  { value: "today", label: "Hoje", description: "Publicações de hoje" },
  { value: "yesterday", label: "Ontem", description: "Publicações de ontem" },
  { value: "month", label: "Este mês", description: "Publicações do mês atual" },
  { value: "total", label: "Total", description: "Todas as publicações" },
]

const SORT_OPTIONS: Array<{ value: SortKey; label: string }> = [
  { value: "recent", label: "Mais recentes" },
  { value: "views", label: "Mais visualizações" },
  { value: "likes", label: "Mais curtidas" },
  { value: "comments", label: "Mais comentários" },
]

function formatNumber(value: number | null) {
  return value === null ? "—" : numberFormatter.format(value)
}

function MetricCard({
  label,
  value,
  icon: Icon,
  iconClassName,
  hero,
  helper,
}: {
  label: string
  value: ReactNode
  icon: ElementType
  iconClassName: string
  hero?: boolean
  helper?: ReactNode
}) {
  return (
    <div className="rounded-2xl p-px" style={{ background: statCardBorder(iconClassName, hero) }}>
      <div className="card-glow-border rounded-[15px] bg-[#0d0d10] p-5">
        <div className="mb-3 flex items-center justify-between">
          <span className="text-xs font-medium text-gray-500">{label}</span>
          <Icon size={15} className={iconClassName} />
        </div>
        <p
          className={
            hero
              ? "bg-gradient-to-br from-purple-200 to-pink-200 bg-clip-text text-2xl font-bold tracking-tight text-transparent"
              : "text-2xl font-bold tracking-tight text-white"
          }
        >
          {value}
        </p>
        <div className="mt-1.5 min-h-4 text-[11px] text-gray-600">{helper}</div>
      </div>
    </div>
  )
}

function mediaLabel(post: PerformancePost) {
  if (post.mediaProductType === "REELS") return "Reel"
  if (post.mediaType === "VIDEO") return "Vídeo"
  if (post.mediaType === "CAROUSEL_ALBUM") return "Carrossel"
  if (post.mediaType === "IMAGE") return "Imagem"
  return "Publicação"
}

function getPeriodRange(period: PeriodKey) {
  const now = new Date()
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())

  if (period === "today") {
    return {
      from: today,
      to: new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1),
    }
  }

  if (period === "yesterday") {
    return {
      from: new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1),
      to: today,
    }
  }

  if (period === "month") {
    return {
      from: new Date(now.getFullYear(), now.getMonth(), 1),
      to: new Date(now.getFullYear(), now.getMonth() + 1, 1),
    }
  }

  return null
}

function getPerformanceUrl(
  period: PeriodKey,
  options: {
    refresh?: boolean
    force?: boolean
    offset?: number
    sort?: SortKey
    accountIds?: string[] | null
    usernames?: Set<string> | null
  } = {}
) {
  const range = getPeriodRange(period)
  const params = new URLSearchParams()

  if (range) {
    params.set("from", range.from.toISOString())
    params.set("to", range.to.toISOString())
  }

  if (options.refresh) params.set("refresh", "1")
  if (options.force) params.set("force", "1")
  if (options.offset) params.set("offset", String(options.offset))
  if (options.sort && options.sort !== "recent") params.set("sort", options.sort)
  if (options.accountIds?.length) params.set("accountIds", options.accountIds.join(","))
  if (options.usernames?.size) params.set("usernames", Array.from(options.usernames).join(","))

  const query = params.toString()
  return query ? `/api/posts/performance?${query}` : "/api/posts/performance"
}

function getTopVideosUrl(
  period: PeriodKey,
  options: { accountIds?: string[] | null; usernames?: Set<string> | null } = {}
) {
  const range = getPeriodRange(period)
  const params = new URLSearchParams()

  if (range) {
    params.set("from", range.from.toISOString())
    params.set("to", range.to.toISOString())
  }
  if (options.accountIds?.length) params.set("accountIds", options.accountIds.join(","))
  if (options.usernames?.size) params.set("usernames", Array.from(options.usernames).join(","))

  const query = params.toString()
  return query
    ? `/api/posts/performance/top-videos?${query}`
    : "/api/posts/performance/top-videos"
}

export default function PerformancePage() {
  const [posts, setPosts] = useState<PerformancePost[]>([])
  const [groups, setGroups] = useState<AccountGroup[]>([])
  const [selectedFolderIds, setSelectedFolderIds] = useState<string[]>([])
  const [selectedPeriod, setSelectedPeriod] = useState<PeriodKey>("today")
  const [sortBy, setSortBy] = useState<SortKey>("recent")
  const [viewMode, setViewMode] = useState<ViewMode>("accounts")
  const [topVideos, setTopVideos] = useState<TopVideo[]>([])
  const [topVideosLoading, setTopVideosLoading] = useState(true)
  const [topVideosError, setTopVideosError] = useState("")
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [hasMore, setHasMore] = useState(false)
  const [pageError, setPageError] = useState("")
  const requestVersionRef = useRef(0)
  const requestControllerRef = useRef<AbortController | null>(null)

  async function fetchPerformance(
    period: PeriodKey,
    options: {
      refresh?: boolean
      force?: boolean
      offset?: number
      sort?: SortKey
      accountIds?: string[] | null
      usernames?: Set<string> | null
      signal: AbortSignal
    }
  ) {
    const response = await fetch(getPerformanceUrl(period, options), {
      cache: "no-store",
      signal: options.signal,
    })
    const payload = await response.json()

    if (!response.ok) {
      throw new Error(payload?.error || "Não foi possível carregar as métricas.")
    }

    if (!Array.isArray(payload)) {
      throw new Error("A API retornou uma resposta inválida.")
    }

    return {
      posts: payload as PerformancePost[],
      hasMore: response.headers.get("X-Has-More") === "1",
    }
  }

  async function loadPerformance(period: PeriodKey) {
    const version = requestVersionRef.current + 1
    requestVersionRef.current = version
    requestControllerRef.current?.abort()
    toast.dismiss("performance-refresh")

    const controller = new AbortController()
    requestControllerRef.current = controller
    setLoading(true)
    setRefreshing(false)
    setPageError("")

    try {
      const cached = await fetchPerformance(period, {
        sort: sortBy,
        accountIds: selectedAccountIds,
        usernames: folderUsernames,
        signal: controller.signal,
      })

      if (requestVersionRef.current !== version) return

      setPosts(cached.posts)
      setHasMore(cached.hasMore)
      setLoading(false)

      if (!cached.posts.some((post) => post.stale)) return

      setRefreshing(true)
      toast.loading("Atualizando as métricas oficiais...", { id: "performance-refresh" })

      try {
        const refreshed = await fetchPerformance(period, {
          refresh: true,
          sort: sortBy,
          accountIds: selectedAccountIds,
          usernames: folderUsernames,
          signal: controller.signal,
        })

        if (requestVersionRef.current !== version) return
        setPosts(refreshed.posts)
        setHasMore(refreshed.hasMore)
        setPageError("")
        toast.success("Métricas atualizadas.", { id: "performance-refresh" })
      } catch (error) {
        if (controller.signal.aborted) {
          toast.dismiss("performance-refresh")
          return
        }
        const message =
          error instanceof Error
            ? error.message
            : "Não foi possível atualizar as métricas."
        setPageError(message)
        toast.error(message, { id: "performance-refresh" })
      } finally {
        if (requestVersionRef.current === version) {
          setRefreshing(false)
        }
      }
    } catch (error) {
      if (controller.signal.aborted) return
      if (requestVersionRef.current !== version) return

      setPosts([])
      const message =
        error instanceof Error
          ? error.message
          : "Não foi possível carregar as métricas."
      setPageError(message)
      toast.error(message, { id: "performance-load-error" })
      setLoading(false)
    }
  }

  async function forceRefresh() {
    const version = requestVersionRef.current + 1
    requestVersionRef.current = version
    requestControllerRef.current?.abort()

    const controller = new AbortController()
    requestControllerRef.current = controller
    setRefreshing(true)
    setPageError("")
    toast.loading("Atualizando as métricas oficiais...", { id: "performance-refresh" })

    try {
      const refreshed = await fetchPerformance(selectedPeriod, {
        refresh: true,
        force: true,
        sort: sortBy,
        accountIds: selectedAccountIds,
        usernames: folderUsernames,
        signal: controller.signal,
      })

      if (requestVersionRef.current !== version) return
      setPosts(refreshed.posts)
      setHasMore(refreshed.hasMore)
      toast.success("Métricas atualizadas.", { id: "performance-refresh" })

      // Sem isso, os cards do topo (totais do período) só seriam
      // atualizados num reload — e nesse meio tempo o cron de background
      // (app/api/cron/refresh-performance) já pode ter mudado outros
      // posts do período, fazendo os totais pularem sozinhos depois,
      // como se o botão "Atualizar dados" não tivesse feito nada.
      void refreshPostsSummary()
    } catch (error) {
      if (controller.signal.aborted) {
        toast.dismiss("performance-refresh")
        return
      }
      const message =
        error instanceof Error
          ? error.message
          : "Não foi possível atualizar as métricas."
      setPageError(message)
      toast.error(message, { id: "performance-refresh" })
    } finally {
      if (requestVersionRef.current === version) {
        setRefreshing(false)
      }
    }
  }

  // Busca a próxima leva de posts mais antigos e junta com o que já estava
  // na tela, em vez de recarregar tudo — assim não perde o scroll nem
  // refaz o trabalho já feito.
  async function loadMore() {
    if (loadingMore || !hasMore) return
    setLoadingMore(true)
    const controller = new AbortController()

    try {
      const next = await fetchPerformance(selectedPeriod, {
        offset: posts.length,
        sort: sortBy,
        accountIds: selectedAccountIds,
        usernames: folderUsernames,
        signal: controller.signal,
      })
      setPosts((current) => [...current, ...next.posts])
      setHasMore(next.hasMore)
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Não foi possível carregar mais publicações."
      )
    } finally {
      setLoadingMore(false)
    }
  }

  useEffect(() => {
    fetch("/api/account-groups", { cache: "no-store" })
      .then((response) => response.json())
      .then((data) => setGroups(Array.isArray(data) ? data : []))
      .catch(() => {})
  }, [])

  // Sem pasta selecionada, mostra tudo — selecionar uma ou mais restringe
  // aos usernames que fazem parte delas.
  const folderUsernames = useMemo(() => {
    if (selectedFolderIds.length === 0) return null
    const usernames = new Set<string>()
    for (const group of groups) {
      if (!selectedFolderIds.includes(group.id)) continue
      for (const member of group.members) usernames.add(member.instagramAccount.username)
    }
    return usernames
  }, [groups, selectedFolderIds])

  // Mesma seleção, mas em IDs de conta — usado tanto pelo resumo de Stories
  // quanto pela listagem de posts, que filtram no servidor em vez de por
  // username no cliente (sem isso, filtrar por pasta só enxergaria o que já
  // tinha sido carregado na página atual).
  const selectedAccountIds = useMemo(() => {
    if (selectedFolderIds.length === 0) return null
    const ids = new Set<string>()
    for (const group of groups) {
      if (!selectedFolderIds.includes(group.id)) continue
      for (const member of group.members) ids.add(member.instagramAccountId)
    }
    return Array.from(ids)
  }, [groups, selectedFolderIds])

  useEffect(() => {
    void loadPerformance(selectedPeriod)

    return () => {
      requestControllerRef.current?.abort()
    }
  }, [selectedPeriod, sortBy, selectedAccountIds, folderUsernames])

  // Só busca o ranking por vídeo quando essa aba está ativa — sem isso,
  // toda troca de período/pasta dispararia os dois modos ao mesmo tempo.
  useEffect(() => {
    if (viewMode !== "videos") return
    const controller = new AbortController()
    setTopVideosLoading(true)
    setTopVideosError("")

    fetch(getTopVideosUrl(selectedPeriod, { accountIds: selectedAccountIds, usernames: folderUsernames }), {
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (response) => {
        const payload = await response.json()
        if (!response.ok) throw new Error(payload?.error || "Não foi possível carregar o ranking.")
        setTopVideos(Array.isArray(payload) ? payload : [])
      })
      .catch((error) => {
        if (controller.signal.aborted) return
        setTopVideosError(
          error instanceof Error ? error.message : "Não foi possível carregar o ranking."
        )
      })
      .finally(() => {
        if (!controller.signal.aborted) setTopVideosLoading(false)
      })

    return () => controller.abort()
  }, [viewMode, selectedPeriod, selectedAccountIds, folderUsernames])

  const [storiesSummary, setStoriesSummary] = useState<{
    totalViews: number
    storiesCount: number
    storiesWithData: number
  } | null>(null)
  const [storiesLoading, setStoriesLoading] = useState(true)

  // Totais de verdade (likes/comentários/views) direto do banco, cobrindo o
  // período inteiro — independente de quantos posts já foram carregados na
  // lista paginada abaixo. Sem isso, "Total de visualizações" só contaria o
  // que já tinha sido carregado na tela (até clicar em "Carregar mais").
  const [postsSummary, setPostsSummary] = useState<{
    postsCount: number
    postsWithData: number
    zeroViewsCount: number
    likes: number
    comments: number
    views: number
  } | null>(null)
  const [postsSummaryLoading, setPostsSummaryLoading] = useState(true)

  useEffect(() => {
    let cancelled = false
    setStoriesLoading(true)

    const range = getPeriodRange(selectedPeriod)
    const params = new URLSearchParams()
    if (range) {
      params.set("from", range.from.toISOString())
      params.set("to", range.to.toISOString())
    }
    if (selectedAccountIds) {
      params.set("accountIds", selectedAccountIds.join(","))
    }
    if (folderUsernames) {
      params.set("usernames", Array.from(folderUsernames).join(","))
    }
    const query = params.toString()

    fetch(`/api/posts/stories-performance/summary${query ? `?${query}` : ""}`, { cache: "no-store" })
      .then((response) => response.json())
      .then((data) => {
        if (cancelled) return
        setStoriesSummary({
          totalViews: typeof data.totalViews === "number" ? data.totalViews : 0,
          storiesCount: typeof data.storiesCount === "number" ? data.storiesCount : 0,
          storiesWithData: typeof data.storiesWithData === "number" ? data.storiesWithData : 0,
        })
      })
      .catch(() => {
        if (!cancelled) setStoriesSummary(null)
      })
      .finally(() => {
        if (!cancelled) setStoriesLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [selectedPeriod, selectedAccountIds, folderUsernames])

  async function refreshPostsSummary() {
    const range = getPeriodRange(selectedPeriod)
    const params = new URLSearchParams()
    if (range) {
      params.set("from", range.from.toISOString())
      params.set("to", range.to.toISOString())
    }
    if (selectedAccountIds) {
      params.set("accountIds", selectedAccountIds.join(","))
    }
    if (folderUsernames) {
      params.set("usernames", Array.from(folderUsernames).join(","))
    }
    const query = params.toString()

    const response = await fetch(
      `/api/posts/performance/summary${query ? `?${query}` : ""}`,
      { cache: "no-store" }
    )
    const data = await response.json()

    setPostsSummary({
      postsCount: typeof data.postsCount === "number" ? data.postsCount : 0,
      postsWithData: typeof data.postsWithData === "number" ? data.postsWithData : 0,
      zeroViewsCount: typeof data.zeroViewsCount === "number" ? data.zeroViewsCount : 0,
      likes: typeof data.likes === "number" ? data.likes : 0,
      comments: typeof data.comments === "number" ? data.comments : 0,
      views: typeof data.views === "number" ? data.views : 0,
    })
  }

  useEffect(() => {
    let cancelled = false
    setPostsSummaryLoading(true)

    refreshPostsSummary()
      .catch(() => {
        if (!cancelled) setPostsSummary(null)
      })
      .finally(() => {
        if (!cancelled) setPostsSummaryLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [selectedPeriod, selectedAccountIds, folderUsernames])

  const selectedPeriodOption =
    PERIOD_OPTIONS.find((option) => option.value === selectedPeriod) ||
    PERIOD_OPTIONS[0]

  return (
    <div
      className="relative -m-4 min-w-0 overflow-x-hidden p-4 md:-m-8 md:p-8"
      style={{
        background:
          "radial-gradient(900px 480px at 12% -10%, rgba(192,132,252,0.16), transparent 60%), radial-gradient(800px 420px at 92% 0%, rgba(236,72,153,0.12), transparent 55%), #08080a",
      }}
    >
      <div className="mb-6 flex min-w-0 flex-col gap-5 xl:flex-row xl:items-start xl:justify-between">
        <div>
          <h1 className="text-2xl font-bold text-white">Performance</h1>
          <p className="mt-1 text-gray-500">
            Métricas oficiais dos posts publicados pelo sistema
          </p>
          <p className="mt-1 text-xs text-purple-300/80">
            {selectedPeriodOption.description}
          </p>
        </div>

        <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
          <div
            role="tablist"
            aria-label="Período da performance"
            className="inline-flex rounded-xl border border-white/[0.07] bg-[#0d0d10] p-1"
          >
            {PERIOD_OPTIONS.map((option) => {
              const active = option.value === selectedPeriod
              return (
                <button
                  key={option.value}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setSelectedPeriod(option.value)}
                  className={`rounded-lg px-3.5 py-2 text-xs font-medium transition ${
                    active
                      ? "bg-purple-500/20 text-purple-300 ring-1 ring-purple-500/30"
                      : "text-gray-500 hover:bg-white/[0.04] hover:text-white"
                  }`}
                >
                  {option.label}
                </button>
              )
            })}
          </div>

          <div
            role="tablist"
            aria-label="Ver performance por"
            className="inline-flex rounded-xl border border-white/[0.07] bg-[#0d0d10] p-1"
          >
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === "accounts"}
              onClick={() => setViewMode("accounts")}
              className={`rounded-lg px-3.5 py-2 text-xs font-medium transition ${
                viewMode === "accounts"
                  ? "bg-purple-500/20 text-purple-300 ring-1 ring-purple-500/30"
                  : "text-gray-500 hover:bg-white/[0.04] hover:text-white"
              }`}
            >
              Por conta
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === "videos"}
              onClick={() => setViewMode("videos")}
              className={`rounded-lg px-3.5 py-2 text-xs font-medium transition ${
                viewMode === "videos"
                  ? "bg-purple-500/20 text-purple-300 ring-1 ring-purple-500/30"
                  : "text-gray-500 hover:bg-white/[0.04] hover:text-white"
              }`}
            >
              Vídeos que mais performam
            </button>
          </div>

          {viewMode === "accounts" && (
            <label className="flex h-10 items-center gap-2 rounded-xl border border-white/[0.07] bg-[#0d0d10] px-3 text-xs text-gray-500">
              <span className="whitespace-nowrap">Ordenar por</span>
              <select
                value={sortBy}
                onChange={(event) => setSortBy(event.target.value as SortKey)}
                aria-label="Ordenar publicações por"
                className="min-w-0 cursor-pointer bg-transparent font-medium text-gray-200 outline-none"
              >
                {SORT_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value} className="bg-[#0d0d10]">
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
          )}

          <button
            type="button"
            onClick={() => void forceRefresh()}
            disabled={loading || refreshing}
            className="inline-flex h-10 items-center justify-center gap-2 rounded-xl border border-white/10 px-4 text-xs font-medium text-gray-300 transition hover:border-white/20 hover:text-white disabled:cursor-not-allowed disabled:opacity-50"
          >
            <RefreshCw
              size={14}
              className={loading || refreshing ? "animate-spin" : ""}
            />
            {refreshing ? "Atualizando" : "Atualizar"}
          </button>
        </div>
      </div>

      {groups.length > 0 && (
        <div className="mb-6 flex flex-wrap items-center gap-1.5">
          <span className="mr-1 text-xs text-gray-500">Pastas:</span>
          <button
            type="button"
            onClick={() => setSelectedFolderIds([])}
            className={`rounded-full border px-3 py-1.5 text-xs font-medium transition-colors ${
              selectedFolderIds.length === 0
                ? "border-purple-500/40 bg-purple-500/15 text-purple-300"
                : "border-white/10 bg-white/[0.03] text-gray-400 hover:text-white hover:bg-white/[0.06]"
            }`}
          >
            Todas
          </button>
          {groups.map((group) => {
            const active = selectedFolderIds.includes(group.id)
            return (
              <button
                key={group.id}
                type="button"
                onClick={() =>
                  setSelectedFolderIds((current) =>
                    active ? current.filter((id) => id !== group.id) : [...current, group.id]
                  )
                }
                className={`flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium transition-colors ${
                  active
                    ? "border-purple-500/40 bg-purple-500/15 text-purple-300"
                    : "border-white/10 bg-white/[0.03] text-gray-400 hover:text-white hover:bg-white/[0.06]"
                }`}
              >
                <span className="h-2 w-2 rounded-full" style={{ backgroundColor: group.color || "#7C3AED" }} />
                {group.name}
                <span className="text-gray-600">({group.members.length})</span>
              </button>
            )
          })}
        </div>
      )}

      <div className="mb-8 grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-6">
        <MetricCard
          label="Posts analisados"
          icon={TrendingUp}
          iconClassName="text-purple-400"
          value={
            postsSummaryLoading || !postsSummary
              ? "..."
              : numberFormatter.format(postsSummary.postsCount)
          }
        />

        <MetricCard
          label="Total de curtidas"
          icon={Heart}
          iconClassName="text-pink-400"
          value={
            postsSummaryLoading || !postsSummary
              ? "..."
              : numberFormatter.format(postsSummary.likes)
          }
          helper={
            postsSummary && postsSummary.postsCount > 0
              ? `média de ${numberFormatter.format(Math.round(postsSummary.likes / postsSummary.postsCount))} por post`
              : null
          }
        />

        <MetricCard
          label="Total de comentários"
          icon={MessageCircle}
          iconClassName="text-blue-400"
          value={
            postsSummaryLoading || !postsSummary
              ? "..."
              : numberFormatter.format(postsSummary.comments)
          }
          helper={
            postsSummary && postsSummary.postsCount > 0
              ? `média de ${numberFormatter.format(Math.round(postsSummary.comments / postsSummary.postsCount))} por post`
              : null
          }
        />

        <MetricCard
          label="Total de visualizações"
          icon={Play}
          iconClassName="text-purple-400"
          hero
          value={
            postsSummaryLoading || !postsSummary
              ? "..."
              : numberFormatter.format(postsSummary.views)
          }
        />

        <MetricCard
          label="Views nos stories"
          icon={Star}
          iconClassName="text-amber-400"
          value={
            storiesLoading || !storiesSummary
              ? "..."
              : storiesSummary.storiesCount === 0
                ? "—"
                : numberFormatter.format(storiesSummary.totalViews)
          }
          helper={
            !storiesLoading &&
            storiesSummary &&
            storiesSummary.storiesCount > 0 &&
            storiesSummary.storiesWithData === 0 ? (
              <span className="text-amber-300">Abra Stories e atualize para buscar as views</span>
            ) : !storiesLoading &&
              storiesSummary &&
              storiesSummary.storiesWithData > 0 &&
              storiesSummary.storiesWithData < storiesSummary.storiesCount ? (
              `${storiesSummary.storiesWithData} de ${storiesSummary.storiesCount} com dado`
            ) : null
          }
        />

        <MetricCard
          label="Vídeos com 0 views"
          icon={EyeOff}
          iconClassName="text-red-400"
          value={
            postsSummaryLoading || !postsSummary
              ? "..."
              : numberFormatter.format(postsSummary.zeroViewsCount)
          }
          helper={
            postsSummary && postsSummary.postsWithData > 0
              ? `${postsSummary.zeroViewsCount} de ${postsSummary.postsWithData} medidos`
              : null
          }
        />
      </div>

      {viewMode === "accounts" && loading && (
        <div className="flex items-center justify-center py-20">
          <div className="h-6 w-6 animate-spin rounded-full border-2 border-purple-500 border-t-transparent" />
        </div>
      )}

      {viewMode === "accounts" && !loading && !pageError && posts.length === 0 && (
        <div className="rounded-xl border border-white/5 bg-[#0d0d10] p-16 text-center">
          <div className="mx-auto mb-5 flex h-14 w-14 items-center justify-center rounded-2xl bg-purple-500/10">
            <TrendingUp size={24} className="text-purple-400" />
          </div>
          <h3 className="mb-2 font-semibold text-white">
            Nenhuma publicação neste período
          </h3>
          <p className="mx-auto max-w-sm text-sm text-gray-500">
            Selecione outro período ou publique novos conteúdos para acompanhar as
            métricas aqui.
          </p>
        </div>
      )}

      {viewMode === "accounts" && !loading && posts.length > 0 && (
        <div className="rounded-2xl border border-white/5 bg-[#0d0d10] p-2">
          <div className="flex items-center justify-between px-3 py-3">
            <h2 className="text-sm font-bold text-white">Publicações</h2>
            <span className="text-[11px] text-gray-600">
              {numberFormatter.format(posts.length)} resultados
            </span>
          </div>

          <div className="space-y-2 px-2 pb-2">
            {posts.map((post) => (
              <div
                key={post.id}
                className="flex w-full min-w-0 max-w-full flex-col gap-4 overflow-hidden rounded-xl border border-white/5 bg-[#111114] p-4 transition-colors hover:border-purple-400/20 hover:bg-[#15121c] lg:flex-row lg:items-center"
              >
                <div className="flex w-full min-w-0 flex-1 items-center gap-3 lg:w-0">
                  {post.profilePicture ? (
                    <img
                      src={post.profilePicture}
                      alt={`Foto de @${post.username}`}
                      className="h-9 w-9 flex-shrink-0 rounded-full object-cover"
                    />
                  ) : (
                    <div className="flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-purple-500 to-pink-500">
                      <Instagram size={15} className="text-white" />
                    </div>
                  )}

                  <div className="w-0 min-w-0 flex-1 overflow-hidden">
                    <div className="flex items-center gap-2">
                      <p className="text-sm font-medium text-white">
                        @{post.username}
                      </p>
                      <span className="rounded-full border border-white/[0.06] bg-white/[0.04] px-2 py-0.5 text-[10px] text-gray-500">
                        {mediaLabel(post)}
                      </span>
                    </div>
                    <p
                      className="mt-0.5 block max-w-full overflow-hidden text-ellipsis whitespace-nowrap text-xs text-gray-500"
                      title={post.caption || "Sem legenda"}
                    >
                      {post.caption || "Sem legenda"}
                    </p>
                  </div>
                </div>

                {post.error ? (
                  <span className="max-w-md text-xs text-red-400">
                    {post.error}
                  </span>
                ) : (
                  <div className="flex flex-wrap items-center gap-4 lg:flex-shrink-0">
                    <div className="flex items-center gap-1.5 text-sm text-gray-300">
                      <Heart size={14} className="text-pink-400" />
                      {formatNumber(post.likeCount)}
                    </div>
                    <div className="flex items-center gap-1.5 text-sm text-gray-300">
                      <MessageCircle size={14} className="text-blue-400" />
                      {formatNumber(post.commentsCount)}
                    </div>
                    <div className="flex items-center gap-1.5 text-sm text-gray-300">
                      <Play size={14} className="text-purple-400" />
                      {formatNumber(post.viewsCount)}
                    </div>
                    {post.permalink && (
                      <a
                        href={post.permalink}
                        target="_blank"
                        rel="noopener noreferrer"
                        aria-label="Abrir publicação no Instagram"
                        className="text-gray-500 transition hover:text-white"
                      >
                        <ExternalLink size={14} />
                      </a>
                    )}
                  </div>
                )}

                <span className="text-xs text-gray-600 lg:flex-shrink-0">
                  {new Date(post.publishedAt).toLocaleDateString("pt-BR")}
                </span>
              </div>
            ))}
          </div>

          {hasMore && (
            <div className="flex justify-center p-3">
              <button
                onClick={loadMore}
                disabled={loadingMore}
                className="flex items-center gap-2 rounded-lg border border-white/10 bg-white/5 px-4 py-2.5 text-sm text-gray-300 hover:bg-white/10 disabled:opacity-50"
              >
                {loadingMore ? <Loader2 size={15} className="animate-spin" /> : null}
                Carregar mais
              </button>
            </div>
          )}
        </div>
      )}

      {viewMode === "videos" && topVideosLoading && (
        <div className="flex items-center justify-center py-20">
          <div className="h-6 w-6 animate-spin rounded-full border-2 border-purple-500 border-t-transparent" />
        </div>
      )}

      {viewMode === "videos" && !topVideosLoading && topVideosError && (
        <div className="rounded-xl border border-red-500/20 bg-red-500/[0.04] p-6 text-center text-sm text-red-300">
          {topVideosError}
        </div>
      )}

      {viewMode === "videos" && !topVideosLoading && !topVideosError && topVideos.length === 0 && (
        <div className="rounded-xl border border-white/5 bg-[#0d0d10] p-16 text-center">
          <div className="mx-auto mb-5 flex h-14 w-14 items-center justify-center rounded-2xl bg-purple-500/10">
            <TrendingUp size={24} className="text-purple-400" />
          </div>
          <h3 className="mb-2 font-semibold text-white">Nenhum vídeo neste período</h3>
          <p className="mx-auto max-w-sm text-sm text-gray-500">
            Selecione outro período ou publique novos conteúdos para acompanhar o ranking aqui.
          </p>
        </div>
      )}

      {viewMode === "videos" && !topVideosLoading && topVideos.length > 0 && (
        <div className="rounded-2xl border border-white/5 bg-[#0d0d10] p-2">
          <div className="flex items-center justify-between px-3 py-3">
            <h2 className="text-sm font-bold text-white">Vídeos que mais performam</h2>
            <span className="text-[11px] text-gray-600">
              soma de todas as contas em que foi publicado
            </span>
          </div>

          <div className="space-y-2 px-2 pb-2">
            {topVideos.map((video, index) => {
              const thumbnail = video.coverUrl || video.imageUrl
              return (
                <div
                  key={video.postId}
                  className="flex w-full min-w-0 max-w-full flex-col gap-4 overflow-hidden rounded-xl border border-white/5 bg-[#111114] p-4 transition-colors hover:border-purple-400/20 hover:bg-[#15121c] lg:flex-row lg:items-center"
                >
                  <div className="flex w-full min-w-0 flex-1 items-center gap-3 lg:w-0">
                    <span className="w-6 flex-shrink-0 text-center text-sm font-bold text-gray-600">
                      #{index + 1}
                    </span>
                    {thumbnail ? (
                      <img
                        src={thumbnail}
                        alt="Capa do vídeo"
                        className="h-11 w-11 flex-shrink-0 rounded-lg object-cover"
                      />
                    ) : (
                      <div className="flex h-11 w-11 flex-shrink-0 items-center justify-center rounded-lg bg-gradient-to-br from-purple-500 to-pink-500">
                        <Play size={16} className="text-white" />
                      </div>
                    )}

                    <div className="w-0 min-w-0 flex-1 overflow-hidden">
                      <p
                        className="block max-w-full overflow-hidden text-ellipsis whitespace-nowrap text-sm font-medium text-white"
                        title={video.caption || "Sem legenda"}
                      >
                        {video.caption || "Sem legenda"}
                      </p>
                      <p className="mt-0.5 text-xs text-gray-500">
                        publicado em {numberFormatter.format(video.accountCount)}{" "}
                        {video.accountCount === 1 ? "conta" : "contas"}
                      </p>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-4 lg:flex-shrink-0">
                    <div className="flex items-center gap-1.5 text-sm text-gray-300">
                      <Heart size={14} className="text-pink-400" />
                      {formatNumber(video.totalLikes)}
                    </div>
                    <div className="flex items-center gap-1.5 text-sm text-gray-300">
                      <MessageCircle size={14} className="text-blue-400" />
                      {formatNumber(video.totalComments)}
                    </div>
                    <div className="flex items-center gap-1.5 text-sm font-semibold text-white">
                      <Play size={14} className="text-purple-400" />
                      {formatNumber(video.totalViews)}
                    </div>
                  </div>

                  <span className="text-xs text-gray-600 lg:flex-shrink-0">
                    {new Date(video.publishedAt).toLocaleDateString("pt-BR")}
                  </span>
                </div>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}
