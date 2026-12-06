const fs = require("fs")
const path = require("path")

// Notification targets. Every service gets the same title/message; only the
// request shape differs.
const SERVICES = ["webhook", "discord", "slack", "ntfy", "telegram", "gotify"]
const DEFAULT_SERVICE = "webhook"
const MAX_URL = 2000
const MAX_TOKEN = 4000
const MAX_CHAT = 200
const REQUEST_TIMEOUT_MS = 10000

// A balance change smaller than half an atomic unit is rounding noise.
const DUST = {
  btc: 0.5e-8,
  xmr: 0.5e-12,
  zec: 0.5e-8
}

const DEFAULT_CONFIG = {
  enabled: false,
  service: DEFAULT_SERVICE,
  url: "",
  token: "",
  chatId: ""
}

function cleanString(value, max) {
  return String(value == null ? "" : value).trim().slice(0, max)
}

function isHttpUrl(value) {
  try {
    const url = new URL(value)
    return url.protocol === "http:" || url.protocol === "https:"
  } catch {
    return false
  }
}

function assetOf(wallet) {
  return ["btc", "xmr", "zec"].includes(wallet && wallet.type) ? wallet.type : "btc"
}

function walletIdentity(wallet) {
  return [
    assetOf(wallet),
    wallet.xpub || "",
    wallet.address || "",
    wallet.ufvk || ""
  ].join("|")
}

function dustFor(wallet) {
  return DUST[assetOf(wallet)] || DUST.btc
}

function formatAmount(asset, amount) {
  const places = asset === "xmr" ? 12 : 8
  const text = Number(amount)
    .toFixed(places)
    .replace(/0+$/, "")
    .replace(/\.$/, "")
  return text + " " + String(asset).toUpperCase()
}

function deliveryConfigured(config) {
  if (!config || !SERVICES.includes(config.service)) return false
  if (config.service === "telegram") {
    return Boolean(config.token && config.chatId)
  }
  if (config.service === "gotify") {
    return Boolean(config.url && config.token) && isHttpUrl(config.url)
  }
  return Boolean(config.url) && isHttpUrl(config.url)
}

// Read a config body from the UI or disk. When `requireDelivery` is true the
// fields needed by the selected service must be filled in; otherwise an
// incomplete config can still be saved while the feature is off.
function parseConfig(input, { requireDelivery = false } = {}) {
  const source = input && typeof input === "object" ? input : {}
  const service = source.service === undefined
    ? DEFAULT_SERVICE
    : cleanString(source.service, 32).toLowerCase()

  if (!SERVICES.includes(service)) {
    return { error: "Choose a notification service" }
  }

  const config = {
    enabled: source.enabled === true,
    service,
    url: cleanString(source.url, MAX_URL),
    token: cleanString(source.token, MAX_TOKEN),
    chatId: cleanString(source.chatId, MAX_CHAT)
  }

  if (config.url && !isHttpUrl(config.url)) {
    return { error: "The webhook URL must start with http:// or https://" }
  }

  const needsDelivery = requireDelivery || config.enabled
  if (needsDelivery) {
    if (service === "telegram") {
      if (!config.token) return { error: "Telegram bot token is required" }
      if (!config.chatId) return { error: "Telegram chat ID is required" }
    } else if (service === "gotify") {
      if (!config.url) return { error: "Gotify server URL is required" }
      if (!config.token) return { error: "Gotify app token is required" }
    } else if (!config.url) {
      return { error: "Notification URL is required" }
    }
  }

  return { config }
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + ".tmp"
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 })
    fs.renameSync(tmp, file)
  } catch (e) {
    try { fs.unlinkSync(tmp) } catch { }
    throw e
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"))
  } catch {
    return null
  }
}

function responseError(status, body) {
  const detail = String(body || "").replace(/\s+/g, " ").trim().slice(0, 160)
  return new Error("HTTP " + status + (detail ? ": " + detail : ""))
}

function createCanary(options = {}) {
  const dataDir = options.dataDir || (fs.existsSync("/.dockerenv")
    ? "/data"
    : path.join(__dirname, "data"))
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const now = options.now || (() => Date.now())
  const configFile = path.join(dataDir, "canary.json")
  const stateFile = path.join(dataDir, "canary-state.json")

  let config
  let state = readJson(stateFile)
  let lastError = null

  const stored = readJson(configFile)
  // Load leniently: an enabled config that is missing fields must stay
  // enabled so the UI can warn about it instead of silently turning it off.
  const parsed = stored ? parseConfig({ ...stored, enabled: false }) : null
  config = parsed && parsed.config ? parsed.config : { ...DEFAULT_CONFIG }
  if (stored && stored.enabled === true) {
    config.enabled = true
  }

  if (!state || state.version !== 1 || !state.wallets || typeof state.wallets !== "object" || Array.isArray(state.wallets)) {
    state = { version: 1, wallets: {}, lastAlert: null }
  }

  function persistConfig() {
    writeJsonAtomic(configFile, config)
  }

  function persistState() {
    writeJsonAtomic(stateFile, state)
  }

  function setBaseline(id, wallet, balance, at) {
    state.wallets[id] = {
      identity: walletIdentity(wallet),
      balance,
      at: new Date(at).toISOString()
    }
  }

  function snapshot() {
    return {
      enabled: config.enabled,
      service: config.service,
      url: config.url,
      token: config.token,
      chatId: config.chatId,
      configured: deliveryConfigured(config),
      lastAlert: state.lastAlert || null,
      lastError
    }
  }

  function issues() {
    const out = []
    if (config.enabled && !deliveryConfigured(config)) {
      out.push({
        key: "canary-config",
        level: "warning",
        message: "Cold storage canary is on, but no notification service is configured. Open Settings to finish setup."
      })
    }
    if (lastError) {
      out.push({
        key: "canary",
        level: "error",
        message: "A cold storage alert could not be sent: " + lastError
      })
    }
    return out
  }

  function wantsScan() {
    return config.enabled && deliveryConfigured(config)
  }

  function saveConfig(input) {
    const result = parseConfig(input)
    if (result.error) {
      const error = new Error(result.error)
      error.validation = true
      throw error
    }
    config = result.config
    lastError = null
    persistConfig()
    return snapshot()
  }

  function forget(walletId) {
    const id = String(walletId)
    if (!(id in state.wallets)) return
    delete state.wallets[id]
    persistState()
  }

  // Seed baselines for cold wallets from their last known balance. Called when
  // the canary is switched on, so a spend since the last scan is still caught;
  // wallets that already have a baseline are left alone.
  function seed(wallets) {
    let changed = false
    for (const wallet of Array.isArray(wallets) ? wallets : []) {
      if (!wallet || wallet.category !== "cold" || wallet.id === undefined || wallet.id === null) continue
      const id = String(wallet.id)
      if (state.wallets[id]) continue
      const balance = Number(wallet.balance)
      if (!Number.isFinite(balance) || balance < 0) continue
      state.wallets[id] = {
        identity: walletIdentity(wallet),
        balance,
        at: new Date(now()).toISOString()
      }
      changed = true
    }
    if (changed) persistState()
  }

  async function post(url, { body, headers = {}, method = "POST" } = {}) {
    if (typeof fetchImpl !== "function") {
      throw new Error("This Node.js version cannot send notifications")
    }

    let res
    try {
      res = await fetchImpl(url, {
        method,
        headers: {
          "User-Agent": "sovBalance",
          ...headers
        },
        body,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      })
    } catch (e) {
      if (e.name === "TimeoutError" || e.name === "AbortError") {
        throw new Error("The notification service timed out")
      }
      throw new Error(e.message || "Could not reach the notification service")
    }

    if (!res.ok) {
      const text = await res.text().catch(() => "")
      throw responseError(res.status, text)
    }
  }

  function postJson(url, payload, token) {
    const headers = { "Content-Type": "application/json" }
    if (token) headers.Authorization = "Bearer " + token
    return post(url, { body: JSON.stringify(payload), headers })
  }

  async function deliver(target, event) {
    const message = event.title + "\n\n" + event.message

    if (target.service === "discord") {
      await postJson(target.url, {
        username: "sovBalance",
        embeds: [{
          title: event.title,
          description: event.message,
          color: 0xe11d48,
          timestamp: event.at,
          footer: { text: "sovBalance cold storage canary" }
        }]
      })
      return
    }

    if (target.service === "slack") {
      await postJson(target.url, { text: "*" + event.title + "*\n" + event.message })
      return
    }

    if (target.service === "ntfy") {
      const headers = {
        "Content-Type": "text/plain; charset=utf-8",
        Title: event.title.replace(/[^\x20-\x7e]/g, ""),
        Priority: "urgent",
        Tags: "rotating_light"
      }
      if (target.token) headers.Authorization = "Bearer " + target.token
      await post(target.url, { body: message, headers })
      return
    }

    if (target.service === "telegram") {
      await postJson("https://api.telegram.org/bot" + target.token + "/sendMessage", {
        chat_id: target.chatId,
        text: message,
        disable_web_page_preview: true
      })
      return
    }

    if (target.service === "gotify") {
      const base = target.url.replace(/\/+$/, "")
      await postJson(base + "/message?token=" + encodeURIComponent(target.token), {
        title: event.title,
        message: event.message,
        priority: 8
      })
      return
    }

    await postJson(target.url, {
      event: event.kind || "cold-storage-spend",
      title: event.title,
      message: event.message,
      text: message,
      wallet: event.wallet,
      at: event.at
    }, target.token)
  }

  async function sendTest(input) {
    const result = parseConfig(input, { requireDelivery: true })
    if (result.error) {
      const error = new Error(result.error)
      error.validation = true
      throw error
    }

    await deliver(result.config, {
      kind: "canary-test",
      title: "sovBalance test alert",
      message: "If you can read this, cold storage canary notifications are working.",
      at: new Date(now()).toISOString(),
      wallet: null
    })

    lastError = null
    return { ok: true, service: result.config.service }
  }

  // Compare the latest successful scan with the last one. A drop in a wallet
  // labeled Cold Storage is delivered as an alert; when delivery fails the old
  // baseline is kept so the next scan retries the same alert.
  async function observe(wallet) {
    if (!wallet || wallet.id === undefined || wallet.id === null) {
      return { status: "invalid" }
    }

    const balance = Number(wallet.balance)
    if (!Number.isFinite(balance) || balance < 0) {
      return { status: "invalid" }
    }

    const id = String(wallet.id)
    const at = now()
    const entry = state.wallets[id]
    const identity = walletIdentity(wallet)

    if (!entry || entry.identity !== identity) {
      setBaseline(id, wallet, balance, at)
      persistState()
      return { status: "baseline" }
    }

    const previous = Number(entry.balance)
    const change = balance - previous

    if (!Number.isFinite(previous)) {
      setBaseline(id, wallet, balance, at)
      persistState()
      return { status: "baseline" }
    }

    if (Math.abs(change) <= dustFor(wallet)) {
      return { status: "unchanged" }
    }

    if (change > 0) {
      setBaseline(id, wallet, balance, at)
      persistState()
      return { status: "increase" }
    }

    const amount = previous - balance

    if (wallet.category !== "cold") {
      setBaseline(id, wallet, balance, at)
      persistState()
      return { status: "not-cold" }
    }

    if (!config.enabled) {
      setBaseline(id, wallet, balance, at)
      persistState()
      return { status: "disabled" }
    }

    const asset = assetOf(wallet)
    const name = String(wallet.wallet || "Cold storage wallet")
    const event = {
      kind: "cold-storage-spend",
      title: "Cold storage spend detected",
      message: `Funds moved out of "${name}" (${asset.toUpperCase()}): balance fell from ${formatAmount(asset, previous)} to ${formatAmount(asset, balance)}, so ${formatAmount(asset, amount)} left the wallet.`,
      at: new Date(at).toISOString(),
      wallet: {
        id: wallet.id,
        name,
        asset,
        previousBalance: previous,
        balance,
        amount
      }
    }

    try {
      await deliver(config, event)
    } catch (e) {
      lastError = e.message || "notification failed"
      console.error("Cold storage canary:", lastError)
      return { status: "error", error: lastError }
    }

    setBaseline(id, wallet, balance, at)
    state.lastAlert = {
      at: event.at,
      walletId: wallet.id,
      wallet: name,
      asset,
      amount,
      previousBalance: previous,
      balance
    }
    lastError = null
    persistState()
    console.log(`Cold storage canary: alert sent for wallet "${name}" (${formatAmount(asset, amount)})`)
    return { status: "alerted", alerted: true }
  }

  return {
    snapshot,
    issues,
    wantsScan,
    saveConfig,
    sendTest,
    observe,
    forget,
    seed,
    deliveryConfigured: () => deliveryConfigured(config)
  }
}

module.exports = {
  createCanary,
  parseConfig,
  deliveryConfigured,
  formatAmount,
  SERVICES
}
