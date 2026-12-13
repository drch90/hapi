import { describe, expect, it, vi } from 'vitest';
import { RPC_METHODS } from '@hapi/protocol/rpcMethods';
import type { AgentState } from '@/api/types';
import { AgyPtyPermissionHandler } from './permissionHandler';
import type { AgyPermissionDecision, AgyProcess } from './nativeProcess';
import { AgyQuestionWriteInUnsupportedError, permissionOption } from './nativeProcess';
import type { AgyNativeStep } from './transcript';
import { AgyTerminalScreen, readAgyTerminalState } from './terminalState';

function request(id = 'call-1', command = 'echo ok'): AgyNativeStep {
    return { index: 2, type: 132, status: 9, terminal: false, failed: false, invalidated: false, createdAt: 0, executionId: 'run',
        userText: '', interrupting: false, text: '', thinking: '', messageId: '', model: '', error: '',
        tool: { id, name: 'run_command', input: { CommandLine: command }, summary: '', output: '' },
        permission: { kind: 'permission', variant: 21, action: 'command', target: command, description: '', reason: '' } };
}

function harness(cwd = '/workspace') {
    let state: AgentState = {};
    let rpc!: (value: { id: string; approved: boolean; decision?: string; answers?: Record<string, unknown> }) => Promise<void>;
    let steps: AgyNativeStep[] = [request()];
    let active = true;
    const client = { updateAgentState: (fn: (state: AgentState) => AgentState) => { state = fn(state); },
        rpcHandlerManager: { registerHandler: vi.fn((method, handler) => { if (method === RPC_METHODS.Permission) rpc = handler; }) } };
    const native = {
        state: { kind: 'permission', permission: { target: 'echo ok', question: 'Run this command?', selected: 1, identity: 'menu',
            options: [{ index: 1, text: 'Yes, run command' }, { index: 2, text: 'Yes, and always allow in this conversation' },
                { index: 3, text: 'Yes, always allow (Persist to settings.json)' }, { index: 4, text: 'No, cancel' }] } },
        failure: null,
        waitForChange: async () => {},
        respond: vi.fn(async (menu, choice: AgyPermissionDecision, validate): ReturnType<AgyProcess['respond']> => {
            if (!await validate(menu)) throw new Error('Request changed');
            steps[0] = { ...steps[0]!, status: 2, permission: undefined,
                decision: { ordinal: 1, approved: choice !== 'denied', target: '', scope: choice === 'approved_for_session' ? 2 : 1 } };
        }),
        answerQuestion: vi.fn(async (answers, validate) => {
            if (!await validate()) throw new Error('Question changed');
            steps[0] = {
                ...steps[0]!,
                status: 3,
                terminal: true,
                permission: undefined,
                questionDecision: {
                    cancelled: false,
                    responses: answers.map((item: { optionIndices: number[]; writeIn?: string; skip?: boolean }) => ({
                        selectedOptionIds: item.optionIndices.map((idx: number) => String(idx + 1)),
                        writeInResponse: item.writeIn ?? '',
                        skipped: item.skip === true,
                    })),
                },
            };
        }),
    };
    const abort = vi.fn(async () => { active = false; });
    const errors = vi.fn();
    const source = { read: async (fromIndex: number) => steps.filter(step => step.index >= fromIndex),
        readIndices: async (indices: readonly number[]) => steps.filter(step => indices.includes(step.index)),
        maxIndex: async () => Math.max(...steps.map(s => s.index)), close() {} };
    const handler = new AgyPtyPermissionHandler(client as never, native as unknown as AgyProcess, source, () => active, abort, errors, cwd);
    return { handler, native, errors, abort, state: () => state, current: () => steps[0]!,
        setStep: (value: AgyNativeStep) => { steps = [value]; },
        setSteps: (values: AgyNativeStep[]) => { steps = values; },
        sync: () => handler.sync(steps),
        pending: (toolId: string) => Object.values(state.requests ?? {}).find(value => value.toolCallId === toolId),
        completed: (toolId: string) => Object.values(state.completedRequests ?? {}).find(value => value.toolCallId === toolId),
        reply: (id: string) => rpc({ id, approved: true }),
        answer: (approved: boolean, decision?: string, answers?: Record<string, unknown>) => {
            const current = steps[0]!;
            const id = [...Object.entries(state.requests ?? {}), ...Object.entries(state.completedRequests ?? {})]
                .find(([, value]) => value.toolCallId === current.tool!.id)?.[0] ?? current.tool!.id;
            return rpc({ id, approved, decision, ...(answers ? { answers } : {}) });
        } };
}

describe('native Antigravity approval bridge', () => {
    const peerTarget = 'hapi/inspect_peer';
    const peerDialog = [
        'MCP', '─'.repeat(80), '', peerTarget, '', 'Allow calling this tool?',
        '> 1. Yes, allow tool call',
        `  2. Yes, and always allow tool '${peerTarget}' in this conversation`,
        `  3. Yes, and always allow tool '${peerTarget}' (Persist to settings.json)`,
        '  4. No, deny tool call',
        `  5. No, and always deny tool '${peerTarget}' in this conversation`,
        `  6. No, and always deny tool '${peerTarget}' (Persist to settings.json)`,
        '  ↑/↓ Navigate · tab Amend', 'esc to cancel                   Gemini · low',
    ];

    function readPeerMenu(lines = peerDialog) {
        const screen = new AgyTerminalScreen();
        screen.write(lines.join('\r\n'));
        return readAgyTerminalState(screen).permission;
    }

    function peerStep(name: string, input: unknown): AgyNativeStep {
        const step = request('peer-call');
        return {
            ...step,
            tool: { ...step.tool!, name, input },
            permission: { ...step.permission!, action: 'mcp', target: peerTarget },
        };
    }

    it.each([
        { name: 'mcp_hapi_inspect_peer', input: { sessionIdPrefix: 'peer' }, approved: true },
        { name: 'call_mcp_tool', input: { ServerName: 'hapi', ToolName: 'inspect_peer', Arguments: { sessionIdPrefix: 'peer' } }, approved: false },
    ])('waits for a decision on the native MCP panel for $name', async ({ name, input, approved }) => {
        const h = harness();
        const menu = readPeerMenu()!;
        expect(menu.target).toBe(peerTarget);
        expect(permissionOption(menu, 'approved')).toBe(1);
        expect(permissionOption(menu, 'denied')).toBe(4);
        h.native.state.permission = menu;
        h.setStep(peerStep(name, input));
        h.sync();
        expect(h.pending('peer-call')).toMatchObject({ tool: name, arguments: input });
        expect(h.native.respond).not.toHaveBeenCalled();
        await h.answer(approved);
        expect(h.native.respond).toHaveBeenCalledExactlyOnceWith(menu, approved ? 'approved' : 'denied', expect.any(Function), h.current().index);
        expect(h.completed('peer-call')?.status).toBe(approved ? 'approved' : 'denied');
    });

    it.each([true, false])('records an MCP denial on a canceled step only with a fresh native denial (acknowledged=%s)', async acknowledged => {
        const h = harness();
        const step = peerStep('call_mcp_tool', {});
        h.setStep(step);
        h.native.state.permission = readPeerMenu()!;
        h.sync();
        h.native.respond.mockImplementationOnce(async () => {
            h.setStep({ ...step, terminal: true, failed: true, status: 6, permission: undefined });
            return async () => {
                h.setStep(request('next'));
                return acknowledged;
            };
        });
        await h.answer(false);
        expect(h.completed('peer-call')?.status).toBe(acknowledged ? 'denied' : 'canceled');
        expect(h.native.respond).toHaveBeenCalledOnce();
    });

    it('preserves the MCP tool identity and scopes explicit session grants to its server/tool pair', async () => {
        const h = harness();
        const name = 'mcp_one_two_three';
        const input = { CommandLine: 'example' };
        const show = (id: string, target: string) => {
            const step = peerStep(name, input);
            h.setStep({ ...step, tool: { ...step.tool!, id }, permission: { ...step.permission!, target } });
            h.native.state.permission = readPeerMenu(peerDialog.map(line => line.replace(peerTarget, target)))!;
            h.sync();
        };
        show('first', 'one_two/three');
        expect(h.pending('first')).toMatchObject({ tool: name, arguments: input });
        await h.answer(true, 'approved_for_session');
        expect(h.native.respond.mock.calls[0]![1]).toBe('approved_for_session');
        expect(h.completed('first')?.decision).toBe('approved_for_session');
        show('second', 'one/two_three');
        expect(h.pending('second')).toBeDefined();
        expect(h.native.respond).toHaveBeenCalledOnce();
    });

    it('uses the unique conversation option for the exact MCP resource regardless of menu order', () => {
        const menu = readPeerMenu()!;
        const label = `Yes, and always allow tool '${peerTarget}' in this conversation`;
        const options = [
            { index: 1, text: `Yes, and always allow tool '${peerTarget}' (Persist to settings.json)` },
            { index: 2, text: "Yes, and always allow tool 'hapi/*' in this conversation" },
            { index: 3, text: 'Yes, allow tool call' },
            { index: 4, text: 'No, deny tool call' },
        ];
        expect(permissionOption({ ...menu, options }, 'approved_for_session')).toBeNull();
        options.push({ index: 5, text: label });
        expect(permissionOption({ ...menu, options }, 'approved_for_session')).toBe(5);
        expect(permissionOption({ ...menu, options: [...options, { index: 5, text: 'Yes, always allow (Persist to settings.json)' }] }, 'approved_for_session')).toBeNull();
        options.push({ index: 6, text: label });
        expect(permissionOption({ ...menu, options }, 'approved_for_session')).toBeNull();
    });

    it.each([
        { scope: undefined, rules: ['mcp(hapi/inspect_peer)'], result: 'approved_for_session' },
        { scope: undefined, rules: ['mcp(hapi/ping_peer)'], result: 'approved' },
        { scope: 2, rules: ['mcp(hapi/ping_peer)'], result: 'approved' },
        { scope: 4, rules: ['mcp(hapi/inspect_peer)'], result: 'approved' },
        { scope: undefined, rules: [], result: 'approved' },
    ])('reports the scope of the new approval receipt (scope=$scope, rules=$rules)', async ({ scope, rules, result }) => {
        const h = harness();
        const oldReceipt = { ordinal: 1, approved: true, target: '', scope: 2 };
        const step = { ...peerStep('mcp_hapi_inspect_peer', {}), decision: oldReceipt };
        h.native.state.permission = readPeerMenu()!;
        h.setStep(step);
        h.sync();
        h.native.respond.mockImplementationOnce(async () => {});
        h.native.waitForChange = async () => {
            h.setStep({ ...step, status: 3, permission: undefined,
                decision: { ordinal: 2, approved: true, target: '', scope, allowRules: rules } });
        };
        await h.answer(true, 'approved_for_session');
        expect(h.completed('peer-call')?.decision).toBe(result);
        // If agy ever asks again, HAPI must honor the live prompt.
        h.setStep(step);
        h.sync();
        expect(h.pending('peer-call')).toBeDefined();
        expect(h.native.respond).toHaveBeenCalledOnce();
    });

    it('requires the live MCP panel, a unique matching MCP request and both one-time choices', async () => {
        const h = harness();
        const menu = readPeerMenu()!;
        const step = peerStep('mcp_hapi_inspect_peer', {});
        const other = { ...step, index: step.index + 1, tool: { ...step.tool!, id: 'other-call' } };
        expect(readPeerMenu(peerDialog.slice(1))).toBeUndefined();
        expect(readPeerMenu([...peerDialog, '─'.repeat(80), '>', '─'.repeat(80), '? for shortcuts'])).toBeUndefined();
        h.native.state.permission = menu;
        for (const permission of [{ ...step.permission!, target: 'other/inspect_peer' }, { ...step.permission!, action: 'command' }]) {
            h.setStep({ ...step, permission });
            h.sync();
            expect(h.handler.pending).toBe(false);
        }
        for (const once of ['Yes, allow tool call', 'No, deny tool call']) {
            h.native.state.permission = { ...menu, options: menu.options.filter(option => option.text !== once) };
            h.setStep(step);
            h.sync();
            expect(h.handler.pending).toBe(false);
        }
        h.native.state.permission = menu;
        h.setSteps([step, other]);
        h.sync();
        expect(h.handler.pending).toBe(false);
        h.setStep(step);
        h.sync();
        expect(h.pending('peer-call')).toBeDefined();
        h.setSteps([step, other]);
        await h.answer(true);
        expect(h.native.respond).not.toHaveBeenCalled();
        expect(h.completed('peer-call')?.status).toBe('canceled');
    });

    it('shows a real native pending tool and waits for the HAPI answer', async () => {
        const h = harness(); h.sync();
        expect(h.pending('call-1')).toMatchObject({ tool: 'Bash', arguments: { command: 'echo ok' }, toolCallId: 'call-1' });
        expect(Object.keys(h.state().requests!)[0]).not.toBe('call-1');
        expect(h.native.respond).not.toHaveBeenCalled();
        await h.answer(true);
        expect(h.native.respond).toHaveBeenCalledOnce();
        expect(h.native.respond.mock.calls[0]![1]).toBe('approved');
        expect(h.pending('call-1')).toBeUndefined();
        expect(h.completed('call-1')).toMatchObject({ status: 'approved', decision: 'approved' });
    });

    it('sends one native rejection and does not upgrade a denial to approval', async () => {
        const h = harness(); h.sync(); await h.answer(false);
        expect(h.native.respond.mock.calls[0]![1]).toBe('denied');
        expect(h.completed('call-1')).toMatchObject({ status: 'denied' });
    });

    it('remembers only the exact operation when agy offers no matching conversation rule', async () => {
        const h = harness(); h.sync(); await h.answer(true, 'approved_for_session');
        expect(h.native.respond.mock.calls[0]![1]).toBe('approved');
        h.setStep(request('call-2')); h.sync();
        await vi.waitFor(() => expect(h.completed('call-2')?.status).toBe('approved'));
        expect(h.native.respond).toHaveBeenCalledTimes(2);
        h.setStep(request('call-3', 'echo different'));
        h.native.state.permission.target = 'echo different';
        h.sync();
        expect(h.pending('call-3')).toBeDefined();
        expect(h.native.respond).toHaveBeenCalledTimes(2);
        h.handler.close();
    });

    it('requires a new user choice before upgrading an exact fallback grant to a command-prefix rule', async () => {
        const h = harness();
        h.sync();
        await h.answer(true, 'approved_for_session');
        const menu = h.native.state.permission;
        menu.options[1]!.text = "Yes, and always allow in this conversation for commands that start with 'echo'";
        h.setStep(request('call-2'));
        h.sync();
        expect(h.pending('call-2')).toBeDefined();
        expect(h.native.respond).toHaveBeenCalledOnce();
        await h.answer(true, 'approved_for_session');
        expect(h.native.respond.mock.calls[1]![1]).toBe('approved_for_session');
        expect(h.completed('call-2')?.decision).toBe('approved_for_session');
        expect(permissionOption({ ...menu, target: 'echoes ok' }, 'approved_for_session')).toBeNull();
    });

    it('ignores duplicate answers and answers to a withdrawn request', async () => {
        const h = harness(); h.sync(); await h.answer(true); await h.answer(true);
        expect(h.native.respond).toHaveBeenCalledOnce();
        h.setStep(request('call-2')); h.sync();
        h.setStep({ ...h.current(), status: 3, terminal: true, permission: undefined }); h.sync();
        await h.answer(true);
        expect(h.native.respond).toHaveBeenCalledOnce();
        expect(h.completed('call-2')?.status).toBe('canceled');
    });

    it('never creates an approval from terminal prose alone, unknown variants or ambiguous targets', () => {
        const h = harness();
        h.handler.sync([]);
        expect(h.state().requests).toBeUndefined();
        h.handler.sync([{ ...request(), permission: { ...request().permission!, kind: 'unsupported', variant: 23 } }]);
        expect(h.state().requests).toBeUndefined();
        h.handler.sync([request('one'), request('two')]);
        expect(h.state().requests).toBeUndefined();
        h.setStep(request('other', 'different command')); h.sync();
        expect(h.state().requests).toBeUndefined();
    });

    it('does not offer menus that have only persistent allow choices', () => {
        const h = harness(); h.native.state.permission.options.shift(); h.sync();
        expect(h.state().requests).toBeUndefined();
    });

    it('revalidates the exact request after an answer and leaves a newer operation alone', async () => {
        const h = harness(); h.sync();
        h.native.respond.mockImplementation(async (_menu, _approved, validate) => {
            h.setStep(request('new-call', 'new command'));
            expect(await validate()).toBe(false);
            throw new Error('Request changed');
        });
        await h.answer(true);
        expect(h.completed('call-1')?.status).toBe('canceled');
        expect(h.errors).not.toHaveBeenCalled();
    });

    it('clears pending state on close and can abort without pressing an allow key', async () => {
        const h = harness(); h.sync(); await h.answer(false, 'abort');
        expect(h.abort).toHaveBeenCalledOnce();
        expect(h.native.respond).not.toHaveBeenCalled();
        expect(h.completed('call-1')?.status).toBe('canceled');
        h.handler.close();
        await h.answer(true);
        expect(h.native.respond).not.toHaveBeenCalled();
    });

    it('does not reuse a reply ID when the same native tool requests approval again', async () => {
        const h = harness(); h.sync();
        const oldId = Object.keys(h.state().requests!)[0]!;
        h.setStep({ ...request(), permission: undefined, status: 3, terminal: true }); h.sync();
        h.setStep(request()); h.sync();
        const newId = Object.keys(h.state().requests!)[0]!;
        expect(newId).not.toBe(oldId);
        await h.reply(oldId);
        expect(h.native.respond).not.toHaveBeenCalled();
        expect(h.pending('call-1')).toBeDefined();
        await h.answer(true);
        expect(h.native.respond).toHaveBeenCalledOnce();
    });

    it('bridges native ask_question requests into AskUserQuestion cards and submits chosen answers', async () => {
        const h = harness();
        const qStep: AgyNativeStep = {
            index: 4, type: 132, status: 9, terminal: false, failed: false, invalidated: false, createdAt: 0, executionId: 'run',
            userText: '', interrupting: false, text: '', thinking: '', messageId: '', model: '', error: '',
            tool: {
                id: 'call-ask-1', name: 'ask_question', summary: '', output: '',
                input: {
                    questions: [
                        { is_multi_select: false, options: ['(Recommended) Auto', 'Prompt'], question: 'Save location?' },
                        { is_multi_select: true, options: ['Remember', 'Auto export'], question: 'Flags?' },
                    ],
                },
            },
            permission: {
                kind: 'question', variant: 22, action: 'ask_question', target: 'Save location?', description: '', reason: '',
                questions: [
                    { question: 'Save location?', options: [{ id: '1', text: '(Recommended) Auto' }, { id: '2', text: 'Prompt' }], multiSelect: false },
                    { question: 'Flags?', options: [{ id: '1', text: 'Remember' }, { id: '2', text: 'Auto export' }], multiSelect: true, allowFreeText: true },
                ],
            },
        };
        h.setStep(qStep);
        (h.native.state as unknown as Record<string, unknown>).kind = 'question';
        (h.native.state as unknown as Record<string, unknown>).question = {
            index: 1, total: 2, prompt: 'Save location?', multiSelect: false, selected: 1, writingIn: false, writeInText: '', identity: 'q1',
            options: [
                { index: 1, text: '(Recommended) Auto', checked: false, writeIn: false },
                { index: 2, text: 'Prompt', checked: false, writeIn: false },
                { index: 3, text: 'Write-in...', checked: false, writeIn: true },
            ],
        };
        h.sync();

        expect(h.pending('call-ask-1')).toMatchObject({
            tool: 'AskUserQuestion',
            toolCallId: 'call-ask-1',
            arguments: {
                questions: [
                    { question: 'Save location?', multiSelect: false, allowFreeText: true, options: [{ label: '(Recommended) Auto', description: null }, { label: 'Prompt', description: null }] },
                    { question: 'Flags?', multiSelect: true, allowFreeText: true, options: [{ label: 'Remember', description: null }, { label: 'Auto export', description: null }] },
                ],
            },
        });

        await h.answer(true, 'approved', { '0': ['(Recommended) Auto'], '1': ['Remember', 'Custom'] });
        expect(h.native.answerQuestion).toHaveBeenCalledWith(
            [
                { optionIndices: [0], expectedOptions: ['(Recommended) Auto', 'Prompt'] },
                { optionIndices: [0], expectedOptions: ['Remember', 'Auto export'], writeIn: 'Custom' },
            ],
            expect.any(Function)
        );
        expect(h.completed('call-ask-1')).toMatchObject({
            status: 'approved',
            decision: 'approved',
            answers: { '0': ['(Recommended) Auto'], '1': ['Remember', 'Custom'] },
        });
    });

    it('skips native ask_question when the user denies the question card', async () => {
        const h = harness();
        const qStep: AgyNativeStep = {
            index: 5, type: 132, status: 9, terminal: false, failed: false, invalidated: false, createdAt: 0, executionId: 'run',
            userText: '', interrupting: false, text: '', thinking: '', messageId: '', model: '', error: '',
            tool: { id: 'call-ask-skip', name: 'ask_question', summary: '', output: '', input: { questions: [{ is_multi_select: false, options: ['A'], question: 'Pick?' }] } },
            permission: {
                kind: 'question', variant: 22, action: 'ask_question', target: 'Pick?', description: '', reason: '',
                questions: [{ question: 'Pick?', options: [{ id: '1', text: 'A' }], multiSelect: false }],
            },
        };
        h.setStep(qStep);
        (h.native.state as unknown as Record<string, unknown>).kind = 'question';
        (h.native.state as unknown as Record<string, unknown>).question = {
            index: 1, total: 1, prompt: 'Pick?', multiSelect: false, selected: 1, writingIn: false, writeInText: '', identity: 'q-skip',
            options: [{ index: 1, text: 'A', checked: false, writeIn: false }, { index: 2, text: 'Write-in...', checked: false, writeIn: true }],
        };
        h.sync();
        await h.answer(false, 'denied');
        expect(h.native.answerQuestion).toHaveBeenCalledWith([{ optionIndices: [], expectedOptions: ['A'], skip: true }], expect.any(Function));
        expect(h.completed('call-ask-skip')).toMatchObject({ status: 'denied', decision: 'denied' });
    });

    it('treats an approval with no usable answers as denied and reports withdrawn questions clearly', async () => {
        const h = harness();
        const qStep: AgyNativeStep = {
            index: 6, type: 132, status: 9, terminal: false, failed: false, invalidated: false, createdAt: 0, executionId: 'run',
            userText: '', interrupting: false, text: '', thinking: '', messageId: '', model: '', error: '',
            tool: { id: 'call-ask-empty', name: 'ask_question', summary: '', output: '', input: { questions: [{ is_multi_select: false, options: ['A'], question: 'Pick?' }] } },
            permission: {
                kind: 'question', variant: 22, action: 'ask_question', target: 'Pick?', description: '', reason: '',
                questions: [{ question: 'Pick?', options: [{ id: '1', text: 'A' }], multiSelect: false }],
            },
        };
        h.setStep(qStep);
        (h.native.state as unknown as Record<string, unknown>).kind = 'question';
        (h.native.state as unknown as Record<string, unknown>).question = {
            index: 1, total: 1, prompt: 'Pick?', multiSelect: false, selected: 1, writingIn: false, writeInText: '', identity: 'q-empty',
            options: [{ index: 1, text: 'A', checked: false, writeIn: false }, { index: 2, text: 'Write-in...', checked: false, writeIn: true }],
        };
        h.sync();
        await h.answer(true, 'approved', {});
        expect(h.completed('call-ask-empty')).toMatchObject({ status: 'denied', decision: 'denied' });

        h.setStep({ ...qStep, tool: { ...qStep.tool!, id: 'call-ask-withdrawn' } });
        h.sync();
        h.setStep({ ...h.current(), status: 3, terminal: true, permission: undefined });
        h.sync();
        expect(h.completed('call-ask-withdrawn')).toMatchObject({ status: 'canceled', reason: 'Antigravity withdrew this question' });
    });

    it('requires full target match, resolves relative paths against cwd, and keeps validation scoped to the active turn', async () => {
        const h = harness('/workspace');
        const longPrefix = 'python3 -m very_long_shared_command_prefix';
        const stepA = { ...request('call-a', `${longPrefix} --safe`), index: 2 };
        h.native.state.permission.target = `${longPrefix}…`;
        h.native.state.permission.identity = 'truncated-menu';

        // A truncated command prefix can match a stale completed menu or another
        // command, so it must never be offered for manual or session approval.
        h.setSteps([stepA]);
        h.sync();
        expect(h.pending('call-a')).toBeUndefined();

        // Full target match works and can record a session grant.
        const exactCmd = `${longPrefix} --safe`;
        const stepAExact = { ...request('call-a-exact', exactCmd), index: 3 };
        h.native.state.permission.target = exactCmd;
        h.native.state.permission.identity = 'exact-menu';
        h.setSteps([stepAExact]);
        h.sync();
        await h.answer(true, 'approved_for_session');
        expect(h.completed('call-a-exact')?.status).toBe('approved');
        const callsAfterGrant = h.native.respond.mock.calls.length;

        // Reusing a session approval must also reject a truncated menu.
        const stepARetry = { ...request('call-a-2', exactCmd), index: 4 };
        h.native.state.permission.target = `${longPrefix}…`;
        h.native.state.permission.identity = 'truncated-menu-2';
        h.setSteps([stepARetry]);
        h.sync();
        expect(h.pending('call-a-2')).toBeUndefined();
        expect(h.native.respond).toHaveBeenCalledTimes(callsAfterGrant);

        // An earlier turn's still-running background daemon must not pollute
        // click-time validation for a later turn's approval.
        const earlierDaemon: AgyNativeStep = {
            ...request('call-daemon', 'bun run dev'),
            index: 1,
            status: 2,
            terminal: false,
            permission: undefined,
            tool: { id: 'call-daemon', name: 'run_command', input: { CommandLine: 'bun run dev', IsDaemon: true }, summary: '', output: '' },
        };
        const turn2Step = { ...request('call-turn2', 'echo turn2'), index: 10 };
        h.setSteps([earlierDaemon]);
        h.handler.sync([earlierDaemon], 1);
        h.setSteps([earlierDaemon, turn2Step]);
        h.native.state.permission.target = 'echo turn2';
        h.native.state.permission.identity = 'turn2-menu';
        h.handler.sync([turn2Step], 10);
        expect(h.pending('call-turn2')).toBeDefined();
        const turn2ReplyId = Object.entries(h.state().requests ?? {}).find(([, req]) => req.toolCallId === 'call-turn2')![0];
        h.native.respond.mockImplementationOnce(async (menu, choice, validate) => {
            expect(await validate(menu)).toBe(true);
            h.setSteps([earlierDaemon, { ...turn2Step, status: 2, permission: undefined, decision: { ordinal: 1, approved: choice !== 'denied', target: '' } }]);
        });
        await h.reply(turn2ReplyId);
        expect(h.completed('call-turn2')?.status).toBe('approved');

        // Relative file paths must resolve strictly against cwd, never arbitrary suffixes.
        const fileStepWrong: AgyNativeStep = {
            ...request('call-file-wrong', ''),
            index: 11,
            tool: { id: 'call-file-wrong', name: 'edit_file', input: { Path: '/other/src/app.ts', Target: 'a', Replacement: 'b' }, summary: '', output: '' },
            permission: { kind: 'permission', variant: 21, action: 'edit', target: '/other/src/app.ts', description: '', reason: '' },
        };
        h.native.state.permission = {
            target: 'src/app.ts',
            question: 'Accept this file edit?',
            selected: 1,
            identity: 'file-edit-menu',
            options: [{ index: 1, text: 'Yes, accept this change' }, { index: 2, text: 'No, reject this change' }],
        };
        h.setSteps([fileStepWrong]);
        h.sync();
        expect(h.pending('call-file-wrong')).toBeUndefined();

        const fileStepExact: AgyNativeStep = {
            ...fileStepWrong,
            index: 12,
            tool: { id: 'call-file-exact', name: 'edit_file', input: { Path: '/workspace/src/app.ts', Target: 'a', Replacement: 'b' }, summary: '', output: '' },
            permission: { kind: 'permission', variant: 21, action: 'edit', target: '/workspace/src/app.ts', description: '', reason: '' },
        };
        h.setSteps([fileStepExact]);
        h.sync();
        expect(h.pending('call-file-exact')).toBeDefined();

        // Whitespace in shell arguments/filenames and literal POSIX backslashes must never be conflated.
        h.native.state.permission = {
            target: 'rm -rf /tmp/ab',
            question: 'Run this command?',
            selected: 1,
            identity: 'ws-cmd-menu',
            options: [{ index: 1, text: 'Yes, run command' }, { index: 2, text: 'No, cancel' }],
        };
        h.setSteps([{ ...request('call-ws-cmd', 'rm -rf /tmp/a b'), index: 13 }]);
        h.sync();
        expect(h.pending('call-ws-cmd')).toBeUndefined();

        h.native.state.permission = {
            target: 'src/foo/bar.ts',
            question: 'Accept this file edit?',
            selected: 1,
            identity: 'posix-backslash-menu',
            options: [{ index: 1, text: 'Yes, accept this change' }, { index: 2, text: 'No, reject this change' }],
        };
        h.setSteps([{
            ...fileStepExact,
            index: 14,
            tool: { id: 'call-backslash', name: 'edit_file', input: { Path: '/workspace/src/foo\\bar.ts', Target: 'a', Replacement: 'b' }, summary: '', output: '' },
            permission: { kind: 'permission', variant: 21, action: 'edit', target: '/workspace/src/foo\\bar.ts', description: '', reason: '' },
        }]);
        h.sync();
        expect(h.pending('call-backslash')).toBeUndefined();

        h.native.state.permission = {
            target: 'src/myfile.ts',
            question: 'Accept this file edit?',
            selected: 1,
            identity: 'ws-file-menu',
            options: [{ index: 1, text: 'Yes, accept this change' }, { index: 2, text: 'No, reject this change' }],
        };
        h.setSteps([{
            ...fileStepExact,
            index: 15,
            tool: { id: 'call-ws-file', name: 'edit_file', input: { Path: '/workspace/src/my file.ts', Target: 'a', Replacement: 'b' }, summary: '', output: '' },
            permission: { kind: 'permission', variant: 21, action: 'edit', target: '/workspace/src/my file.ts', description: '', reason: '' },
        }]);
        h.sync();
        expect(h.pending('call-ws-file')).toBeUndefined();

        // Explicit newline breaks in a permission menu must never fuzzy-match
        // single-line commands with either space or no-space joining.
        const splitCmdScreen = new AgyTerminalScreen(80, 20);
        splitCmdScreen.write([
            '\x1b[H\x1b[2JRequesting permission for:',
            '  rm -rf /tmp/foo',
            '  bar',
            'Run this command?',
            '> 1. Yes, run command',
            '  2. No, cancel',
            '↑/↓ Navigate · enter Submit',
        ].join('\r\n'));
        const splitMenu = readAgyTerminalState(splitCmdScreen).permission!;
        h.native.state.permission = splitMenu;
        for (const candidate of ['rm -rf /tmp/foobar', 'rm -rf /tmp/foo bar']) {
            h.setSteps([{ ...request(`call-split-${candidate}`, candidate), index: 16 }]);
            h.sync();
            expect(h.pending(`call-split-${candidate}`)).toBeUndefined();
        }
        h.handler.close();
    });

    it('derives question outcome and recorded answers from the native response instead of marking cancellations approved', async () => {
        const h = harness();
        const qStep: AgyNativeStep = {
            index: 7, type: 132, status: 9, terminal: false, failed: false, invalidated: false, createdAt: 0, executionId: 'run',
            userText: '', interrupting: false, text: '', thinking: '', messageId: '', model: '', error: '',
            tool: { id: 'call-q-cancel', name: 'ask_question', summary: '', output: '', input: { questions: [] } },
            permission: {
                kind: 'question', variant: 22, action: 'ask_question', target: 'Pick color?', description: '', reason: '',
                questions: [{ question: 'Pick color?', options: [{ id: '1', text: 'Red' }, { id: '2', text: 'Blue' }], multiSelect: false }],
            },
        };
        h.setStep(qStep);
        (h.native.state as unknown as Record<string, unknown>).kind = 'question';
        (h.native.state as unknown as Record<string, unknown>).question = {
            index: 1, total: 1, prompt: 'Pick color?', multiSelect: false, selected: 1, writingIn: false, writeInText: '', identity: 'q-cancel',
            options: [{ index: 1, text: 'Red', checked: false, writeIn: false }, { index: 2, text: 'Blue', checked: false, writeIn: false }, { index: 3, text: 'Write-in...', checked: false, writeIn: true }],
        };
        h.native.answerQuestion.mockImplementationOnce(async (_answers, validate) => {
            expect(await validate()).toBe(true);
            h.setStep({ ...qStep, status: 3, terminal: true, permission: undefined, questionDecision: { cancelled: true, responses: [] } });
        });
        h.sync();
        await h.answer(true, 'approved', { '0': ['Red'] });
        expect(h.completed('call-q-cancel')).toMatchObject({ status: 'canceled', decision: 'abort' });
        expect(h.completed('call-q-cancel')?.answers).toBeUndefined();

        // Leaving WAITING without any native questionDecision must also be canceled, never approved.
        const qStepNoDecision: AgyNativeStep = { ...qStep, index: 8, tool: { ...qStep.tool!, id: 'call-q-nodecision' } };
        h.setStep(qStepNoDecision);
        h.native.answerQuestion.mockImplementationOnce(async (_answers, validate) => {
            expect(await validate()).toBe(true);
            h.setStep({ ...qStepNoDecision, status: 6, terminal: true, failed: true, permission: undefined, error: 'Canceled in terminal' });
        });
        h.sync();
        await h.answer(true, 'approved', { '0': ['Red'] });
        expect(h.completed('call-q-nodecision')).toMatchObject({ status: 'canceled', decision: 'abort', reason: 'Canceled in terminal' });

        // A denial must not be upgraded if native unexpectedly retains an older answer.
        const retainedStep = { ...qStep, index: 9, tool: { ...qStep.tool!, id: 'call-q-retained' } };
        h.setStep(retainedStep);
        h.native.answerQuestion.mockImplementationOnce(async () => {
            h.setStep({
                ...retainedStep, status: 3, terminal: true, permission: undefined,
                questionDecision: {
                    cancelled: false,
                    responses: [{ selectedOptionIds: ['1'], writeInResponse: '', skipped: false }],
                },
            });
        });
        h.sync();
        await h.answer(false, 'denied');
        expect(h.completed('call-q-retained')).toMatchObject({ status: 'canceled', decision: 'abort' });
        expect(h.completed('call-q-retained')?.answers).toBeUndefined();
    });

    it('preserves numeric write-ins instead of matching option internal IDs', async () => {
        const h = harness();
        const qStep: AgyNativeStep = {
            index: 9, type: 132, status: 9, terminal: false, failed: false, invalidated: false, createdAt: 0, executionId: 'run',
            userText: '', interrupting: false, text: '', thinking: '', messageId: '', model: '', error: '',
            tool: { id: 'call-q-num', name: 'ask_question', summary: '', output: '', input: { questions: [] } },
            permission: {
                kind: 'question', variant: 22, action: 'ask_question', target: 'Pick color?', description: '', reason: '',
                questions: [{ question: 'Pick color?', options: [{ id: '1', text: 'Red' }, { id: '2', text: 'Blue' }], multiSelect: false }],
            },
        };
        h.setStep(qStep);
        (h.native.state as unknown as Record<string, unknown>).kind = 'question';
        (h.native.state as unknown as Record<string, unknown>).question = {
            index: 1, total: 1, prompt: 'Pick color?', multiSelect: false, selected: 1, writingIn: false, writeInText: '', identity: 'q-num',
            options: [{ index: 1, text: 'Red', checked: false, writeIn: false }, { index: 2, text: 'Blue', checked: false, writeIn: false }, { index: 3, text: 'Write-in...', checked: false, writeIn: true }],
        };
        h.sync();
        await h.answer(true, 'approved', { '0': ['1'] });
        expect(h.native.answerQuestion).toHaveBeenCalledWith([{ optionIndices: [], expectedOptions: ['Red', 'Blue'], writeIn: '1' }], expect.any(Function));
        expect(h.completed('call-q-num')).toMatchObject({ status: 'approved', answers: { '0': ['1'] } });
    });

    it('rejects reordered question option labels both during sync and click-time revalidation', async () => {
        const h = harness();
        const qStep: AgyNativeStep = {
            index: 10, type: 132, status: 9, terminal: false, failed: false, invalidated: false, createdAt: 0, executionId: 'run',
            userText: '', interrupting: false, text: '', thinking: '', messageId: '', model: '', error: '',
            tool: { id: 'call-q-order', name: 'ask_question', summary: '', output: '', input: { questions: [] } },
            permission: {
                kind: 'question', variant: 22, action: 'ask_question', target: 'Pick tool?', description: '', reason: '',
                questions: [{ question: 'Pick tool?', options: [{ id: '1', text: 'Email' }, { id: '2', text: 'Calendar' }], multiSelect: false }],
            },
        };
        h.setStep(qStep);
        (h.native.state as unknown as Record<string, unknown>).kind = 'question';
        // Reordered live options at sync time must not be offered at all.
        (h.native.state as unknown as Record<string, unknown>).question = {
            index: 1, total: 1, prompt: 'Pick tool?', multiSelect: false, selected: 1, writingIn: false, writeInText: '', identity: 'q-order',
            options: [
                { index: 1, text: 'Calendar', checked: false, writeIn: false },
                { index: 2, text: 'Email', checked: false, writeIn: false },
                { index: 3, text: 'Write-in...', checked: false, writeIn: true },
            ],
        };
        h.sync();
        expect(h.pending('call-q-order')).toBeUndefined();

        // Matching order offers the card, but if options reorder before submission,
        // click-time revalidation must refuse to send keystrokes.
        (h.native.state as unknown as Record<string, unknown>).question = {
            index: 1, total: 1, prompt: 'Pick tool?', multiSelect: false, selected: 1, writingIn: false, writeInText: '', identity: 'q-order-ok',
            options: [
                { index: 1, text: 'Email', checked: false, writeIn: false },
                { index: 2, text: 'Calendar', checked: false, writeIn: false },
                { index: 3, text: 'Write-in...', checked: false, writeIn: true },
            ],
        };
        h.sync();
        expect(h.pending('call-q-order')).toBeDefined();

        (h.native.state as unknown as Record<string, unknown>).question = {
            index: 1, total: 1, prompt: 'Pick tool?', multiSelect: false, selected: 1, writingIn: false, writeInText: '', identity: 'q-order-swapped',
            options: [
                { index: 1, text: 'Calendar', checked: false, writeIn: false },
                { index: 2, text: 'Email', checked: false, writeIn: false },
                { index: 3, text: 'Write-in...', checked: false, writeIn: true },
            ],
        };
        await h.answer(true, 'approved', { '0': ['Email'] });
        expect(h.native.answerQuestion).not.toHaveBeenCalled();
        expect(h.completed('call-q-order')).toMatchObject({ status: 'canceled', decision: 'abort' });
    });

    it('matches mixed-language explicitly wrapped questions against exact transcript text', () => {
        const h = harness();
        const screen = new AgyTerminalScreen(80, 20);
        screen.write([
            '\x1b[H\x1b[2JQuestion 1/1: 选择保存路径',
            '  README.md',
            '> 1. (Recommended)',
            '     自动保存',
            '  2. Write-in...',
            '↑/↓ Navigate · enter Submit · esc Skip',
        ].join('\r\n'));
        const parsed = readAgyTerminalState(screen);
        expect(parsed.kind).toBe('question');
        const qStep: AgyNativeStep = {
            index: 11, type: 132, status: 9, terminal: false, failed: false, invalidated: false, createdAt: 0, executionId: 'run',
            userText: '', interrupting: false, text: '', thinking: '', messageId: '', model: '', error: '',
            tool: { id: 'call-q-mixed', name: 'ask_question', summary: '', output: '', input: { questions: [] } },
            permission: {
                kind: 'question', variant: 22, action: 'ask_question', target: '选择保存路径 README.md', description: '', reason: '',
                questions: [{ question: '选择保存路径 README.md', options: [{ id: '1', text: '(Recommended) 自动保存' }], multiSelect: false }],
            },
        };
        h.setStep(qStep);
        (h.native.state as unknown as Record<string, unknown>).kind = parsed.kind;
        (h.native.state as unknown as Record<string, unknown>).question = parsed.question;
        h.sync();
        expect(h.pending('call-q-mixed')).toBeDefined();
    });

    it('sets allowFreeText: false for choice-only native questions and does not fail the turn on custom text', async () => {
        const h = harness();
        const screen = new AgyTerminalScreen(80, 20);
        screen.write([
            '\x1b[H\x1b[2JQuestion 1/1: Confirm deploy?',
            '> 1. Yes',
            '  2. No',
            '↑/↓ Navigate · enter Submit · esc Skip',
        ].join('\r\n'));
        const parsed = readAgyTerminalState(screen);
        expect(parsed.kind).toBe('question');
        const qStep: AgyNativeStep = {
            index: 12, type: 132, status: 9, terminal: false, failed: false, invalidated: false, createdAt: 0, executionId: 'run',
            userText: '', interrupting: false, text: '', thinking: '', messageId: '', model: '', error: '',
            tool: { id: 'call-q-choice-only', name: 'ask_question', summary: '', output: '', input: { questions: [] } },
            permission: {
                kind: 'question', variant: 22, action: 'ask_question', target: 'Confirm deploy?', description: '', reason: '',
                questions: [{ question: 'Confirm deploy?', options: [{ id: '1', text: 'Yes' }, { id: '2', text: 'No' }], multiSelect: false }],
            },
        };
        h.setStep(qStep);
        (h.native.state as unknown as Record<string, unknown>).kind = parsed.kind;
        (h.native.state as unknown as Record<string, unknown>).question = parsed.question;
        h.sync();

        expect(h.pending('call-q-choice-only')).toMatchObject({
            tool: 'AskUserQuestion',
            arguments: {
                questions: [{
                    question: 'Confirm deploy?',
                    allowFreeText: false,
                    options: [{ label: 'Yes', description: null }, { label: 'No', description: null }],
                }],
            },
        });

        await h.answer(true, 'approved', { '0': ['Custom text'] });
        expect(h.native.answerQuestion).toHaveBeenCalledWith(
            [{ optionIndices: [], expectedOptions: ['Yes', 'No'], skip: true }],
            expect.any(Function)
        );
        expect(h.errors).not.toHaveBeenCalled();
        expect(h.completed('call-q-choice-only')).toMatchObject({ status: 'denied', decision: 'denied' });
    });

    it('matches multiline commands preserving indentation and internal blank lines', () => {
        const h = harness();
        const multilineCmd = "python3 -c '\nif True:\n    print(\"hi\")\n\nprint(\"done\")\n'";
        const screen = new AgyTerminalScreen(80, 24);
        screen.write([
            '\x1b[H\x1b[2JRequesting permission for:',
            "  python3 -c '",
            '  if True:',
            '      print("hi")',
            '',
            '  print("done")',
            "  '",
            '',
            'Run this command?',
            '> 1. Yes, run command',
            '  2. No, cancel',
            '↑/↓ Navigate · enter Submit',
        ].join('\r\n'));
        const parsed = readAgyTerminalState(screen);
        expect(parsed.kind).toBe('permission');
        h.native.state.permission = parsed.permission!;
        h.setStep({ ...request('call-multiline', multilineCmd), index: 13 });
        h.sync();
        expect(h.pending('call-multiline')).toBeDefined();
    });

    it('keeps unseen page write-in capability unknown until observed or declared, and updates when page 2 is observed choice-only', async () => {
        const h = harness();
        const screen = new AgyTerminalScreen(80, 20);
        screen.write([
            '\x1b[H\x1b[2JQuestion 1/2: First?',
            '> 1. Alpha',
            '  2. Write-in...',
            '↑/↓ Navigate · → Next · enter Submit · esc Skip',
        ].join('\r\n'));
        const parsedPage1 = readAgyTerminalState(screen);
        const qStep: AgyNativeStep = {
            index: 14, type: 132, status: 9, terminal: false, failed: false, invalidated: false, createdAt: 0, executionId: 'run',
            userText: '', interrupting: false, text: '', thinking: '', messageId: '', model: '', error: '',
            tool: { id: 'call-q-two-page', name: 'ask_question', summary: '', output: '', input: { questions: [] } },
            permission: {
                kind: 'question', variant: 22, action: 'ask_question', target: 'First?', description: '', reason: '',
                questions: [
                    { question: 'First?', options: [{ id: '1', text: 'Alpha' }], multiSelect: false },
                    { question: 'Second?', options: [{ id: '1', text: 'Yes' }, { id: '2', text: 'No' }], multiSelect: false },
                ],
            },
        };
        h.setStep(qStep);
        (h.native.state as unknown as Record<string, unknown>).kind = parsedPage1.kind;
        (h.native.state as unknown as Record<string, unknown>).question = parsedPage1.question;
        h.sync();

        // Page 1 observed with Write-in... -> allowFreeText: true.
        // Page 2 unseen and undeclared -> allowFreeText omitted (not forced to false),
        // so valid write-ins on page 2 are preserved instead of silently skipped.
        const pendingArgs = h.pending('call-q-two-page')?.arguments as { questions: Array<{ allowFreeText?: boolean }> };
        expect(pendingArgs.questions[0]?.allowFreeText).toBe(true);
        expect('allowFreeText' in pendingArgs.questions[1]!).toBe(false);

        await h.answer(true, 'approved', { '0': ['Custom page 1'], '1': ['Custom page 2'] });
        expect(h.native.answerQuestion).toHaveBeenCalledWith(
            [
                { optionIndices: [], expectedOptions: ['Alpha'], writeIn: 'Custom page 1' },
                { optionIndices: [], expectedOptions: ['Yes', 'No'], writeIn: 'Custom page 2' },
            ],
            expect.any(Function)
        );

        // When page 2 is explicitly declared choice-only (or observed without Write-in...),
        // page 2 gets allowFreeText: false while page 1 stays allowFreeText: true.
        const qStepChoiceOnlyP2: AgyNativeStep = {
            ...qStep,
            index: 16,
            tool: { id: 'call-q-two-page-choice2', name: 'ask_question', summary: '', output: '', input: { questions: [] } },
            permission: {
                ...qStep.permission!,
                questions: [
                    { question: 'First?', options: [{ id: '1', text: 'Alpha' }], multiSelect: false },
                    { question: 'Second?', options: [{ id: '1', text: 'Yes' }, { id: '2', text: 'No' }], multiSelect: false, allowFreeText: false },
                ],
            },
        };
        h.setStep(qStepChoiceOnlyP2);
        h.sync();
        expect(h.pending('call-q-two-page-choice2')).toMatchObject({
            arguments: {
                questions: [
                    { question: 'First?', allowFreeText: true },
                    { question: 'Second?', allowFreeText: false },
                ],
            },
        });
        await h.answer(true, 'approved', { '0': ['Custom page 1'], '1': ['Custom page 2'] });
        expect(h.native.answerQuestion).toHaveBeenLastCalledWith(
            [
                { optionIndices: [], expectedOptions: ['Alpha'], writeIn: 'Custom page 1' },
                { optionIndices: [], expectedOptions: ['Yes', 'No'], skip: true },
            ],
            expect.any(Function)
        );

        // If page 2 turns out to be choice-only at runtime after page 1 is sent,
        // the handler must NOT fail the turn; it records page 2 as choice-only so
        // the next sync re-offers a recoverable card with allowFreeText: false on page 2.
        const page2Screen = new AgyTerminalScreen(80, 20);
        page2Screen.write([
            '\x1b[H\x1b[2JQuestion 2/2: Second?',
            '> 1. Yes',
            '  2. No',
            '↑/↓ Navigate · ← Back · enter Submit All · esc Skip',
        ].join('\r\n'));
        const parsedPage2 = readAgyTerminalState(page2Screen);
        const qStepRecover: AgyNativeStep = {
            ...qStep,
            index: 17,
            tool: { id: 'call-q-recover', name: 'ask_question', summary: '', output: '', input: { questions: [] } },
        };
        h.setStep(qStepRecover);
        (h.native.state as unknown as Record<string, unknown>).kind = parsedPage1.kind;
        (h.native.state as unknown as Record<string, unknown>).question = parsedPage1.question;
        h.sync();
        h.native.answerQuestion.mockImplementationOnce(async () => {
            (h.native.state as unknown as Record<string, unknown>).kind = parsedPage2.kind;
            (h.native.state as unknown as Record<string, unknown>).question = parsedPage2.question;
            throw new AgyQuestionWriteInUnsupportedError(1);
        });
        await h.answer(true, 'approved', { '0': ['Alpha'], '1': ['Custom page 2'] });
        expect(h.errors).not.toHaveBeenCalled();

        // Next sync re-offers the still-waiting native question on page 2 with allowFreeText: false.
        h.sync();
        expect(h.pending('call-q-recover')).toMatchObject({
            tool: 'AskUserQuestion',
            arguments: {
                questions: [
                    { question: 'First?', allowFreeText: true },
                    { question: 'Second?', allowFreeText: false },
                ],
            },
        });
        const recoveredId = Object.entries(h.state().requests ?? {}).find(([, req]) => req.toolCallId === 'call-q-recover')![0];
        h.native.answerQuestion.mockImplementationOnce(async () => {
            h.setStep({
                ...qStepRecover,
                status: 3,
                terminal: true,
                permission: undefined,
                questionDecision: {
                    cancelled: false,
                    responses: [
                        { selectedOptionIds: ['1'], writeInResponse: '', skipped: false },
                        { selectedOptionIds: ['2'], writeInResponse: '', skipped: false },
                    ],
                },
            });
        });
        await h.reply(recoveredId);
        expect(Object.values(h.state().completedRequests ?? {}).find(req => req.toolCallId === 'call-q-recover' && req.status === 'approved'))
            .toMatchObject({ status: 'approved', answers: { '0': ['Alpha'], '1': ['No'] } });
    });

    it('matches quoted multiline commands with trailing spaces, whitespace-only lines, and literal tabs', () => {
        const h = harness();
        const quotedCmd = "printf 'hello \n   \n\tworld'";
        const screen = new AgyTerminalScreen(80, 20);
        screen.write([
            '\x1b[H\x1b[2JRequesting permission for:',
            "  printf 'hello ",
            '     ',
            "  \tworld'",
            '',
            'Run this command?',
            '> 1. Yes, run command',
            '  2. No, cancel',
            '↑/↓ Navigate · enter Submit',
        ].join('\r\n'));
        const parsed = readAgyTerminalState(screen);
        expect(parsed.kind).toBe('permission');
        h.native.state.permission = parsed.permission!;
        h.setStep({ ...request('call-quoted-ws', quotedCmd), index: 15 });
        h.sync();
        expect(h.pending('call-quoted-ws')).toBeDefined();
    });
});
