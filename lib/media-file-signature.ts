// Identifica o formato REAL pelos primeiros bytes; nome e Content-Type podem mentir.
// Verificação leve, executada no upload (não no horário de publicação).
export type MediaFileSignature = "jpeg" | "png" | "webp" | "mp4" | "unknown"

function bytesMatchAscii(bytes: Uint8Array, offset: number, expected: string) {
  return expected.split("").every((char, index) => bytes[offset + index] === char.charCodeAt(0))
}

export function detectMediaFileSignature(bytes: Uint8Array): MediaFileSignature {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpeg"
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 &&
    bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a &&
    bytes[6] === 0x1a && bytes[7] === 0x0a
  ) return "png"
  if (
    bytes.length >= 12 &&
    bytesMatchAscii(bytes, 0, "RIFF") &&
    bytesMatchAscii(bytes, 8, "WEBP")
  ) return "webp"
  if (bytes.length >= 12 && bytesMatchAscii(bytes, 4, "ftyp")) return "mp4"
  return "unknown"
}

export function isValidMediaSignature(contentType: string, signature: MediaFileSignature) {
  if (contentType === "image/jpeg") return signature === "jpeg"
  if (contentType === "video/mp4" || contentType === "video/quicktime") return signature === "mp4"
  return false
}
