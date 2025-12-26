import { Context } from 'koishi'
import { Config } from './config'
import { apply as config } from './plugins/config'

export async function plugins(ctx: Context, parent: Config) {
    type Command = (ctx: Context, config: Config) => PromiseLike<void> | void

    const middlewares: Command[] =
        [config]

    for (const middleware of middlewares) {
        await middleware(ctx, parent)
    }
}
