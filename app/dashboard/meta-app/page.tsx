"use client"

import Link from "next/link"
import { useEffect, useMemo, useRef, useState } from "react"
import {
  Check,
  FolderPlus,
  Clipboard,
  ExternalLink,
  Eye,
  EyeOff,
  Instagram,
  KeyRound,
  Link2,
  Loader2,
  Pencil,
  PlugZap,
  Plus,
  Save,
  ShieldCheck,
  Tag,
  Trash2,
  UserPlus,
  X,
} from "lucide-react"
import toast from "react-hot-toast"
import { confirmToast } from "@/lib/toast"

type MetaApp = {
  id: string
  appId: string
  name: string | null
  loginType: "tester" | "unified"
  unifiedConfigId: string | null
  secretConfigured: boolean
  lastValidatedAt: string | null
  createdAt: string | null
  updatedAt: string | null
  accountsCount: number
}

type MetaAppsData = {
  configured: boolean
  apps: MetaApp[]
  appsCount: number
  accountsCount: number
  redirectUri: string
  unifiedRedirectUri: string
}

type InstagramAccount = {
  id: string
  username: string
  name: string | null
  accountType: string | null
  profilePicture: string | null
  followerCount: number | null
  isActive: boolean
  requiresReconnect: boolean
  tokenExpiresAt: string | null
  autoDeleteAt: string | null
  appConfigId: string | null
  appId: string | null
}

type AccountGroup = {
  id: string
  name: string
  color: string | null
  members: { instagramAccountId: string }[]
}

type OAuthResult = {
  eventId: string
  success: string | null
  errorCode: string | null
  callbackMessage: string | null
  connectedUsername: string | null
  expected: string | null
  connected: string | null
  appConfigId?: string
}

const OAUTH_CHANNEL_NAME = "instagram-meta-oauth"
const OAUTH_STORAGE_KEY = "instagram-meta-oauth-result"

const errorMessages: Record<string, string> = {
  app_not_configured: "Salve o Instagram App ID e o App Secret antes de conectar uma conta.",
  invalid_username: "Informe um usuário do Instagram válido.",
  oauth_cancelled: "A autorização foi cancelada no Instagram.",
  missing_oauth_data: "A Meta não retornou os dados necessários para concluir a conexão.",
  invalid_state: "A tentativa de conexão é inválida. Inicie novamente.",
  expired_state: "A tentativa de conexão expirou. Inicie novamente.",
  callback_failed: "A Meta não concluiu a conexão da conta.",
  wrong_account: "Você autorizou uma conta diferente da conta informada.",
}

function formatDate(value: string | null) {
  if (!value) return "—"
  return new Intl.DateTimeFormat("pt-BR", {
    dateStyle: "short",
    timeStyle: "short",
  }).format(new Date(value))
}

function maskAppId(value: string) {
  if (!value) return "—"
  if (value.length <= 8) return value
  return `${value.slice(0, 4)}…${value.slice(-4)}`
}

function getAppLabel(app: MetaApp, index: number) {
  return app.name || `App Meta ${index + 1}`
}

export default function MetaAppPage() {
  const [metaData, setMetaData] = useState<MetaAppsData | null>(null)
  const [apps, setApps] = useState<MetaApp[]>([])
  const [accounts, setAccounts] = useState<InstagramAccount[]>([])
  const [appId, setAppId] = useState("")
  const [appSecret, setAppSecret] = useState("")
  const [loginType, setLoginType] = useState<"tester" | "unified">("tester")
  const [unifiedConfigId, setUnifiedConfigId] = useState("")
  const [appName, setAppName] = useState("")
  const [editingAppId, setEditingAppId] = useState<string | null>(null)
  const [selectedAppId, setSelectedAppId] = useState("")
  const [username, setUsername] = useState("")
  const [showSecret, setShowSecret] = useState(false)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [pinnedLinkToken, setPinnedLinkToken] = useState("")
  const handledOAuthEventRef = useRef<string | null>(null)
  const userPickedAppRef = useRef(false)
  const [groups, setGroups] = useState<AccountGroup[]>([])
  const [folderPrompt, setFolderPrompt] = useState<{ id: string; username: string } | null>(null)
  const [savingFolderId, setSavingFolderId] = useState<string | null>(null)
  const [generatingLink, setGeneratingLink] = useState(false)
  const [connectionLink, setConnectionLink] = useState<{ id: string; authorizeUrl: string } | null>(null)
  const [linkStatus, setLinkStatus] = useState<"pending" | "connected" | "failed" | "expired">("pending")
  const [linkStatusInfo, setLinkStatusInfo] = useState<{ username?: string | null; errorMessage?: string | null }>({})

  const configured = apps.length > 0
  const selectedApp = useMemo(
    () => apps.find((app) => app.id === selectedAppId) || null,
    [apps, selectedAppId]
  )
  const selectedAccounts = useMemo(
    () => accounts.filter((account) => account.appConfigId === selectedAppId),
    [accounts, selectedAppId]
  )
  const normalizedUsername = username.trim().replace(/^@/, "").toLowerCase()
  // Se o @usuario digitado já é uma conta conectada, o InstaFlow já sabe
  // qual App Meta ela usa — não precisa nenhum app selecionado na tela.
  const matchedExistingAccount = normalizedUsername
    ? accounts.find((account) => account.username.toLowerCase() === normalizedUsername) || null
    : null
  // Username é opcional — conecta sem precisar digitar o @
  const canConnect =
    (Boolean(selectedAppId) || Boolean(matchedExistingAccount)) &&
    (normalizedUsername === "" || /^[a-z0-9._]{1,30}$/.test(normalizedUsername))

  const loadData = async (preferredAppId?: string): Promise<InstagramAccount[]> => {
    try {
      const [appResponse, accountsResponse] = await Promise.all([
        fetch("/api/instagram/meta-app", { cache: "no-store" }),
        fetch("/api/instagram/accounts", { cache: "no-store" }),
      ])

      const appData = await appResponse.json()
      const accountsData = await accountsResponse.json()

      if (!appResponse.ok) throw new Error(appData.error || "Não foi possível carregar os Apps Meta.")
      if (!accountsResponse.ok) throw new Error(accountsData.error || "Não foi possível carregar as contas.")

      const loadedApps: MetaApp[] = Array.isArray(appData.apps) ? appData.apps : []

      const loadedAccounts: InstagramAccount[] = Array.isArray(accountsData) ? accountsData : []

      setMetaData(appData)
      setApps(loadedApps)
      setAccounts(loadedAccounts)
      setSelectedAppId((current) => {
        if (preferredAppId && loadedApps.some((app) => app.id === preferredAppId)) return preferredAppId
        // Depois que o usuário escolhe manualmente, essa escolha fica valendo
        // nos recarregamentos seguintes (ex.: a aba ganhar foco de novo) —
        // sem isso, o app "com menos contas" era recalculado e substituía a
        // seleção da pessoa sozinho.
        if (userPickedAppRef.current && current && loadedApps.some((app) => app.id === current)) {
          return current
        }
        if (loadedApps.length === 0) return ""
        // Sem escolha manual ainda: usa o app com menos contas, assim dá pra
        // só clicar em conectar sem precisar selecionar nada.
        return [...loadedApps].sort((a, b) => a.accountsCount - b.accountsCount)[0].id
      })

      return loadedAccounts
    } catch (loadError) {
      toast.error(
        loadError instanceof Error ? loadError.message : "Não foi possível carregar a configuração.",
        { id: "meta-app-load-error" }
      )
      return []
    } finally {
      setLoading(false)
    }
  }

  const loadGroups = async () => {
    try {
      const response = await fetch("/api/account-groups", { cache: "no-store" })
      const data = await response.json()
      setGroups(Array.isArray(data) ? data : [])
    } catch {
      // sem pastas carregadas o app segue normal: só não oferecemos a escolha
    }
  }

  const assignFolder = async (group: AccountGroup) => {
    if (!folderPrompt) return
    setSavingFolderId(group.id)
    try {
      const response = await fetch("/api/account-groups/members", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ groupId: group.id, accountIds: [folderPrompt.id] }),
      })
      const data = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(data.error || "Não foi possível salvar a pasta.")

      toast.success(`@${folderPrompt.username} entrou na pasta "${group.name}".`)
      setFolderPrompt(null)
      void loadGroups()
    } catch (folderError) {
      toast.error(
        folderError instanceof Error ? folderError.message : "Não foi possível salvar a pasta."
      )
    } finally {
      setSavingFolderId(null)
    }
  }

  const showOAuthResultToast = (result: OAuthResult) => {
    if (result.success === "connected") {
      toast.success(
        result.connectedUsername
          ? `@${result.connectedUsername} conectada com sucesso pelo App Meta.`
          : "Conta conectada com sucesso pelo App Meta."
      )
    }
    if (result.errorCode) {
      if (result.errorCode === "wrong_account") {
        toast.error(`Você informou @${result.expected || "outra_conta"}, mas autorizou @${result.connected || "outra_conta"}. Tente novamente com a conta correta.`)
      } else {
        toast.error(result.callbackMessage || errorMessages[result.errorCode] || "Erro ao conectar a conta.")
      }
    }
  }

  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const success = params.get("success")
    const errorCode = params.get("error")
    const callbackMessage = params.get("message")
    const connectedUsername = params.get("username")
    const expected = params.get("expected")
    const connected = params.get("connected")
    const callbackAppConfigId = params.get("appConfigId") || undefined
    const isOAuthPopup = params.get("oauthPopup") === "1"
    const hasOAuthResult = Boolean(success || errorCode)
    const callbackResult: OAuthResult | null = hasOAuthResult
      ? { eventId: `${Date.now()}-${Math.random().toString(36).slice(2)}`, success, errorCode, callbackMessage, connectedUsername, expected, connected, appConfigId: callbackAppConfigId }
      : null

    const processOAuthResult = async (result: OAuthResult) => {
      if (!result?.eventId || handledOAuthEventRef.current === result.eventId) return
      handledOAuthEventRef.current = result.eventId
      if (result.success === "connected") setUsername("")
      showOAuthResultToast(result)

      const loadedAccounts = await loadData(result.appConfigId)
      if (result.success !== "connected" || !result.connectedUsername) return

      // Acha a conta recém-conectada para oferecer a pasta na hora
      const wanted = result.connectedUsername.replace(/^@/, "").toLowerCase()
      const account = loadedAccounts.find((item) => item.username.toLowerCase() === wanted)
      if (!account) return

      await loadGroups()
      setFolderPrompt({ id: account.id, username: account.username })
    }

    let channel: BroadcastChannel | null = null
    if ("BroadcastChannel" in window) {
      channel = new BroadcastChannel(OAUTH_CHANNEL_NAME)
      channel.addEventListener("message", (event: MessageEvent<OAuthResult>) => {
        void processOAuthResult(event.data)
      })
    }

    const handleStorage = (event: StorageEvent) => {
      if (event.key !== OAUTH_STORAGE_KEY || !event.newValue) return
      try { void processOAuthResult(JSON.parse(event.newValue) as OAuthResult) } catch { }
    }

    const handleFocus = () => { void loadData() }

    window.addEventListener("storage", handleStorage)
    window.addEventListener("focus", handleFocus)

    if (isOAuthPopup && callbackResult) {
      try { channel?.postMessage(callbackResult) } catch { }
      try {
        localStorage.setItem(OAUTH_STORAGE_KEY, JSON.stringify(callbackResult))
        localStorage.removeItem(OAUTH_STORAGE_KEY)
      } catch { }
      window.history.replaceState({}, "", "/dashboard/meta-app")
      window.close()
      const closeFallbackTimer = window.setTimeout(() => {
        if (!window.closed) void processOAuthResult(callbackResult)
      }, 300)
      return () => {
        window.clearTimeout(closeFallbackTimer)
        channel?.close()
        window.removeEventListener("storage", handleStorage)
        window.removeEventListener("focus", handleFocus)
      }
    }

    void loadData(callbackAppConfigId)

    if (callbackResult) {
      handledOAuthEventRef.current = callbackResult.eventId
      if (callbackResult.success === "connected") setUsername("")
      showOAuthResultToast(callbackResult)
    }

    if (hasOAuthResult) window.history.replaceState({}, "", "/dashboard/meta-app")

    return () => {
      channel?.close()
      window.removeEventListener("storage", handleStorage)
      window.removeEventListener("focus", handleFocus)
    }
  }, [])

  const resetForm = () => {
    setEditingAppId(null)
    setAppId("")
    setAppSecret("")
    setAppName("")
    setLoginType("tester")
    setUnifiedConfigId("")
    setShowSecret(false)
  }

  const saveApp = async (event: React.FormEvent) => {
    event.preventDefault()
    if (loginType === "unified" && !unifiedConfigId.trim()) {
      toast.error("Informe o Config ID do Login Unificado.")
      return
    }
    setSaving(true)
    try {
      const response = await fetch("/api/instagram/meta-app", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          configId: editingAppId,
          appId,
          appSecret,
          name: appName,
          loginType,
          unifiedConfigId: loginType === "unified" ? unifiedConfigId.trim() : "",
        }),
      })
      const data = await response.json()
      if (!response.ok) throw new Error(data.error || "Não foi possível salvar o App Meta.")
      const savedConfigId = String(data.configId || "")
      resetForm()
      toast.success(editingAppId ? "App Meta atualizado com sucesso." : "App Meta adicionado com sucesso.")
      await loadData(savedConfigId || undefined)
    } catch (saveError) {
      toast.error(saveError instanceof Error ? saveError.message : "Não foi possível salvar o App Meta.")
    } finally {
      setSaving(false)
    }
  }

  const editApp = (app: MetaApp) => {
    setEditingAppId(app.id)
    setAppId(app.appId)
    setAppSecret("")
    setAppName(app.name || "")
    setLoginType(app.loginType === "unified" ? "unified" : "tester")
    setUnifiedConfigId(app.unifiedConfigId || "")
    setShowSecret(false)
    window.scrollTo({ top: 0, behavior: "smooth" })
  }

  const copyPinnedLink = (app: MetaApp) => {
    const token = pinnedLinkToken.trim()
    if (!token.startsWith("ifk_")) {
      toast.error("Cole seu token ifk_... no campo acima primeiro.")
      return
    }
    const url = `${window.location.origin}/api/instagram/quick-connect?token=${token}&app=${app.id}`
    navigator.clipboard.writeText(url)
    toast.success(`Link fixo de ${app.name || maskAppId(app.appId)} copiado.`)
  }

  const deleteApp = async (app: MetaApp) => {
    const confirmed = await confirmToast(`Excluir o App Meta ${app.name || maskAppId(app.appId)}?`, { confirmLabel: "Excluir", danger: true })
    if (!confirmed) return
    setDeletingId(app.id)
    try {
      const response = await fetch("/api/instagram/meta-app", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ configId: app.id }),
      })
      const data = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(data.error || "Não foi possível excluir o App Meta.")
      if (editingAppId === app.id) resetForm()
      toast.success("App Meta removido.")
      await loadData()
    } catch (deleteError) {
      toast.error(deleteError instanceof Error ? deleteError.message : "Não foi possível excluir o App Meta.")
    } finally {
      setDeletingId(null)
    }
  }

  const copyRedirectUri = async (value: string | undefined, label: string) => {
    if (!value) return
    try {
      await navigator.clipboard.writeText(value)
      toast.success(`${label} copiada.`)
    } catch {
      toast.error(`Não foi possível copiar a ${label}.`)
    }
  }

  const connectAccount = () => {
    if (!configured) { toast.error("Adicione um App Meta antes de conectar uma conta."); return }
    if (!canConnect) { toast.error("Informe um usuário do Instagram válido."); return }

    // Se o usuário digitado já é uma conta conectada (reconexão), usa o app
    // que ela já está vinculada — não o de menos contas, nem exige selecionar
    // nada na tela, já que o InstaFlow já sabe qual app essa conta usa.
    const appConfigIdToUse = matchedExistingAccount?.appConfigId || selectedAppId

    if (!appConfigIdToUse) { toast.error("Escolha qual App Meta será usado nesta conta."); return }

    // Username opcional
    const params = new URLSearchParams({ appConfigId: appConfigIdToUse })
    if (normalizedUsername) params.set("username", normalizedUsername)

    const sameTabUrl = `/api/instagram/oauth/start?${params.toString()}`

    // No celular/tablet, a aba nova via window.open costuma "abrir" sem erro
    // mas nunca carregar nada dentro — comportamento comum em navegadores e
    // webviews mobile (Android em especial). Em vez de depender do popup
    // (pensado pra desktop), navega direto na própria aba, que é o mesmo
    // caminho já usado como fallback quando o popup é bloqueado.
    const isMobile =
      typeof navigator !== "undefined" &&
      /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent)

    if (isMobile) {
      window.location.href = sameTabUrl
      return
    }

    const authTab = window.open("about:blank", "_blank")

    if (!authTab) {
      toast.error("O navegador bloqueou a nova aba. A autorização será aberta nesta aba.")
      window.location.href = sameTabUrl
      return
    }

    try { authTab.opener = null } catch { }

    params.set("popup", "1")
    const popupUrl = new URL(`/api/instagram/oauth/start?${params.toString()}`, window.location.origin).toString()

    try { authTab.location.href = popupUrl } catch { authTab.close(); window.location.href = sameTabUrl }
  }

  // Gera um link que completa a conexão sem precisar estar logado no
  // InstaFlow onde ele for aberto — pra quando a conta vai ser autorizada
  // num celular/tablet diferente de onde você administra o painel.
  const generateConnectionLink = async () => {
    if (!configured) { toast.error("Adicione um App Meta antes de conectar uma conta."); return }
    if (!canConnect) { toast.error("Informe um usuário do Instagram válido."); return }

    const appConfigIdToUse = matchedExistingAccount?.appConfigId || selectedAppId
    if (!appConfigIdToUse) { toast.error("Escolha qual App Meta será usado nesta conta."); return }

    setGeneratingLink(true)
    try {
      const response = await fetch("/api/instagram/connection-link", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          appConfigId: appConfigIdToUse,
          ...(normalizedUsername ? { username: normalizedUsername } : {}),
        }),
      })
      const data = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(data.error || "Não foi possível gerar o link.")

      setConnectionLink({ id: data.id, authorizeUrl: data.authorizeUrl })
      setLinkStatus("pending")
      setLinkStatusInfo({})
    } catch (linkError) {
      toast.error(linkError instanceof Error ? linkError.message : "Não foi possível gerar o link.")
    } finally {
      setGeneratingLink(false)
    }
  }

  const copyConnectionLink = async () => {
    if (!connectionLink) return
    try {
      await navigator.clipboard.writeText(connectionLink.authorizeUrl)
      toast.success("Link copiado.")
    } catch {
      toast.error("Não foi possível copiar o link.")
    }
  }

  // Intent do Android (reconhecido pelo Chrome e navegadores baseados nele)
  // que manda o sistema abrir direto com o pacote do Instagram, em vez de
  // depender da configuração "abrir em apps associados" de cada navegador
  // (que no DuckDuckGo, por exemplo, vem desligada por padrão). Se o app não
  // estiver instalado, cai de volta pro link https normal.
  const buildAndroidAppLink = (authorizeUrl: string) => {
    const schemeless = authorizeUrl.replace(/^https?:\/\//, "")
    return `intent://${schemeless}#Intent;scheme=https;package=com.instagram.android;S.browser_fallback_url=${encodeURIComponent(authorizeUrl)};end`
  }

  const copyAndroidAppLink = async () => {
    if (!connectionLink) return
    try {
      await navigator.clipboard.writeText(buildAndroidAppLink(connectionLink.authorizeUrl))
      toast.success("Link copiado.")
    } catch {
      toast.error("Não foi possível copiar o link.")
    }
  }

  useEffect(() => {
    if (!connectionLink || linkStatus !== "pending") return
    const interval = window.setInterval(async () => {
      try {
        const response = await fetch(`/api/instagram/connection-link/${connectionLink.id}`)
        const data = await response.json().catch(() => ({}))
        if (!response.ok || data.status === "pending") return

        setLinkStatus(data.status)
        setLinkStatusInfo({ username: data.username, errorMessage: data.errorMessage })

        if (data.status === "connected") {
          toast.success(data.username ? `@${data.username} conectada com sucesso.` : "Conta conectada com sucesso.")
          setUsername("")
          await loadData(selectedAppId)
          await loadGroups()
        }
      } catch { }
    }, 3000)
    return () => window.clearInterval(interval)
  }, [connectionLink, linkStatus, selectedAppId])

  const removeAccount = async (id: string) => {
    const confirmed = await confirmToast("Remover esta conta conectada?", { confirmLabel: "Remover", danger: true })
    if (!confirmed) return
    try {
      const response = await fetch("/api/instagram/accounts", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id }),
      })
      const data = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(data.error || "Não foi possível remover a conta.")
      toast.success("Conta removida.")
      await loadData(selectedAppId)
    } catch (removeError) {
      toast.error(removeError instanceof Error ? removeError.message : "Não foi possível remover a conta.")
    }
  }

  if (loading) {
    return (
      <div
        className="relative -m-4 flex items-center justify-center overflow-x-hidden p-4 py-24 md:-m-8 md:p-8"
        style={{
          background:
            "radial-gradient(900px 480px at 12% -10%, rgba(192,132,252,0.16), transparent 60%), radial-gradient(800px 420px at 92% 0%, rgba(236,72,153,0.12), transparent 55%), #08080a",
        }}
      >
        <Loader2 size={24} className="animate-spin text-purple-400" />
      </div>
    )
  }

  return (
    <div
      className="relative -m-4 min-w-0 overflow-x-hidden p-4 md:-m-8 md:p-8"
      style={{
        background:
          "radial-gradient(900px 480px at 12% -10%, rgba(192,132,252,0.16), transparent 60%), radial-gradient(800px 420px at 92% 0%, rgba(236,72,153,0.12), transparent 55%), #08080a",
      }}
    >
    <div className="max-w-6xl mx-auto">
      <div className="mb-8">
        <h1 className="text-2xl font-bold text-white">Apps Meta</h1>
        <p className="text-gray-500 mt-1">Cadastre vários Apps Meta e escolha qual deles será usado em cada conexão do Instagram.</p>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 mb-5">
        <div className="bg-[#0d0d10] border border-white/5 rounded-2xl p-5">
          <p className="text-xs text-gray-500">Apps configurados</p>
          <p className="text-2xl text-white font-bold mt-1">{apps.length}</p>
        </div>
        <div className="bg-[#0d0d10] border border-white/5 rounded-2xl p-5">
          <p className="text-xs text-gray-500">Contas conectadas</p>
          <p className="text-2xl text-white font-bold mt-1">{metaData?.accountsCount || 0}</p>
        </div>
        <div className="bg-[#0d0d10] border border-white/5 rounded-2xl p-5">
          <p className="text-xs text-gray-500">App selecionado</p>
          <p className="text-lg text-white font-semibold mt-1">
            {selectedApp ? (selectedApp.name || maskAppId(selectedApp.appId)) : "—"}
          </p>
        </div>
      </div>

      <div className="space-y-5">
        <section className="bg-[#0d0d10] border border-white/5 rounded-2xl p-6">
          <div className="mb-5">
            <h2 className="text-white font-semibold">Redirect URIs</h2>
            <p className="text-xs text-gray-500 mt-1">Cada tipo de login usa a sua própria — cadastre a certa no produto certo no Meta for Developers.</p>
          </div>

          <div className="space-y-3">
            <div>
              <div className="flex items-center justify-between gap-4 mb-1.5">
                <p className="text-xs font-medium text-gray-400">Login de testador</p>
                <button onClick={() => copyRedirectUri(metaData?.redirectUri, "Redirect URI")} className="inline-flex items-center gap-1.5 text-xs text-purple-400 hover:text-purple-300">
                  <Clipboard size={13} /> Copiar
                </button>
              </div>
              <div className="bg-white/[0.025] border border-white/5 rounded-xl p-4">
                <p className="text-xs sm:text-sm text-gray-300 break-all font-mono">{metaData?.redirectUri || "—"}</p>
                <p className="text-[11px] text-gray-600 mt-2">Instagram → API setup with Instagram login → Redirect Callback URL.</p>
              </div>
            </div>

            <div>
              <div className="flex items-center justify-between gap-4 mb-1.5">
                <p className="text-xs font-medium text-gray-400">Login Unificado</p>
                <button onClick={() => copyRedirectUri(metaData?.unifiedRedirectUri, "Redirect URI do Login Unificado")} className="inline-flex items-center gap-1.5 text-xs text-purple-400 hover:text-purple-300">
                  <Clipboard size={13} /> Copiar
                </button>
              </div>
              <div className="bg-white/[0.025] border border-white/5 rounded-xl p-4">
                <p className="text-xs sm:text-sm text-gray-300 break-all font-mono">{metaData?.unifiedRedirectUri || "—"}</p>
                <p className="text-[11px] text-gray-600 mt-2">Configurações do app → Login do Facebook para Empresas → Valid OAuth Redirect URIs.</p>
              </div>
            </div>
          </div>
        </section>

        <section className="bg-[#0d0d10] border border-white/5 rounded-2xl p-6">
          <div className="flex items-start justify-between gap-4 mb-6">
            <div>
              <h2 className="text-white font-semibold">{editingAppId ? "Editar App Meta" : "Adicionar App Meta"}</h2>
              <p className="text-xs text-gray-500 mt-1">Use o Instagram App ID e o Instagram App Secret do produto Instagram.</p>
            </div>
            <ShieldCheck size={20} className="text-purple-400" />
          </div>

          <form onSubmit={saveApp} className="space-y-4">
            <div>
              <label className="block text-xs font-medium text-gray-400 mb-1.5">Nome do app <span className="text-gray-600">(opcional)</span></label>
              <div className="relative">
                <Tag className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-500" size={16} />
                <input
                  value={appName}
                  onChange={(e) => setAppName(e.target.value)}
                  maxLength={50}
                  placeholder="Ex.: App Principal, App Clientes..."
                  className="w-full bg-white/5 border border-white/10 rounded-xl pl-10 pr-4 py-3 text-sm text-white placeholder-gray-600 focus:outline-none focus:border-purple-500"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-gray-400 mb-1.5">Tipo de login</label>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setLoginType("tester")}
                  className={`text-left rounded-xl border px-4 py-3 transition-colors ${loginType === "tester" ? "border-purple-500/50 bg-purple-500/[0.06]" : "border-white/10 bg-white/[0.02] hover:bg-white/[0.04]"}`}
                >
                  <p className="text-sm font-semibold text-white">Login de testador</p>
                  <p className="text-[11px] text-gray-500 mt-0.5">Apps antigos, conectando direto pelo Instagram.</p>
                </button>
                <button
                  type="button"
                  onClick={() => setLoginType("unified")}
                  className={`text-left rounded-xl border px-4 py-3 transition-colors ${loginType === "unified" ? "border-purple-500/50 bg-purple-500/[0.06]" : "border-white/10 bg-white/[0.02] hover:bg-white/[0.04]"}`}
                >
                  <p className="text-sm font-semibold text-white">Login Unificado</p>
                  <p className="text-[11px] text-gray-500 mt-0.5">Apps novos, com Config ID e seleção de portfólio.</p>
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-medium text-gray-400 mb-1.5">Instagram App ID</label>
                <div className="relative">
                  <Instagram className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-500" size={16} />
                  <input
                    value={appId}
                    onChange={(e) => setAppId(e.target.value.replace(/\D/g, ""))}
                    required
                    inputMode="numeric"
                    placeholder="1784..."
                    className="w-full bg-white/5 border border-white/10 rounded-xl pl-10 pr-4 py-3 text-sm text-white placeholder-gray-600 focus:outline-none focus:border-purple-500"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-gray-400 mb-1.5">App Secret</label>
                <div className="relative">
                  <KeyRound className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-500" size={16} />
                  <input
                    type={showSecret ? "text" : "password"}
                    value={appSecret}
                    onChange={(e) => setAppSecret(e.target.value)}
                    required={!editingAppId}
                    placeholder={editingAppId ? "Deixe vazio para manter o secret atual" : "Instagram App Secret"}
                    className="w-full bg-white/5 border border-white/10 rounded-xl pl-10 pr-11 py-3 text-sm text-white placeholder-gray-600 focus:outline-none focus:border-purple-500"
                  />
                  <button type="button" onClick={() => setShowSecret((c) => !c)} className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-500 hover:text-white">
                    {showSecret ? <EyeOff size={16} /> : <Eye size={16} />}
                  </button>
                </div>
              </div>
            </div>

            {loginType === "unified" && (
              <div>
                <label className="block text-xs font-medium text-gray-400 mb-1.5">Config ID do Login Unificado</label>
                <div className="relative">
                  <KeyRound className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-500" size={16} />
                  <input
                    value={unifiedConfigId}
                    onChange={(e) => setUnifiedConfigId(e.target.value.replace(/\D/g, ""))}
                    required={loginType === "unified"}
                    inputMode="numeric"
                    placeholder="ID da configuração em API setup with Unified Login"
                    className="w-full bg-white/5 border border-white/10 rounded-xl pl-10 pr-4 py-3 text-sm text-white placeholder-gray-600 focus:outline-none focus:border-purple-500"
                  />
                </div>
                <p className="text-[11px] text-gray-600 mt-1.5">
                  Criado em Meta for Developers → Instagram → API setup with Unified Login. Apps novos: obrigatório; o cliente escolhe o portfólio e as contas do Instagram diretamente na Meta.
                </p>
              </div>
            )}

            <div className="flex flex-wrap gap-3">
              <button type="submit" disabled={saving} className="inline-flex items-center justify-center gap-2 bg-gradient-to-r from-purple-600 to-pink-600 text-white text-sm font-semibold px-5 py-3 rounded-xl hover:opacity-90 disabled:opacity-50">
                {saving ? <Loader2 size={15} className="animate-spin" /> : editingAppId ? <Save size={15} /> : <Plus size={15} />}
                {saving ? "Salvando..." : editingAppId ? "Salvar alterações" : "Adicionar app"}
              </button>
              {editingAppId && (
                <button type="button" onClick={resetForm} className="inline-flex items-center justify-center gap-2 bg-white/5 border border-white/10 text-gray-300 text-sm font-medium px-5 py-3 rounded-xl hover:bg-white/10">
                  <X size={15} /> Cancelar
                </button>
              )}
            </div>
          </form>
        </section>

        <section className="bg-[#0d0d10] border border-white/5 rounded-2xl p-6">
          <div className="mb-5">
            <h2 className="text-white font-semibold">Seus Apps Meta</h2>
            <p className="text-xs text-gray-500 mt-1">
              Cada conta fica vinculada ao App Meta usado durante o OAuth. Ao conectar, o app com menos
              contas é escolhido automaticamente — use "Usar para conectar" só pra forçar um específico.
            </p>
          </div>

          {apps.length > 0 && (
            <div className="mb-4 rounded-lg border border-white/[0.07] bg-white/[0.02] px-3 py-2.5">
              <label className="text-[10px] text-gray-500 uppercase tracking-wide">
                Link fixo por app
              </label>
              <p className="text-[11px] text-gray-500 mt-0.5 mb-2">
                Cole aqui seu token (gerado em Configurações) pra poder copiar, em cada app abaixo, um
                link de conexão rápida que nunca troca de app sozinho.
              </p>
              <input
                value={pinnedLinkToken}
                onChange={(e) => setPinnedLinkToken(e.target.value.trim())}
                placeholder="ifk_..."
                className="w-full bg-[#181818] border border-white/10 rounded-lg px-3 py-2 text-xs font-mono text-white placeholder-gray-600 focus:outline-none focus:border-purple-500"
              />
            </div>
          )}

          {apps.length === 0 ? (
            <div className="border border-dashed border-white/10 rounded-xl py-10 text-center">
              <Instagram size={24} className="text-gray-700 mx-auto mb-3" />
              <p className="text-gray-500 text-sm">Nenhum App Meta cadastrado.</p>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
              {apps.map((app, index) => {
                const selected = app.id === selectedAppId
                return (
                  <div
                    key={app.id}
                    role="button"
                    tabIndex={0}
                    onClick={() => { userPickedAppRef.current = true; setSelectedAppId(app.id) }}
                    onKeyDown={(event) => {
                      if (event.key !== "Enter" && event.key !== " ") return
                      event.preventDefault()
                      userPickedAppRef.current = true
                      setSelectedAppId(app.id)
                    }}
                    title={`Última validação: ${formatDate(app.lastValidatedAt)}`}
                    className={`flex items-center justify-between gap-2 rounded-lg border px-3 py-2 cursor-pointer transition-colors ${selected ? "border-purple-500/40 bg-purple-500/[0.06]" : "border-white/[0.07] bg-white/[0.025] hover:bg-white/[0.045] hover:border-white/[0.12]"}`}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="w-6 h-6 rounded-md bg-purple-500/10 text-purple-400 text-[11px] font-semibold flex items-center justify-center shrink-0">
                        {index + 1}
                      </span>
                      <div className="min-w-0">
                        <p className="text-xs font-semibold text-white truncate flex items-center gap-1.5">
                          {getAppLabel(app, index)}
                          {app.loginType === "unified" && (
                            <span className="text-[9px] font-semibold uppercase tracking-wide text-purple-300 bg-purple-500/15 border border-purple-500/30 rounded px-1.5 py-0.5">
                              Unificado
                            </span>
                          )}
                        </p>
                        <p className="text-[10px] text-gray-500 font-mono truncate">
                          {maskAppId(app.appId)} · {app.accountsCount} conta{app.accountsCount === 1 ? "" : "s"}
                        </p>
                      </div>
                    </div>
                    <div className="flex items-center gap-0.5 shrink-0">
                      <button
                        onClick={(event) => { event.stopPropagation(); copyPinnedLink(app) }}
                        title="Copiar link fixo deste app"
                        className="p-1.5 text-gray-500 hover:text-purple-400 hover:bg-purple-500/10 rounded-md"
                      >
                        <Link2 size={12} />
                      </button>
                      <button
                        onClick={(event) => { event.stopPropagation(); editApp(app) }}
                        className="p-1.5 text-gray-500 hover:text-purple-400 hover:bg-purple-500/10 rounded-md"
                      >
                        <Pencil size={12} />
                      </button>
                      <button
                        onClick={(event) => { event.stopPropagation(); deleteApp(app) }}
                        disabled={deletingId === app.id}
                        className="p-1.5 text-gray-500 hover:text-red-400 hover:bg-red-500/10 rounded-md disabled:opacity-50"
                      >
                        {deletingId === app.id ? <Loader2 size={12} className="animate-spin" /> : <Trash2 size={12} />}
                      </button>
                      <span
                        title={selected ? "Selecionado" : "Toque no card para usar este app"}
                        className={`ml-1 inline-flex items-center justify-center gap-1 text-[11px] font-semibold px-2.5 py-1.5 rounded-md border whitespace-nowrap ${
                          selected
                            ? "bg-purple-500/15 border-purple-500/30 text-purple-300"
                            : "bg-white/[0.03] border-white/10 text-gray-500"
                        }`}
                      >
                        {selected ? <Check size={12} /> : <PlugZap size={12} />}
                        <span className="hidden sm:inline">{selected ? "Selecionado" : "Usar"}</span>
                      </span>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </section>

        <section className="bg-[#0d0d10] border border-white/5 rounded-2xl p-6">
          <div className="flex items-start justify-between gap-4 mb-6">
            <div>
              <h2 className="text-white font-semibold">Conectar conta</h2>
              <p className="text-xs text-gray-500 mt-1">
                {apps.length === 1
                  ? `Usando ${getAppLabel(apps[0], 0)} — clique em conectar para autorizar.`
                  : "Já vem selecionado automaticamente o App Meta com menos contas — troque abaixo se quiser forçar outro."}
              </p>
            </div>
            <UserPlus size={20} className="text-purple-400" />
          </div>

          <div className={`grid gap-3 mb-5 ${apps.length > 1 ? "grid-cols-1 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]" : "grid-cols-1 md:grid-cols-[minmax(0,1fr)_auto]"}`}>
            {apps.length > 1 && (
              <select
                value={selectedAppId}
                onChange={(e) => { userPickedAppRef.current = true; setSelectedAppId(e.target.value) }}
                className="w-full bg-[#181818] border border-white/10 rounded-xl px-4 py-3 text-sm text-white focus:outline-none focus:border-purple-500"
              >
                {apps.map((app, index) => (
                  <option key={app.id} value={app.id}>
                    {getAppLabel(app, index)} · {maskAppId(app.appId)}
                  </option>
                ))}
              </select>
            )}

            <div className="relative">
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-500 text-sm">@</span>
              <input
                value={username}
                onChange={(e) => setUsername(e.target.value.replace(/^@/, ""))}
                placeholder="usuario (opcional)"
                className="w-full bg-white/5 border border-white/10 rounded-xl pl-8 pr-4 py-3 text-sm text-white placeholder-gray-600 focus:outline-none focus:border-purple-500"
              />
            </div>

            <button
              onClick={connectAccount}
              disabled={!canConnect}
              className="inline-flex items-center justify-center gap-2 bg-purple-500/20 border border-purple-500/30 text-purple-300 text-sm font-semibold px-5 py-3 rounded-xl hover:bg-purple-500/25 disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <PlugZap size={15} />
              Conectar conta
            </button>
          </div>

          <button
            onClick={() => void generateConnectionLink()}
            disabled={!canConnect || generatingLink}
            className="inline-flex items-center justify-center gap-2 rounded-xl border border-white/10 bg-white/[0.03] px-4 py-2.5 text-xs font-medium text-gray-400 hover:border-purple-500/30 hover:text-white disabled:cursor-not-allowed disabled:opacity-40 mb-2"
          >
            {generatingLink ? <Loader2 size={13} className="animate-spin" /> : <Link2 size={13} />}
            Gerar link de conexão (pra abrir em outro aparelho)
          </button>
          <p className="text-[11px] text-gray-600 mb-5">
            Use isso pra conectar de um celular/tablet onde você não está logado no InstaFlow — o link funciona sozinho, sem pedir login ali.
          </p>

          {selectedApp && apps.length > 1 && (
            <p className="text-[11px] text-gray-600 mb-5">
              A conta será vinculada ao app {selectedApp.name || maskAppId(selectedApp.appId)}.
            </p>
          )}

          <div className="mb-3">
            <h3 className="text-sm font-medium text-white">Contas do app selecionado</h3>
          </div>

          {selectedAccounts.length === 0 ? (
            <div className="border border-dashed border-white/10 rounded-xl py-9 text-center">
              <Instagram size={22} className="text-gray-700 mx-auto mb-3" />
              <p className="text-gray-500 text-sm">Nenhuma conta conectada por este App Meta.</p>
            </div>
          ) : (
            <div className="space-y-2">
              {selectedAccounts.map((account) => (
                <div key={account.id} className="flex items-center gap-3 bg-white/[0.025] border border-white/5 rounded-xl p-3.5">
                  {account.profilePicture ? (
                    <img src={account.profilePicture} alt="" className="w-10 h-10 rounded-full object-cover" />
                  ) : (
                    <div className="w-10 h-10 rounded-full bg-gradient-to-br from-purple-500 to-pink-500 flex items-center justify-center">
                      <Instagram size={16} className="text-white" />
                    </div>
                  )}
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium text-white truncate">@{account.username}</p>
                    <p className="text-xs text-gray-500 truncate">
                      {account.accountType || "Conta profissional"}
                      {account.followerCount !== null ? ` · ${account.followerCount.toLocaleString("pt-BR")} seguidores` : ""}
                    </p>
                    {account.requiresReconnect && account.autoDeleteAt && (
                      <p className="text-[10px] text-red-300/70 mt-0.5 truncate">
                        Reconecte até {formatDate(account.autoDeleteAt)} ou a conta será removida.
                      </p>
                    )}
                  </div>
                  <span className={`hidden sm:inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] ${
                    account.isActive && !account.requiresReconnect
                      ? "bg-green-500/10 text-green-400"
                      : "bg-red-500/10 text-red-400"
                  }`}>
                    <span className={`w-1.5 h-1.5 rounded-full ${account.isActive && !account.requiresReconnect ? "bg-green-400" : "bg-red-400"}`} />
                    {account.isActive && !account.requiresReconnect ? "Conectada" : "Reconectar"}
                  </span>
                  <button onClick={() => removeAccount(account.id)} className="p-2 text-gray-600 hover:text-red-400 hover:bg-red-500/10 rounded-lg">
                    <Trash2 size={15} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="bg-[#0d0d10] border border-white/5 rounded-2xl p-6">
          <div className="flex items-center justify-between gap-4 mb-5">
            <div>
              <h2 className="text-white font-semibold">Como configurar</h2>
              <p className="text-xs text-gray-500 mt-1">Repita a configuração para cada App Meta cadastrado.</p>
            </div>
            <a href="https://developers.facebook.com/apps/" target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 text-xs text-purple-400 hover:text-purple-300">
              Abrir Meta Developers <ExternalLink size={12} />
            </a>
          </div>

          <ol className="space-y-3 text-sm text-gray-400">
            {[
              "Crie o App Meta e adicione o produto Instagram com Instagram Login.",
              "Em Business login settings, cadastre exatamente a Redirect URI compartilhada desta página.",
              "Copie o Instagram App ID e o Instagram App Secret e adicione o app aqui.",
              "Adicione a conta como Instagram Tester no App Meta correto e aceite o convite.",
              "Na seção Conectar conta, clique em Conectar conta (o usuário é opcional).",
            ].map((item, index) => (
              <li key={item} className="flex gap-3">
                <span className="w-6 h-6 rounded-full bg-purple-500/10 text-purple-400 text-xs font-semibold flex items-center justify-center shrink-0">{index + 1}</span>
                <span className="pt-0.5">{item}</span>
              </li>
            ))}
          </ol>
        </section>
      </div>

      {folderPrompt && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4"
          onClick={() => setFolderPrompt(null)}
        >
          <div
            className="max-h-[85vh] w-full max-w-sm overflow-y-auto rounded-2xl border border-white/10 bg-[#0d0d10] p-5"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <h3 className="text-white font-semibold">Selecione a pasta</h3>
              <button
                onClick={() => setFolderPrompt(null)}
                className="text-gray-500 hover:text-white shrink-0"
                aria-label="Fechar"
              >
                <X size={16} />
              </button>
            </div>
            <p className="text-xs text-gray-500 mt-1 mb-4">
              @{folderPrompt.username} foi conectada. Escolha onde ela vai ficar.
            </p>

            {groups.length === 0 ? (
              <Link
                href="/dashboard/groups"
                className="flex items-center gap-2 rounded-xl border border-purple-500/20 bg-purple-500/[0.06] px-3 py-3 text-xs text-purple-300 hover:bg-purple-500/10"
              >
                <FolderPlus size={14} />
                Você ainda não tem pastas. Criar a primeira
              </Link>
            ) : (
              <div className="max-h-64 overflow-y-auto space-y-1">
                {groups.map((group) => {
                  const alreadyIn = group.members.some(
                    (member) => member.instagramAccountId === folderPrompt.id
                  )
                  const busy = savingFolderId === group.id

                  return (
                    <button
                      key={group.id}
                      onClick={() => assignFolder(group)}
                      disabled={busy || alreadyIn}
                      className="w-full flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-xs text-gray-300 transition-colors hover:bg-white/5 hover:text-white disabled:opacity-50"
                    >
                      <span
                        className="w-7 h-7 rounded-lg flex items-center justify-center shrink-0"
                        style={{ backgroundColor: `${group.color || "#7C3AED"}22` }}
                      >
                        <span
                          className="w-2.5 h-2.5 rounded-full"
                          style={{ backgroundColor: group.color || "#7C3AED" }}
                        />
                      </span>
                      <span className="truncate flex-1">{group.name}</span>
                      {busy ? (
                        <Loader2 size={13} className="animate-spin shrink-0" />
                      ) : alreadyIn ? (
                        <Check size={13} className="text-purple-400 shrink-0" />
                      ) : null}
                    </button>
                  )
                })}
              </div>
            )}

            <button
              onClick={() => setFolderPrompt(null)}
              className="w-full mt-3 rounded-lg py-2 text-xs text-gray-500 hover:text-white hover:bg-white/5"
            >
              Agora não
            </button>
          </div>
        </div>
      )}

      {connectionLink && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4"
          onClick={() => setConnectionLink(null)}
        >
          <div
            className="max-h-[85vh] w-full max-w-md overflow-y-auto rounded-2xl border border-white/10 bg-[#0d0d10] p-5"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <h3 className="text-white font-semibold">Link de conexão</h3>
              <button
                onClick={() => setConnectionLink(null)}
                className="text-gray-500 hover:text-white shrink-0"
                aria-label="Fechar"
              >
                <X size={16} />
              </button>
            </div>
            <p className="text-xs text-gray-500 mt-1 mb-4">
              Abra esse link no outro celular/tablet. Ele completa a conexão sozinho, sem pedir login no InstaFlow ali. Expira em 10 minutos.
            </p>

            <p className="text-[11px] font-medium text-gray-500 mb-1.5">Link normal — use este no iPhone/iPad (Safari) ou no PC. No Safari já abre sozinho direto no app do Instagram, sem precisar de nada a mais.</p>
            <div className="flex items-center gap-2 rounded-xl border border-white/10 bg-white/[0.03] p-3 mb-3">
              <p className="flex-1 truncate text-xs text-gray-400">{connectionLink.authorizeUrl}</p>
              <button
                onClick={() => void copyConnectionLink()}
                className="shrink-0 inline-flex items-center gap-1.5 rounded-lg bg-purple-500/20 border border-purple-500/30 px-3 py-1.5 text-xs font-medium text-purple-300 hover:bg-purple-500/25"
              >
                <Clipboard size={12} />
                Copiar
              </button>
            </div>

            <p className="text-[11px] font-medium text-gray-500 mb-1.5">Link alternativo — use este só no Android (celular ou tablet)</p>
            <div className="flex items-center gap-2 rounded-xl border border-white/10 bg-white/[0.03] p-3 mb-3">
              <p className="flex-1 truncate text-xs text-gray-400">intent://...#Intent;package=com.instagram.android;...</p>
              <button
                onClick={() => void copyAndroidAppLink()}
                className="shrink-0 inline-flex items-center gap-1.5 rounded-lg bg-purple-500/20 border border-purple-500/30 px-3 py-1.5 text-xs font-medium text-purple-300 hover:bg-purple-500/25"
              >
                <Clipboard size={12} />
                Copiar
              </button>
            </div>
            <p className="text-[11px] text-gray-600 mb-4">
              Cola esse no navegador do tablet (funciona no Chrome e similares). Se o app do Instagram estiver instalado, abre direto nele — se não reconhecer o link, usa o normal acima.
            </p>

            <div className="flex items-center gap-2 rounded-xl border border-white/10 bg-white/[0.02] px-3 py-2.5 text-xs">
              {linkStatus === "pending" && (
                <>
                  <Loader2 size={14} className="animate-spin text-gray-400" />
                  <span className="text-gray-400">Aguardando abrir e autorizar no Instagram...</span>
                </>
              )}
              {linkStatus === "connected" && (
                <>
                  <Check size={14} className="text-green-400" />
                  <span className="text-green-400">
                    {linkStatusInfo.username ? `@${linkStatusInfo.username} conectada.` : "Conta conectada."}
                  </span>
                </>
              )}
              {(linkStatus === "failed" || linkStatus === "expired") && (
                <>
                  <X size={14} className="text-red-400" />
                  <span className="text-red-400">
                    {linkStatus === "expired"
                      ? "O link expirou. Gere um novo."
                      : linkStatusInfo.errorMessage || "Não foi possível conectar."}
                  </span>
                </>
              )}
            </div>

            <button
              onClick={() => setConnectionLink(null)}
              className="w-full mt-3 rounded-lg py-2 text-xs text-gray-500 hover:text-white hover:bg-white/5"
            >
              Fechar
            </button>
          </div>
        </div>
      )}
    </div>
    </div>
  )
}
