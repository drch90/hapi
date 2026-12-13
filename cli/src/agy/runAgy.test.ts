import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RPC_METHODS } from '@hapi/protocol/rpcMethods'
import type { MessageQueue2 } from '@/utils/MessageQueue2'
import type { AgyMode } from './types'

const mocks = vi.hoisted(() => ({
    loop: vi.fn(),
    bootstrap: vi.fn(),
    existing: vi.fn(),
    listModels: vi.fn(),
    registerHandler: vi.fn(),
    onUserMessage: vi.fn(),
    receiveUserMessage: vi.fn(),
    consumed: vi.fn(),
    sendAgentMessage: vi.fn(),
    onCancelQueuedMessage: vi.fn(),
    cleanup: vi.fn(),
    startPeerMcp: vi.fn(),
    registerLifecycle: vi.fn(),
    markCrash: vi.fn(),
}))

vi.mock('./loop', () => ({ agyLoop: mocks.loop }))
vi.mock('./pty/peerMcp', () => ({ startAgyPeerMcp: mocks.startPeerMcp }))
vi.mock('@/agent/sessionFactory', () => ({ bootstrapSession: mocks.bootstrap, bootstrapExistingSession: mocks.existing }))
vi.mock('@/modules/common/agyModels', () => ({ listAgyModels: mocks.listModels }))
vi.mock('@/agent/runnerLifecycle', () => ({
    createRunnerLifecycle: (options: { onBeforeClose: () => Promise<void> }) => {
        mocks.registerLifecycle(options)
        return {
            registerProcessHandlers: vi.fn(), cleanupAndExit: mocks.cleanup, markCrash: mocks.markCrash, setSessionEndReason: vi.fn(),
        }
    },
    createModeChangeHandler: () => vi.fn(),
}))
vi.mock('@/claude/registerKillSessionHandler', () => ({ registerKillSessionHandler: vi.fn() }))
vi.mock('@/agent/localHandoff', () => ({ registerLocalHandoffHandler: vi.fn() }))

import { runAgy } from './runAgy'

const catalog = [
    { modelId: 'gemini-4-argon-medium' },
    { modelId: 'gemini-4-argon-high' },
    { modelId: 'gemini-4-argon-max' },
    { modelId: 'gpt-oss-120b-medium' },
]

function getConfigHandler() {
    return mocks.registerHandler.mock.calls.find(([method]) => method === RPC_METHODS.SetSessionConfig)![1] as
        (config: { model?: string | null; effort?: string | null }) => Promise<unknown>
}

describe('runAgy model and effort config', () => {
    afterEach(() => {
        expect(mocks.markCrash).not.toHaveBeenCalled()
    })
    beforeEach(() => {
        vi.resetAllMocks()
        mocks.startPeerMcp.mockResolvedValue(null)
        type Delivery = { message: { content: { text: string } }; localId?: string }
        const pending: Delivery[] = []
        let onMessage: ((message: Delivery['message'], localId?: string) => void) | undefined
        // Match ApiSessionClient's existing pre-handler buffering contract.
        mocks.onUserMessage.mockImplementation((handler) => {
            onMessage = handler
            for (const delivery of pending.splice(0)) handler(delivery.message, delivery.localId)
        })
        mocks.receiveUserMessage.mockImplementation((text: string, localId?: string) => {
            const message = { content: { text } }
            if (onMessage) onMessage(message, localId)
            else pending.push({ message, localId })
        })
        const bootstrap = {
            api: {},
            session: {
                onUserMessage: mocks.onUserMessage,
                onCancelQueuedMessage: mocks.onCancelQueuedMessage,
                onRetryQueuedMessage: vi.fn(),
                sendSessionEvent: vi.fn(),
                sendAgentMessage: mocks.sendAgentMessage,
                emitMessagesConsumed: mocks.consumed,
                rpcHandlerManager: { registerHandler: mocks.registerHandler },
            },
        }
        mocks.bootstrap.mockResolvedValue(bootstrap)
        mocks.existing.mockResolvedValue(bootstrap)
        mocks.listModels.mockResolvedValue({ success: true, availableModels: catalog })
    })

    it.each([false, true])('normalizes launch/resume selection (existing=%s)', async (existing) => {
        const bridge = { directory: '/tmp/agy-peer-test', stop: vi.fn() }
        mocks.startPeerMcp.mockResolvedValue(bridge)
        await runAgy({
            model: 'gemini-4-argon-medium', effort: 'high', workingDirectory: '/tmp',
            ...(existing ? { existingSessionId: 'hub-session', resumeSessionId: 'brain-session' } : {}),
        })
        expect(mocks.loop).toHaveBeenCalledWith(expect.objectContaining({
            model: 'gemini-4-argon', effort: 'high', peerMcpDirectory: bridge.directory,
        }))
        expect(mocks.startPeerMcp).toHaveBeenCalledWith(expect.anything(), '/tmp')
        await mocks.registerLifecycle.mock.calls[0]![0].onBeforeClose()
        expect(bridge.stop).toHaveBeenCalledOnce()
        if (!existing) {
            expect(mocks.bootstrap).toHaveBeenCalledWith(expect.objectContaining({ model: 'gemini-4-argon-medium', effort: 'high' }))
        }
    })

    it('closes a pending peer bridge without launching agy after shutdown', async () => {
        const bridge = { directory: '/tmp/agy-peer-test', stop: vi.fn() }
        let finishSetup!: (value: typeof bridge) => void
        mocks.startPeerMcp.mockReturnValue(new Promise(resolve => { finishSetup = resolve }))
        const run = runAgy({ workingDirectory: '/tmp' })
        await vi.waitFor(() => expect(mocks.startPeerMcp).toHaveBeenCalledOnce())
        const close = mocks.registerLifecycle.mock.calls[0]![0].onBeforeClose()
        finishSetup(bridge)
        await Promise.all([run, close])
        expect(bridge.stop).toHaveBeenCalledOnce()
        expect(mocks.loop).not.toHaveBeenCalled()
    })

    it('opens the native session and reports a peer MCP startup failure', async () => {
        mocks.startPeerMcp.mockRejectedValue(new Error('could not listen'))
        await runAgy({ workingDirectory: '/tmp' })
        const { session } = await mocks.bootstrap.mock.results[0]!.value
        expect(session.sendSessionEvent).toHaveBeenCalledWith({
            type: 'error', message: expect.stringContaining('could not listen'),
        })
        expect(mocks.loop).toHaveBeenCalledWith(expect.objectContaining({ peerMcpDirectory: undefined }))
    })

    it.each([false, true])('bootstraps before a slow catalog, buffers early input, and orders RPC after initialization (existing=%s)', async (existing) => {
        let resolveCatalog!: (response: { success: true; availableModels: typeof catalog }) => void
        mocks.listModels.mockReturnValueOnce(new Promise((resolve) => { resolveCatalog = resolve }))
        let rpcApplied = false
        let rpc: Promise<unknown>
        mocks.loop.mockImplementation(async ({ messageQueue }: { messageQueue: MessageQueue2<AgyMode> }) => {
            expect((await messageQueue.waitForMessagesAndGetAsString())?.mode)
                .toMatchObject({ model: 'gemini-4-argon', effort: 'high' })
            await rpc
            mocks.receiveUserMessage('after config', 'second')
            expect((await messageQueue.waitForMessagesAndGetAsString())?.mode)
                .toMatchObject({ model: 'gemini-4-argon', effort: 'max' })
        })

        const running = runAgy({
            model: 'gemini-4-argon-medium', effort: 'high', workingDirectory: '/tmp',
            ...(existing ? { existingSessionId: 'hub-session', resumeSessionId: 'brain-session' } : {}),
        })
        await vi.waitFor(() => expect(mocks.listModels).toHaveBeenCalledOnce())
        expect(existing ? mocks.existing : mocks.bootstrap).toHaveBeenCalledOnce()
        expect(mocks.loop).not.toHaveBeenCalled()
        expect(mocks.onUserMessage).not.toHaveBeenCalled()
        mocks.receiveUserMessage('early prompt', 'first')
        rpc = getConfigHandler()({ effort: 'max' }).then((result) => {
            rpcApplied = true
            return result
        })
        await Promise.resolve()
        expect(rpcApplied).toBe(false)
        expect(mocks.listModels).toHaveBeenCalledOnce()

        resolveCatalog({ success: true, availableModels: catalog })
        await running
        await expect(rpc).resolves.toEqual({ applied: { model: 'gemini-4-argon', effort: 'max' } })
        expect(mocks.cleanup).toHaveBeenCalledOnce()
    })

    it.each([undefined, 'auto', 'default'])('does not probe the catalog for default model %s', async (model) => {
        await runAgy({ model, effort: 'high', workingDirectory: '/tmp' })
        expect(mocks.listModels).not.toHaveBeenCalled()
        expect(mocks.loop).toHaveBeenCalledWith(expect.objectContaining({ model: undefined, effort: 'high' }))
    })

    it('queues the first message with the permission mode the session was spawned with', async () => {
        mocks.loop.mockImplementation(async ({ messageQueue }: { messageQueue: MessageQueue2<AgyMode> }) => {
            const send = mocks.onUserMessage.mock.calls[0]![0]
            send({ content: { text: 'plan this' } }, 'first')
            expect((await messageQueue.waitForMessagesAndGetAsString())?.mode)
                .toMatchObject({ permissionMode: 'plan' })
        })
        await runAgy({ permissionMode: 'plan', workingDirectory: '/tmp' })
        expect(mocks.loop).toHaveBeenCalledWith(expect.objectContaining({ permissionMode: 'plan' }))
    })

    it('cleans up a bootstrapped session if catalog initialization rejects', async () => {
        mocks.listModels.mockRejectedValueOnce(new Error('catalog unavailable'))
        await runAgy({ model: 'gemini-4-argon-medium', workingDirectory: '/tmp' })
        expect(mocks.bootstrap).toHaveBeenCalledOnce()
        expect(mocks.loop).not.toHaveBeenCalled()
        expect(mocks.cleanup).toHaveBeenCalledOnce()
        expect(mocks.markCrash).toHaveBeenCalledWith(expect.objectContaining({ message: 'catalog unavailable' }))
        mocks.markCrash.mockClear()
    })

    it('applies RPC effort, acknowledges normalization, and preserves earlier queue snapshots', async () => {
        mocks.loop.mockImplementation(async ({ messageQueue }: { messageQueue: MessageQueue2<AgyMode> }) => {
            const send = mocks.onUserMessage.mock.calls[0]![0]
            const handler = getConfigHandler()
            send({ content: { text: 'before' } }, 'first')
            await expect(handler({ effort: 'max' })).resolves.toEqual({
                applied: { model: 'gemini-4-argon', effort: 'max' },
            })
            send({ content: { text: 'after' } }, 'second')
            expect((await messageQueue.waitForMessagesAndGetAsString())?.mode)
                .toMatchObject({ model: 'gemini-4-argon', effort: 'medium' })
            expect((await messageQueue.waitForMessagesAndGetAsString())?.mode)
                .toMatchObject({ model: 'gemini-4-argon', effort: 'max' })

            await expect(handler({ model: 'gemini-4-argon-high' })).resolves.toEqual({
                applied: { model: 'gemini-4-argon', effort: 'high' },
            })
            await expect(handler({ model: 'gemini-4-argon-high', effort: null })).resolves.toEqual({
                applied: { model: 'gemini-4-argon', effort: null },
            })
            await expect(handler({ model: 'gpt-oss-120b-medium' })).resolves.toEqual({
                applied: { model: 'gpt-oss-120b-medium', effort: null },
            })
        })
        await runAgy({ model: 'gemini-4-argon-medium', workingDirectory: '/tmp' })
        expect(mocks.cleanup).toHaveBeenCalledOnce()
    })

    it('rejects an invalid RPC effort before changing runtime state', async () => {
        mocks.loop.mockImplementation(async ({ messageQueue }: { messageQueue: MessageQueue2<AgyMode> }) => {
            await expect(getConfigHandler()({ model: 'gpt-oss-120b-medium', effort: 'extreme' }))
                .rejects.toThrow('Invalid Antigravity effort')
            mocks.onUserMessage.mock.calls[0]![0]({ content: { text: 'still original' } }, 'first')
            expect((await messageQueue.waitForMessagesAndGetAsString())?.mode)
                .toMatchObject({ model: 'gemini-4-argon', effort: 'medium' })
        })
        await runAgy({ model: 'gemini-4-argon-medium', workingDirectory: '/tmp' })
    })

    it('honors explicit steer intent and formats attachments while ordinary sends stay queued', async () => {
        const steer = vi.fn(async () => ({ steered: true }))
        mocks.loop.mockImplementation(async ({ messageQueue, onSessionReady }) => {
            onSessionReady({ setPermissionMode: vi.fn(), setModel: vi.fn(), setEffort: vi.fn(), pushKeepAlive: vi.fn(), steerQueuedMessage: steer })
            const send = mocks.onUserMessage.mock.calls[0]![0]
            send({ content: { text: 'ordinary' }, meta: { deliveryMode: 'queue' } }, 'queued')
            send({ content: { text: 'follow this', attachments: [{ path: '/tmp/input.txt' }] }, meta: { deliveryMode: 'steer' } }, 'guide')
            expect(steer).toHaveBeenCalledExactlyOnceWith('guide')
            expect(messageQueue.peekByLocalId('guide')?.message).toBe('@/tmp/input.txt\n\nfollow this')
            expect(messageQueue.peekByLocalId('queued')?.message).toBe('ordinary')
        })
        await runAgy({ workingDirectory: '/tmp' })
    })

    it('isolates commands from neighboring prompts and never steers a command into an active turn', async () => {
        const steer = vi.fn(async () => ({ steered: true }))
        mocks.loop.mockImplementation(async ({ messageQueue, onSessionReady }) => {
            onSessionReady({ setPermissionMode: vi.fn(), setModel: vi.fn(), setEffort: vi.fn(), pushKeepAlive: vi.fn(), steerQueuedMessage: steer })
            const send = mocks.onUserMessage.mock.calls[0]![0]
            send({ content: { text: 'before' } }, 'before')
            send({ content: { text: '/usage', attachments: [{ path: '/tmp/input.txt' }] }, meta: { deliveryMode: 'steer' } }, 'usage')
            send({ content: { text: 'after' } }, 'after')
            expect((await messageQueue.waitForMessagesAndGetAsString())?.message).toBe('before')
            expect(await messageQueue.waitForMessagesAndGetAsString()).toMatchObject({ message: '/usage', isolate: true })
            expect((await messageQueue.waitForMessagesAndGetAsString())?.message).toBe('after')
            expect(steer).not.toHaveBeenCalled()
        })
        await runAgy({ workingDirectory: '/tmp' })
    })

    it('applies a configuration command before later input while preserving earlier snapshots and images', async () => {
        mocks.loop.mockImplementation(async ({ messageQueue }) => {
            const send = mocks.onUserMessage.mock.calls[0]![0]
            send({ content: { text: 'before' } }, 'before')
            send({ content: { text: '/effort max' } }, 'effort')
            send({ content: { text: 'after', attachments: [
                { id: 'shot', filename: 'shot.png', mimeType: 'image/png', size: 12, path: '/uploads/shot.png' },
            ] } }, 'after')
            expect(await messageQueue.waitForMessagesAndGetAsString()).toMatchObject({ message: 'before', mode: { effort: 'medium' } })
            expect(await messageQueue.waitForMessagesAndGetAsString()).toMatchObject({
                message: '@/uploads/shot.png\n\nafter',
                mode: { effort: 'max', imageAttachments: [{ path: '/uploads/shot.png', mimeType: 'image/png', filename: 'shot.png' }] },
            })
            expect(mocks.consumed).toHaveBeenCalledWith(['effort'], { clearQueuedThinkingGrace: true })
            expect(mocks.sendAgentMessage).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('effort: max') }))
        })
        await runAgy({ model: 'gemini-4-argon-medium', workingDirectory: '/tmp' })
    })

    it('sends /plan task as an isolated native Plan prompt with its image', async () => {
        mocks.loop.mockImplementation(async ({ messageQueue }) => {
            mocks.onUserMessage.mock.calls[0]![0]({ content: { text: '/plan research the API', attachments: [
                { id: 'diagram', filename: 'diagram.webp', mimeType: 'image/webp', size: 20, path: '/uploads/diagram.webp' },
            ] } }, 'plan')
            expect(await messageQueue.waitForMessagesAndGetAsString()).toMatchObject({
                message: '@/uploads/diagram.webp\n\nresearch the API', isolate: true,
                mode: { permissionMode: 'plan', imageAttachments: [{ path: '/uploads/diagram.webp', mimeType: 'image/webp', filename: 'diagram.webp' }] },
            })
            expect(mocks.consumed).not.toHaveBeenCalled()
        })
        await runAgy({ workingDirectory: '/tmp' })
    })

    it('keeps slash-prefixed Plan tasks out of both HAPI and native command dispatch', async () => {
        mocks.loop.mockImplementation(async ({ messageQueue }) => {
            mocks.onUserMessage.mock.calls[0]![0]({ content: { text: '/plan /clear' } }, 'plan')
            const batch = await messageQueue.waitForMessagesAndGetAsString()
            expect(batch?.mode.permissionMode).toBe('plan')
            expect(batch?.message).toContain('/clear')
            expect(batch?.message).not.toMatch(/^\s*\//)
        })
        await runAgy({ workingDirectory: '/tmp' })
    })

    it('allows cancelling input waiting behind a slow config command', async () => {
        let release!: () => void
        const blocked = new Promise<void>(resolve => { release = resolve })
        mocks.loop.mockImplementation(async ({ messageQueue }) => {
            mocks.listModels.mockImplementationOnce(async () => { await blocked; return { success: true, availableModels: catalog } })
            const send = mocks.onUserMessage.mock.calls[0]![0]
            send({ content: { text: '/effort max' } }, 'effort')
            send({ content: { text: 'cancel this' } }, 'later')
            expect(mocks.onCancelQueuedMessage.mock.calls[0]![0]('later')).toBe(true)
            release()
            await vi.waitFor(() => expect(mocks.consumed).toHaveBeenCalledWith(['effort'], { clearQueuedThinkingGrace: true }))
            expect(messageQueue.size()).toBe(0)
        })
        await runAgy({ model: 'gemini-4-argon-medium', workingDirectory: '/tmp' })
    })

    it('preserves in-flight cancel results from a batch awaiting native receipt', async () => {
        mocks.loop.mockImplementation(async ({ messageQueue }: { messageQueue: MessageQueue2<AgyMode> }) => {
            mocks.onUserMessage.mock.calls[0]![0]({ content: { text: 'native input' } }, 'one')
            const batch = await messageQueue.waitForDeferredBatch()
            expect(mocks.onCancelQueuedMessage.mock.calls[0]![0]('one')).toBe('in-flight')
            expect(mocks.consumed).not.toHaveBeenCalled()
            messageQueue.releaseBatch(batch!)
            expect(mocks.onCancelQueuedMessage.mock.calls[0]![0]('one')).toBe(false)
        })
        await runAgy({ workingDirectory: '/tmp' })
    })

    it('keeps @path refs in queued message text for stream-json/restore while carrying inline imageAttachments in mode', async () => {
        mocks.loop.mockImplementation(async ({ messageQueue }: { messageQueue: MessageQueue2<AgyMode> }) => {
            const send = mocks.onUserMessage.mock.calls[0]![0]
            send({
                content: {
                    text: 'check screenshot',
                    attachments: [
                        { id: '1', filename: 'shot.png', mimeType: 'image/png', size: 12, path: '/uploads/shot.png' },
                        { id: '2', filename: 'notes.txt', mimeType: 'text/plain', size: 8, path: '/uploads/notes.txt' }
                    ]
                }
            }, 'm-captioned')
            send({
                content: {
                    text: '',
                    attachments: [
                        { id: '3', filename: 'only.webp', mimeType: 'image/webp', size: 20, path: '/uploads/only.webp' }
                    ]
                }
            }, 'm-image-only')

            const first = await messageQueue.waitForMessagesAndGetAsString()
            expect(first?.message).toBe('@/uploads/shot.png @/uploads/notes.txt\n\ncheck screenshot')
            expect(first?.mode.imageAttachments).toEqual([
                { path: '/uploads/shot.png', mimeType: 'image/png', filename: 'shot.png' }
            ])

            const second = await messageQueue.waitForMessagesAndGetAsString()
            expect(second?.message).toBe('@/uploads/only.webp')
            expect(second?.mode.imageAttachments).toEqual([
                { path: '/uploads/only.webp', mimeType: 'image/webp', filename: 'only.webp' }
            ])
        })
        await runAgy({ model: 'gemini-4-argon-medium', workingDirectory: '/tmp' })
    })
})
