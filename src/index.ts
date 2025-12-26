import { Context, Logger } from 'koishi'
import { createLogger } from 'koishi-plugin-chatluna/utils/logger'
import { plugins } from './plugins'
import { Config } from './config'
import { McpServerBridge } from './service/mcp'
import type {} from '@koishijs/plugin-server'

export let logger: Logger

export function apply(ctx: Context, config: Config) {
    logger = createLogger(ctx, 'chatluna-mcp-server')

    ctx.inject(['chatluna'], async (ctx) => {
        await plugins(ctx, config)
    })

    ctx.inject(['chatluna', 'server'], async (ctx) => {
        const bridge = new McpServerBridge(ctx, config, logger)
        await bridge.init()
        ctx.effect(() => () => bridge.dispose())
    })
}

export const inject = {
    required: ['chatluna', 'server']
}

export * from './config'
