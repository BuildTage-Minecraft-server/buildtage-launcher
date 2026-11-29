/*
    ____   ____.___    _________       _____  __                                 
\   \ /   /|   |  /   _____/ _____/ ____\/  |___  _  _______ _______   ____  
 \   Y   / |   |  \_____  \ /  _ \   __\\   __\ \/ \/ /\__  \\_  __ \_/ __ \ 
  \     /  |   |  /        (  <_> )  |   |  |  \     /  / __ \|  | \/\  ___/ 
   \___/   |___| /_______  /\____/|__|   |__|   \/\_/  (____  /__|    \___  >
                         \/                                 \/            \/ 
                         
    © 2023-2026 VI Software and contributors.
    Portions © 2017-2026 Daniel D. Scalzi. Licensed under the MIT License.

    License: GNU Affero General Public License v3.0 (AGPL-3.0)
    https://www.gnu.org/licenses/agpl-3.0.en.html

    This program is distributed in the hope that it will be useful, but WITHOUT 
    ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or 
    FITNESS FOR A PARTICULAR PURPOSE. See the license for more details.

    GitHub:  https://github.com/VI-Software
    Website: https://visoftware.dev
*/

const { API_BASE_URL } = require('./apiconstants')
const { LoggerUtil } = require('@visoftware/vis-launcher-core')
const fs = require('fs-extra')
const path = require('path')
const got = require('got')
const crypto = require('crypto')
const { Transform } = require('stream')
const { pipeline } = require('stream/promises')

const logger = LoggerUtil.getLogger('ModStoreManager')

const ALLOWED_DOWNLOAD_HOSTS = new Set(['cdn.modrinth.com', new URL(API_BASE_URL).hostname])
const MAX_MOD_SIZE = 512 * 1024 * 1024
const MAX_SLUG_MATCHES = 5
const SLUG_PATTERN = /^[a-z0-9][a-z0-9_.+-]{2,63}$/
const SLUG_BOUNDARY = /[-_+. ([]/

function encodePathId(value) {
    if (typeof value !== 'string' || value.length === 0 || value.length > 128 || value === '.' || value === '..') {
        throw new Error('Invalid identifier')
    }
    return encodeURIComponent(value)
}

function isSafeJarName(name) {
    return typeof name === 'string'
        && name.length > 4
        && name.length <= 255
        && name === path.basename(name)
        && !/[\\/:*?"<>|\u0000-\u001f]/.test(name)
        && !/[. ]$/.test(name)
        && name.endsWith('.jar')
}

function parseDownloadUrl(value) {
    let url
    try {
        url = new URL(value)
    } catch {
        throw new Error('Invalid download URL')
    }

    if (url.protocol !== 'https:' || url.username || url.password || !ALLOWED_DOWNLOAD_HOSTS.has(url.hostname)) {
        throw new Error('Untrusted download host')
    }

    return url
}

function pickChecksum(hashes) {
    if (hashes && typeof hashes.sha512 === 'string' && /^[a-f0-9]{128}$/i.test(hashes.sha512)) {
        return { algorithm: 'sha512', expected: hashes.sha512.toLowerCase() }
    }
    if (hashes && typeof hashes.sha1 === 'string' && /^[a-f0-9]{40}$/i.test(hashes.sha1)) {
        return { algorithm: 'sha1', expected: hashes.sha1.toLowerCase() }
    }
    throw new Error('Mod file has no usable checksum')
}

async function hashFile(filePath, algorithm) {
    const hash = crypto.createHash(algorithm)
    for await (const chunk of fs.createReadStream(filePath)) {
        hash.update(chunk)
    }
    return hash.digest('hex')
}

function matchFilesBySlug(files, modSlug) {
    const slug = typeof modSlug === 'string' ? modSlug.toLowerCase() : ''
    if (!SLUG_PATTERN.test(slug)) {
        return []
    }

    const matches = files.filter((file) => {
        const name = file.toLowerCase()
        return name.startsWith(slug) && SLUG_BOUNDARY.test(name.charAt(slug.length))
    })

    if (matches.length > MAX_SLUG_MATCHES) {
        logger.warn(`Refusing to remove ${matches.length} files for slug: ${slug}`)
        return []
    }

    return matches
}

class ModStoreManager {
    constructor() {
        this.baseURL = `${API_BASE_URL}/services/mods`
        this.cache = new Map()
        this.cacheTimeout = 3600000 // 1 hour in milliseconds
    }

    /**
     * Get cached data if available and not expired
     * @param {string} key Cache key
     * @returns {any|null} Cached data or null
     */
    _getCache(key) {
        const cached = this.cache.get(key)
        if (cached && Date.now() - cached.timestamp < this.cacheTimeout) {
            return cached.data
        }
        return null
    }

    /**
     * Set cache data
     * @param {string} key Cache key
     * @param {any} data Data to cache
     */
    _setCache(key, data) {
        this.cache.set(key, {
            data,
            timestamp: Date.now()
        })
    }

    /**
     * Make API request with error handling
     * @param {string} endpoint API endpoint
     * @param {object} params Query parameters
     * @returns {Promise<any>} API response data
     */
    async _apiRequest(endpoint, params = {}) {
        const cacheKey = `${endpoint}_${JSON.stringify(params)}`
        const cached = this._getCache(cacheKey)
        
        if (cached) {
            return cached
        }

        try {
            const url = new URL(`${this.baseURL}${endpoint}`)
            Object.keys(params).forEach(key => {
                if (params[key] !== undefined) {
                    url.searchParams.append(key, params[key])
                }
            })
            
            const response = await got(url.toString(), {
                responseType: 'json'
            })
            
            if (response.body.status === 'OK') {
                this._setCache(cacheKey, response.body.data)
                return response.body.data
            } else {
                throw new Error(response.body.error || 'Unknown API error')
            }
        } catch (error) {
            logger.error(`API request failed for ${endpoint}:`, error.message)
            throw error
        }
    }

    /**
     * Search for mods
     * @param {object} options Search options
     * @returns {Promise<object>} Search results
     */
    async searchMods(options = {}) {
        const params = {
            query: options.query || '',
            categories: options.categories ? options.categories.join(',') : undefined,
            versions: options.versions ? options.versions.join(',') : undefined,
            loaders: options.loaders ? options.loaders.join(',') : undefined,
            offset: options.offset || 0,
            limit: options.limit || 20
        }

        // Remove undefined params
        Object.keys(params).forEach(key => params[key] === undefined && delete params[key])

        const results = await this._apiRequest('/search', params)
        
        // Filter out modpacks
        if (results && results.hits) {
            results.hits = results.hits.filter(mod => mod.project_type === 'mod')
        }
        
        return results
    }

    /**
     * Get mod details by ID
     * @param {string} modId Mod ID
     * @returns {Promise<object>} Mod details
     */
    async getModDetails(modId) {
        const mod = await this._apiRequest(`/${encodePathId(modId)}`)
        
        // Ensure we only return mods, not modpacks
        if (mod && mod.project_type !== 'mod') {
            throw new Error('Project is not a mod')
        }
        
        return mod
    }

    /**
     * Get mod versions
     * @param {string} modId Mod ID
     * @param {object} options Filter options
     * @returns {Promise<array>} Mod versions
     */
    async getModVersions(modId, options = {}) {
        const params = {
            loaders: options.loaders ? options.loaders.join(',') : undefined,
            game_versions: options.gameVersions ? options.gameVersions.join(',') : undefined,
            featured: options.featured
        }

        // Remove undefined params
        Object.keys(params).forEach(key => params[key] === undefined && delete params[key])

        return await this._apiRequest(`/${encodePathId(modId)}/versions`, params)
    }

    /**
     * Get version details
     * @param {string} versionId Version ID
     * @returns {Promise<object>} Version details
     */
    async getVersionDetails(versionId) {
        return await this._apiRequest(`/version/${encodePathId(versionId)}`)
    }

    /**
     * Get all categories
     * @returns {Promise<array>} Categories
     */
    async getCategories() {
        return await this._apiRequest('/categories')
    }

    /**
     * Get all loaders
     * @returns {Promise<array>} Loaders
     */
    async getLoaders() {
        return await this._apiRequest('/loaders')
    }

    /**
     * Get all game versions
     * @returns {Promise<array>} Game versions
     */
    async getGameVersions() {
        return await this._apiRequest('/game_versions')
    }

    /**
     * Download and install a mod
     * @param {object} version Version object with file information
     * @param {string} modsDir Path to mods directory
     * @returns {Promise<string>} Path to installed mod file
     */
    async _resolveVersion(version) {
        const versionId = version && version.id
        if (typeof versionId !== 'string') {
            throw new Error('Invalid version identifier')
        }

        let resolved = null
        try {
            resolved = await this.getVersionDetails(versionId)
        } catch (error) {
            logger.warn(`Version lookup failed for ${versionId}:`, error.message)
        }

        if (!resolved || resolved.id !== versionId) {
            const projectId = version.project_id
            const versions = typeof projectId === 'string' ? await this.getModVersions(projectId) : []
            resolved = Array.isArray(versions) ? versions.find(candidate => candidate && candidate.id === versionId) : null
        }

        if (!resolved || !Array.isArray(resolved.files) || resolved.files.length === 0) {
            throw new Error('Version metadata is not available')
        }

        return resolved
    }

    async installMod(version, modsDir) {
        let tempPath = null
        try {
            const trusted = await this._resolveVersion(version)
            const primaryFile = trusted.files.find(f => f && f.primary) || trusted.files[0]
            if (!primaryFile) {
                throw new Error('No file available for download')
            }

            if (!isSafeJarName(primaryFile.filename)) {
                throw new Error('Invalid mod filename')
            }
            const downloadUrl = parseDownloadUrl(primaryFile.url)
            const { algorithm, expected } = pickChecksum(primaryFile.hashes)

            await fs.ensureDir(modsDir)
            const resolvedDir = path.resolve(modsDir)
            const filePath = path.resolve(resolvedDir, primaryFile.filename)
            if (path.dirname(filePath) !== resolvedDir) {
                throw new Error('Path traversal blocked')
            }

            if (await fs.pathExists(filePath) && await hashFile(filePath, algorithm) === expected) {
                return filePath
            }

            tempPath = `${filePath}.${crypto.randomBytes(6).toString('hex')}.part`
            const hash = crypto.createHash(algorithm)
            let received = 0
            const meter = new Transform({
                transform(chunk, encoding, callback) {
                    received += chunk.length
                    if (received > MAX_MOD_SIZE) {
                        callback(new Error('Mod file is too large'))
                        return
                    }
                    hash.update(chunk)
                    callback(null, chunk)
                }
            })

            await pipeline(
                got.stream(downloadUrl.href, {
                    timeout: { connect: 15000, socket: 60000 },
                    hooks: {
                        beforeRedirect: [
                            (options) => {
                                parseDownloadUrl(options.url.href)
                            }
                        ]
                    }
                }),
                meter,
                fs.createWriteStream(tempPath)
            )

            if (hash.digest('hex') !== expected) {
                throw new Error('Downloaded file failed the integrity check')
            }

            await fs.move(tempPath, filePath, { overwrite: true })
            tempPath = null
            return filePath
        } catch (error) {
            if (tempPath) {
                await fs.remove(tempPath).catch(() => {})
            }
            logger.error('Failed to install mod:', error.message)
            throw error
        }
    }

    /**
     * Remove a mod from the mods directory by searching for files matching the mod slug
     * @param {string} modSlug Mod slug/identifier
     * @param {string} modsDir Path to mods directory
     * @returns {Promise<number>} Number of files removed
     */
    async removeMod(modSlug, modsDir, filesToRemove) {
        try {
            if (!await fs.pathExists(modsDir)) {
                logger.warn(`Mods directory does not exist: ${modsDir}`)
                return 0
            }

            const files = (await fs.readdir(modsDir)).filter(file => file.endsWith('.jar'))
            let targets

            if (Array.isArray(filesToRemove) && filesToRemove.length > 0) {
                const requested = new Set(filesToRemove.filter(name => typeof name === 'string').map(name => name.toLowerCase()))
                targets = files.filter(file => requested.has(file.toLowerCase()))
            } else {
                targets = matchFilesBySlug(files, modSlug)
            }

            for (const file of targets) {
                await fs.remove(path.join(modsDir, file))
            }

            if (targets.length === 0) {
                logger.warn(`No files found matching mod slug: ${modSlug}`)
            }

            return targets.length
        } catch (error) {
            logger.error('Failed to remove mod:', error.message)
            throw error
        }
    }

    /**
     * Detect loader type from server/instance
     * @param {object} server Server object from distribution
     * @returns {string|null} Loader type (fabric, forge, neoforge) or null
     */
    detectLoader(server) {
        if (!server) {
            return null
        }

        // Handle both wrapped and raw server objects
        const serverData = server.rawServer || server
        
        if (!serverData || !serverData.modules) {
            return null
        }

        for (const module of serverData.modules) {
            if (!module || !module.id) {
                continue
            }
            
            const id = module.id.toLowerCase()
            
            if (id.includes('fabric')) {
                return 'fabric'
            } else if (id.includes('neoforge')) {
                return 'neoforge'
            } else if (id.includes('forge')) {
                return 'forge'
            }
        }

        return null
    }

    /**
     * Detect game version from server/instance
     * @param {object} server Server object from distribution
     * @returns {string|null} Game version or null
     */
    detectGameVersion(server) {
        if (!server) {
            return null
        }

        const serverData = server.rawServer || server

        if (serverData.minecraftVersion) {
            return serverData.minecraftVersion
        }

        if (serverData.modules) {
            for (const module of serverData.modules) {
                if (!module || !module.id) {
                    continue
                }
                
                if (module.type === 'Version' || module.id.toLowerCase().includes('minecraft')) {
                    const versionMatch = module.id.match(/(\d+\.\d+(?:\.\d+)?)/)
                    if (versionMatch) {
                        return versionMatch[1]
                    }
                }
            }
        }

        return null
    }
}

module.exports = new ModStoreManager()