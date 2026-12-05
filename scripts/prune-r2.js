const { execFileSync } = require('child_process')

const bucket = process.env.R2_BUCKET
const endpoint = process.env.R2_ENDPOINT
const current = process.env.VERSION
const prefix = 'launcher/'
const versionPattern = /\d+\.\d+\.\d+(?:-[A-Za-z]+\.\d+)?/
const baseVersionPattern = /^(\d+)\.(\d+)\.0$/

if (!bucket || !endpoint || !current) {
    throw new Error('R2_BUCKET, R2_ENDPOINT and VERSION are required')
}

function channelOf(version) {
    return version.includes('-') ? version.split('-')[1].split('.')[0] : 'latest'
}

function compareBase(a, b) {
    const left = baseVersionPattern.exec(a)
    const right = baseVersionPattern.exec(b)
    return Number(left[1]) - Number(right[1]) || Number(left[2]) - Number(right[2])
}

function aws(args) {
    return execFileSync('aws', [...args, '--endpoint-url', endpoint], {
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024
    })
}

const output = aws(['s3api', 'list-objects-v2', '--bucket', bucket, '--prefix', prefix, '--output', 'json']).trim()
const listing = (output && JSON.parse(output)) || {}
const channel = channelOf(current)

const candidates = (listing.Contents || [])
    .map((object) => {
        const name = object.Key.slice(prefix.length)
        if (!name || name.includes('/') || name.endsWith('.yml')) {
            return null
        }
        const match = versionPattern.exec(name)
        if (match === null || channelOf(match[0]) !== channel) {
            return null
        }
        return { key: object.Key, version: match[0] }
    })
    .filter(Boolean)

const bases = [...new Set(candidates.map((item) => item.version))]
    .concat(current)
    .filter((version) => baseVersionPattern.test(version))
    .sort(compareBase)
const keep = new Set([current, bases[bases.length - 1]])

const stale = candidates.filter((item) => !keep.has(item.version))

for (const item of stale) {
    aws(['s3', 'rm', `s3://${bucket}/${item.key}`])
    console.log(`Deleted ${item.key}`)
}

console.log(`Kept ${[...keep].filter(Boolean).join(', ')} in the ${channel} channel, removed ${stale.length} old file(s)`)
