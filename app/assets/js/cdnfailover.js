const fs = require('fs-extra')
const path = require('path')
const got = require('got')
const { LoggerUtil } = require('@visoftware/vis-launcher-core')

const ConfigManager = require('./configmanager')
const { DistroAPI } = require('./distromanager')
const { CDN_URL, CDN_MIRROR_URLS, DISTRO_AUTH_HEADERS } = require('./apiconstants')

const logger = LoggerUtil.getLogger('CdnFailover')

const INDEX_TIMEOUT_MS = 8000
const PROBE_TIMEOUT_MS = 5000
const DISTRO_FILE = 'distribution.json'

const indexUrl = new URL(CDN_URL)
const primaryOrigin = indexUrl.origin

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

async function probe(origin) {
    try {
        const res = await got.head(`${origin}${indexUrl.pathname}`, {
            headers: headersFor(origin),
            timeout: { request: PROBE_TIMEOUT_MS },
            retry: 0,
            throwHttpErrors: false
        })
        return res.statusCode >= 200 && res.statusCode < 300
    } catch (err) {
        logger.warn(`${origin} is unreachable: ${err.code || err.message}`)
        return false
    }
}

async function fetchIndex(origin) {
    const res = await got(`${origin}${indexUrl.pathname}`, {
        headers: headersFor(origin),
        timeout: { request: INDEX_TIMEOUT_MS },
        retry: 0,
        responseType: 'json'
    })
    if (res.body == null || !Array.isArray(res.body.servers)) {
        throw new Error('Malformed distribution index')
    }
    return res.body
}

async function writeDistro(distribution) {
    await fs.outputFile(distroPath(), JSON.stringify(distribution, null, 2))
}

async function findReachableOrigin() {
    for (const origin of knownOrigins()) {
        if (await probe(origin)) {
            return origin
        }
    }
    return null
}

async function prepareIndex() {
    if (!isActive()) {
        return false
    }
    try {
        const origin = await findReachableOrigin()
        if (origin == null || origin === primaryOrigin) {
            return false
        }
        const index = await fetchIndex(origin)
        await writeDistro(rewriteOrigins(index, origin, knownOrigins()))
        logger.info(`Distribution index refreshed from ${origin}`)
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
    const origins = knownOrigins()
    const target = await findReachableOrigin()
    if (target == null) {
        logger.warn('No CDN origin is reachable')
        return false
    }
    const distribution = await fs.readJson(file)
    const rewritten = rewriteOrigins(distribution, target, origins)
    if (JSON.stringify(rewritten) !== JSON.stringify(distribution)) {
        await writeDistro(rewritten)
        logger.info(`Downloads are routed through ${target}`)
    }
    return true
}

async function resolveUpdateFeed() {
    if (!isActive()) {
        return null
    }
    try {
        const origin = await findReachableOrigin()
        if (origin == null || origin === primaryOrigin) {
            return null
        }
        return { provider: 'generic', url: `${origin}/launcher/` }
    } catch (err) {
        logger.warn('Unable to resolve the update feed', err)
        return null
    }
}

module.exports = {
    prepareIndex,
    routeDownloads,
    resolveUpdateFeed
}
