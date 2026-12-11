import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgyPtyDriver } from './agyPtyDriver';
import { AgySession } from '../session';
import { MessageQueue2 } from '@/utils/MessageQueue2';
import { RPC_METHODS } from '@hapi/protocol/rpcMethods';
import type { AgentState } from '@/api/types';
import type { AgyMode } from '../types';
import { AgyPeerCatalogError, type AgyPermissionDecision, type AgyProcess } from './nativeProcess';
import type { AgyNativeStep } from './transcript';
import type { AgyTerminalState } from './terminalState';
import { AgyIndeterminateDeliveryError } from './delivery';
import { parseAgyNativeStatus } from './nativeStatus';

const MODE: AgyMode = { permissionMode: 'request-review' };
const ID = '42c2e6b6-efca-4b44-85bb-746e6ef993ad';
const sleep = (ms = 2) => new Promise<void>(resolve => setTimeout(resolve, ms));
const waitFor = (check: () => void) => vi.waitFor(check, { timeout: 3_000, interval: 5 });

function step(index: number, data: Partial<AgyNativeStep> = {}): AgyNativeStep {
    return { index, type: 15, status: 3, terminal: true, failed: false, invalidated: false,
        createdAt: 0, executionId: 'execution', userText: '', interrupting: false, text: '', thinking: '', messageId: '', model: '', error: '', ...data };
}

class MemoryTranscript {
    rows: AgyNativeStep[] = [];
    maxIndex = vi.fn(async () => this.rows.at(-1)?.index ?? -1);
    read = vi.fn(async (from: number) => this.rows.filter(row => row.index >= from).slice(0, 512));
    latestExecutionFailure = vi.fn(async (): Promise<{ executionId: string; lastStepIndex: number } | null> => null);
    close = vi.fn();
    append(data: Partial<AgyNativeStep>) { const row = step(this.rows.length, data); this.rows.push(row); return row.index; }
    update(index: number, data: Partial<AgyNativeStep>) { this.rows[index] = { ...this.rows[index]!, ...data }; }
}

class FakeProcess implements AgyProcess {
    sessionId: string | null;
    model: string | null = 'Native model';
    failure: Error | null = null;
    revision = 1;
    nativeStatus = parseAgyNativeStatus('{"agent_state":"idle"}');
    state: AgyTerminalState = { kind: 'prompt', busy: false, mode: 'default', editor: '', footer: '? for shortcuts', lines: [] };
    readonly inputs: Array<{ text: string; steer: boolean }> = [];
    readonly start = vi.fn(async () => {});
    readonly refreshStatus = vi.fn(async () => {});
    readonly compact = vi.fn(async () => 'Conversation compacted.');
    readonly close = vi.fn(async () => { this.failure = new Error('Native stopped'); });
    readonly waitForChange = async () => sleep();
    readonly setMode = vi.fn(async (mode: AgyMode['permissionMode']) => { this.state.mode = mode === 'auto' || mode === 'plan' ? mode : 'default'; });
    readonly submit = vi.fn(async (text: string, steer: boolean, before: () => Promise<void>) => {
        await before();
        this.inputs.push({ text, steer });
        this.sessionId ??= ID;
        this.state = { ...this.state, busy: true, editor: '' };
    });
    readonly respond = vi.fn(async (_menu: unknown, _decision: AgyPermissionDecision, verify: () => Promise<boolean>) => {
        if (!await verify()) throw new Error('Stale approval');
    });
    readonly answerQuestion = vi.fn(async (_answers: unknown, verify: () => Promise<boolean>) => {
        if (!await verify()) throw new Error('Stale question');
    });
    constructor(id: string | null) { this.sessionId = id; }
}

const cleanup: Array<() => Promise<void>> = [];
function harness(options: { fresh?: boolean; configure?: (native: FakeProcess) => void; transcript?: MemoryTranscript } = {}) {
    let state: AgentState = {};
    const handlers = new Map<string, (data?: any) => any>();
    const client = {
        updateAgentState: vi.fn(fn => { state = fn(state); }),
        setSteerDeliveryState: vi.fn(async () => true), emitSteerIndeterminate: vi.fn(), emitMessagesConsumed: vi.fn(),
        emitSessionReady: vi.fn(), sendAgentMessage: vi.fn(), sendAgySessionMessage: vi.fn(), sendSessionEvent: vi.fn(),
        updateMetadata: vi.fn(), getMetadata: () => ({}), keepAlive: vi.fn(),
        rpcHandlerManager: { registerHandler: vi.fn((name, handler) => handlers.set(name, handler)) },
    };
    const queue = new MessageQueue2<AgyMode>(mode => JSON.stringify(mode));
    const session = new AgySession({ api: {} as never, client: client as never, path: '/tmp', logPath: '/tmp/agy-native-test.log',
        sessionId: options.fresh ? null : ID, messageQueue: queue, onModeChange: () => {}, startedBy: 'runner', permissionMode: 'request-review' });
    const transcript = options.transcript ?? new MemoryTranscript();
    const natives: FakeProcess[] = [];
    const factory = vi.fn((_path: string, _mode: AgyMode, id: string | null) => {
        const native = new FakeProcess(id);
        options.configure?.(native);
        natives.push(native);
        return native;
    });
    const driver = new AgyPtyDriver(session, factory, () => transcript);
    const launched = driver.launch();
    const readyCount = () => client.sendSessionEvent.mock.calls.filter(([event]) => event.type === 'ready').length;
    const acknowledge = (text: string, plan = false) => transcript.append({ type: 14, userText: plan ? `/plan ${text}` : text });
    const finish = (text = 'Done') => { transcript.append({ type: 15, text }); natives.at(-1)!.state.busy = false; };
    cleanup.push(async () => { await driver.kill(); queue.close(); session.stopKeepAlive(); await launched; });
    return { driver, client, session, queue, transcript, natives, factory, handlers, readyCount, acknowledge, finish, state: () => state };
}
afterEach(async () => {
    try { for (const stop of cleanup.splice(0)) await stop(); }
    finally { vi.restoreAllMocks(); }
});

describe('Antigravity native driver', () => {
    it('keeps the same conversation and delivers queued input once if the native MCP menu is unavailable', async () => {
        let first = true;
        const h = harness({ configure(native) {
            if (first) native.start.mockRejectedValueOnce(new AgyPeerCatalogError('MCP menu unavailable'));
            first = false;
        } });
        h.queue.push('continue here', MODE, 'user-input');
        await waitFor(() => expect(h.natives[1]?.inputs).toHaveLength(1));
        expect(h.natives).toHaveLength(2);
        expect(h.natives[0]!.start).toHaveBeenCalledExactlyOnceWith();
        expect(h.natives[0]!.inputs).toHaveLength(0);
        expect(h.natives[1]!.start).toHaveBeenCalledWith({ preloadPeerTools: false });
        expect(h.natives[1]!.sessionId).toBe(ID);
        expect(h.client.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message', message: expect.stringContaining('MCP menu unavailable'),
        });
        h.acknowledge('continue here');
        h.finish();
        await waitFor(() => expect(h.readyCount()).toBe(1));
    });

    it('collects completed native calls while idle without submitting input or replaying prior history', async () => {
        const transcript = new MemoryTranscript();
        const usage = { requestId: 'historical', inputTokens: 1, outputTokens: 2, cacheWriteTokens: 0, cacheReadTokens: 0, thinkingTokens: 1 };
        transcript.append({ usage });
        const h = harness({ transcript });
        await waitFor(() => expect(h.client.emitSessionReady).toHaveBeenCalledOnce());
        transcript.append({ type: 132, status: 2, terminal: false,
            tool: { id: 'daemon', name: 'run_command', input: { IsDaemon: true }, summary: '', output: '' } });
        transcript.append({ usage: { ...usage, requestId: 'background-call' } });
        const summaries = () => h.client.sendAgentMessage.mock.calls.filter(([m]) => m.type === 'round-summary');
        await waitFor(() => expect(summaries()).toHaveLength(1));
        expect(summaries()[0]?.[0].summary.request_id).toBe('background-call');
        transcript.read.mockClear();
        await waitFor(() => expect(transcript.read).toHaveBeenLastCalledWith(2));
        await h.driver.kill();
        expect(summaries()).toHaveLength(1);
        expect(h.natives[0]!.submit).not.toHaveBeenCalled();
        expect(h.client.sendAgySessionMessage).not.toHaveBeenCalled();
    });

    it('reports completed calls once across polling, shared executions, final drains and later turns', async () => {
        const h = harness();
        const summaries = () => h.client.sendAgentMessage.mock.calls.filter(([message]) => message.type === 'round-summary');
        const usage = { requestId: 'call-1', inputTokens: 120, outputTokens: 50, cacheWriteTokens: 10, cacheReadTokens: 40, thinkingTokens: 20 };
        h.queue.push('work', MODE, 'work');
        await waitFor(() => expect(h.natives[0]!.inputs).toHaveLength(1));
        h.acknowledge('work');
        const index = h.transcript.append({ status: 8, terminal: false, text: 'Working', usage });
        await waitFor(() => expect(h.client.sendAgySessionMessage).toHaveBeenCalled());
        expect(summaries()).toHaveLength(0);
        h.transcript.update(index, { status: 3, terminal: true, model: 'gemini-test' });
        await waitFor(() => expect(summaries()).toHaveLength(1));
        h.transcript.append({ text: 'Second call', usage: { ...usage, requestId: 'call-2' } });
        h.transcript.append({ usage }); // A replay of the first native call.
        h.finish();
        await waitFor(() => expect(h.readyCount()).toBe(1));
        expect(summaries()).toHaveLength(2);
        expect(summaries()[0]?.[0]).toMatchObject({ summary: { provider: 'agy', conversation_id: ID, request_id: 'call-1',
            model: 'gemini-test', num_turns: 1, agy_usage: { input_tokens: 120, output_tokens: 50,
                thinking_tokens: 20, cache_write_tokens: 10, cache_read_tokens: 40, total_tokens: 220 } } });
        expect(summaries()[0]?.[1]).toMatch(/^agy-usage-[a-f0-9]{64}$/);
        expect(summaries()[1]?.[1]).not.toBe(summaries()[0]?.[1]);
        h.queue.push('continue', MODE, 'continue');
        await waitFor(() => expect(h.natives[0]!.inputs).toHaveLength(2));
        h.acknowledge('continue'); h.finish();
        await waitFor(() => expect(h.readyCount()).toBe(2));
        expect(summaries()).toHaveLength(2);
    });

    it('does not replay historical usage on resume and retains billed failed calls on abort', async () => {
        const transcript = new MemoryTranscript();
        const usage = { requestId: 'historical', inputTokens: 1, outputTokens: 2, cacheWriteTokens: 0, cacheReadTokens: 0, thinkingTokens: 1 };
        transcript.append({ text: 'Previous response', usage });
        const h = harness({ transcript });
        h.queue.push('next', MODE, 'next');
        await waitFor(() => expect(h.natives[0]!.inputs).toHaveLength(1));
        h.acknowledge('next');
        transcript.append({ status: 6, failed: true, usage: { ...usage, requestId: 'failed-call' } });
        transcript.append({ status: 8, terminal: false, usage: { ...usage, requestId: 'still-streaming' } });
        await waitFor(() => expect(h.client.sendAgentMessage.mock.calls.filter(([m]) => m.type === 'round-summary')).toHaveLength(1));
        await h.driver.kill();
        expect(h.client.sendAgentMessage.mock.calls.filter(([m]) => m.type === 'round-summary').map(([m]) => m.summary.request_id))
            .toEqual(['failed-call']);
    });

    it('answers usage queries without model input, durable prompt receipts, or terminal replacement', async () => {
        const h = harness({ configure: native => {
            native.nativeStatus = parseAgyNativeStatus(JSON.stringify({ agent_state: 'idle', quota: {
                'gemini-5h': { remaining_fraction: 0.5, reset_time: '2026-11-07T10:00:00Z' },
            } }));
        } });
        h.queue.pushIsolated('/usage', MODE, 'usage');
        await waitFor(() => expect(h.readyCount()).toBe(1));
        expect(h.client.emitMessagesConsumed).toHaveBeenCalledExactlyOnceWith(['usage']);
        expect(h.natives[0]!.submit).not.toHaveBeenCalled();
        expect(h.client.sendAgentMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'message', message: expect.stringContaining('50.00%') }));
        expect(h.factory).toHaveBeenCalledOnce();
        expect(h.natives[0]!.close).not.toHaveBeenCalled();
    });

    it('keeps a healthy terminal usable after an unsupported command', async () => {
        const h = harness();
        h.queue.pushIsolated('/logout', MODE, 'unsupported');
        await waitFor(() => expect(h.readyCount()).toBe(1));
        expect(h.client.sendSessionEvent).toHaveBeenCalledWith({ type: 'error', message: expect.stringContaining('/help') });
        expect(h.natives[0]!.close).not.toHaveBeenCalled();
        expect(h.client.sendSessionEvent).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'abort-restore' }));
        h.queue.push('continue', MODE, 'continue');
        await waitFor(() => expect(h.natives[0]!.inputs).toHaveLength(1));
        h.acknowledge('continue'); h.finish();
        await waitFor(() => expect(h.readyCount()).toBe(2));
        expect(h.factory).toHaveBeenCalledOnce();
    });

    it('compacts after earlier work and then delivers the following prompt on the same native conversation', async () => {
        const h = harness();
        h.queue.push('first', MODE, 'first');
        await waitFor(() => expect(h.natives[0]!.inputs).toHaveLength(1));
        h.acknowledge('first');
        h.queue.pushIsolated('/compact', MODE, 'compact');
        h.queue.push('next', MODE, 'next');
        expect(h.natives[0]!.compact).not.toHaveBeenCalled();
        h.finish();
        await waitFor(() => expect(h.natives[0]!.inputs).toHaveLength(2));
        expect(h.natives[0]!.compact).toHaveBeenCalledOnce();
        expect(h.natives[0]!.inputs[1]!.text).toBe('next');
        expect(h.client.emitMessagesConsumed).toHaveBeenCalledWith(['compact']);
        expect(h.client.sendAgentMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'message', message: 'Conversation compacted.' }));
        h.acknowledge('next'); h.finish();
        await waitFor(() => expect(h.readyCount()).toBe(1));
        expect(h.factory).toHaveBeenCalledOnce();
    });

    it('clears the native context without deleting or replaying HAPI history', async () => {
        const h = harness();
        await waitFor(() => expect(h.client.emitSessionReady).toHaveBeenCalledOnce());
        h.queue.pushIsolated('/clear', MODE, 'clear');
        await waitFor(() => expect(h.readyCount()).toBe(1));
        expect(h.natives[0]!.close).toHaveBeenCalled();
        expect(h.transcript.close).toHaveBeenCalledOnce();
        expect(h.factory).toHaveBeenLastCalledWith('/tmp', MODE, null);
        expect(h.session.sessionId).toBeNull();
        const clearMetadata = h.client.updateMetadata.mock.calls.at(-1)![0];
        expect(clearMetadata({ agySessionId: ID, path: '/tmp', name: 'Keep history' })).toEqual({ path: '/tmp', name: 'Keep history' });
        expect(h.client.sendAgySessionMessage).not.toHaveBeenCalled();
        expect(h.client.sendAgentMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'message', message: expect.stringContaining('history is preserved') }));
    });

    it('publishes resumed and trailing idle context snapshots once with zero billable tokens', async () => {
        const snapshot = (tokens: number) => parseAgyNativeStatus(JSON.stringify({ agent_state: 'idle',
            context_window: { context_window_size: 100_000, used_percentage: tokens / 1000 } }));
        const h = harness({ configure: native => { native.nativeStatus = snapshot(50_000); } });
        const usage = () => h.client.sendAgentMessage.mock.calls.map(([message]) => message).filter(message => message?.type === 'token_count');
        await waitFor(() => expect(usage()).toHaveLength(1));
        expect(usage()[0]).toMatchObject({ info: { total: { inputTokens: 0, outputTokens: 0 }, contextTokens: 50_000, modelContextWindow: 100_000 } });
        h.queue.push('short reply', MODE, 'short');
        await waitFor(() => expect(h.natives[0]!.inputs).toHaveLength(1));
        h.acknowledge('short reply'); h.finish();
        await waitFor(() => expect(h.readyCount()).toBe(1));
        // The hook can arrive after the driver's final 150ms idle drain.
        h.natives[0]!.nativeStatus = snapshot(12_000);
        await waitFor(() => expect(usage()).toHaveLength(2));
        expect(usage()[1].info.contextTokens).toBe(12_000);
        await sleep(10);
        expect(usage()).toHaveLength(2);
        h.natives[0]!.nativeStatus = snapshot(0);
        await waitFor(() => expect(usage()).toHaveLength(3));
        expect(usage()[2].info.contextTokens).toBe(0);
    });

    it('prewarms a fresh terminal before its first message creates the native UUID', async () => {
        const h = harness({ fresh: true });
        await waitFor(() => expect(h.natives).toHaveLength(1));
        expect(h.natives[0]!.start).toHaveBeenCalledOnce();
        expect(h.client.emitSessionReady).not.toHaveBeenCalled();
        h.queue.push('first', MODE, 'first-id');
        await waitFor(() => expect(h.natives[0]!.inputs).toHaveLength(1));
        expect(h.client.emitMessagesConsumed).not.toHaveBeenCalled();
        h.acknowledge('first');
        h.finish();
        await waitFor(() => expect(h.readyCount()).toBe(1));
        expect(h.session.sessionId).toBe(ID);
        expect(h.client.emitSessionReady).toHaveBeenCalledOnce();
        expect(h.client.emitMessagesConsumed).toHaveBeenCalledExactlyOnceWith(['first-id']);
        expect(h.state().steeringActive).toBe(false);
    });

    it('reuses the process and applies Plan through mode selection, accepting only its exact prefixed receipt', async () => {
        const h = harness();
        h.queue.push('first', MODE, 'one');
        await waitFor(() => expect(h.natives[0]?.inputs).toHaveLength(1));
        h.acknowledge('first'); h.finish();
        await waitFor(() => expect(h.readyCount()).toBe(1));
        await h.session.applyConfig!({ permissionMode: 'plan' });
        h.queue.push('prepare a plan', { permissionMode: 'plan' }, 'two');
        await waitFor(() => expect(h.natives[0]!.inputs).toHaveLength(2));
        h.acknowledge('prepare a');
        await sleep(20);
        expect(h.client.emitMessagesConsumed).toHaveBeenCalledTimes(1);
        h.acknowledge('prepare a plan', true); h.finish('Here is the plan');
        await waitFor(() => expect(h.readyCount()).toBe(2));
        expect(h.factory).toHaveBeenCalledOnce();
        expect(h.natives[0]!.setMode).toHaveBeenCalledWith('plan');
        expect(h.client.emitMessagesConsumed).toHaveBeenLastCalledWith(['two']);
    });

    it('keeps following a thinking turn past the receipt deadline after native paste normalization', async () => {
        const h = harness();
        const prompt = '\n  Check the receipt\n    and preserve indentation\n\n';
        h.queue.push(prompt, MODE, 'one');
        await waitFor(() => expect(h.natives[0]?.inputs).toHaveLength(1));
        h.acknowledge(prompt.trim());
        const index = h.transcript.append({ type: 15, status: 8, terminal: false, thinking: 'Checking the request' });
        await waitFor(() => expect(h.client.sendAgentMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'reasoning', message: 'Checking the request' })));
        expect(h.client.emitMessagesConsumed).toHaveBeenCalledExactlyOnceWith(['one']);

        const reads = h.transcript.read.mock.calls.length;
        const now = Date.now();
        const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 31_000);
        await waitFor(() => expect(h.transcript.read.mock.calls.length).toBeGreaterThan(reads));
        expect(h.natives[0]!.close).not.toHaveBeenCalled();
        expect(h.client.emitSteerIndeterminate).not.toHaveBeenCalled();
        expect(h.client.sendSessionEvent).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
        clock.mockRestore();

        h.transcript.update(index, { status: 3, terminal: true });
        h.finish();
        await waitFor(() => expect(h.readyCount()).toBe(1));
        expect(h.client.emitMessagesConsumed).toHaveBeenCalledOnce();
        expect(h.factory).toHaveBeenCalledOnce();
    });

    it('keeps a running command and later queue intact while native Steer receives guidance', async () => {
        const h = harness();
        h.queue.push('original', { permissionMode: 'auto' }, 'one');
        await waitFor(() => expect(h.natives[0]?.inputs).toHaveLength(1));
        h.acknowledge('original');
        const toolIndex = h.transcript.append({ type: 132, status: 2, terminal: false,
            tool: { id: 'real-call', name: 'run_command', input: { CommandLine: 'sleep 15' }, summary: '', output: '' } });
        await waitFor(() => expect(h.state().steeringActive).toBe(true));
        const guidance = '\n  say STEERED_DONE\n\n';
        h.queue.push(guidance, MODE, 'guide');
        h.queue.push('later', MODE, 'later');
        expect(await h.session.steerQueuedMessage!('guide')).toEqual({ steered: true });
        expect(h.natives[0]!.inputs[1]).toEqual({ text: guidance, steer: true });
        expect(h.client.emitMessagesConsumed).not.toHaveBeenCalledWith(['guide'], expect.anything());
        h.acknowledge('say STEERED_DONE');
        await waitFor(() => expect(h.client.emitMessagesConsumed).toHaveBeenCalledWith(['guide'], { steered: true }));
        expect(h.natives[0]!.close).not.toHaveBeenCalled();
        expect(h.natives[0]!.inputs).toHaveLength(2);
        h.transcript.update(toolIndex, { status: 3, terminal: true });
        await sleep(200);
        expect(h.natives[0]!.inputs).toHaveLength(2); // DONE tool, native still busy.
        h.finish('STEERED_DONE');
        await waitFor(() => expect(h.natives[0]!.inputs).toHaveLength(3));
        h.acknowledge('later'); h.finish();
        await waitFor(() => expect(h.readyCount()).toBe(1));
        expect(h.client.sendAgySessionMessage).toHaveBeenCalledWith(expect.objectContaining({ content: 'STEERED_DONE', id: expect.any(String) }), ID);
    });

    it('ends a completed turn and accepts another prompt while its native daemon keeps running', async () => {
        const h = harness();
        h.queue.push('start the web server', MODE, 'one');
        await waitFor(() => expect(h.natives[0]?.inputs).toHaveLength(1));
        h.acknowledge('start the web server');
        const command = h.transcript.append({ type: 132, status: 2, terminal: false,
            tool: { id: 'daemon-call', name: 'run_command', input: {
                CommandLine: 'node server.mjs', IsDaemon: true, WaitMsBeforeAsync: 3000,
            }, summary: '', output: '' } });
        h.finish('The server is available on port 5173.');

        await waitFor(() => expect(h.readyCount()).toBe(1));
        expect(h.session.thinking).toBe(false);
        expect(h.client.keepAlive).toHaveBeenLastCalledWith(false, h.session.mode, expect.anything());
        expect(h.transcript.rows[command]?.terminal).toBe(false);
        expect(h.client.sendAgentMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'tool-call-result', callId: 'daemon-call' }));
        expect(h.natives[0]!.close).not.toHaveBeenCalled();

        h.queue.push('check the server', MODE, 'two');
        await waitFor(() => expect(h.natives[0]!.inputs).toHaveLength(2));
        h.acknowledge('check the server'); h.finish('The server is healthy.');
        await waitFor(() => expect(h.readyCount()).toBe(2));
        expect(h.factory).toHaveBeenCalledOnce();
        expect(h.client.emitMessagesConsumed).toHaveBeenLastCalledWith(['two']);
    });

    it('waits for native idle and permission clearance even when the screen and trajectory appear done', async () => {
        const h = harness();
        h.queue.push('work', MODE, 'one');
        await waitFor(() => expect(h.natives[0]?.inputs).toHaveLength(1));
        h.acknowledge('work');
        h.natives[0]!.nativeStatus = parseAgyNativeStatus('{"agent_state":"working"}');
        h.finish();
        await sleep(200);
        expect(h.readyCount()).toBe(0);
        expect(h.session.thinking).toBe(true);

        h.natives[0]!.nativeStatus = parseAgyNativeStatus('{"agent_state":"idle","tool_confirmation_pending":true}');
        await sleep(200);
        expect(h.readyCount()).toBe(0);
        expect(h.session.thinking).toBe(true);

        h.natives[0]!.nativeStatus = parseAgyNativeStatus('{"agent_state":"idle"}');
        await waitFor(() => expect(h.readyCount()).toBe(1));
        expect(h.session.thinking).toBe(false);
    });

    it('reports each retry once and releases queued input on executor failure even with a stuck native TUI', async () => {
        const h = harness();
        h.queue.push('long conversation', MODE, 'one');
        await waitFor(() => expect(h.natives[0]?.inputs).toHaveLength(1));
        h.acknowledge('long conversation');
        const native = h.natives[0]!;
        native.nativeStatus = parseAgyNativeStatus('{"agent_state":"working"}');
        h.queue.push('continue', MODE, 'next');
        const errors = () => h.client.sendSessionEvent.mock.calls.map(([event]) => event)
            .filter(event => event.type === 'error').map(event => event.message);
        const retries = Array.from({ length: 8 }, (_, i) => `API error (attempt ${i + 1}): stream idle timeout`);
        h.transcript.append({ type: 17, error: retries[0] });
        await waitFor(() => expect(errors()).toEqual(retries.slice(0, 1)));
        for (const error of retries.slice(1)) h.transcript.append({ type: 17, error });
        await waitFor(() => expect(errors()).toEqual(retries));
        expect(h.session.thinking).toBe(true);
        expect(native.close).not.toHaveBeenCalled();
        expect(native.inputs).toHaveLength(1);

        const lastStepIndex = await h.transcript.maxIndex();
        h.transcript.latestExecutionFailure.mockResolvedValue({ executionId: 'execution', lastStepIndex });
        const fatal = 'Agent execution terminated due to error.\nagent executor error: stream idle timeout';
        h.transcript.append({ type: 17, executionId: '', error: fatal });
        await waitFor(() => expect(h.natives[1]?.inputs).toEqual([{ text: 'continue', steer: false }]));
        expect(native.close).toHaveBeenCalled();
        expect(h.factory).toHaveBeenLastCalledWith('/tmp', MODE, ID);
        expect(h.client.emitMessagesConsumed).toHaveBeenCalledExactlyOnceWith(['one']);
        h.acknowledge('continue'); h.finish();
        await waitFor(() => expect(h.readyCount()).toBe(1));
        expect(errors()).toEqual([...retries, fatal]);
        expect(h.session.thinking).toBe(false);
        expect(h.client.emitMessagesConsumed).toHaveBeenLastCalledWith(['next']);
        expect(h.client.sendSessionEvent).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'abort-restore' }));
    });

    it('matches the terminal diagnostic to the acknowledged execution even if metadata arrives later', async () => {
        const h = harness();
        h.queue.push('work', MODE, 'one');
        await waitFor(() => expect(h.natives[0]?.inputs).toHaveLength(1));
        const lastStepIndex = h.acknowledge('work');
        h.natives[0]!.state.busy = false;
        h.natives[0]!.nativeStatus = parseAgyNativeStatus('{"agent_state":"unknown"}');
        h.transcript.latestExecutionFailure.mockResolvedValue({ executionId: 'previous', lastStepIndex });
        h.transcript.append({ type: 17, executionId: '', error: 'Upstream connection closed' });
        await waitFor(() => expect(h.transcript.latestExecutionFailure).toHaveBeenCalled());
        expect(h.readyCount()).toBe(0);
        expect(h.session.thinking).toBe(true);

        h.transcript.latestExecutionFailure.mockResolvedValue({ executionId: 'execution', lastStepIndex });
        await waitFor(() => expect(h.readyCount()).toBe(1));
        expect(h.session.thinking).toBe(false);
        expect(h.client.sendSessionEvent.mock.calls.filter(([event]) => event.type === 'error')).toHaveLength(1);
    });

    it('reuses a healthy idle process after executor failure and retries transient SQLITE_BUSY metadata reads', async () => {
        const h = harness();
        h.queue.push('work', MODE, 'one');
        await waitFor(() => expect(h.natives[0]?.inputs).toHaveLength(1));
        const lastStepIndex = h.acknowledge('work');
        h.natives[0]!.state.busy = false;
        h.transcript.latestExecutionFailure
            .mockRejectedValueOnce(new Error('SQLITE_BUSY: database is locked'))
            .mockResolvedValue({ executionId: 'execution', lastStepIndex });
        h.transcript.append({ type: 17, executionId: '', error: 'Agent execution terminated due to error.' });
        await waitFor(() => expect(h.readyCount()).toBe(1));
        expect(h.session.thinking).toBe(false);
        expect(h.natives[0]!.close).not.toHaveBeenCalled();
        expect(h.client.sendSessionEvent.mock.calls.filter(([event]) => event.type === 'error'))
            .toEqual([[{ type: 'error', message: 'Agent execution terminated due to error.' }]]);

        h.queue.push('next', MODE, 'two');
        await waitFor(() => expect(h.natives[0]!.inputs).toHaveLength(2));
        h.acknowledge('next'); h.finish();
        await waitFor(() => expect(h.readyCount()).toBe(2));
        expect(h.factory).toHaveBeenCalledOnce();
    });

    it('keeps following a steered execution acknowledged during the final error drain', async () => {
        const h = harness();
        h.queue.push('first', MODE, 'one');
        await waitFor(() => expect(h.natives[0]?.inputs).toHaveLength(1));
        const lastStepIndex = h.acknowledge('first');
        const native = h.natives[0]!;
        native.nativeStatus = parseAgyNativeStatus('{"agent_state":"working"}');
        await waitFor(() => expect(h.state().steeringActive).toBe(true));

        h.queue.push('steer now', MODE, 'guide');
        expect(await h.session.steerQueuedMessage!('guide')).toEqual({ steered: true });

        let steered = false;
        h.transcript.latestExecutionFailure.mockImplementation(async () => {
            if (!steered) {
                steered = true;
                h.transcript.append({ type: 14, executionId: 'steered-execution', userText: 'steer now' });
            }
            return { executionId: 'execution', lastStepIndex };
        });
        h.transcript.append({ type: 17, executionId: '', error: 'Agent execution terminated due to error.' });

        await waitFor(() => expect(h.client.emitMessagesConsumed).toHaveBeenCalledWith(['guide'], { steered: true }));
        expect(native.close).not.toHaveBeenCalled();
        expect(h.readyCount()).toBe(0);
        expect(h.session.thinking).toBe(true);

        native.nativeStatus = parseAgyNativeStatus('{"agent_state":"idle"}');
        h.finish('Recovered via steer');
        await waitFor(() => expect(h.readyCount()).toBe(1));
        expect(native.close).not.toHaveBeenCalled();
        expect(h.factory).toHaveBeenCalledOnce();
        expect(h.client.sendAgySessionMessage).toHaveBeenCalledWith(expect.objectContaining({ content: 'Recovered via steer' }), ID);
    });

    it('settles reasoning before the first prose snapshot and preserves that order on completion', async () => {
        const h = harness();
        h.queue.push('work', MODE, 'one');
        await waitFor(() => expect(h.natives[0]?.inputs).toHaveLength(1));
        h.acknowledge('work');
        const index = h.transcript.append({ type: 15, status: 8, terminal: false, thinking: 'Consider the request' });
        await waitFor(() => expect(h.client.sendAgentMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'reasoning', live: true })));
        h.transcript.update(index, { text: 'Hello' });
        await waitFor(() => expect(h.client.sendAgySessionMessage).toHaveBeenCalledWith(expect.objectContaining({ content: 'Hello' }), ID));
        h.transcript.update(index, { text: 'Hello world', status: 3, terminal: true });
        h.natives[0]!.state.busy = false;
        await waitFor(() => expect(h.readyCount()).toBe(1));

        const reasoning = h.client.sendAgentMessage.mock.calls
            .map(([entry], index) => ({ entry, order: h.client.sendAgentMessage.mock.invocationCallOrder[index]! }))
            .filter(({ entry }) => entry?.type === 'reasoning');
        // The hub removes all live reasoning snapshots after the settled row
        // arrives. That surviving row must precede even the first prose row.
        const settled = reasoning.filter(({ entry }) => entry.live !== true);
        expect(settled).toHaveLength(1);
        expect(settled[0]!.order).toBeLessThan(h.client.sendAgySessionMessage.mock.invocationCallOrder[0]!);
        expect(settled[0]!.entry.message).toBe('Consider the request');
        expect(h.client.sendAgySessionMessage.mock.calls.at(-1)?.[0].content).toBe('Hello world');
    });

    it('emits reasoning before prose when both first arrive in a completed native snapshot', async () => {
        const h = harness();
        h.queue.push('quick reply', MODE, 'one');
        await waitFor(() => expect(h.natives[0]?.inputs).toHaveLength(1));
        h.acknowledge('quick reply');
        h.transcript.append({ text: 'Done', thinking: 'Consider the request' });
        h.natives[0]!.state.busy = false;
        await waitFor(() => expect(h.readyCount()).toBe(1));
        const reasoningIndex = h.client.sendAgentMessage.mock.calls.findIndex(([entry]) => entry?.type === 'reasoning');
        expect(reasoningIndex).toBeGreaterThanOrEqual(0);
        expect(h.client.sendAgentMessage.mock.invocationCallOrder[reasoningIndex]!)
            .toBeLessThan(h.client.sendAgySessionMessage.mock.invocationCallOrder[0]!);
    });

    it('streams stable text and thinking IDs before completion and finalizes them on Stop', async () => {
        const h = harness();
        h.queue.push('work', MODE, 'one');
        await waitFor(() => expect(h.natives[0]?.inputs).toHaveLength(1));
        h.acknowledge('work');
        const index = h.transcript.append({ type: 15, status: 8, terminal: false, thinking: 'Consider' });
        await waitFor(() => expect(h.client.sendAgentMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'reasoning', live: true })));
        h.transcript.update(index, { text: 'Hel', thinking: 'Consider carefully' });
        await waitFor(() => expect(h.client.sendAgySessionMessage).toHaveBeenCalledWith(expect.objectContaining({ content: 'Hel' }), ID));
        expect(h.readyCount()).toBe(0);
        h.transcript.update(index, { text: 'Hello' });
        await h.handlers.get(RPC_METHODS.Abort)!();
        expect(h.session.thinking).toBe(false);
        const prose = h.client.sendAgySessionMessage.mock.calls.map(([entry]) => entry);
        expect(new Set(prose.map(entry => entry.id)).size).toBe(1);
        expect(prose.at(-1)?.content).toBe('Hello');
        const reasoning = h.client.sendAgentMessage.mock.calls.map(([entry]) => entry).filter(entry => entry?.type === 'reasoning');
        expect(reasoning[0]).toMatchObject({ live: true });
        expect(reasoning.at(-1)?.live).toBeUndefined();
        expect(reasoning.at(-1)?.message).toBe('Consider carefully');
        expect(h.client.sendSessionEvent).toHaveBeenCalledWith({ type: 'abort-restore', text: 'work' });
    });

    it('does not replay resumed history and keeps queued model snapshots across a config change', async () => {
        const transcript = new MemoryTranscript();
        transcript.append({ type: 14, userText: 'old' }); transcript.append({ text: 'old reply' });
        const h = harness({ transcript });
        h.queue.push('first', { ...MODE, model: 'model-A' }, 'one');
        await waitFor(() => expect(h.natives.at(-1)?.inputs).toHaveLength(1));
        expect(h.client.sendAgySessionMessage).not.toHaveBeenCalled();
        h.acknowledge('first');
        h.queue.push('second', { ...MODE, model: 'model-B' }, 'two');
        h.finish();
        await waitFor(() => expect(h.natives.at(-1)?.inputs[0]?.text).toBe('second'));
        expect(h.factory).toHaveBeenLastCalledWith('/tmp', expect.objectContaining({ model: 'model-B' }), ID);
        h.acknowledge('second'); h.finish();
        await waitFor(() => expect(h.readyCount()).toBe(1));
        expect(h.client.sendAgySessionMessage.mock.calls.some(([entry]) => entry.content === 'old reply')).toBe(false);
    });

    it('holds uncertain sends and never retries the native input automatically', async () => {
        const h = harness({ configure: native => native.submit.mockImplementation(async () => {
            throw new AgyIndeterminateDeliveryError('Connection lost after Enter');
        }) });
        h.queue.push('uncertain', MODE, 'one');
        await waitFor(() => expect(h.client.emitSteerIndeterminate).toHaveBeenCalledWith(['one']));
        expect(h.natives[0]!.submit).toHaveBeenCalledOnce();
        expect(h.client.emitMessagesConsumed).not.toHaveBeenCalled();
        expect(h.client.sendSessionEvent).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'abort-restore' }));
    });

    it('clears a pending approval on Stop and rejects a late click without native input', async () => {
        const h = harness();
        h.queue.push('run command', MODE, 'one');
        await waitFor(() => expect(h.natives[0]?.inputs).toHaveLength(1));
        h.acknowledge('run command');
        const menu = { target: 'echo ok', question: 'Run this command?', options: [{ index: 1, text: 'Yes, run command' }, { index: 2, text: 'No, cancel' }], selected: 1, identity: 'native-menu' };
        h.natives[0]!.state = { ...h.natives[0]!.state, kind: 'permission', permission: menu };
        h.transcript.append({ type: 132, status: 9, terminal: false,
            tool: { id: 'native-call', name: 'run_command', input: { CommandLine: 'echo ok' }, summary: '', output: '' },
            permission: { kind: 'permission', variant: 21, action: 'command', target: 'echo ok', description: '', reason: '' } });
        await waitFor(() => expect(Object.values(h.state().requests ?? {})).toContainEqual(expect.objectContaining({ tool: 'Bash', toolCallId: 'native-call' })));
        const replyId = Object.keys(h.state().requests!)[0]!;
        expect(h.state().steeringActive).toBe(false);
        await h.handlers.get(RPC_METHODS.Abort)!();
        expect(h.state().requests?.[replyId]).toBeUndefined();
        expect(h.state().completedRequests?.[replyId]).toMatchObject({ status: 'canceled' });
        expect(h.client.sendAgentMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'tool-call-result', callId: 'native-call', is_error: true }));
        await h.handlers.get(RPC_METHODS.Permission)!({ id: replyId, approved: true });
        expect(h.natives[0]!.respond).not.toHaveBeenCalled();
    });

    it('does not restore completed input when the user stops an idle warmed process', async () => {
        const h = harness();
        h.queue.push('completed', MODE, 'one');
        await waitFor(() => expect(h.natives[0]?.inputs).toHaveLength(1));
        h.acknowledge('completed'); h.finish();
        await waitFor(() => expect(h.readyCount()).toBe(1));
        await h.handlers.get(RPC_METHODS.Abort)!();
        expect(h.client.sendSessionEvent).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'abort-restore' }));
    });

    it('renders and answers native ask_question steps as AskUserQuestion cards without failing the turn', async () => {
        const h = harness();
        h.queue.push('ask me', MODE, 'one');
        await waitFor(() => expect(h.natives[0]?.inputs).toHaveLength(1));
        h.acknowledge('ask me');
        const q1Text = '扫描完成后触发“自动导出”时，在桌面端希望如何确定保存位置？';
        const q1Opt1 = '(Recommended) 自动保存到原视频同目录默认不重名文件';
        const q1Opt2 = '在扫描完成后自动打开导出窗口';
        const q2Text = '两个勾选框是否需要记住上次设置？';
        const q2Opt1 = '(Recommended) 记住勾选状态';
        const q2Opt2 = '每次重启恢复为不勾选';
        const stepIdx = h.transcript.append({
            type: 132, status: 9, terminal: false,
            tool: {
                id: 'call-q-native', name: 'ask_question', summary: '', output: '',
                input: {
                    questions: [
                        { is_multi_select: false, options: [q1Opt1, q1Opt2], question: q1Text },
                        { is_multi_select: false, options: [q2Opt1, q2Opt2], question: q2Text },
                    ],
                },
            },
            permission: {
                kind: 'question', variant: 22, action: 'ask_question', target: q1Text, description: '', reason: '',
                questions: [
                    { question: q1Text, options: [{ id: '1', text: q1Opt1 }, { id: '2', text: q1Opt2 }], multiSelect: false },
                    { question: q2Text, options: [{ id: '1', text: q2Opt1 }, { id: '2', text: q2Opt2 }], multiSelect: false },
                ],
            },
        });
        h.natives[0]!.state = {
            ...h.natives[0]!.state,
            kind: 'question',
            busy: true,
            question: {
                index: 1, total: 2, prompt: q1Text, multiSelect: false, selected: 1, writingIn: false, writeInText: '', identity: 'native-q',
                options: [
                    { index: 1, text: q1Opt1, checked: false, writeIn: false },
                    { index: 2, text: q1Opt2, checked: false, writeIn: false },
                    { index: 3, text: 'Write-in...', checked: false, writeIn: true },
                ],
            },
        };
        h.natives[0]!.answerQuestion.mockImplementation(async (_answers, verify) => {
            if (!await verify()) throw new Error('Stale question');
            h.transcript.update(stepIdx, {
                status: 3, terminal: true, permission: undefined,
                questionDecision: { cancelled: false, responses: [{ selectedOptionIds: ['1'], writeInResponse: '', skipped: false }, { selectedOptionIds: ['1'], writeInResponse: '', skipped: false }] },
            });
            h.natives[0]!.state = { kind: 'prompt', busy: true, mode: 'default', editor: '', footer: 'esc to cancel', lines: [] };
        });

        await waitFor(() => expect(Object.values(h.state().requests ?? {})).toContainEqual(expect.objectContaining({
            tool: 'AskUserQuestion',
            toolCallId: 'call-q-native',
        })));
        expect(h.client.sendAgentMessage).toHaveBeenCalledWith(expect.objectContaining({
            type: 'tool-call',
            callId: 'call-q-native',
            name: 'AskUserQuestion',
        }));

        const replyId = Object.keys(h.state().requests!)[0]!;
        await h.handlers.get(RPC_METHODS.Permission)!({ id: replyId, approved: true, answers: { '0': [q1Opt1], '1': [q2Opt1] } });
        expect(h.natives[0]!.answerQuestion).toHaveBeenCalledWith(
            [
                { optionIndices: [0], expectedOptions: [q1Opt1, q1Opt2] },
                { optionIndices: [0], expectedOptions: [q2Opt1, q2Opt2] },
            ],
            expect.any(Function)
        );
        expect(h.state().completedRequests?.[replyId]).toMatchObject({
            status: 'approved',
            answers: { '0': [q1Opt1], '1': [q2Opt1] },
        });
        h.finish('Got it');
        await waitFor(() => expect(h.readyCount()).toBe(1));
    });

    it('uses the decoded native question form when tool.input has an empty questions array', async () => {
        const h = harness();
        h.queue.push('ask decoded', MODE, 'one');
        await waitFor(() => expect(h.natives[0]?.inputs).toHaveLength(1));
        h.acknowledge('ask decoded');
        const stepIdx = h.transcript.append({
            type: 132, status: 9, terminal: false,
            tool: { id: 'call-q-empty-input', name: 'ask_question', summary: '', output: '', input: { questions: [] } },
            permission: {
                kind: 'question', variant: 22, action: 'ask_question', target: 'Step 1?', description: '', reason: '',
                questions: [
                    { question: 'Step 1?', options: [{ id: '1', text: 'Alpha' }, { id: '2', text: 'Beta' }], multiSelect: false },
                    { question: 'Step 2?', options: [{ id: '1', text: 'One' }, { id: '2', text: 'Two' }], multiSelect: true },
                ],
            },
        });
        h.natives[0]!.state = {
            ...h.natives[0]!.state,
            kind: 'question',
            busy: true,
            question: {
                index: 1, total: 2, prompt: 'Step 1?', multiSelect: false, selected: 1, writingIn: false, writeInText: '', identity: 'native-q-2',
                options: [
                    { index: 1, text: 'Alpha', checked: false, writeIn: false },
                    { index: 2, text: 'Beta', checked: false, writeIn: false },
                    { index: 3, text: 'Write-in...', checked: false, writeIn: true },
                ],
            },
        };
        h.natives[0]!.answerQuestion.mockImplementation(async (_answers, verify) => {
            if (!await verify()) throw new Error('Stale question');
            h.transcript.update(stepIdx, {
                status: 3, terminal: true, permission: undefined,
                questionDecision: {
                    cancelled: false,
                    responses: [
                        { selectedOptionIds: ['1'], writeInResponse: '', skipped: false },
                        { selectedOptionIds: ['2'], writeInResponse: '', skipped: false },
                    ],
                },
            });
            h.natives[0]!.state = { kind: 'prompt', busy: true, mode: 'default', editor: '', footer: 'esc to cancel', lines: [] };
        });

        await waitFor(() => expect(Object.values(h.state().requests ?? {})).toContainEqual(expect.objectContaining({
            tool: 'AskUserQuestion',
            toolCallId: 'call-q-empty-input',
        })));
        const expectedQuestions = [
            { question: 'Step 1?', header: null, options: [{ label: 'Alpha', description: null }, { label: 'Beta', description: null }], multiSelect: false },
            { question: 'Step 2?', header: null, options: [{ label: 'One', description: null }, { label: 'Two', description: null }], multiSelect: true },
        ];
        expect(h.client.sendAgentMessage).toHaveBeenCalledWith(expect.objectContaining({
            type: 'tool-call',
            callId: 'call-q-empty-input',
            name: 'AskUserQuestion',
            input: { questions: expectedQuestions },
        }));

        const replyId = Object.keys(h.state().requests!)[0]!;
        await h.handlers.get(RPC_METHODS.Permission)!({ id: replyId, approved: true, answers: { '0': ['Alpha'], '1': ['Two'] } });
        h.finish('Done');
        await waitFor(() => expect(h.readyCount()).toBe(1));
        const toolCalls = h.client.sendAgentMessage.mock.calls
            .map(([msg]) => msg)
            .filter(msg => msg?.type === 'tool-call' && msg.callId === 'call-q-empty-input');
        expect(toolCalls.at(-1)?.input).toEqual({ questions: expectedQuestions });
    });
});
