const test = require("node:test")
const assert = require("node:assert/strict")
const fs = require("fs")
const os = require("os")
const path = require("path")

const { createCanary, parseConfig, formatAmount } = require("../canary")

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "sovbalance-canary-"))
}

function okFetch(calls) {
  return async (url, options = {}) => {
    calls.push({ url, options })
    return new Response("ok", { status: 200 })
  }
}

function wallet(overrides = {}) {
  return {
    id: 1,
    wallet: "Vault",
    type: "btc",
    category: "cold",
    xpub: "xpub-test",
    balance: 1,
    ...overrides
  }
}

function webhookConfig(overrides = {}) {
  return {
    enabled: true,
    service: "webhook",
    url: "https://example.test/hook",
    token: "",
    chatId: "",
    ...overrides
  }
}

test("config validation requires the fields a service needs", () => {
  assert.equal(parseConfig({ enabled: true, service: "webhook", url: "" }).error, "Notification URL is required")
  assert.equal(parseConfig({ enabled: false, service: "webhook", url: "" }).config.enabled, false)
  assert.match(parseConfig({ enabled: false, service: "carrier-pigeon" }).error, /Choose a notification service/)
  assert.match(parseConfig({ enabled: true, service: "webhook", url: "ftp://example.test" }).error, /http/)
  assert.equal(parseConfig({ enabled: true, service: "telegram", token: "123:abc", chatId: "42" }).config.chatId, "42")
  assert.equal(parseConfig({ enabled: true, service: "telegram", token: "123:abc" }).error, "Telegram chat ID is required")
  assert.equal(parseConfig({ enabled: true, service: "gotify", url: "https://gotify.test", token: "app" }).config.service, "gotify")
})

test("first sighting is only a baseline, and increases move it", async () => {
  const calls = []
  const canary = createCanary({ dataDir: tempDir(), fetchImpl: okFetch(calls) })

  assert.equal((await canary.observe(wallet({ balance: 1 }))).status, "baseline")
  assert.equal((await canary.observe(wallet({ balance: 2 }))).status, "increase")
  assert.equal((await canary.observe(wallet({ balance: 3 }))).status, "increase")
  assert.equal(calls.length, 0)
})

test("a drop on a cold wallet sends a webhook and is not repeated", async () => {
  const calls = []
  const canary = createCanary({ dataDir: tempDir(), fetchImpl: okFetch(calls) })
  canary.saveConfig(webhookConfig())

  await canary.observe(wallet({ balance: 2 }))
  const result = await canary.observe(wallet({ balance: 1.25 }))

  assert.equal(result.status, "alerted")
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, "https://example.test/hook")

  const payload = JSON.parse(calls[0].options.body)
  assert.equal(payload.event, "cold-storage-spend")
  assert.equal(payload.title, "Cold storage spend detected")
  assert.equal(payload.wallet.amount, 0.75)
  assert.match(payload.message, /0\.75 BTC/)

  const snapshot = canary.snapshot()
  assert.equal(snapshot.lastAlert.amount, 0.75)
  assert.equal(snapshot.lastError, null)

  assert.equal((await canary.observe(wallet({ balance: 1.25 }))).status, "unchanged")
  assert.equal(calls.length, 1)
})

test("a hot wallet updates its baseline without alerting", async () => {
  const calls = []
  const canary = createCanary({ dataDir: tempDir(), fetchImpl: okFetch(calls) })
  canary.saveConfig(webhookConfig())

  await canary.observe(wallet({ category: "hot", balance: 2 }))
  assert.equal((await canary.observe(wallet({ category: "hot", balance: 1 }))).status, "not-cold")
  assert.equal(calls.length, 0)

  // Reclassifying to cold starts from the latest balance, not the old one.
  assert.equal((await canary.observe(wallet({ balance: 0.5 }))).status, "alerted")
  assert.equal(calls.length, 1)
  const payload = JSON.parse(calls[0].options.body)
  assert.equal(payload.wallet.amount, 0.5)
})

test("drops are silent while the canary is off", async () => {
  const calls = []
  const canary = createCanary({ dataDir: tempDir(), fetchImpl: okFetch(calls) })

  await canary.observe(wallet({ balance: 2 }))
  assert.equal((await canary.observe(wallet({ balance: 1 }))).status, "disabled")
  assert.equal(calls.length, 0)

  canary.saveConfig(webhookConfig())
  assert.equal((await canary.observe(wallet({ balance: 1 }))).status, "unchanged")
  assert.equal(calls.length, 0)
})

test("delivery failures keep the old baseline and retry", async () => {
  const calls = []
  let failures = 1
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options })
    if (failures-- > 0) return new Response("service unavailable", { status: 503 })
    return new Response("ok", { status: 200 })
  }

  const canary = createCanary({ dataDir: tempDir(), fetchImpl })
  canary.saveConfig(webhookConfig())

  await canary.observe(wallet({ balance: 2 }))
  const failed = await canary.observe(wallet({ balance: 1 }))
  assert.equal(failed.status, "error")
  assert.match(canary.snapshot().lastError, /HTTP 503/)

  const retried = await canary.observe(wallet({ balance: 1 }))
  assert.equal(retried.status, "alerted")
  assert.equal(calls.length, 2)
  assert.equal(canary.snapshot().lastError, null)
})

test("forgetting a wallet resets its baseline", async () => {
  const calls = []
  const canary = createCanary({ dataDir: tempDir(), fetchImpl: okFetch(calls) })
  canary.saveConfig(webhookConfig())

  await canary.observe(wallet({ balance: 2 }))
  canary.forget(1)
  assert.equal((await canary.observe(wallet({ balance: 1 }))).status, "baseline")
  assert.equal(calls.length, 0)
})

test("seeding uses the stored balance of existing cold wallets", async () => {
  const calls = []
  const canary = createCanary({ dataDir: tempDir(), fetchImpl: okFetch(calls) })
  canary.saveConfig(webhookConfig())
  canary.seed([
    wallet({ balance: 2 }),
    wallet({ id: 2, wallet: "Spending", category: "hot", xpub: "xpub-hot", balance: 5 })
  ])

  assert.equal((await canary.observe(wallet({ balance: 1.5 }))).status, "alerted")
  assert.equal(calls.length, 1)
  assert.equal((await canary.observe(wallet({ id: 2, wallet: "Spending", category: "hot", xpub: "xpub-hot", balance: 4 }))).status, "baseline")
})

test("config and baselines persist across restarts", async () => {
  const dir = tempDir()
  const calls = []
  const first = createCanary({ dataDir: dir, fetchImpl: okFetch(calls) })
  first.saveConfig(webhookConfig())
  await first.observe(wallet({ balance: 2 }))

  const second = createCanary({ dataDir: dir, fetchImpl: okFetch(calls) })
  assert.equal(second.snapshot().enabled, true)
  assert.equal(second.snapshot().url, "https://example.test/hook")
  assert.equal((await second.observe(wallet({ balance: 1 }))).status, "alerted")
  assert.equal(calls.length, 1)
})

test("service-specific payloads", async () => {
  const calls = []

  const discord = createCanary({ dataDir: tempDir(), fetchImpl: okFetch(calls) })
  await discord.sendTest({ enabled: false, service: "discord", url: "https://discord.test/hook" })
  const embed = JSON.parse(calls[0].options.body)
  assert.equal(embed.embeds[0].title, "sovBalance test alert")

  const ntfy = createCanary({ dataDir: tempDir(), fetchImpl: okFetch(calls) })
  await ntfy.sendTest({ enabled: false, service: "ntfy", url: "https://ntfy.test/topic", token: "secret" })
  assert.match(calls[1].options.headers.Authorization, /^Bearer secret$/)
  assert.match(calls[1].options.body, /canary notifications are working/)

  const telegram = createCanary({ dataDir: tempDir(), fetchImpl: okFetch(calls) })
  await telegram.sendTest({ enabled: false, service: "telegram", token: "123:abc", chatId: "77" })
  assert.match(calls[2].url, /^https:\/\/api\.telegram\.org\/bot123:abc\/sendMessage$/)
  assert.equal(JSON.parse(calls[2].options.body).chat_id, "77")

  const gotify = createCanary({ dataDir: tempDir(), fetchImpl: okFetch(calls) })
  await gotify.sendTest({ enabled: false, service: "gotify", url: "https://gotify.test/", token: "app token" })
  assert.equal(calls[3].url, "https://gotify.test/message?token=app%20token")
})

test("test alerts do not change state", async () => {
  const calls = []
  const canary = createCanary({ dataDir: tempDir(), fetchImpl: okFetch(calls) })
  await canary.observe(wallet({ balance: 2 }))
  await canary.sendTest(webhookConfig())
  assert.equal(JSON.parse(calls[0].options.body).event, "canary-test")
  assert.equal((await canary.observe(wallet({ balance: 1 }))).status, "disabled")
  assert.equal(canary.snapshot().lastAlert, null)
})

test("dust changes are ignored", async () => {
  const calls = []
  const canary = createCanary({ dataDir: tempDir(), fetchImpl: okFetch(calls) })
  canary.saveConfig(webhookConfig())

  await canary.observe(wallet({ balance: 1 }))
  assert.equal((await canary.observe(wallet({ balance: 1 - 1e-10 }))).status, "unchanged")
  assert.equal(calls.length, 0)
})

test("amounts trim trailing zeros", () => {
  assert.equal(formatAmount("btc", 0.5), "0.5 BTC")
  assert.equal(formatAmount("xmr", 0.000000000001), "0.000000000001 XMR")
  assert.equal(formatAmount("zec", 1), "1 ZEC")
})
