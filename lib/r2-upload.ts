import { detectMediaFileSignature } from "@/lib/media-file-signature"

export type R2UploadResult = {
  objectKey: string
  publicUrl: string
  contentType: string
  fileName: string
  size: number
}

// Quando uma imagem tem rótulo JPEG mas bytes PNG/WebP, converte realmente o
// conteúdo para JPEG antes do envio. Não usa ffmpeg nem roda ao publicar.
async function normalizeUploadFile(file: File): Promise<File> {
  const signature = detectMediaFileSignature(
    new Uint8Array(await file.slice(0, 32).arrayBuffer())
  )

  if (file.type === "image/jpeg" && signature !== "jpeg") {
    if (signature !== "png" && signature !== "webp") {
      throw new Error(`O arquivo ${file.name} não contém uma imagem JPEG válida.`)
    }
    const bitmap = await createImageBitmap(file)
    try {
      const canvas = document.createElement("canvas")
      canvas.width = bitmap.width
      canvas.height = bitmap.height
      const context = canvas.getContext("2d")
      if (!context) throw new Error("Não foi possível preparar a imagem JPEG.")
      context.fillStyle = "#ffffff"
      context.fillRect(0, 0, canvas.width, canvas.height)
      context.drawImage(bitmap, 0, 0)
      const converted = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob(
          (blob) => blob ? resolve(blob) : reject(new Error("Não foi possível converter a imagem para JPEG.")),
          "image/jpeg",
          0.92
        )
      })
      return new File(
        [converted],
        file.name.replace(/\.[^.]+$/, "") + ".jpg",
        { type: "image/jpeg", lastModified: file.lastModified }
      )
    } finally {
      bitmap.close()
    }
  }

  if (
    (file.type === "video/mp4" || file.type === "video/quicktime") &&
    signature !== "mp4"
  ) {
    throw new Error(`O arquivo ${file.name} não contém um vídeo MP4/MOV válido.`)
  }

  if (!["image/jpeg", "video/mp4", "video/quicktime"].includes(file.type)) {
    throw new Error(`Formato de arquivo não suportado: ${file.name}.`)
  }
  return file
}

export async function uploadFileToR2(file: File): Promise<R2UploadResult> {
  const normalizedFile = await normalizeUploadFile(file)
  const prepareResponse = await fetch("/api/r2/upload-url", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      fileName: normalizedFile.name,
      contentType: normalizedFile.type,
      size: normalizedFile.size,
    }),
  })
  const prepared = await prepareResponse.json()

  if (!prepareResponse.ok) {
    throw new Error(prepared.error || "Não foi possível preparar o upload")
  }

  const uploadResponse = await fetch(prepared.uploadUrl, {
    method: "PUT",
    headers: { "Content-Type": prepared.contentType },
    body: normalizedFile,
  })

  if (!uploadResponse.ok) {
    throw new Error(
      uploadResponse.status === 403
        ? "O Cloudflare R2 recusou o upload. Confira o CORS e as credenciais configuradas."
        : "Não foi possível enviar o arquivo ao Cloudflare R2."
    )
  }

  return {
    objectKey: String(prepared.objectKey),
    publicUrl: String(prepared.publicUrl),
    contentType: String(prepared.contentType),
    fileName: normalizedFile.name,
    size: normalizedFile.size,
  }
}
