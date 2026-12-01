const got = require('got')

const ConfigManager = require('./configmanager')
const Lang = require('./langloader')
const { LAUNCH_STATUS_URL } = require('./apiconstants')

const REQUEST_TIMEOUT = 8000
const MSK_TIME_ZONE = 'Europe/Moscow'

let dateFormat
let timeFormat

function ensureFormats() {
    if(dateFormat != null) {
        return
    }
    const locale = Lang.queryJS('landing.dlAsync.dateLocale') || 'ru-RU'
    dateFormat = new Intl.DateTimeFormat(locale, {
        timeZone: MSK_TIME_ZONE,
        day: 'numeric',
        month: 'long'
    })
    timeFormat = new Intl.DateTimeFormat(locale, {
        timeZone: MSK_TIME_ZONE,
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
    })
}

function buildPayload(account) {
    const clientToken = ConfigManager.getClientToken()
    if(account == null || clientToken == null) {
        return {}
    }
    return { username: account.username, accessToken: account.accessToken, clientToken }
}

exports.fetchStatus = async function(account) {
    const body = await got.post(LAUNCH_STATUS_URL, {
        json: buildPayload(account),
        timeout: REQUEST_TIMEOUT,
        retry: 0
    }).json()
    if(body == null || body.code !== 'ok' || !Number.isFinite(body.now)) {
        throw new Error('Unexpected launch status response')
    }
    const opensAt = Number.isFinite(body.opensAt) ? body.opensAt : null
    return {
        open: body.open === true || opensAt == null,
        admin: body.admin === true,
        adminError: body.adminError === true,
        opensAt,
        clockOffset: body.now - Date.now()
    }
}

exports.formatOpensDate = function(opensAt) {
    ensureFormats()
    return dateFormat.format(opensAt)
}

exports.formatOpensTime = function(opensAt) {
    ensureFormats()
    return timeFormat.format(opensAt)
}

exports.splitCountdown = function(remaining) {
    const total = Math.max(0, Math.ceil(remaining / 1000))
    return {
        days: Math.floor(total / 86400),
        hours: Math.floor((total % 86400) / 3600),
        minutes: Math.floor((total % 3600) / 60),
        seconds: total % 60
    }
}
