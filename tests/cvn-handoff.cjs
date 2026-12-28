const assert = require("node:assert/strict")
const fs = require("node:fs")
const vm = require("node:vm")
const ts = require("typescript")
const { NextResponse } = require("next/server")

function load(file, mocks) {
  const source = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText
  const exports = {}
  vm.runInNewContext(source, {
    exports, require: name => name in mocks ? mocks[name] : require(name),
    Date, Buffer,
  }, { filename: file })
  return exports
}

async function main() {
  const config = load("lib/cvn-config.ts", {})
  let owner = "owner"
  let rows = []
  let claims = 1
  let created = 0
  let locked = 0
  let app = {
    id: config.CVN_APP_ID, metaAppId: config.CVN_META_APP_ID,
    name: "novaconexao", loginType: "unified", unifiedConfigId: "test-config",
  }
  const prisma = {
    instagramApp: {
      findFirst: async ({ where }) => {
        assert.equal(where.id, config.CVN_APP_ID)
        assert.equal(where.metaAppId, config.CVN_META_APP_ID)
        assert.equal(where.userId, "owner")
        return app
      },
    },
    apiConnectionRequest: {
      findMany: async () => rows,
      updateMany: async () => ({ count: claims }),
      create: async () => {
        created++
        return { id: "connection-test", expiresAt: new Date(Date.now() + 600000) }
      },
    },
    $queryRaw: async () => { locked++; return [] },
    $transaction: async fn => fn(prisma),
  }
  const mocks = {
    "@/lib/cvn-config": config,
    "@/lib/prisma": { prisma },
    "@/lib/api-auth": { getApiUserId: async () => owner },
    "@/lib/secure-store": { sealPayload: value => {
      assert.equal(value.appConfigId, config.CVN_APP_ID)
      assert.equal(value.expectedUsername, "test_account")
      return "synthetic-state"
    } },
    "@/lib/instagram-meta": {
      getRedirectUriForApp: () => "https://example.test/callback",
      buildAuthorizeUrlForApp: () => "https://example.test/authorize",
    },
    "next/server": { NextResponse },
  }
  const { POST } = load("app/api/v1/connections/cvn-arm/route.ts", mocks)
  const request = body => ({ json: async () => body })
  owner = null
  assert.equal((await POST(request({}))).status, 401)
  owner = "owner"
  assert.equal((await POST(request(null))).status, 400)
  assert.equal((await POST(request({ appConfigId: "other", username: "test_account" }))).status, 400)
  const body = { appConfigId: config.CVN_APP_ID, username: "@TEST_ACCOUNT" }
  assert.equal((await POST(request(body))).status, 201)
  assert.equal(created, 1)
  assert.equal(locked, 1)
  rows = [{ id: "pending" }]
  assert.equal((await POST(request(body))).status, 409)
  assert.equal(created, 1)

  const { consumeArmedCvnConnection: consume } = load("lib/cvn-handoff.ts", mocks)
  rows = []
  assert.equal(await consume({}, "owner"), null)
  const row = {
    id: "connection-test", appConfigId: config.CVN_APP_ID,
    expectedUsername: "test_account", expiresAt: new Date(Date.now() + 600000),
  }
  rows = [row, row]
  assert.equal((await consume({}, "owner")).status, 400)
  rows = [{ ...row, appConfigId: "other" }]
  assert.equal((await consume({}, "owner")).status, 400)
  rows = [row]
  claims = 0
  assert.equal((await consume({}, "owner")).status, 400)
  claims = 1
  const response = await consume({}, "owner")
  assert.equal(response.status, 307)
  assert.equal(response.headers.get("location"), "https://example.test/authorize")
  assert.equal(response.headers.get("cache-control"), "no-store")
  app = null
  assert.equal((await consume({}, "owner")).status, 400)
  console.log("CVN: autenticação, app fixo, reserva duplicada e handoff verificados.")
}

main().catch(error => { console.error(error); process.exitCode = 1 })
