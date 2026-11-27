// Redirect URI própria do Login Unificado, cadastrada nas configurações do
// produto "Facebook Login for Business" no Meta for Developers — separada da
// usada pelo Login de testador (/api/instagram/callback). O handler em si é
// o mesmo: ele já decide sozinho qual troca de token fazer, conforme o
// loginType do App Meta salvo no state.
export { GET, runtime, maxDuration } from "@/app/api/instagram/callback/route"
