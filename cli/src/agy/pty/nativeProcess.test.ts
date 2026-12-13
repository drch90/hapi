import { afterEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import * as agyQuotaCache from '@/agent/agyQuotaCache';
import { AgentPtyManager } from '@/agent/AgentPtyManager';
import { NativeAgyProcess } from './nativeProcess';
import { AgyIndeterminateDeliveryError } from './delivery';
import type { AgyNativeMode } from './terminalState';
import { parseAgyNativeStatus } from './nativeStatus';

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

function harness() {
    const native = new NativeAgyProcess('/tmp', { permissionMode: 'request-review' }, '42c2e6b6-efca-4b44-85bb-746e6ef993ad');
    native.state = { kind: 'prompt', busy: false, mode: 'default', editor: '', footer: '? for shortcuts', lines: [] };
    vi.spyOn(AgentPtyManager.prototype, 'isRunning', 'get').mockReturnValue(true);
    const write = vi.spyOn(AgentPtyManager.prototype, 'write').mockImplementation(() => {});
    const permissionPending = vi.spyOn(native, 'permissionPending', 'get').mockReturnValue(true);
    return { native, write, permissionPending };
}

describe('native Antigravity input serialization', () => {
    it.each([null, '42c2e6b6-efca-4b44-85bb-746e6ef993ad'])('waits for the native peer catalog before accepting input (resume=%s)', async id => {
        const native = new NativeAgyProcess('/tmp', { permissionMode: 'request-review' }, id, '/tmp/peer-workspace');
        const separator = '─'.repeat(60);
        const prompt = [separator, '>', separator, '? for shortcuts  Gemini'];
        const footer = 'Keyboard: ↑/↓ Navigate  enter Actions  esc Exit';
        let paint!: (lines: string[]) => void;
        vi.spyOn(AgentPtyManager.prototype, 'isRunning', 'get').mockReturnValue(true);
        vi.spyOn(AgentPtyManager.prototype, 'spawn').mockImplementation(opts => {
            const args = opts.args!;
            const dir = dirname(args[args.indexOf('--log-file') + 1]!);
            writeFileSync(join(dir, 'status.json'), JSON.stringify({ agent_state: 'idle', conversation_id: id ?? '' }));
            paint = lines => opts.onData('\x1b[2J\x1b[H' + lines.join('\r\n'));
            paint(prompt);
        });
        const write = vi.spyOn(AgentPtyManager.prototype, 'write').mockImplementation(key => {
            if (key === '\x1b[200~/mcp\x1b[201~') {
                paint(['> /mcp  Manage MCP servers', separator, '> /mcp', separator, '> /other  Unrelated command', '  ↑/↓ Navigate · enter Select · tab Complete']);
            } else if (key === '\r') {
                paint(['MCP Servers', '>  ✓ hapi  Tools: inspect_peer', footer]);
            } else if (key === '\x1b') {
                paint(prompt);
            }
        });
        try {
            const starting = native.start();
            await vi.waitFor(() => expect(write).toHaveBeenCalledWith('\x1b[200~/mcp\x1b[201~'));
            expect(write).not.toHaveBeenCalledWith('\r');
            paint([separator, '> /mcp', separator, '> /mcp  Manage MCP servers', '  ↑/↓ Navigate · enter Select · tab Complete']);
            await vi.waitFor(() => expect(write).toHaveBeenCalledWith('\r'));
            expect(write).not.toHaveBeenCalledWith('\x1b');
            paint(['MCP Servers', '>  ✓ hapi  Tools: ping_peer, spawn_peer, list_peers, inspect_peer', footer,
                '                                      Gemini · low']);
            await starting;
            expect(write.mock.calls.map(([key]) => key)).toEqual(['\x1b[200~/mcp\x1b[201~', '\r', '\x1b']);
            expect(native.state).toMatchObject({ kind: 'prompt', editor: '', busy: false });
        } finally { await native.close(); }
    });

    it('publishes quotas only for a new status file observation, using its actual modification time', async () => {
        const directory = mkdtempSync(join(tmpdir(), 'hapi-agy-status-'));
        try {
            const record = vi.fn();
            vi.spyOn(agyQuotaCache, 'createAgyQuotaRecorder').mockReturnValue(record);
            const { native } = harness();
            const path = join(directory, 'status.json');
            (native as unknown as { statusPath: string }).statusPath = path;
            writeFileSync(path, JSON.stringify({ agent_state: 'idle', quota: { 'gemini-5h': { remaining_fraction: 0.5 } } }));
            const modifiedAt = statSync(path).mtimeMs;
            await native.refreshStatus();
            await native.refreshStatus();
            expect(record).toHaveBeenCalledExactlyOnceWith([{ id: 'gemini-5h', remainingFraction: 0.5, resetTime: null }], modifiedAt);
            utimesSync(path, modifiedAt / 1000, (modifiedAt + 1000) / 1000);
            await native.refreshStatus();
            expect(record).toHaveBeenCalledTimes(2);
            expect(record.mock.calls[1]?.[1]).toBeCloseTo(modifiedAt + 1000, 1);
        } finally { rmSync(directory, { recursive: true, force: true }); }
    });

    it('cycles from the confirmed current mode instead of assuming a fixed number of keys', async () => {
        const h = harness();
        const modes: AgyNativeMode[] = ['default', 'accept-edits', 'auto', 'plan'];
        h.write.mockImplementation(key => {
            expect(key).toBe('\x1b[Z');
            h.native.state.mode = modes[(modes.indexOf(h.native.state.mode!) + 1) % modes.length]!;
        });
        await h.native.setMode('plan');
        expect(h.write).toHaveBeenCalledTimes(3);
        await h.native.setMode('request-review');
        expect(h.write).toHaveBeenCalledTimes(4);
        await h.native.setMode('request-review');
        expect(h.write).toHaveBeenCalledTimes(4);
    });

    it('fails an unavailable native Auto selection and a live bypass change', async () => {
        const h = harness();
        const modes: AgyNativeMode[] = ['default', 'accept-edits', 'plan'];
        h.write.mockImplementation(() => { h.native.state.mode = modes[(modes.indexOf(h.native.state.mode!) + 1) % modes.length]!; });
        await expect(h.native.setMode('auto')).rejects.toThrow('unavailable');
        await expect(h.native.setMode('always-proceed')).rejects.toThrow('restarting');
    });

    it('pastes once and presses Enter separately only after the editor accepts it', async () => {
        const h = harness(); let revision = 0;
        vi.spyOn(h.native, 'revision', 'get').mockImplementation(() => revision);
        h.write.mockImplementation(key => {
            if (key.startsWith('\x1b[200~')) { revision++; h.native.state.editor = 'hello\nworld'; }
        });
        const before = vi.fn(async () => { expect(h.write).not.toHaveBeenCalled(); });
        await h.native.submit('hello\nworld', false, before);
        expect(before).toHaveBeenCalledOnce();
        expect(h.write.mock.calls.map(([key]) => key)).toEqual(['\x1b[200~hello\nworld\x1b[201~', '\r']);
    });

    it('updates hidden-hint editing from a fresh idle hook instead of locking an old busy paint', async () => {
        const id = '42c2e6b6-efca-4b44-85bb-746e6ef993ad';
        const native = new NativeAgyProcess('/tmp', { permissionMode: 'request-review' }, id);
        const separator = '─'.repeat(60);
        let statusPath = '';
        let paint!: (lines: string[], col?: number) => void;
        vi.spyOn(AgentPtyManager.prototype, 'isRunning', 'get').mockReturnValue(true);
        vi.spyOn(AgentPtyManager.prototype, 'spawn').mockImplementation(opts => {
            const args = opts.args!;
            statusPath = join(dirname(args[args.indexOf('--log-file') + 1]!), 'status.json');
            writeFileSync(statusPath, JSON.stringify({ agent_state: 'idle', conversation_id: id }));
            paint = (lines, col = 2) => opts.onData('\x1b[2J\x1b[H' + lines.join('\r\n') + `\x1b[2;${col + 1}H`);
            paint([separator, '>', separator, '? for shortcuts  Gemini']);
        });
        try {
            await native.start({ preloadPeerTools: false });
            paint([separator, '>', separator, 'esc to cancel  Gemini']);
            expect(native.state.busy).toBe(true);
            writeFileSync(statusPath, JSON.stringify({ agent_state: 'working', conversation_id: id }));
            await native.refreshStatus();
            paint([separator, '> draft', separator, '                                    Gemini'], 7);
            expect(native.state).toMatchObject({ kind: 'prompt', editing: true, busy: true });
            writeFileSync(statusPath, JSON.stringify({ agent_state: 'idle', conversation_id: id }));
            await native.refreshStatus();
            expect(native.state).toMatchObject({ kind: 'prompt', editing: true, busy: false });
            expect(native.failure).toBeNull();
        } finally { await native.close(); }
    });

    it('preserves the active turn during a guidance paste with hidden hints and a stale hook', async () => {
        const h = harness(); let revision = 0;
        h.native.state.busy = true;
        (h.native as unknown as { status: unknown }).status = parseAgyNativeStatus('{"agent_state":"idle"}');
        vi.spyOn(h.native, 'revision', 'get').mockImplementation(() => revision);
        h.write.mockImplementation(key => {
            if (!key.startsWith('\x1b[200~')) return;
            revision++;
            h.native.state = { ...h.native.state, editor: 'guidance', editing: true, busy: false };
            (h.native as unknown as { updateEditingBusy(): void }).updateEditingBusy();
        });
        await h.native.submit('guidance', true, async () => {});
        expect(h.write.mock.calls.map(([key]) => key)).toEqual(['\x1b[200~guidance\x1b[201~', '\r']);
        expect(h.native.failure).toBeNull();
    });

    it('clears guidance safely when its turn finishes after paste but before Enter', async () => {
        const h = harness(); let revision = 0;
        h.native.state.busy = true;
        vi.spyOn(h.native, 'revision', 'get').mockImplementation(() => revision);
        h.write.mockImplementation(key => {
            revision++;
            if (key.startsWith('\x1b[200~')) h.native.state = { ...h.native.state, editor: 'guidance', busy: false };
            else if (key === '\x15') h.native.state.editor = '';
        });
        await expect(h.native.submit('guidance', true, async () => {})).rejects.toThrow('input changed while pasting');
        expect(h.write.mock.calls.map(([key]) => key)).toEqual(['\x1b[200~guidance\x1b[201~', '\x15']);
        expect(h.native.failure).toBeNull();
        expect(h.native.state.editor).toBe('');
        await h.native.submit('next', false, async () => {});
        expect(h.write).toHaveBeenLastCalledWith('\r');
    });

    it('fails safely when an unsubmitted editor cannot be cleared, without ever pressing Enter', async () => {
        const h = harness(); let revision = 0;
        h.native.state.busy = true;
        vi.spyOn(h.native, 'revision', 'get').mockImplementation(() => revision);
        h.write.mockImplementation(key => {
            if (key === '\x15') throw new Error('Clear failed');
            revision++; h.native.state.editor = 'guidance'; h.native.state.busy = false;
        });
        await expect(h.native.submit('guidance', true, async () => {})).rejects.toThrow('input changed while pasting');
        expect(h.write).not.toHaveBeenCalledWith('\r');
        expect(h.native.failure).toBeInstanceOf(Error);
        expect(h.native.failure).not.toBeInstanceOf(AgyIndeterminateDeliveryError);
    });

    it('does not damage a healthy process when input ownership changes before any paste bytes', async () => {
        const h = harness();
        await expect(h.native.submit('hello', false, async () => { h.native.state.busy = true; })).rejects.toThrow('input changed before submission');
        expect(h.write).not.toHaveBeenCalled();
        expect(h.native.failure).toBeNull();
    });

    it('uses durable idle confirmation only for an empty native prompt', () => {
        const h = harness(); h.native.state.busy = true;
        (h.native as unknown as { status: unknown }).status = parseAgyNativeStatus('{"agent_state":"idle"}');
        h.native.confirmIdle(); expect(h.native.state.busy).toBe(false);
        h.native.state.busy = true; h.native.state.kind = 'permission';
        h.native.confirmIdle(); expect(h.native.state.busy).toBe(true);
        h.native.state.kind = 'prompt'; h.native.state.editor = 'draft';
        h.native.confirmIdle(); expect(h.native.state.busy).toBe(true);
    });

    it('cannot send text while a native dialog owns input', async () => {
        const h = harness(); h.native.state.kind = 'permission';
        await expect(h.native.submit('hello', true, async () => {})).rejects.toThrow('dialog');
        expect(h.write).not.toHaveBeenCalled();
    });

    it('submits compact through native completion and waits for the actual compaction result', async () => {
        const h = harness();
        // A final hook can still contain the previous zero-context snapshot.
        (h.native as unknown as { status: unknown }).status = parseAgyNativeStatus('{"agent_state":"idle","context_window":{"context_window_size":100000,"used_percentage":0}}');
        let revision = 0;
        vi.spyOn(h.native, 'revision', 'get').mockImplementation(() => revision);
        h.write.mockImplementation(key => {
            revision++;
            if (key.startsWith('\x1b[200~')) h.native.state = { ...h.native.state, kind: 'command', editor: '/compact' };
            else if (key === '\r') h.native.state = { ...h.native.state, kind: 'prompt', editor: '', busy: true, lines: ['> /compact', 'Compacting conversation…'] };
        });
        const wait = vi.spyOn(h.native, 'waitForChange').mockImplementation(async () => {
            h.native.state = { ...h.native.state, busy: false, lines: ['> /compact', '── Conversation compacted ──', '12 steps summarized · context 50k → 10k', '>', '? for shortcuts'] };
        });
        await expect(h.native.compact()).resolves.toContain('12 steps summarized');
        expect(wait).toHaveBeenCalledOnce();
        expect(h.write.mock.calls.map(([key]) => key)).toEqual(['\x1b[200~/compact\x1b[201~', '\r']);
    });

    it('accepts repeated native empty-compaction results without treating history as a current result', async () => {
        const h = harness(); let revision = 0;
        const separator = '─'.repeat(40);
        const empty = [separator, '> Nothing to compact yet.', separator, '? for shortcuts'];
        h.native.state.lines = empty;
        vi.spyOn(h.native, 'revision', 'get').mockImplementation(() => revision);
        h.write.mockImplementation(key => {
            revision++;
            h.native.state = key === '\r'
                ? { ...h.native.state, kind: 'prompt', editor: '', lines: empty }
                : { ...h.native.state, kind: 'command', editor: '/compact', lines: [separator, '> /compact', separator] };
        });
        await expect(h.native.compact()).resolves.toBe('Nothing to compact yet.');
        await expect(h.native.compact()).resolves.toBe('Nothing to compact yet.');
        expect(h.write).toHaveBeenCalledTimes(4);
    });

    it('has nothing to compact before the first native conversation exists', async () => {
        const h = harness(); h.native.sessionId = null;
        await expect(h.native.compact()).resolves.toBe('Nothing to compact yet.');
        expect(h.write).not.toHaveBeenCalled();
    });

    it('reports an unavailable native command immediately and clears the failed terminal through normal cleanup', async () => {
        const h = harness(); let revision = 0;
        vi.spyOn(h.native, 'revision', 'get').mockImplementation(() => revision);
        h.write.mockImplementation(key => {
            revision++;
            h.native.state = key === '\r'
                ? { ...h.native.state, kind: 'other', editor: null, lines: ['─'.repeat(40), '> Unknown command: /compact', '─'.repeat(40)] }
                : { ...h.native.state, kind: 'command', editor: '/compact' };
        });
        await expect(h.native.compact()).rejects.toThrow('does not expose /compact');
        expect(h.native.failure).toBeInstanceOf(Error);
    });

    it('does not compact an active turn or press Enter when the pasted command differs', async () => {
        const h = harness();
        h.native.state.busy = true;
        await expect(h.native.compact()).rejects.toThrow('idle');
        expect(h.write).not.toHaveBeenCalled();
        h.native.state.busy = false;
        let revision = 0;
        vi.spyOn(h.native, 'revision', 'get').mockImplementation(() => revision);
        h.write.mockImplementation(() => { revision++; h.native.state = { ...h.native.state, kind: 'command', editor: '/clear' }; });
        await expect(h.native.compact()).rejects.toThrow('input changed');
        expect(h.write).toHaveBeenCalledOnce();
    });

    it('does not mistake an old compaction result for the new operation finishing', async () => {
        const h = harness(); let revision = 0;
        h.native.state.lines = ['> /compact', '── Conversation compacted ──', 'old summary'];
        vi.spyOn(h.native, 'revision', 'get').mockImplementation(() => revision);
        h.write.mockImplementation(key => {
            revision++;
            h.native.state.editor = key === '\r' ? '' : '/compact';
        });
        const wait = vi.spyOn(h.native, 'waitForChange').mockImplementation(async () => {
            h.native.failure = new Error('Native stopped during compaction');
        });
        await expect(h.native.compact()).rejects.toThrow('stopped during compaction');
        expect(wait).toHaveBeenCalledOnce();
    });

    it('marks a failure at Enter uncertain instead of retrying the paste', async () => {
        const h = harness(); let revision = 0;
        vi.spyOn(h.native, 'revision', 'get').mockImplementation(() => revision);
        h.write.mockImplementation(key => {
            if (key === '\r') throw new Error('Lost terminal');
            revision++; h.native.state.editor = 'hello';
        });
        await expect(h.native.submit('hello', false, async () => {})).rejects.toBeInstanceOf(AgyIndeterminateDeliveryError);
        expect(h.write).toHaveBeenCalledTimes(2);
    });

    it('navigates to Deny and rechecks the native request immediately before Enter', async () => {
        const h = harness();
        const menu = { target: 'echo ok', question: 'Run this command?', selected: 1, identity: 'permission',
            options: [{ index: 1, text: 'Yes, run command' }, { index: 2, text: 'Yes, and always allow' }, { index: 3, text: 'No, cancel' }] };
        h.native.state = { ...h.native.state, kind: 'permission', permission: menu };
        h.write.mockImplementation(key => { if (key === '\x1b[B') menu.selected++; });
        const validate = vi.fn(async () => true);
        await h.native.respond(menu, 'denied', validate);
        expect(h.write.mock.calls.map(([key]) => key)).toEqual(['\x1b[B', '\x1b[B', '\r']);
        expect(validate).toHaveBeenCalledTimes(2);
    });

    it('does not press Enter if the request changes during menu navigation', async () => {
        const h = harness();
        const menu = { target: 'echo ok', question: 'Run this command?', selected: 2, identity: 'permission',
            options: [{ index: 1, text: 'Yes, run command' }, { index: 2, text: 'No, cancel' }] };
        h.native.state = { ...h.native.state, kind: 'permission', permission: menu };
        h.write.mockImplementation(key => { if (key === '\x1b[A') menu.selected--; });
        const validate = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
        await expect(h.native.respond(menu, 'approved', validate)).rejects.toThrow('no longer active');
        expect(h.write).toHaveBeenCalledExactlyOnceWith('\x1b[A');
    });

    it('selects the live conversation grant even when the settings rule precedes it', async () => {
        const { native, write } = harness();
        const target = 'hapi/inspect_peer';
        const menu = { target, question: 'Allow calling this tool?', selected: 1, identity: 'mcp',
            options: [
                { index: 1, text: 'Yes, allow tool call' },
                { index: 2, text: `Yes, and always allow tool '${target}' (Persist to settings.json)` },
                { index: 3, text: `Yes, and always allow tool '${target}' in this conversation` },
                { index: 4, text: 'No, deny tool call' },
            ] };
        native.state = { ...native.state, kind: 'permission', permission: menu };
        write.mockImplementation(key => { if (key === '\x1b[B') menu.selected++; });
        const validate = vi.fn(async () => true);
        await native.respond(menu, 'approved_for_session', validate);
        expect(write.mock.calls.map(([key]) => key)).toEqual(['\x1b[B', '\x1b[B', '\r']);
        expect(menu.selected).toBe(3);
        expect(validate).toHaveBeenCalledTimes(2);
    });

    it('checks only fresh native server denials for the submitted MCP conversation and step', async () => {
        const { native, write } = harness();
        const directory = mkdtempSync(join(tmpdir(), 'hapi-agy-denial-'));
        try {
            (native as unknown as { directory: string }).directory = directory;
            const path = join(directory, 'native.log');
            const menu = { target: 'hapi/inspect_peer', question: 'Allow calling this tool?', selected: 2, identity: 'mcp',
                options: [{ index: 1, text: 'Yes, allow tool call' }, { index: 2, text: 'No, deny tool call' }] };
            native.state = { ...native.state, kind: 'permission', permission: menu };
            const prefix = 'I1211 16:10:48.171341    1463 server.go:3121] ';
            const message = `Tool confirmation for conversation ${native.sessionId} step 2 (type=*gemini_coder_go_proto.Step_Generic approved=false)\n`;
            writeFileSync(path, prefix + message);
            const check = await native.respond(menu, 'denied', async () => true, 2);
            expect(write).toHaveBeenCalledExactlyOnceWith('\r');
            appendFileSync(path, message + prefix + message.replace('step 2', 'step 3') + prefix + message.replace('approved=false', 'approved=true')
                + prefix + message.replace(native.sessionId!, 'another-conversation'));
            expect(await check!()).toBe(false);
            appendFileSync(path, prefix + message);
            expect(await check!()).toBe(true);
        } finally { rmSync(directory, { recursive: true, force: true }); }
    });

    it('waits for the structured native approval status before sending any keys', async () => {
        const h = harness();
        const menu = { target: 'echo ok', question: 'Run this command?', selected: 1, identity: 'permission',
            options: [{ index: 1, text: 'Yes, run command' }, { index: 2, text: 'No, cancel' }] };
        h.native.state = { ...h.native.state, kind: 'permission', permission: menu };
        h.permissionPending.mockReturnValue(false);
        const refresh = vi.spyOn(h.native, 'refreshStatus').mockResolvedValue();
        const wait = vi.spyOn(h.native, 'waitForChange').mockImplementation(async () => {
            expect(h.write).not.toHaveBeenCalled();
            h.permissionPending.mockReturnValue(true);
        });

        await h.native.respond(menu, 'approved', async () => true);

        expect(wait).toHaveBeenCalledOnce();
        expect(refresh).toHaveBeenCalledTimes(3);
        expect(h.write).toHaveBeenCalledExactlyOnceWith('\r');
    });

    it('never answers a matching screen and DB request without native approval focus', async () => {
        vi.useFakeTimers();
        const h = harness();
        const menu = { target: 'echo ok', question: 'Run this command?', selected: 1, identity: 'permission',
            options: [{ index: 1, text: 'Yes, run command' }, { index: 2, text: 'No, cancel' }] };
        h.native.state = { ...h.native.state, kind: 'permission', permission: menu };
        h.permissionPending.mockReturnValue(false);

        const response = expect(h.native.respond(menu, 'approved', async () => true)).rejects.toThrow('active native approval');
        await vi.advanceTimersByTimeAsync(2_000);
        await response;

        expect(h.write).not.toHaveBeenCalled();
    });

    it('does not press Enter when native approval focus clears during navigation', async () => {
        const h = harness();
        const menu = { target: 'echo ok', question: 'Run this command?', selected: 2, identity: 'permission',
            options: [{ index: 1, text: 'Yes, run command' }, { index: 2, text: 'No, cancel' }] };
        h.native.state = { ...h.native.state, kind: 'permission', permission: menu };
        h.write.mockImplementation(key => {
            if (key === '\x1b[A') {
                menu.selected--;
                h.permissionPending.mockReturnValue(false);
            }
        });

        await expect(h.native.respond(menu, 'approved', async () => true)).rejects.toThrow('active native approval');

        expect(h.write).toHaveBeenCalledExactlyOnceWith('\x1b[A');
    });

    it('drives multi-question single-select, multi-select, write-in, and skip answers safely', async () => {
        const h = harness();
        let revision = 0;
        vi.spyOn(h.native, 'revision', 'get').mockImplementation(() => revision);
        const makeQ1 = () => ({
            index: 1, total: 2, prompt: 'Location?', multiSelect: false, selected: 1, writingIn: false, writeInText: '', identity: 'q1',
            options: [
                { index: 1, text: '(Recommended) Auto', checked: false, writeIn: false },
                { index: 2, text: 'Prompt', checked: false, writeIn: false },
                { index: 3, text: 'Write-in...', checked: false, writeIn: true },
            ],
        });
        const makeQ2 = () => ({
            index: 2, total: 2, prompt: 'Flags?', multiSelect: true, selected: 1, writingIn: false, writeInText: '', identity: 'q2',
            options: [
                { index: 1, text: 'Remember', checked: false, writeIn: false },
                { index: 2, text: 'Auto export', checked: false, writeIn: false },
                { index: 3, text: 'Write-in...', checked: false, writeIn: true },
            ],
        });
        h.native.state = { ...h.native.state, kind: 'question', question: makeQ1() };
        h.write.mockImplementation(key => {
            revision++;
            const q = h.native.state.question;
            if (!q) return;
            if (q.writingIn) {
                if (key.startsWith('\x1b[200~')) {
                    q.writeInText = key.slice('\x1b[200~'.length, -'\x1b[201~'.length);
                } else if (key === '\r') {
                    h.native.state = q.index < q.total
                        ? { ...h.native.state, kind: 'question', question: makeQ2() }
                        : { ...h.native.state, kind: 'prompt', busy: true, question: undefined };
                }
                return;
            }
            if (key === '\x1b[B') q.selected++;
            else if (key === '\x1b[A') q.selected--;
            else if (key === ' ') {
                const opt = q.options.find(item => item.index === q.selected);
                if (opt) opt.checked = !opt.checked;
            } else if (key === '\r') {
                const opt = q.options.find(item => item.index === q.selected);
                if (opt?.writeIn) {
                    q.writingIn = true;
                } else {
                    h.native.state = q.index < q.total
                        ? { ...h.native.state, kind: 'question', question: makeQ2() }
                        : { ...h.native.state, kind: 'prompt', busy: true, question: undefined };
                }
            } else if (key === '\x1b') {
                h.native.state = q.index < q.total
                    ? { ...h.native.state, kind: 'question', question: makeQ2() }
                    : { ...h.native.state, kind: 'prompt', busy: true, question: undefined };
            }
        });

        await h.native.answerQuestion([
            { optionIndices: [1] },
            { optionIndices: [0, 1], writeIn: 'also notify' },
        ], async () => true);

        expect(h.write.mock.calls.map(([key]) => key)).toEqual([
            '\x1b[B', '\r',
            ' ', '\x1b[B', ' ', '\x1b[B', '\r', '\x1b[200~also notify\x1b[201~', '\r',
        ]);
        expect(h.native.state.kind).toBe('prompt');

        h.write.mockClear();
        h.native.state = { ...h.native.state, kind: 'question', question: makeQ1() };
        await h.native.answerQuestion([{ optionIndices: [], skip: true }, { optionIndices: [], skip: true }], async () => true);
        expect(h.write.mock.calls.map(([key]) => key)).toEqual(['\x1b', '\x1b']);
    });

    it('survives transient partial redraw frames, ignores write-in placeholders, and rejects unmatched non-skip answers', async () => {
        const h = harness();
        let revision = 0;
        vi.spyOn(h.native, 'revision', 'get').mockImplementation(() => revision);
        const makeQ = () => ({
            index: 1, total: 1, prompt: 'Flags?', multiSelect: true, selected: 1, writingIn: false, writeInText: '', identity: 'q1',
            options: [
                { index: 1, text: 'Remember', checked: false, writeIn: false },
                { index: 2, text: 'Write-in...', checked: false, writeIn: true },
            ],
        });
        const q = makeQ();
        h.native.state = { ...h.native.state, kind: 'question', question: q };

        await expect(h.native.answerQuestion([{ optionIndices: [99] }], async () => true)).rejects.toThrow('did not match any available option');
        expect(h.write).not.toHaveBeenCalled();

        let pendingRepaint: (() => void) | null = null;
        vi.spyOn(h.native, 'waitForChange').mockImplementation(async () => {
            if (pendingRepaint) {
                const fn = pendingRepaint;
                pendingRepaint = null;
                fn();
            }
        });
        h.write.mockImplementation(key => {
            revision++;
            if (key === ' ') {
                // Simulate a partial VT clear ('other') before the checked frame paints.
                h.native.state = { ...h.native.state, kind: 'other', question: undefined };
                pendingRepaint = () => {
                    q.options[0]!.checked = true;
                    h.native.state = { ...h.native.state, kind: 'question', question: q };
                };
            } else if (key === '\x1b[B') {
                h.native.state = { ...h.native.state, kind: 'other', question: undefined };
                pendingRepaint = () => {
                    q.selected = 2;
                    h.native.state = { ...h.native.state, kind: 'question', question: q };
                };
            } else if (key === '\r' && !q.writingIn) {
                q.writingIn = true;
                q.writeInText = 'Type your answer...'; // placeholder before paste
            } else if (key.startsWith('\x1b[200~')) {
                // First tick only bumps revision (e.g. status repaint) without pasting yet.
                pendingRepaint = () => {
                    revision++;
                    q.writeInText = key.slice('\x1b[200~'.length, -'\x1b[201~'.length);
                };
            } else if (key === '\r' && q.writingIn) {
                expect(q.writeInText).toBe('custom note');
                h.native.state = { ...h.native.state, kind: 'prompt', busy: true, question: undefined };
            }
        });

        await h.native.answerQuestion([{ optionIndices: [0], writeIn: 'custom note' }], async () => true);
        expect(h.native.state.kind).toBe('prompt');
    });

    it('reconciles pre-checked multi-select options by unchecking unselected choices before submitting', async () => {
        const h = harness();
        const submitted: string[][] = [];
        const q = {
            index: 1, total: 1, prompt: 'Tools?', multiSelect: true, selected: 1, writingIn: false, writeInText: '', identity: 'q-reconcile',
            options: [
                { index: 1, text: 'Email', checked: true, writeIn: false },
                { index: 2, text: 'Calendar', checked: false, writeIn: false },
                { index: 3, text: 'Slack', checked: true, writeIn: false },
                { index: 4, text: 'Write-in...', checked: false, writeIn: true },
            ],
        };
        h.native.state = { ...h.native.state, kind: 'question', question: q };
        h.write.mockImplementation(key => {
            if (key === '\x1b[B') q.selected++;
            else if (key === '\x1b[A') q.selected--;
            else if (key === ' ') {
                const opt = q.options.find(item => item.index === q.selected);
                if (opt) opt.checked = !opt.checked;
            } else if (key === '\r') {
                submitted.push(q.options.filter(opt => !opt.writeIn && opt.checked).map(opt => opt.text));
                h.native.state = { ...h.native.state, kind: 'prompt', busy: true, question: undefined };
            }
        });

        await h.native.answerQuestion([{ optionIndices: [1] }], async () => true);
        expect(submitted).toEqual([['Calendar']]);
        expect(h.native.state.kind).toBe('prompt');
    });

    it('refuses to send question keystrokes when live option labels do not match expected order', async () => {
        const h = harness();
        h.native.state = {
            ...h.native.state,
            kind: 'question',
            question: {
                index: 1, total: 1, prompt: 'Pick tool?', multiSelect: false, selected: 1, writingIn: false, writeInText: '', identity: 'q-swapped',
                options: [
                    { index: 1, text: 'Calendar', checked: false, writeIn: false },
                    { index: 2, text: 'Email', checked: false, writeIn: false },
                    { index: 3, text: 'Write-in...', checked: false, writeIn: true },
                ],
            },
        };

        await expect(h.native.answerQuestion(
            [{ optionIndices: [0], expectedOptions: ['Email', 'Calendar'] }],
            async () => true
        )).rejects.toThrow('no longer active');
        expect(h.write).not.toHaveBeenCalled();
    });

    it('rejects answering when a different prompt with the same choices repaints during async revalidation', async () => {
        const h = harness();
        h.native.state = {
            ...h.native.state,
            kind: 'question',
            question: {
                index: 1, total: 1, prompt: 'Enable desktop notifications?', multiSelect: false, selected: 1, writingIn: false, writeInText: '',
                identity: JSON.stringify([1, 1, 'Enable desktop notifications?', false, [[1, 'Yes', false], [2, 'No', false], [3, 'Write-in...', true]]]),
                options: [
                    { index: 1, text: 'Yes', checked: false, writeIn: false },
                    { index: 2, text: 'No', checked: false, writeIn: false },
                    { index: 3, text: 'Write-in...', checked: false, writeIn: true },
                ],
            },
        };

        await expect(h.native.answerQuestion(
            [{ optionIndices: [0], expectedOptions: ['Yes', 'No'] }],
            async () => {
                // Repaint a completely different prompt with the exact same page & options
                // while the async transcript revalidation is in flight.
                h.native.state = {
                    ...h.native.state,
                    kind: 'question',
                    question: {
                        index: 1, total: 1, prompt: 'Delete production database?', multiSelect: false, selected: 1, writingIn: false, writeInText: '',
                        identity: JSON.stringify([1, 1, 'Delete production database?', false, [[1, 'Yes', false], [2, 'No', false], [3, 'Write-in...', true]]]),
                        options: [
                            { index: 1, text: 'Yes', checked: false, writeIn: false },
                            { index: 2, text: 'No', checked: false, writeIn: false },
                            { index: 3, text: 'Write-in...', checked: false, writeIn: true },
                        ],
                    },
                };
                return true;
            }
        )).rejects.toThrow('no longer active');
        expect(h.write).not.toHaveBeenCalled();
    });

    it('rejects Enter when highlighted focus shifts to another option during async revalidation', async () => {
        const h = harness();
        const identity = JSON.stringify([1, 1, ['Pick tool?'], false, [[1, ['Email'], false], [2, ['Calendar'], false], [3, ['Write-in...'], true]]]);
        const makeDialog = (selected: number) => ({
            index: 1, total: 1, prompt: 'Pick tool?', promptSegments: ['Pick tool?'], multiSelect: false, selected, writingIn: false, writeInText: '',
            identity,
            options: [
                { index: 1, text: 'Email', segments: ['Email'], checked: false, writeIn: false },
                { index: 2, text: 'Calendar', segments: ['Calendar'], checked: false, writeIn: false },
                { index: 3, text: 'Write-in...', segments: ['Write-in...'], checked: false, writeIn: true },
            ],
        });
        h.native.state = { ...h.native.state, kind: 'question', question: makeDialog(1) };

        let calls = 0;
        await expect(h.native.answerQuestion(
            [{ optionIndices: [0], expectedOptions: ['Email', 'Calendar'] }],
            async () => {
                calls++;
                if (calls === 2) {
                    // Focus shifts from row 1 (Email) to row 2 (Calendar) while revalidating before Enter.
                    h.native.state = { ...h.native.state, kind: 'question', question: makeDialog(2) };
                }
                return true;
            }
        )).rejects.toThrow('no longer active');
        expect(h.write).not.toHaveBeenCalled();
    });

    it('rejects multi-select submission when a checkbox changes during final async revalidation', async () => {
        const h = harness();
        const identity = JSON.stringify([1, 1, ['Pick tools?'], true, [[1, ['Email'], false], [2, ['Calendar'], false], [3, ['Write-in...'], true]]]);
        const q = {
            index: 1, total: 1, prompt: 'Pick tools?', promptSegments: ['Pick tools?'], multiSelect: true, selected: 1, writingIn: false, writeInText: '',
            identity,
            options: [
                { index: 1, text: 'Email', segments: ['Email'], checked: false, writeIn: false },
                { index: 2, text: 'Calendar', segments: ['Calendar'], checked: false, writeIn: false },
                { index: 3, text: 'Write-in...', segments: ['Write-in...'], checked: false, writeIn: true },
            ],
        };
        h.native.state = { ...h.native.state, kind: 'question', question: q };
        h.write.mockImplementation(key => {
            if (key === ' ') q.options[0]!.checked = !q.options[0]!.checked;
        });

        let calls = 0;
        await expect(h.native.answerQuestion(
            [{ optionIndices: [0], expectedOptions: ['Email', 'Calendar'] }],
            async () => {
                calls++;
                // Call 1: page entry; Call 2: before Space toggle on Email;
                // Call 3: final validation right before Enter — mutate Calendar to checked.
                if (calls === 3) {
                    q.options[1]!.checked = true;
                }
                return true;
            }
        )).rejects.toThrow('no longer active');
        expect(h.write.mock.calls.map(([key]) => key)).toEqual([' ']);
    });

    it('rejects write-in answers on choice-only questions that have no Write-in row', async () => {
        const h = harness();
        const identity = JSON.stringify([1, 1, ['Confirm?'], false, [[1, ['Yes'], false], [2, ['No'], false]]]);
        h.native.state = {
            ...h.native.state,
            kind: 'question',
            question: {
                index: 1, total: 1, prompt: 'Confirm?', promptSegments: ['Confirm?'], multiSelect: false, selected: 1, writingIn: false, writeInText: '',
                identity,
                options: [
                    { index: 1, text: 'Yes', segments: ['Yes'], checked: false, writeIn: false },
                    { index: 2, text: 'No', segments: ['No'], checked: false, writeIn: false },
                ],
            },
        };

        await expect(h.native.answerQuestion(
            [{ optionIndices: [], expectedOptions: ['Yes', 'No'], writeIn: 'Maybe' }],
            async () => true
        )).rejects.toThrow('does not support write-in');
        expect(h.write).not.toHaveBeenCalled();
    });

    it('revalidates a recovered form before navigating back to earlier questions', async () => {
        const h = harness();
        const page2 = {
            index: 2, total: 2, prompt: 'Second?', promptSegments: ['Second?'], multiSelect: false, selected: 1, writingIn: false, writeInText: '',
            identity: JSON.stringify([2, 2, ['Second?'], false, [[1, ['Yes'], false], [2, ['No'], false]]]),
            options: [
                { index: 1, text: 'Yes', segments: ['Yes'], checked: false, writeIn: false },
                { index: 2, text: 'No', segments: ['No'], checked: false, writeIn: false },
            ],
        };
        h.native.state = { ...h.native.state, kind: 'question', question: page2 };
        await expect(h.native.answerQuestion(
            [
                { optionIndices: [0], expectedOptions: ['Alpha'] },
                { optionIndices: [1], expectedOptions: ['Yes', 'No'] },
            ],
            async () => false
        )).rejects.toThrow('no longer active');
        expect(h.write).not.toHaveBeenCalled();
    });
});
