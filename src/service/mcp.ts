import { Context, Logger, Session } from 'koishi'
import type { Bot } from 'koishi'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import {
    CallToolResult,
    isInitializeRequest
} from '@modelcontextprotocol/sdk/types.js'
import { randomUUID } from 'crypto'
import { StructuredTool } from '@langchain/core/tools'
import { ChatLunaToolRunnable } from 'koishi-plugin-chatluna/llm-core/platform/types'
import { emptyEmbeddings } from 'koishi-plugin-chatluna/llm-core/model/in_memory'
import { ChatLunaChatModel } from 'koishi-plugin-chatluna/llm-core/platform/model'
import { ComputedRef } from '@vue/reactivity'
import { Config } from '../config'
import type { IncomingMessage, ServerResponse } from 'http'
import {
    formatToolOutput,
    getHeaderValue,
    normalizeEndpointPath,
    parseJsonPayload
} from '../utils'
import { isZodSchemaV3 } from '@langchain/core/utils/types'
import type { Event } from '@satorijs/protocol'
import { Embeddings } from '@langchain/core/embeddings'
import { z, ZodType, ZodTypeDef } from 'zod/v3'
import { zodToJsonSchema } from 'zod-to-json-schema'

type ToolEntry = {
    name: string
    description: string
    schema?: ZodType<unknown, ZodTypeDef, unknown>
    tool: StructuredTool
}

type SessionState = {
    server: McpServer
    transport: StreamableHTTPServerTransport
    tools: Map<string, unknown>
}

type SessionPayload = {
    platform?: string
    selfId?: string
    userId?: string
    channelId?: string
    guildId?: string
    message?: string
}

type MetaPayload = {
    session?: SessionPayload | string
    userId?: string
}

type McpKoaContext = {
    method: string
    req: IncomingMessage
    res: ServerResponse
    respond?: boolean
    request?: { body?: unknown }
}

const PLACEHOLDER_TOOL = 'chatluna_placeholder'
const TOOL_META_FIELD = '_meta_chatluna'

export class McpServerBridge {
    private endpointPath: string
    private tools: Map<string, ToolEntry> = new Map()
    private sessions: Map<string, SessionState> = new Map()
    private refreshing = false
    private refreshQueued = false
    private modelCache: Map<
        string,
        ComputedRef<ChatLunaChatModel | undefined>
    > = new Map()

    private embeddingsCache: Map<string, ComputedRef<Embeddings>> = new Map()

    constructor(
        private ctx: Context,
        private config: Config,
        private logger: Logger
    ) {
        this.endpointPath = normalizeEndpointPath(config.endpointPath)
        this.registerRoutes()
        this.bindEvents()
        this.ctx.logger.success('available at %c', this.buildAccessUrl())
    }

    async init() {
        await this.refreshTools()
    }

    async dispose() {
        for (const [sessionId, state] of this.sessions) {
            try {
                await state.transport.close()
            } catch (error) {
                this.logger.warn(
                    `Failed to close MCP transport ${sessionId}`,
                    error
                )
            }
            try {
                await state.server.close()
            } catch (error) {
                this.logger.warn(
                    `Failed to close MCP server ${sessionId}`,
                    error
                )
            }
        }
        this.sessions.clear()
    }

    private bindEvents() {
        this.ctx.on('ready', async () => {
            await this.refreshTools()
        })

        this.ctx.on('chatluna/tool-updated', async () => {
            try {
                await this.refreshTools()
            } catch (error) {}
        })
    }

    private registerRoutes() {
        const isRequestAuthorized = (req: IncomingMessage) => {
            if (!this.config.auth?.enabled) {
                return true
            }
            const url = new URL(req.url ?? '', 'http://localhost')
            const key = url.searchParams.get('key')
            return !!key && key === this.config.auth.key
        }

        const handleSessionRequest = async (koa: McpKoaContext) => {
            const { req, res } = koa
            try {
                if (!isRequestAuthorized(req)) {
                    res.statusCode = 401
                    res.end('Unauthorized')
                    return
                }
                const sessionHeader = req.headers['mcp-session-id']
                const sessionId = Array.isArray(sessionHeader)
                    ? sessionHeader[0]
                    : sessionHeader

                if (!sessionId || !this.sessions.has(sessionId)) {
                    res.statusCode = 400
                    res.end('Invalid or missing session ID')
                    return
                }

                const state = this.sessions.get(sessionId)
                await state.transport.handleRequest(req, res)
            } catch (error) {
                this.logger.warn('Failed to handle MCP request', error)
                if (!res.headersSent) {
                    res.statusCode = 500
                    res.end('Internal server error')
                }
            }
        }

        this.ctx.server.post(this.endpointPath, async (koa: McpKoaContext) => {
            koa.respond = false
            const { req, res } = koa
            try {
                if (!isRequestAuthorized(req)) {
                    res.statusCode = 401
                    res.end('Unauthorized')
                    return
                }
                const sessionHeader = req.headers['mcp-session-id']
                const sessionId = Array.isArray(sessionHeader)
                    ? sessionHeader[0]
                    : sessionHeader
                const parsedBody = koa.request?.body

                if (sessionId && this.sessions.has(sessionId)) {
                    const state = this.sessions.get(sessionId)
                    await state.transport.handleRequest(req, res, parsedBody)
                    return
                }

                if (parsedBody && isInitializeRequest(parsedBody)) {
                    const state = this.createSessionState()
                    await state.server.connect(state.transport)
                    await state.transport.handleRequest(req, res, parsedBody)
                    return
                }

                res.writeHead(400).end(
                    JSON.stringify({
                        jsonrpc: '2.0',
                        error: {
                            code: -32000,
                            message: 'Bad Request: No valid session ID provided'
                        },
                        id: null
                    })
                )
            } catch (error) {
                this.logger.warn('Failed to handle MCP POST request', error)
                if (!res.headersSent) {
                    res.writeHead(500).end(
                        JSON.stringify({
                            jsonrpc: '2.0',
                            error: {
                                code: -32603,
                                message: 'Internal server error'
                            },
                            id: null
                        })
                    )
                }
            }
        })

        this.ctx.server.get(this.endpointPath, async (koa: McpKoaContext) => {
            koa.respond = false
            await handleSessionRequest(koa)
        })

        this.ctx.server.delete(
            this.endpointPath,
            async (koa: McpKoaContext) => {
                koa.respond = false
                await handleSessionRequest(koa)
            }
        )
    }

    private buildAccessUrl() {
        const base = this.ctx.server.selfUrl + this.config.endpointPath
        if (!this.config.auth?.enabled) {
            return base
        }
        const key = this.config.auth.key
        return `${base}?key=${encodeURIComponent(key)}`
    }

    private async refreshTools() {
        if (this.refreshing) {
            this.refreshQueued = true
            return
        }
        this.refreshing = true
        try {
            const nextTools = await this.collectTools()
            this.tools = nextTools
            for (const state of this.sessions.values()) {
                this.syncSessionTools(state)
            }
        } finally {
            this.refreshing = false
            if (this.refreshQueued) {
                this.refreshQueued = false
                await this.refreshTools()
            }
        }
    }

    private async collectTools(): Promise<Map<string, ToolEntry>> {
        const toolNames = this.ctx.chatluna.platform.getTools().value
        const blacklist = new Set(this.config.toolBlacklist ?? [])
        const embeddings = await this.getEmbeddings()
        const nextTools: Map<string, ToolEntry> = new Map()

        for (const name of toolNames) {
            if (blacklist.has(name)) {
                continue
            }
            try {
                const toolCreator = this.ctx.chatluna.platform.getTool(name)
                const tool = toolCreator.createTool({ embeddings })
                nextTools.set(name, {
                    name,
                    description: tool.description ?? '',
                    schema: (<
                        { schema?: ZodType<unknown, ZodTypeDef, unknown> }
                    >tool).schema,
                    tool
                })
            } catch (error) {
                this.logger.warn(
                    `Failed to create ChatLuna tool ${name}`,
                    error
                )
            }
        }

        return nextTools
    }

    private createSessionState(): SessionState {
        const server = new McpServer(
            {
                name: 'chatluna-mcp-server',
                version: '1.0.0'
            },
            {
                capabilities: {
                    logging: {}
                }
            }
        )

        const state: SessionState = {
            server,
            transport: new StreamableHTTPServerTransport({
                sessionIdGenerator: () => randomUUID(),
                onsessioninitialized: (sessionId) => {
                    this.sessions.set(sessionId, state)
                },
                onsessionclosed: (sessionId) => {
                    if (sessionId) {
                        this.sessions.delete(sessionId)
                    }
                }
            }),
            tools: new Map()
        }

        state.transport.onclose = async () => {
            if (state.transport.sessionId) {
                this.sessions.delete(state.transport.sessionId)
            }
        }

        this.registerInitialTools(state)

        return state
    }

    private registerInitialTools(state: SessionState) {
        if (this.tools.size === 0) {
            const placeholder = state.server.registerTool(
                PLACEHOLDER_TOOL,
                {
                    description: 'internal placeholder',
                    inputSchema: this.extendToolSchema()
                },
                async (): Promise<CallToolResult> => ({
                    content: [
                        {
                            type: 'text',
                            text: 'No tools available'
                        }
                    ]
                })
            )
            placeholder.disable()
            state.tools.set(PLACEHOLDER_TOOL, placeholder)
            return
        }

        for (const entry of this.tools.values()) {
            this.registerTool(state, entry)
        }
    }

    private syncSessionTools(state: SessionState) {
        if (this.tools.size === 0) {
            if (!state.tools.has(PLACEHOLDER_TOOL)) {
                const placeholder = state.server.registerTool(
                    PLACEHOLDER_TOOL,
                    {
                        description: 'internal placeholder',
                        inputSchema: this.extendToolSchema()
                    },
                    async (): Promise<CallToolResult> => ({
                        content: [
                            {
                                type: 'text',
                                text: 'No tools available'
                            }
                        ]
                    })
                )
                placeholder.disable()
                state.tools.set(PLACEHOLDER_TOOL, placeholder)
            }
            for (const name of Array.from(state.tools.keys())) {
                if (name !== PLACEHOLDER_TOOL) {
                    const registered = state.tools.get(name) as {
                        remove?: () => void
                    }
                    registered?.remove?.()
                    state.tools.delete(name)
                }
            }
            return
        }

        if (state.tools.has(PLACEHOLDER_TOOL)) {
            const placeholder = state.tools.get(PLACEHOLDER_TOOL) as {
                remove?: () => void
            }
            placeholder?.remove?.()
            state.tools.delete(PLACEHOLDER_TOOL)
        }

        for (const entry of this.tools.values()) {
            if (!state.tools.has(entry.name)) {
                this.registerTool(state, entry)
                continue
            }
            const registered = state.tools.get(entry.name) as {
                update?: (updates: {
                    description?: string
                    paramsSchema?: unknown
                }) => void
            }
            registered?.update?.({
                description: entry.description,
                paramsSchema: this.extendToolSchema(entry.schema)
            })
        }

        for (const name of Array.from(state.tools.keys())) {
            if (!this.tools.has(name)) {
                const registered = state.tools.get(name) as {
                    remove?: () => void
                }
                registered?.remove?.()
                state.tools.delete(name)
            }
        }
    }

    private registerTool(state: SessionState, entry: ToolEntry) {
        const registered = state.server.registerTool(
            entry.name,
            {
                description: entry.description,
                inputSchema: this.extendToolSchema(entry.schema)
            },
            async (argsOrExtra: unknown, extraMaybe?: unknown) => {
                const extra = extraMaybe ?? argsOrExtra
                const args =
                    extraMaybe == null
                        ? {}
                        : (argsOrExtra as Record<string, unknown>)
                return await this.handleToolCall(entry.name, args, extra)
            }
        )

        state.tools.set(entry.name, registered)
    }

    private async handleToolCall(
        toolName: string,
        args: Record<string, unknown>,
        extra: unknown
    ): Promise<CallToolResult> {
        const entry = this.tools.get(toolName)
        if (!entry) {
            return {
                content: [
                    {
                        type: 'text',
                        text: `Tool ${toolName} not available`
                    }
                ],
                isError: true
            }
        }

        try {
            const {
                args: cleanedArgs,
                meta: inputMeta,
                hasMeta: hasInputMeta
            } = this.extractToolInputMeta(args)
            const { payload: extraMeta, hasMeta: hasExtraMeta } =
                this.extractMeta(extra)

            const meta = this.applyMetaDefaults(
                hasExtraMeta ? extraMeta : hasInputMeta ? inputMeta : {}
            )

            const session = this.buildSession(meta.session)

            const model = await this.getModel()
            if (!model) {
                throw new Error('Model not available')
            }

            const runnableConfig: ChatLunaToolRunnable = {
                configurable: {
                    model,
                    session,
                    conversationId: session.guildId ?? session.channelId,
                    userId: meta.userId ?? session.userId
                }
            }

            const result = await entry.tool.invoke(
                cleanedArgs ?? {},
                runnableConfig
            )

            return {
                content: [
                    {
                        type: 'text',
                        text: formatToolOutput(result)
                    }
                ]
            }
        } catch (error) {
            return {
                content: [
                    {
                        type: 'text',
                        text:
                            error instanceof Error
                                ? error.message
                                : String(error)
                    }
                ],
                isError: true
            }
        }
    }

    private extractMeta(extra: unknown): {
        payload: MetaPayload
        hasMeta: boolean
    } {
        const extraObj = extra as {
            _meta?: Record<string, unknown>
            requestInfo?: {
                headers?: Record<string, string | string[] | undefined>
            }
        }
        const metaRoot = (extraObj?._meta ?? null) as Record<
            string,
            unknown
        > | null

        const headers = extraObj?.requestInfo?.headers ?? {}
        const headerSession =
            parseJsonPayload(getHeaderValue(headers, 'x-chatluna-session')) ??
            parseJsonPayload(getHeaderValue(headers, 'x-koishi-session'))

        return this.extractMetaFromRoot(metaRoot, headerSession)
    }

    private extractMetaFromRoot(
        metaRoot: Record<string, unknown> | null,
        headerSession?: Record<string, unknown> | null
    ): { payload: MetaPayload; hasMeta: boolean } {
        const payload: MetaPayload = {}
        const meta = this.normalizeMetaRoot(metaRoot)

        const sessionMeta = parseJsonPayload(meta.session)

        const session =
            (sessionMeta as SessionPayload) ?? (headerSession as SessionPayload)
        if (session) {
            payload.session = session
        }

        if (typeof meta.userId === 'string') {
            payload.userId = meta.userId
        }

        const hasMeta = Object.keys(payload).length > 0

        return { payload, hasMeta }
    }

    private normalizeMetaRoot(
        metaRoot: Record<string, unknown> | null
    ): Record<string, unknown> {
        if (!metaRoot) {
            return {}
        }
        return metaRoot
    }

    private extractToolInputMeta(args: Record<string, unknown>) {
        if (!args || typeof args !== 'object') {
            return { args: {}, meta: {} as MetaPayload, hasMeta: false }
        }
        if (!Object.prototype.hasOwnProperty.call(args, TOOL_META_FIELD)) {
            return { args, meta: {} as MetaPayload, hasMeta: false }
        }

        const cleanedArgs = { ...args }
        const metaContainer = cleanedArgs[TOOL_META_FIELD]
        delete cleanedArgs[TOOL_META_FIELD]

        const metaRoot = parseJsonPayload(metaContainer)

        const { payload, hasMeta } = this.extractMetaFromRoot(metaRoot, null)

        return { args: cleanedArgs, meta: payload, hasMeta }
    }

    private applyMetaDefaults(meta: MetaPayload): MetaPayload {
        const payload: MetaPayload = { ...meta }
        if (!payload.session) {
            payload.session = this.buildDefaultSessionPayload()
            return payload
        }
        if (typeof payload.session === 'string') {
            const parsed = parseJsonPayload(payload.session)
            if (parsed && Object.keys(parsed).length > 0) {
                payload.session = parsed
            } else {
                payload.session = this.buildDefaultSessionPayload()
            }
            return payload
        }
        if (Object.keys(payload.session).length === 0) {
            payload.session = this.buildDefaultSessionPayload()
        }
        return payload
    }

    private buildSession(sessionPayload?: SessionPayload | string): Session {
        const payload: SessionPayload =
            parseJsonPayload(sessionPayload) ??
            (sessionPayload as SessionPayload) ??
            this.buildDefaultSessionPayload()

        const bot = this.resolveBot(payload)
        if (!bot) {
            throw new Error('No bot available for MCP session')
        }

        const event: Partial<Event> = {
            type: 'message'
        }

        if (payload.userId) {
            event.user = { id: payload.userId }
        }
        if (payload.channelId) {
            event.channel = { id: payload.channelId, type: 0 }
        }
        if (payload.guildId) {
            event.guild = { id: payload.guildId }
        }

        const session = bot.session(event) as unknown as Session
        if (payload.message) {
            session.content = payload.message
        }

        return session
    }

    private buildDefaultSessionPayload(): SessionPayload {
        const defaults = this.config.session ?? {
            defaultBot: '',
            userId: '',
            channelId: '',
            guildId: '',
            message: ''
        }
        const botTarget = this.parseBotTarget(defaults.defaultBot)

        return {
            platform: botTarget?.platform,
            selfId: botTarget?.selfId,
            userId: defaults.userId || undefined,
            channelId: defaults.channelId || undefined,
            guildId: defaults.guildId || undefined,
            message: defaults.message || undefined
        }
    }

    private resolveBot(payload: SessionPayload) {
        const fallback = this.parseBotTarget(this.config.session?.defaultBot)
        const targetPlatform = payload.platform ?? fallback?.platform
        const targetSelfId = payload.selfId ?? fallback?.selfId

        const bots = this.getBotList()
        let bot = bots.find(
            (candidate) =>
                (!targetPlatform || candidate.platform === targetPlatform) &&
                (!targetSelfId || candidate.selfId === targetSelfId)
        )

        if (!bot && targetPlatform) {
            bot = bots.find(
                (candidate) => candidate.platform === targetPlatform
            )
        }

        return bot ?? bots[0]
    }

    private getBotList(): Bot[] {
        if (Array.isArray(this.ctx.bots)) {
            return this.ctx.bots as Bot[]
        }
        return Object.values(this.ctx.bots as Record<string, Bot>)
    }

    private parseBotTarget(value?: string) {
        if (!value) {
            return null
        }
        const trimmed = value.trim()
        if (!trimmed) {
            return null
        }
        const parts = trimmed.split(':')
        if (parts.length >= 2) {
            return {
                platform: parts[0],
                selfId: parts.slice(1).join(':')
            }
        }
        return { selfId: trimmed }
    }

    private resolveModelName(override?: string): string | undefined {
        if (override && override !== '无') {
            return override
        }
        if (this.config.defaultModel && this.config.defaultModel !== '无') {
            return this.config.defaultModel
        }
        if (
            this.ctx.chatluna.config.defaultModel &&
            this.ctx.chatluna.config.defaultModel !== '无'
        ) {
            return this.ctx.chatluna.config.defaultModel
        }
        return undefined
    }

    private resolveEmbeddingsName(): string | undefined {
        if (
            this.config.defaultEmbeddings &&
            this.config.defaultEmbeddings !== '无'
        ) {
            return this.config.defaultEmbeddings
        }
        if (
            this.ctx.chatluna.config.defaultEmbeddings &&
            this.ctx.chatluna.config.defaultEmbeddings !== '无'
        ) {
            return this.ctx.chatluna.config.defaultEmbeddings
        }
        return undefined
    }

    private async getModel(override?: string) {
        const modelName = this.resolveModelName(override)
        if (!modelName) {
            return undefined
        }
        const cached = this.modelCache.get(modelName)
        if (cached) {
            return cached.value
        }
        const modelRef = await this.ctx.chatluna.createChatModel(modelName)
        this.modelCache.set(modelName, modelRef)
        return modelRef.value
    }

    private async getEmbeddings() {
        const embeddingsName = this.resolveEmbeddingsName()
        if (!embeddingsName) {
            return emptyEmbeddings
        }
        const cached = this.embeddingsCache.get(embeddingsName)
        if (cached) {
            return cached.value ?? emptyEmbeddings
        }
        const embeddingsRef =
            await this.ctx.chatluna.createEmbeddings(embeddingsName)
        this.embeddingsCache.set(embeddingsName, embeddingsRef)
        return embeddingsRef.value ?? emptyEmbeddings
    }

    private extendToolSchema(schema?: ZodType<unknown, ZodTypeDef, unknown>) {
        const sessionSchema = z
            .object({
                platform: z
                    .string()
                    .optional()
                    .describe('Bot platform name, e.g. "discord".'),
                selfId: z
                    .string()
                    .optional()
                    .describe('Bot self ID on the target platform.'),
                userId: z
                    .string()
                    .optional()
                    .describe('User ID for the tool call session.'),
                channelId: z
                    .string()
                    .optional()
                    .describe('Channel ID for the tool call session.'),
                guildId: z
                    .string()
                    .optional()
                    .describe('Guild ID for the tool call session.'),
                message: z
                    .string()
                    .optional()
                    .describe('Message content injected into the session.')
            })
            .strict()
            .describe('Structured session data for the tool call.')

        const metaSchema = z
            .object({
                session: sessionSchema.describe('Session payload.'),
                userId: z
                    .string()
                    .optional()
                    .describe('User ID override for tool runtime.')
            })
            .strict()
            .optional()
            .describe(
                'Meta payload for ChatLuna tool execution. (If needed the userId/guildId)'
            )

        if (!schema) {
            return z.object({ [TOOL_META_FIELD]: metaSchema })
        }

        if (!isZodSchemaV3(schema)) {
            return schema
        }

        const typeName = (schema as { _def?: { typeName?: string } })._def
            ?.typeName
        if (typeName !== 'ZodObject') {
            return schema
        }

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const objectSchema = schema as z.ZodObject<any>
        const shape =
            typeof objectSchema._def.shape === 'function'
                ? objectSchema._def.shape()
                : objectSchema._def.shape
        const mergedShape = {
            ...shape,
            [TOOL_META_FIELD]: metaSchema
        }

        let merged: z.ZodTypeAny = z.object(mergedShape)
        const unknownKeys = objectSchema._def.unknownKeys
        if (unknownKeys === 'passthrough') {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            merged = (merged as z.ZodObject<any>).passthrough()
        } else if (unknownKeys === 'strict') {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            merged = (merged as z.ZodObject<any>).strict()
        }

        const catchall = objectSchema._def.catchall
        if (catchall) {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            merged = (merged as z.ZodObject<any>).catchall(catchall)
        }

        return merged as ZodType<unknown, ZodTypeDef, unknown>
    }
}
