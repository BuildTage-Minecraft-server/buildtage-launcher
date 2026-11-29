const { shell } = require('electron')

const ALLOWED_PROTOCOLS = new Set(['https:', 'http:'])
const MAX_URL_LENGTH = 2048

function parseExternalUrl(value) {
    if (typeof value !== 'string' || value.length === 0 || value.length > MAX_URL_LENGTH) {
        return null
    }

    let url
    try {
        url = new URL(value)
    } catch {
        return null
    }

    if (!ALLOWED_PROTOCOLS.has(url.protocol) || url.username || url.password) {
        return null
    }

    return url
}

function isSafeExternalUrl(value) {
    return parseExternalUrl(value) !== null
}

async function openExternal(value) {
    const url = parseExternalUrl(value)
    if (!url) {
        console.warn('Blocked an attempt to open a URL that is not http or https')
        return false
    }

    try {
        await shell.openExternal(url.href)
        return true
    } catch (error) {
        console.error('Failed to open external URL:', error.message)
        return false
    }
}

module.exports = { parseExternalUrl, isSafeExternalUrl, openExternal }
