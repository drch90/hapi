import { describe, expect, it, spyOn } from 'bun:test'
import { Store } from '../store'
import { RpcRegistry } from '../socket/rpcRegistry'
import { SyncEngine } from './syncEngine'
import type { SyncEvent } from '@hapi/protocol/types'
import { RpcGateway } from './rpcGateway'

function createEngine(store = new Store(':memory:')) {
    const io = {
        of: () => ({
            to: () => ({ emit: () => {} })
        })
    }
    const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
    return { store, engine }
}

describe('SyncEngine.steerQueuedMessage', () => {
    it.each([true, false, undefined])('gates Antigravity steering on its native target (%s)', async steeringActive => {
        const { store, engine } = createEngine()
        const steer = spyOn(engine['rpcGateway'], 'steerQueuedMessage').mockResolvedValue({ steered: true })
        try {
            const session = engine.getOrCreateSession('agy-steer',
                { path: '/tmp', host: 'localhost', flavor: 'agy' }, { steeringActive }, 'default')
            const message = store.messages.addMessage(session.id, { text: 'guide' }, 'agy-guide')
            const result = await engine.steerQueuedMessage(session.id, message.id)
            expect(result).toMatchObject(steeringActive
                ? { status: 'steered', localId: 'agy-guide' }
                : { status: 'failed', error: 'No active steerable Antigravity turn' })
            expect(steer).toHaveBeenCalledTimes(steeringActive ? 1 : 0)
            expect(store.messages.lookupQueuedMessage(session.id, message.id).status).toBe('queued')
        } finally { steer.mockRestore(); engine.stop() }
    })

    it('reconciles persisted dispatches after the hub restarts', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('restart-pending', { path: '/tmp/project' }, null, 'default')
        store.messages.addMessage(session.id, 'waiting for receipt', 'pending-steer')
        store.messages.setMessagesDeliveryState(session.id, ['pending-steer'], 'dispatching')
        const { engine } = createEngine(store)
        try {
            expect(store.messages.lookupQueuedMessage(session.id, 'pending-steer').status).toBe('indeterminate')
            expect(store.messages.getImmediateQueuedLocalMessages(session.id)).toEqual([])
        } finally {
            engine.stop()
        }
    })

    it.each(['end', 'expire'] as const)('holds an unconfirmed steer after session %s and accepts a late receipt', (reason) => {
        const { store, engine } = createEngine()
        try {
            const session = engine.getOrCreateSession(
                `steer-${reason}`,
                { path: '/tmp/project', host: 'localhost', flavor: 'claude' },
                { steeringActive: true, controlledByUser: false },
                'default'
            )
            const other = engine.getOrCreateSession('other', { path: '/tmp/other', host: 'localhost' }, null, 'default')
            store.messages.addMessage(session.id, 'waiting for receipt', 'pending-steer')
            store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'ordinary queue' } }, 'queued')
            store.messages.addMessage(session.id, 'already accepted', 'accepted')
            store.messages.addMessage(other.id, 'another session', 'other-steer')
            store.messages.setMessagesDeliveryState(session.id, ['pending-steer', 'accepted'], 'dispatching')
            store.messages.setMessagesDeliveryState(other.id, ['other-steer'], 'dispatching')
            store.recordMessagesConsumed(session.id, ['accepted'], 1_000, 'default')
            const events: SyncEvent[] = []
            engine.subscribe(event => events.push(event))

            if (reason === 'end') {
                engine.handleSessionEnd({ sid: session.id, time: Date.now() })
            } else {
                const cached = engine.getSessionByNamespace(session.id, 'default')!
                cached.active = true
                cached.activeAt = Date.now() - 120_000
                engine['expireInactive']()
            }

            expect(events.filter(event => event.type === 'messages-indeterminate')).toEqual([
                { type: 'messages-indeterminate', sessionId: session.id, localIds: ['pending-steer'], namespace: 'default' }
            ])
            expect(store.messages.lookupQueuedMessage(session.id, 'pending-steer').status).toBe('indeterminate')
            expect(store.messages.getImmediateQueuedLocalMessages(session.id).map(message => message.localId)).toEqual(['queued'])
            expect(store.messages.getUninvokedLocalMessages(other.id)[0]?.deliveryState).toBe('dispatching')

            store.recordMessagesConsumed(session.id, ['pending-steer'], 2_000, 'default')
            const received = store.messages.getAllMessages(session.id).find(message => message.localId === 'pending-steer')
            expect(received?.invokedAt).toBe(2_000)
            expect(received?.deliveryState).toBeUndefined()
        } finally {
            engine.stop()
        }
    })

    it('routes a Claude steer to the CLI without treating dispatch as consumption', async () => {
        const { store, engine } = createEngine()
        const steer = spyOn(engine['rpcGateway'], 'steerQueuedMessage').mockResolvedValue({ steered: true })
        try {
            const session = engine.getOrCreateSession(
                'steer-claude',
                { path: '/tmp/project', host: 'localhost', flavor: 'claude' },
                { steeringActive: true, controlledByUser: false },
                'default'
            )
            const message = store.messages.addMessage(session.id, { text: 'new direction' }, 'claude-local')
            expect(await engine.steerQueuedMessage(session.id, message.id)).toEqual({ status: 'steered', localId: 'claude-local' })
            expect(steer).toHaveBeenCalledWith(session.id, 'claude-local', undefined)
            expect(store.messages.lookupQueuedMessage(session.id, message.id).status).toBe('queued')
        } finally {
            steer.mockRestore()
            engine.stop()
        }
    })

    it.each(['negative reply', 'lost reply'] as const)('returns the consumed row when a %s races native acceptance', async (outcome) => {
        const { store, engine } = createEngine()
        const session = engine.getOrCreateSession(
            'steer-racing-acceptance',
            { path: '/tmp/project', host: 'localhost', flavor: 'opencode' },
            { requests: {}, completedRequests: {}, steeringActive: true }, 'default'
        )
        const message = store.messages.addMessage(session.id, { text: 'correction' }, 'accepted-local')
        const steer = spyOn(RpcGateway.prototype, 'steerQueuedMessage').mockImplementation(async () => {
            store.messages.markMessagesInvoked(session.id, ['accepted-local'], 2_000)
            if (outcome === 'lost reply') throw new Error('operation has timed out')
            return { steered: false, error: 'Message not in queue' }
        })
        try {
            expect(await engine.steerQueuedMessage(session.id, message.id)).toMatchObject({
                status: 'invoked', message: { id: message.id, localId: 'accepted-local', invokedAt: 2_000 }
            })
            expect(steer).toHaveBeenCalledTimes(1)
        } finally {
            steer.mockRestore()
            engine.stop()
        }
    })

    it.each(['opencode', 'claude'] as const)('routes a remote %s correction using its original localId', async (flavor) => {
        const { store, engine } = createEngine()
        const steer = spyOn(RpcGateway.prototype, 'steerQueuedMessage').mockResolvedValue({ steered: true })
        try {
            const session = engine.getOrCreateSession(
                `steer-${flavor}`,
                { path: '/tmp/project', host: 'localhost', flavor },
                { requests: {}, completedRequests: {}, steeringActive: true },
                'default'
            )
            const message = store.messages.addMessage(session.id, { text: 'correction' }, 'original-local')

            expect(await engine.steerQueuedMessage(session.id, message.id)).toEqual({
                status: 'steered', localId: 'original-local'
            })
            expect(steer).toHaveBeenCalledWith(session.id, 'original-local', undefined)
        } finally {
            steer.mockRestore()
            engine.stop()
        }
    })

    it.each(['queued', 'dispatching', 'indeterminate'] as const)('does not infer invocation from a failed RPC while the row is %s', async (state) => {
        const { store, engine } = createEngine()
        const session = engine.getOrCreateSession(
            'steer-unconfirmed',
            { path: '/tmp/project', host: 'localhost', flavor: 'opencode' },
            { requests: {}, completedRequests: {}, steeringActive: true }, 'default'
        )
        const message = store.messages.addMessage(session.id, { text: 'correction' }, 'unconfirmed-local')
        store.messages.setMessagesDeliveryState(session.id, ['unconfirmed-local'], state)
        const steer = spyOn(RpcGateway.prototype, 'steerQueuedMessage').mockRejectedValue(new Error('operation has timed out'))
        try {
            expect(await engine.steerQueuedMessage(session.id, message.id)).toEqual({
                status: 'failed', error: 'operation has timed out', localId: 'unconfirmed-local'
            })
            expect(store.messages.lookupQueuedMessage(session.id, message.id).status).not.toBe('invoked')
        } finally {
            steer.mockRestore()
            engine.stop()
        }
    })

    it('returns the persisted invoked row on a repeated OpenCode steer', async () => {
        const { store, engine } = createEngine()
        const steer = spyOn(RpcGateway.prototype, 'steerQueuedMessage')
        try {
            const session = engine.getOrCreateSession(
                'steer-opencode-invoked',
                { path: '/tmp/project', host: 'localhost', flavor: 'opencode' },
                { requests: {}, completedRequests: {} },
                'default'
            )
            const message = store.messages.addMessage(session.id, { text: 'correction' }, 'original-local')
            store.messages.markMessagesInvoked(session.id, ['original-local'], 2_000)

            expect(await engine.steerQueuedMessage(session.id, 'original-local')).toMatchObject({
                status: 'invoked', message: { id: message.id, localId: 'original-local', invokedAt: 2_000 }
            })
            expect(steer).not.toHaveBeenCalled()
        } finally {
            steer.mockRestore()
            engine.stop()
        }
    })

    it('rejects a locally controlled OpenCode session before invoking the CLI', async () => {
        const { store, engine } = createEngine()
        const steer = spyOn(RpcGateway.prototype, 'steerQueuedMessage')
        try {
            const session = engine.getOrCreateSession(
                'steer-opencode-local',
                { path: '/tmp/project', host: 'localhost', flavor: 'opencode' },
                { requests: {}, completedRequests: {}, controlledByUser: true },
                'default'
            )
            const message = store.messages.addMessage(session.id, { text: 'correction' }, 'original-local')

            expect(await engine.steerQueuedMessage(session.id, message.id)).toEqual({
                status: 'failed', error: 'Steering is only available for remote sessions', localId: null
            })
            expect(steer).not.toHaveBeenCalled()
        } finally {
            steer.mockRestore()
            engine.stop()
        }
    })

    it('rejects every scheduled row, mature ones included, without invoking the CLI', async () => {
        const { store, engine } = createEngine()
        try {
            const session = engine.getOrCreateSession(
                'steer-scheduled',
                { path: '/tmp/project', host: 'localhost', flavor: 'pi' },
                { requests: {}, completedRequests: {} },
                'default'
            )
            // A mature scheduled row: the fire time already passed, but the row
            // is still uninvoked and waiting for the scheduled-FIFO release.
            const message = store.messages.addMessage(
                session.id,
                { text: 'mature scheduled' },
                'mature-local',
                Date.now() - 1_000
            )

            const result = await engine.steerQueuedMessage(session.id, message.id)

            expect(result).toEqual({
                status: 'failed',
                error: 'Scheduled messages cannot be steered',
                localId: 'mature-local'
            })
            // The row must stay queued — untouched by the rejected steer.
            const lookup = store.messages.lookupQueuedMessage(session.id, message.id)
            expect(lookup.status).toBe('queued')
        } finally {
            engine.stop()
        }
    })

    it('rejects Antigravity steering before its native target is ready', async () => {
        const { store, engine } = createEngine()
        const steer = spyOn(RpcGateway.prototype, 'steerQueuedMessage').mockResolvedValue({ steered: true })
        try {
            const session = engine.getOrCreateSession(
                'steer-agy-starting',
                { path: '/tmp/project', host: 'localhost', flavor: 'agy' },
                { requests: {}, completedRequests: {} },
                'default'
            )
            const message = store.messages.addMessage(session.id, { text: 'hi' }, 'local-id')

            const result = await engine.steerQueuedMessage(session.id, message.id)

            expect(result).toEqual({
                status: 'failed',
                error: 'No active steerable Antigravity turn',
                localId: 'local-id'
            })
            expect(steer).not.toHaveBeenCalled()
        } finally {
            steer.mockRestore()
            engine.stop()
        }
    })

    it('rejects unsupported flavors without invoking the CLI', async () => {
        const { store, engine } = createEngine()
        try {
            const session = engine.getOrCreateSession(
                'steer-gemini',
                { path: '/tmp/project', host: 'localhost', flavor: 'gemini' },
                { requests: {}, completedRequests: {} },
                'default'
            )
            const message = store.messages.addMessage(session.id, { text: 'hi' }, 'local-id')

            const result = await engine.steerQueuedMessage(session.id, message.id)

            expect(result).toEqual({
                status: 'failed',
                error: 'Steering is only supported for Antigravity, Claude, Pi, Codex, Cursor ACP, Grok Build, and OpenCode sessions',
                localId: null
            })
        } finally {
            engine.stop()
        }
    })

    it('routes an available OpenCode steer to the CLI without consuming the row prematurely', async () => {
        const { store, engine } = createEngine()
        const steer = spyOn(engine['rpcGateway'], 'steerQueuedMessage').mockResolvedValue({ steered: true })
        try {
            const session = engine.getOrCreateSession('steer-opencode',
                { path: '/tmp/project', host: 'localhost', flavor: 'opencode' },
                { steeringActive: true, controlledByUser: false }, 'default')
            const message = store.messages.addMessage(session.id, { text: 'guidance' }, 'opencode-local')
            expect(await engine.steerQueuedMessage(session.id, message.id)).toEqual({ status: 'steered', localId: 'opencode-local' })
            expect(steer).toHaveBeenCalledWith(session.id, 'opencode-local', undefined)
            expect(store.messages.lookupQueuedMessage(session.id, message.id).status).toBe('queued')
        } finally { steer.mockRestore(); engine.stop() }
    })

    it.each([undefined, false])('rejects OpenCode without a live steer target (%s)', async (steeringActive) => {
        const { store, engine } = createEngine()
        const steer = spyOn(engine['rpcGateway'], 'steerQueuedMessage').mockResolvedValue({ steered: true })
        try {
            const session = engine.getOrCreateSession('old-opencode',
                { path: '/tmp/project', host: 'localhost', flavor: 'opencode' },
                { steeringActive }, 'default')
            const message = store.messages.addMessage(session.id, { text: 'guidance' }, 'opencode-local')
            expect(await engine.steerQueuedMessage(session.id, message.id)).toMatchObject({ status: 'failed', error: 'No active steerable OpenCode turn' })
            expect(steer).not.toHaveBeenCalled()
            expect(store.messages.lookupQueuedMessage(session.id, message.id).status).toBe('queued')
        } finally { steer.mockRestore(); engine.stop() }
    })

    it('reconciles consumed OpenCode input after its steer target goes idle', async () => {
        const { store, engine } = createEngine()
        try {
            const session = engine.getOrCreateSession('idle-opencode',
                { path: '/tmp/project', host: 'localhost', flavor: 'opencode' },
                { steeringActive: false }, 'default')
            const message = store.messages.addMessage(session.id, { text: 'guidance' }, 'opencode-local')
            store.recordMessagesConsumed(session.id, ['opencode-local'], Date.now(), 'default')
            expect(await engine.steerQueuedMessage(session.id, message.id)).toMatchObject({ status: 'invoked', message: { localId: 'opencode-local' } })
        } finally { engine.stop() }
    })
})
