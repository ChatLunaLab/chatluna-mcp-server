import { Context, Schema } from 'koishi'
import { Config } from '../config'
import { computed, watch } from 'koishi-plugin-chatluna'
import {
    embeddingsSchema,
    modelSchema
} from 'koishi-plugin-chatluna/utils/schema'

export async function apply(ctx: Context, config: Config) {
    modelSchema(ctx)
    embeddingsSchema(ctx)

    const tools = ctx.chatluna.platform.getTools()
    const toolSchema = computed(() => {
        const names = tools.value
        if (names.length === 0) {
            return [Schema.const('无').description('无')]
        }
        return names.map((name) => Schema.const(name).description(name))
    })

    const watcher = watch(
        toolSchema,
        (schemas) => {
            ctx.schema.set('chatluna-tool', Schema.union(schemas))
        },
        { immediate: true }
    )

    ctx.effect(() => () => watcher.stop())
}
