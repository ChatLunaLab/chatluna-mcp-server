import { createHash } from 'crypto'
import { Schema } from 'koishi'

export interface Config {
    endpointPath: string
    auth: {
        enabled: boolean
        key: string
    }
    toolBlacklist: string[]
    defaultModel: string
    defaultEmbeddings: string
    session: {
        defaultBot?: string
        userId: string
        channelId: string
        guildId: string
        message: string
    }
}

const DEFAULT_AUTH_KEY = (() => {
    const seed = `${process.cwd()}|chatluna-mcp-server`
    const hash = createHash('sha256').update(seed).digest('hex')
    const value = BigInt(`0x${hash}`) % BigInt(36 ** 8)
    return value.toString(36).padStart(8, '0').toUpperCase()
})()

export const Config = Schema.intersect([
    Schema.object({
        endpointPath: Schema.string()
            .description('MCP 服务端路径（例如 /mcp 或 /mcp-foo）')
            .default('/mcp'),
        auth: Schema.object({
            enabled: Schema.boolean()
                .description('是否启用 URL 鉴权（/mcp?key=xxxxxx）')
                .default(true),
            key: Schema.string()
                .description('URL 鉴权密钥（默认固定的八位字母数字）')
                .default(DEFAULT_AUTH_KEY)
        })
    }).description('服务端配置'),

    Schema.object({
        defaultModel: Schema.dynamic('model')
            .description('默认使用的模型（选“无”则使用 ChatLuna 默认模型）')
            .default('无'),
        defaultEmbeddings: Schema.dynamic('embeddings')
            .description('默认使用的向量模型（选“无”则使用 ChatLuna 默认值）')
            .default('无'),
        toolBlacklist: Schema.array(Schema.dynamic('chatluna-tool'))
            .description('不公开到 MCP 的工具')
            .default([
                'built_question',
                'built_user_confirm',
                'built_user_toast',
                'file_read',
                'file_write',
                'file_list',
                'file_grep',
                'file_glob',
                'file_rename',
                'file_multi_rename',
                'file_multi_write',
                'file_update',
                'web_fetcher',
                'web_poster'
            ])
    }).description('工具配置'),

    Schema.object({
        session: Schema.object({
            defaultBot: Schema.string()
                .description('默认 Bot（格式 platform:selfId）')
                .default(''),
            userId: Schema.string().description('默认用户 ID').default(''),
            channelId: Schema.string().description('默认频道 ID').default(''),
            guildId: Schema.string().description('默认群组 ID').default(''),
            message: Schema.string().description('默认消息内容').default('')
        })
    }).description('会话配置')
]) as Schema<Config>

export const name = 'chatluna-mcp-server'
