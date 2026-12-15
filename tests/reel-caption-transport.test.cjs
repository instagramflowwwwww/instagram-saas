const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const source = fs.readFileSync(require.resolve('../lib/instagram-publisher.ts'), 'utf8')

test('Reel creation transmits form URL encoded caption, not JSON', () => {
  const start = source.indexOf('async function createContainer(')
  const end = source.indexOf('async function waitUntilReady(', start)
  assert.ok(start > 0 && end > start)
  const create = source.slice(start, end)
  assert.match(create, /new URLSearchParams\(\{ access_token: params\.token \}\)/)
  assert.match(create, /body\.set\("caption", params\.caption\)/)
  assert.match(create, /"Content-Type": "application\/x-www-form-urlencoded"/)
  assert.match(create, /body\.get\("caption"\)/)
  assert.doesNotMatch(create, /"Content-Type": "application\/json"/)
  assert.doesNotMatch(create, /JSON\.stringify\(\{ \.\.\.reel/)
})

test('URLSearchParams preserves emoji and original hashtags when encoding', () => {
  const value = 'Era pra assistir uma vez 😏 🔁\n\n#reelsbrasil #paravoce #viral'
  const form = new URLSearchParams({ media_type: 'REELS', caption: value, video_url: 'https://cdn.test/r.mp4' })
  assert.equal(new URLSearchParams(form.toString()).get('caption'), value)
  assert.ok(form.toString().includes('caption='))
})
