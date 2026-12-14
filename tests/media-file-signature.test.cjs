const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const ts = require('typescript')

const source = fs.readFileSync(path.join(__dirname, '../lib/media-file-signature.ts'), 'utf8')
const { outputText } = ts.transpileModule(source, { compilerOptions: {
  module: ts.ModuleKind.CommonJS,
  target: ts.ScriptTarget.ES2020,
} })
const moduleObj = { exports: {} }
new Function('module', 'exports', outputText)(moduleObj, moduleObj.exports)
const { detectMediaFileSignature, isValidMediaSignature } = moduleObj.exports

const samples = [
  ['jpeg', Uint8Array.from([255,216,255,1,2])],
  ['png', Uint8Array.from([137,80,78,71,13,10,26,10,0])],
  ['webp', Uint8Array.from(Buffer.from('RIFF0000WEBP','ascii'))],
  ['mp4', Uint8Array.from(Buffer.from('0000ftypisom','ascii'))],
  ['unknown', Uint8Array.from([1,2,3,4,5,6,7,8,9,10,11,12])],
]
for (const [name, data] of samples) {
  test(`Detecta a assinatura ${name}`, () => {
    assert.equal(detectMediaFileSignature(data), name)
  })
}
test('Não aceita PNG rotulado como JPEG', () => {
  assert.equal(isValidMediaSignature('image/jpeg','png'), false)
  assert.equal(isValidMediaSignature('image/jpeg','jpeg'), true)
})
test('Vídeo MP4 deve conter ftyp, independentemente da extensão do nome', () => {
  assert.equal(isValidMediaSignature('video/mp4','mp4'), true)
  assert.equal(isValidMediaSignature('video/mp4','jpeg'), false)
})
test('Não classifica imagem como vídeo', () => {
  assert.equal(isValidMediaSignature('video/mp4',detectMediaFileSignature(samples[0][1])),false)
})
