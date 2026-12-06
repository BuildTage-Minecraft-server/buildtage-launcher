const fs = require('fs-extra')
const path = require('path')
const got = require('got')
const { LoggerUtil } = require('@visoftware/vis-launcher-core')

const ConfigManager = require('./configmanager')
const { DistroAPI } = require('./distromanager')
const { CDN_URL, CDN_MIRROR_URLS, DISTRO_AUTH_HEADERS } = require('./apiconstants')

const logger = LoggerUtil.getLogger('CdnFailover')

const INDEX_TIMEOUT_MS = 10000
const SELECTION_TTL_MS = 5 * 60 * 1000
const DISTRO_FILE = 'distribution.json'
const SELECTION_FILE = 'cdn-origin.json'

const indexUrl = new URL(CDN_URL)
const primaryOrigin = indexUrl.origin

let selection = null
let pending = null

function toOrigin(value) {
    try {
        return new URL(value).origin
    } catch {
        return null
    }
}

function knownOrigins() {
    const mirrors = (CDN_MIRROR_URLS || []).map(toOrigin).filter(Boolean)
    return [...new Set([primaryOrigin, ...mirrors])]
}

function headersFor(origin) {
    return origin === primaryOrigin ? DISTRO_AUTH_HEADERS : {}
}

function isActive() {
    return !DistroAPI.isDevMode() && knownOrigins().length > 1
}

function distroPath() {
    if (typeof DistroAPI.distroPath === 'string') {
        return DistroAPI.distroPath
    }
    return path.join(ConfigManager.getLauncherDirectory(), DISTRO_FILE)
}

function selectionPath() {
    return path.join(ConfigManager.getLauncherDirectory(), SELECTION_FILE)
}

function rewriteOrigins(node, target, origins) {
    if (typeof node === 'string') {
        for (const origin of origins) {
            if (origin !== target && (node === origin || node.startsWith(`${origin}/`))) {
                return target + node.slice(origin.length)
            }
        }
        return node
    }
    if (Array.isArray(node)) {
        return node.map(item => rewriteOrigins(item, target, origins))
    }
    if (node != null && typeof node === 'object') {
        const result = {}
        for (const key of Object.keys(node)) {
            result[key] = rewriteOrigins(node[key], target, origins)
        }
        return result
    }
    return node
}

async function fetchIndex(origin) {
    const started = Date.now()
    const res = await got(`${origin}${indexUrl.pathname}`, {
        headers: headersFor(origin),
        timeout: { request: INDEX_TIMEOUT_MS },
        retry: 0,
        responseType: 'json'
    })
    if (res.body == null || !Array.isArray(res.body.servers)) {
        throw new Error('Malformed distribution index')
    }
    logger.info(`Distribution index received from ${origin} in ${Date.now() - started} ms`)
    return res.body
}

async function writeDistro(distribution) {
    await fs.outputFile(distroPath(), JSON.stringify(distribution, null, 2))
}

async function readStoredSelection() {
    try {
        const stored = await fs.readJson(selectionPath())
        const fresh = stored != null && Date.now() - stored.time < SELECTION_TTL_MS
        if (fresh && knownOrigins().includes(stored.origin)) {
            return { origin: stored.origin, index: null, time: stored.time }
        }
    } catch {
        void 0
    }
    return null
}

async function storeSelection(result) {
    try {
        await fs.outputJson(selectionPath(), { origin: result.origin, time: result.time })
    } catch {
        void 0
    }
}

async function selectOrigin() {
    for (const origin of knownOrigins()) {
        try {
            const index = await fetchIndex(origin)
            const result = { origin, index, time: Date.now() }
            await storeSelection(result)
            return result
        } catch (err) {
            logger.warn(`${origin} did not deliver the distribution index: ${err.message}`)
        }
    }
    logger.warn('No CDN origin delivered the distribution index')
    return null
}

function resolveSelection(force) {
    if (!force && selection != null && Date.now() - selection.time < SELECTION_TTL_MS) {
        return Promise.resolve(selection)
    }
    if (pending == null) {
        pending = (force ? Promise.resolve(null) : readStoredSelection())
            .then(stored => stored != null ? stored : selectOrigin())
            .then(result => {
                selection = result
                return result
            })
            .finally(() => {
                pending = null
            })
    }
    return pending
}

function pointDistroAt(origin) {
    if (typeof DistroAPI.remoteUrl === 'string') {
        DistroAPI.remoteUrl = `${origin}${indexUrl.pathname}`
    } else if (origin !== primaryOrigin) {
        logger.warn('DistributionAPI does not expose remoteUrl, the index will still be requested from the primary origin')
    }
}

async function prepareIndex() {
    if (!isActive()) {
        return false
    }
    try {
        const result = await resolveSelection(true)
        if (result == null) {
            return false
        }
        pointDistroAt(result.origin)
        if (result.origin === primaryOrigin || result.index == null) {
            return false
        }
        await writeDistro(rewriteOrigins(result.index, result.origin, knownOrigins()))
        logger.info(`Distribution index refreshed from ${result.origin}`)
        return true
    } catch (err) {
        logger.warn('Unable to refresh the distribution index from a mirror', err)
        return false
    }
}

async function routeDownloads() {
    if (!isActive()) {
        return false
    }
    const file = distroPath()
    if (!await fs.pathExists(file)) {
        return false
    }
    const result = await resolveSelection(false)
    if (result == null) {
        logger.warn('No CDN origin is reachable')
        return false
    }
    const distribution = await fs.readJson(file)
    const rewritten = rewriteOrigins(distribution, result.origin, knownOrigins())
    if (JSON.stringify(rewritten) !== JSON.stringify(distribution)) {
        await writeDistro(rewritten)
        logger.info(`Downloads are routed through ${result.origin}`)
    }
    return true
}

function routeUrl(value) {
    if (!isActive() || selection == null || typeof value !== 'string') {
        return value
    }
    return rewriteOrigins(value, selection.origin, knownOrigins())
}

async function resolveUpdateFeed() {
    if (!isActive()) {
        return null
    }
    try {
        const result = await resolveSelection(false)
        if (result == null || result.origin === primaryOrigin) {
            return null
        }
        return { provider: 'generic', url: `${result.origin}/launcher/` }
    } catch (err) {
        logger.warn('Unable to resolve the update feed', err)
        return null
    }
}

module.exports = {
    prepareIndex,
    routeDownloads,
    routeUrl,
    resolveUpdateFeed
}