import { getMessageContent } from 'koishi-plugin-chatluna/utils/string'
import { MessageContent } from '@langchain/core/messages'

export function normalizeEndpointPath(path: string): string {
    const trimmed = (path || '').trim()
    if (!trimmed) {
        return '/mcp'
    }
    const withSlash = trimmed.startsWith('/') ? trimmed : `/${trimmed}`
    if (withSlash.length > 1 && withSlash.endsWith('/')) {
        return withSlash.slice(0, -1)
    }
    return withSlash
}

export function getHeaderValue(
    headers: Record<string, string | string[] | undefined>,
    name: string
): string | undefined {
    const key = Object.keys(headers).find(
        (header) => header.toLowerCase() === name.toLowerCase()
    )
    if (!key) {
        return undefined
    }
    const value = headers[key]
    if (Array.isArray(value)) {
        return value[0]
    }
    return value
}

export function parseJsonPayload(
    value: unknown
): Record<string, unknown> | null {
    if (value == null) {
        return null
    }
    if (typeof value === 'object') {
        return value as Record<string, unknown>
    }
    if (typeof value !== 'string') {
        return null
    }
    try {
        return JSON.parse(value) as Record<string, unknown>
    } catch {}
    try {
        const decoded = Buffer.from(value, 'base64').toString('utf-8')
        return JSON.parse(decoded) as Record<string, unknown>
    } catch {}
    return null
}

export function formatToolOutput(output: unknown): string {
    if (output == null) {
        return ''
    }
    if (typeof output === 'string') {
        return output
    }
    if (Array.isArray(output)) {
        return getMessageContent(output as MessageContent)
    }
    if (typeof output === 'object' && 'content' in output) {
        return getMessageContent(
            (output as { content?: MessageContent }).content
        )
    }
    if (typeof output === 'object' && 'text' in output) {
        const text = (output as { text?: unknown }).text
        if (typeof text === 'string') {
            return text
        }
    }
    try {
        return JSON.stringify(output, null, 2)
    } catch {
        return String(output)
    }
}
